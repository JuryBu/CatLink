import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CatLinkGatewayClient, GatewayHttpError, isAbortError, type GatewayRealtimeEvent } from "./api/client";
import {
  adoptAndroidShareToOutboxVault,
  approveAndroidWirelessAdb,
  buildAndroidOutboxVaultPreviewUrl,
  clearAndroidAttachmentCache,
  consumeAndroidPendingShare,
  deleteAndroidOutboxVaultFile,
  denyAndroidWirelessAdb,
  detectPlatform,
  fetchIpGeoLocation,
  fetchNativeHttpsText,
  fetchSingleSharedFileAsBrowserFile,
  getAndroidAttachmentCacheStats,
  getAndroidConnectionState,
  getAndroidDiagnosticReport,
  getAndroidOnlineMachinesSnapshot,
  getAndroidPendingShareRaw,
  getAndroidWirelessAdbStateRaw,
  getAppRuntimeInfo,
  getDesktopRemoteRuntimeStatus,
  isAndroidSystemNotificationSilenced,
  launchAndroidRemoteSession,
  launchDesktopRemoteSession,
  listenDesktopTrayActions,
  listenDesktopUpdateProgress,
  loadStoredState,
  markAndroidCrashReportUploaded,
  markAndroidWebOtaHealthy,
  normalizeAndroidBackgroundOutboxTask,
  notifyActiveEntityToNative,
  openAndroidWirelessDebuggingSettings,
  parseAndroidSharedInboxIds,
  parseNativeRemoteGesturePrefsPayload,
  playSoftNotificationChime,
  prefetchAndroidAttachments,
  pushDesktopNotification,
  queryAndroidCachedAttachments,
  readLocalGatewayBootstrap,
  readNativeRemoteGesturePrefs,
  refreshAndroidWirelessAdbDiscovery,
  registerCatLinkBackHandler,
  reloadAndroidConnectionConfig,
  resumePendingAndroidInstall,
  revokeAndroidWirelessAdb,
  handleAndroidPhoneDiagResultEvent,
  runAndroidPhoneDiagnosticProbeAsync,
  saveStoredState,
  shareAttachmentToApps,
  startAndroidWirelessAdbPairAssist,
  startNativeSelfUpdate,
  stopDesktopRemoteSession,
  subscribeAndroidAttachmentCached,
  subscribeDesktopRemoteEvents,
  subscribeDesktopRemotePrivacyChanged,
  subscribeDesktopRemoteToolbarDisconnect,
  supportsAndroidNativeOutboxVault,
  syncAndroidNotificationSound,
  syncDesktopRemotePrivacy,
  syncDesktopRemoteToolbarTheme,
  notifyDesktopRemoteClipboard,
  syncSystemStatusBar,
  syncTrayStatus,
  upgradeAndroidWirelessAdbToPair,
  uploadAndroidSharedInboxFile,
  writeNativeRemoteGesturePrefs,
  type AppRuntimeInfo,
} from "./api/platform";
import {
  appendDiagLog,
  formatFrontendDiagLogs,
  installGlobalFrontendErrorHooks,
} from "./utils/diagLog";
import { shouldPlayForegroundMessageSound } from "./utils/soundEffects";
import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type BackendStorageStats,
  type BoardMemberInfo,
  type BoardPostItem,
  type BundleRef,
  type CleanMessageView,
  type ClearBackendCacheResult,
  type ClearUploadsMode,
  type ConnectionProfile,
  type ContextReference,
  type CustomSticker,
  type DirectoryEntity,
  type EntityPresenceState,
  type GatewayStatusSnapshot,
  type MachinePresenceEventPayload,
  type MessageSearchResponse,
  type NotifyMode,
  type OwnerProfileSyncPayload,
  type QuoteExcerptItem,
  type SafeAttachmentMeta,
  type StateTrackEntry,
  type ThemeMode,
  type TransferItem,
  type UiPersonalization,
  type UploadProgressSnapshot,
} from "./api/types";
import type {
  DesktopRemoteEvent,
  NativeRemoteGesturePrefs,
  RemoteDeviceCard,
  RemotePrivacyPrefMode,
  RemotePrivacyStateEvent,
  RemoteSessionPrefs,
  RemoteWarmupState,
} from "./api/remoteTypes";
import {
  REMOTE_WARMUP_MAX_POLL_ATTEMPTS,
  REMOTE_WARMUP_POLL_INTERVAL_MS,
  findEffectiveRemoteDevice,
  formatRemotePrivacyWarning,
  resolveRemotePrivacyStateWarning,
  isRemoteWarmupReady,
  isRemoteWarmupSkipped,
  loadRemotePrefs,
  normalizeRemotePrivacyMode,
  resolveEffectiveBitrateKbps,
  resolveEffectivePrivacyPrefMode,
  resolveEffectiveRemoteDevices,
  sanitizeRemotePrefs,
  saveRemotePrefs,
} from "./utils/remotePrefs";
import {
  computeWallpaperHydrationSignature,
  mergeRemoteDeviceLists,
  mergeRemoteDeviceWallpapers,
  needsInlineWallpaperHydration,
  normalizeOnlineMachinesKey,
  type FetchRemoteDevicesResult,
} from "./utils/remoteDeviceList";
import { AppearancePage } from "./components/AppearancePage";
import { ChatView, type PendingUpload, type SelectedMention } from "./components/ChatView";
import { ContactsView, type ContactsPersistedViewState } from "./components/ContactsView";
import { ConversationList } from "./components/ConversationList";
import { CreateBoardModal } from "./components/CreateBoardModal";
import { DevicesPage } from "./components/DevicesPage";

const LazyRemoteTerminalView = lazy(() => import("./components/RemoteTerminalView"));
import {
  ORIGINAL_EVICTED_SENTINEL,
  ORIGIN_UNAVAILABLE_SENTINEL_PREFIX,
  SOURCE_OFFLINE_SENTINEL_PREFIX,
} from "./components/ImageLightboxModal";
import { NavRail, type MainNavTab } from "./components/NavRail";
import { RightDrawer } from "./components/RightDrawer";
import { SettingsPage, type SettingsSectionId } from "./components/SettingsPage";
import type { LocalOfflineCacheSummary } from "./components/settings/SettingsStorageSection";
import { TitleBar } from "./components/TitleBar";
import { UpdateModal } from "./components/UpdateModal";
import { AdbActiveBanner } from "./components/AdbActiveBanner";
import { AdbAuthModal } from "./components/AdbAuthModal";
import { FeedbackModal } from "./components/FeedbackModal";
import { ShareTargetModal } from "./components/ShareTargetModal";
import { QrScannerModal } from "./components/QrScannerModal";
import { FriendCardModal } from "./components/social/FriendCardModal";
import { AddFriendModal } from "./components/social/AddFriendModal";
import { ArrayPassJoinModal } from "./components/social/ArrayPassJoinModal";
import { useSocialController } from "./social/useSocialController";
import {
  useOutboxController,
  type EnqueueOutboxAttachmentInput,
  type OutboxController,
} from "./hooks/useOutboxController";
import {
  collectPreservedEntityIds,
  isAdoptableDirectoryEntity,
  loadAdoptedEntities,
  loadCachedDirectoryEntities,
  removeAdoptedEntity,
  saveCachedDirectoryEntities,
  synthesizeOfflineRequiredEntities,
  upsertAdoptedEntity,
} from "./utils/directoryCache";
import {
  clearCachedMessagesHistory,
  formatHistoryLoadErrorMessage,
  isCacheableHistoryEntityId,
  loadCachedMessagesForScope,
  mergeCachedMessagesIntoState,
  saveCachedMessagesForEntity,
  type HistoryLoadStatus,
} from "./utils/messageHistoryCache";
import {
  TRANSIENT_DISCONNECT_GRACE_MS,
  computeResumeRetryDelayMs,
  formatDeferredAttachmentToast,
  isPageHidden,
  mergeDirectoryEntitiesPreservingFresherRealtime,
  preserveBoardsOnPartialDirectoryGlitch,
  reconcilePresenceWithDirectory,
  retainCustomPresenceOnDisconnect,
  shouldAbortStaleInFlightRefresh,
  shouldClearPresenceOnHistoryAgentTail,
  shouldClearStaleActivePresenceFromHistory,
  shouldDeferTransientDisconnect,
  shouldTriggerAndroidOnlineFallback,
  type DirectoryRefreshReason,
} from "./utils/foregroundSync";
import {
  computeTabSwitchCleanup,
  evaluateDoubleBackExit,
  resolveChatBackTarget,
  resolveDefaultTabForEntity,
  type ChatReturnOrigin,
} from "./utils/navigationStack";
import {
  groupBoardPostHitsByEntity,
  isBoardEntityId,
  planCrossMachineBoardSearchTargets,
} from "./utils/boardSearch";
import {
  INITIAL_MACHINE_PRESENCE_STATE,
  applyAndroidSnapshotToMachinePresence,
  applyMachinePresenceEvent,
  applyStatusToMachinePresence,
  evaluateTargetAvailability,
  extractEntityMachineId,
  formatMachineDisplayName,
  resetMachinePresenceOnDisconnect,
  type MachinePresenceState,
} from "./utils/machinePresence";
import {
  classifyOutboxError,
  hasTerminalDeliveryFailureState,
  type OutboxDeliveredEvent,
} from "./utils/outboxEngine";
import { generateOutboxDedupeKey, type OutboxTargetKind } from "./utils/outboxStore";
import {
  applyAgentBlockUpsertToList,
  applyMessageDeltaToList,
  applyMessageUpsertToList,
  formatInteractivePromptFallbackAnswer,
  isRunStateActive,
  normalizeMessageDeltaEvent,
  normalizeRunStateEvent,
  parseInteractivePrompt,
  resolveEffectiveCapabilities,
  runStateToPresence,
  type ConversationRunStateEvent,
  type GatewayBootstrapPayload,
  type GatewayCapabilities,
  type InteractivePromptSpec,
  type SlashCommandItem,
} from "./utils/agentProtocol";
import {
  formatApprovalFallbackAnswer,
  normalizeAgentBlockUpsertEvent,
  type AgentApprovalBlock,
} from "./utils/agentBlocks";
import { deduplicateHybridMessages } from "./utils/nativeAgentFormat";
import type { FeedbackEnvironmentSummary } from "./utils/offlineFeedback";
import {
  normalizeIncomingSharePayload,
  type IncomingShareFileItem,
  type IncomingSharePayload,
} from "./utils/incomingShare";
import {
  EMPTY_ANDROID_ADB_STATE,
  normalizeAndroidAdbState,
  type AndroidAdbStateSnapshot,
  type PhoneDiagProbeReport,
} from "./utils/phoneAdb";
import {
  evaluateRemoteProfileSync,
  isInternalControlOrStagingLeakMessage,
  partitionDevicesForPlatform,
} from "./utils/profileSyncGuard";
import {
  AVATAR_SYNC_BATCH_SIZE,
  chunkArray,
  computeLocalAvatarFingerprint,
  loadLocalAvatarSyncMeta,
  loadProfileSyncDirtyFlag,
  planAvatarManifestReconcile,
  saveLocalAvatarSyncMeta,
  saveProfileSyncDirtyFlag,
  type LocalAvatarSyncMetaMap,
} from "./utils/avatarSyncManager";
import {
  TRANSFER_ENTITY_ID,
  getEffectiveNotifyMode,
  getFriendlyDisplayTitle,
  isEntityInMyContacts,
  isFriendEntityId,
  isGenericOrRawTitle,
  isOwnerMessage,
  isRoomEntityId,
  parseDmPeerUid,
  parseEntityCoordinates,
  sanitizeResolvedTitles,
} from "./utils/entityHelpers";
import {
  MAX_DRAFT_CHARS,
  loadCollapsedDoneBanners,
  loadPersistedDrafts,
  loadPersistedMsgNotes,
  persistMsgNote,
  saveCollapsedDoneBanner,
  savePersistedDrafts,
  updateDraftMapEntryWithInfo,
} from "./utils/drafts";
import { mergePairingIntoConnection, parseCatLinkPairingInput } from "./utils/pairing";
import {
  mergeMessageWithCachedNote,
  CUSTOM_NOTE_GUARD_MS,
  DONE_BANNER_IDLE_GUARD_MS,
  deriveTrailingProcessingNote,
  hasAgentReplyAfterMessage,
  isConversationActivelyViewed,
  isLatestMessageFromAgent,
  isMeaningfulStateNote,
  isReplyClearedDoneState,
  reducePresenceFromPresenceUpdate,
  reducePresenceFromStateUpdate,
} from "./utils/presence";
import {
  buildClientReplyPreview,
  extractReplyPreviewMeta,
  mergeCleanMessageMeta,
  mergeCleanMessages,
  normalizeIncomingCleanMessage,
  upsertCleanMessageInList,
} from "./utils/messageMerge";
import { resolveBoardPostAuthor } from "./utils/boardHelpers";
import {
  BoundedObjectUrlCache,
  MAX_CUSTOM_STICKERS,
  buildClearBackendCacheRequest,
  createBubbleThumbnailBlob,
  createPersistentThumbBlob,
  sanitizeRasterImageDataUrl,
} from "./utils/storageBudget";
import {
  THUMB_DISK_CACHE_MAX_BYTES,
  clearThumbDiskCache,
  deleteThumbFromDiskCache,
  getThumbDiskCacheGeneration,
  getThumbDiskCacheStats,
  normalizeThumbCacheKey,
  normalizeThumbCacheScope,
  readThumbFromDiskCache,
  writeThumbToDiskCache,
} from "./utils/thumbDiskCache";
import {
  OFFLINE_MEDIA_CACHE_MAX_BYTES,
  OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES,
  clearOfflineMediaCache,
  deleteOfflineMediaItem,
  getOfflineMediaCacheGeneration,
  getOfflineMediaCacheStats,
  hasOfflineMediaItem,
  readOfflineOriginalImage,
  writeOfflineFileBlob,
  writeOfflineOriginalImage,
} from "./utils/offlineMediaCache";
import {
  extractSourceMachineFromUrl,
  stripThumbVariantFromUrl,
} from "./utils/imageSharePolicy";
import {
  AUTO_PREFETCH_FILE_MAX_BYTES,
  AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES,
  buildOfflinePrefetchPlan,
  readResponseBlobBounded,
} from "./utils/offlinePrefetchPlan";
import {
  deriveLastMessagePreview,
  resolveValidClientCreatedAtMs,
  sanitizeOutgoingMetaContextRefs,
  stripContextRefPreviewItems,
} from "./utils/messagePreview";
import { clearSuppressedRetriedMsgIds } from "./utils/retryFailedMessage";
import {
  DEFAULT_QUOTE_EXCERPT_MAX_ITEMS,
  addQuoteExcerptItem,
  extractQuoteExcerptsFromMeta,
  formatQuoteExcerptsPrefix,
  stripMatchingQuotePrefixFromBody,
} from "./utils/quoteExcerpt";
import {
  formatBytes,
  mergeMessageStateUpdate,
  resolveThemeBySchedule,
} from "./utils/themeSchedule";
import {
  isSafeRemoteForwardUrl,
  sanitizeRemoteForwardSource,
  type OutboxRemoteForwardSource,
} from "./utils/outboxStore";
import {
  createSocialPendingQueue,
  isSocialPendingMessageId,
  type SocialPendingAttachmentInput,
  type SocialPendingQueue,
} from "./utils/socialPendingQueue";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  FRIEND_MAX_UPLOAD_BYTES,
  LEGACY_SINGLE_UPLOAD_MAX_BYTES,
  MAX_CHUNK_TOTAL_BYTES,
  batchAdoptAndroidSharedInboxItems,
  clearAllEphemeralOutboxBlobs,
  generateClientUploadId,
  mergeMonotonicUploadProgress,
  normalizeUploadProgressEvent,
  shouldUseBackgroundOutboxForShare,
} from "./utils/chunkedUpload";
import {
  extractDeletedTransferFileIds,
  extractFileFetchErrorCode,
  isAuthoritativeOriginErrorCode,
  isDeviceRemoteReady,
  parseFileFetchErrorHint,
} from "./utils/multiMachineSync";
import {
  normalizeSolarLocation,
  resolveEffectiveThemeSchedule,
  sanitizeSolarLocationSnapshot,
} from "./utils/solarTheme";
import {
  APP_FALLBACK_VERSION,
  buildCandidateDownloadUrls,
  checkLatestRelease,
  isValidSha256Hex,
  normalizeUpdateProgress,
  type UpdateCheckResult,
  type UpdateProgressEvent,
} from "./utils/updater";

interface QueuedBurstItem {
  target_entity_id?: string;
  body: string;
  in_reply_to: string | null;
  reply_target?: CleanMessageView | null;
  file_ids: string[];
  pending_uploads?: PendingUpload[];
  bundle_ref: BundleRef | null;
  context_refs?: ContextReference[];
  mentions?: string[];
  delivery_mode?: "auto" | "interrupt" | "queue";
  meta?: Record<string, unknown>;
}

const REMOTE_GESTURE_UPDATED_AT_KEY = "catlink.remote_gesture_updated_at.v1";
const SOLAR_GEO_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SOLAR_GEO_RETRY_BACKOFF_MS = 15 * 60 * 1000;

function loadLocalRemoteGestureUpdatedAt(): number {
  if (typeof localStorage === "undefined") return 0;
  try {
    const raw = localStorage.getItem(REMOTE_GESTURE_UPDATED_AT_KEY);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
  } catch {
    return 0;
  }
}

function saveLocalRemoteGestureUpdatedAt(tsMs: number): void {
  if (typeof localStorage === "undefined") return;
  if (!Number.isFinite(tsMs) || tsMs <= 0) return;
  try {
    localStorage.setItem(REMOTE_GESTURE_UPDATED_AT_KEY, String(Math.round(tsMs)));
  } catch {
    // ignore storage quota errors
  }
}

function buildOwnerProfileSyncPayload(p: UiPersonalization): OwnerProfileSyncPayload {
  return {
    version: 2,
    updated_at_ms: p.profile_updated_at_ms || Date.now(),
    owner_display_name: p.owner_display_name,
    owner_avatar_data_url: sanitizeRasterImageDataUrl(p.owner_avatar_data_url),
    entity_aliases: p.entity_aliases,
    entity_avatars: p.entity_avatars,
    entity_notify_modes: p.entity_notify_modes,
    pinned_entities: p.pinned_entities,
    my_contact_ids: p.my_contact_ids,
    removed_contact_ids: p.removed_contact_ids,
    hidden_from_messages: p.hidden_from_messages,
    custom_stickers: p.custom_stickers,
    theme_mode: p.theme_mode,
    theme_schedule: p.theme_schedule,
    theme_auto_solar: p.theme_auto_solar ?? true,
    // Keep local-only "custom" wallpaper/sound presets from tearing other devices that lack the local file
    wallpaper_preset: p.wallpaper_preset === "custom" ? "sky-mist" : p.wallpaper_preset,
    wallpaper_preset_is_custom: p.wallpaper_preset === "custom",
    chrome_opacity: p.chrome_opacity,
    sidebar_opacity: p.sidebar_opacity,
    bubble_opacity: p.bubble_opacity,
    panel_opacity: p.panel_opacity,
    glass_blur_px: p.glass_blur_px,
    wallpaper_dim: p.wallpaper_dim,
    font_scale: p.font_scale,
    compact_bubbles: p.compact_bubbles,
    global_notify_mode: p.global_notify_mode,
    sound_enabled: p.sound_enabled,
    sound_preset: p.sound_preset === "custom" ? "classic" : p.sound_preset,
    sound_preset_is_custom: p.sound_preset === "custom",
    send_on_enter: p.send_on_enter,
    burst_merge_ms: p.burst_merge_ms,
    folder_order: Array.isArray(p.folder_order) ? p.folder_order : [],
    folder_item_order: p.folder_item_order && typeof p.folder_item_order === "object" ? p.folder_item_order : {},
    folder_split_by_host: p.folder_split_by_host ?? true,
    custom_entity_folders:
      p.custom_entity_folders && typeof p.custom_entity_folders === "object" ? p.custom_entity_folders : {},
    archived_entities: Array.isArray(p.archived_entities) ? p.archived_entities : [],
    unarchived_entities: Array.isArray(p.unarchived_entities) ? p.unarchived_entities : [],
    custom_slash_commands: Array.isArray(p.custom_slash_commands) ? p.custom_slash_commands : [],
  };
}

const LOCAL_ONLY_PERSONALIZATION_KEYS = new Set<keyof UiPersonalization>([
  "custom_wallpaper_data_url",
  "custom_wallpaper_name",
  "list_wallpaper_data_url",
  "page_wallpapers",
  "entity_wallpapers",
  "custom_sound_data_url",
  "custom_sound_name",
  "resolved_titles",
  "solar_location",
  "show_right_drawer",
  "update_mirror_prefix",
  "list_view_mode",
  "collapsed_folders",
  "floating_chrome",
  "spring_animations",
  "reduced_motion",
  "show_notif_preview",
  "auto_download_media",
  "voice_to_text_enabled",
  "profile_updated_at_ms",
]);

function hasCloudSyncedNonAvatarChanges(patch: Partial<UiPersonalization>): boolean {
  for (const key of Object.keys(patch) as Array<keyof UiPersonalization>) {
    if (key === "entity_avatars") continue;
    if (LOCAL_ONLY_PERSONALIZATION_KEYS.has(key)) continue;
    return true;
  }
  return false;
}

function shouldFilterOutOfInbox(msg: CleanMessageView): boolean {
  if (isInternalControlOrStagingLeakMessage(msg)) {
    return true;
  }
  const convEnt =
    typeof msg.meta?.conversation_entity === "string" ? msg.meta.conversation_entity : "";
  const logicalEnt =
    typeof msg.meta?.logical_entity === "string" ? msg.meta.logical_entity : "";
  if (
    convEnt === TRANSFER_ENTITY_ID ||
    logicalEnt === TRANSFER_ENTITY_ID ||
    msg.target_entity === TRANSFER_ENTITY_ID
  ) {
    return true;
  }
  if (convEnt && convEnt !== "owner:inbox" && (convEnt.startsWith("conv:") || convEnt.startsWith("board:"))) {
    return true;
  }
  return false;
}

function sanitizeAvatarMap(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    const safe = sanitizeRasterImageDataUrl(v);
    if (safe) out[k] = safe;
  }
  return out;
}

function sanitizeStickers(raw: CustomSticker[] | undefined): CustomSticker[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomSticker[] = [];
  const seenUrls = new Set<string>();
  for (const s of raw) {
    if (!s || typeof s.id !== "string" || typeof s.label !== "string") continue;
    const safe = sanitizeRasterImageDataUrl(s.data_url);
    if (!safe || seenUrls.has(safe)) continue;
    seenUrls.add(safe);
    out.push({ ...s, label: s.label.trim().slice(0, 32) || "表情", data_url: safe });
    if (out.length >= MAX_CUSTOM_STICKERS) break;
  }
  return out;
}

export function App() {
  const [booted, setBooted] = useState(false);
  const [connection, setConnection] = useState<ConnectionProfile>(DEFAULT_CONNECTION_PROFILE);
  const [personalization, setPersonalization] = useState<UiPersonalization>(DEFAULT_PERSONALIZATION);
  const [clockTick, setClockTick] = useState(() => Date.now());

  const [activeTab, setActiveTab] = useState<MainNavTab>("messages");
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId>("connection");
  const [sectionNavNonce, setSectionNavNonce] = useState(0);
  const [inAssistantView, setInAssistantView] = useState(false);
  const [inArchivedView, setInArchivedView] = useState(false);
  const [rightDrawerMode, setRightDrawerMode] = useState<"session" | "cloud">("session");
  const [connected, setConnected] = useState(false);
  const [transportConnected, setTransportConnected] = useState(false);
  const [connectionDetail, setConnectionDetail] = useState("初始化中...");
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusSnapshot | null>(null);
  const [machinePresence, setMachinePresence] = useState<MachinePresenceState>(
    INITIAL_MACHINE_PRESENCE_STATE
  );
  const [entities, setEntities] = useState<DirectoryEntity[]>(() => loadCachedDirectoryEntities());
  const [adoptedEntities, setAdoptedEntities] = useState<DirectoryEntity[]>(() => loadAdoptedEntities());
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [mobileInChat, setMobileInChat] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : detectPlatform() === "android"
  );

  const [messagesByEntity, setMessagesByEntity] = useState<Record<string, CleanMessageView[]>>({});
  const [historyLoadStateByEntity, setHistoryLoadStateByEntity] = useState<
    Record<string, HistoryLoadStatus>
  >({});
  const [historyLoadErrorByEntity, setHistoryLoadErrorByEntity] = useState<Record<string, string>>(
    {}
  );
  const historyLoadStateRef = useRef<Record<string, HistoryLoadStatus>>(historyLoadStateByEntity);
  historyLoadStateRef.current = historyLoadStateByEntity;
  const historyLoadSeqByEntityRef = useRef<Record<string, number>>({});
  // Monotonic per-entity observed msg_id set (only cleared on account/domain reset) so concurrent
  // React 18 renders cannot regress `messagesByEntityRef` and cause duplicate sound/unread alerts.
  const seenMsgIdsByEntityRef = useRef<Record<string, Set<string>>>({});
  const markMsgIdsObserved = useCallback((eid: string, ids: string[]) => {
    if (!eid || ids.length === 0) return;
    let set = seenMsgIdsByEntityRef.current[eid];
    if (!set) {
      set = new Set<string>();
      seenMsgIdsByEntityRef.current[eid] = set;
    }
    for (const id of ids) {
      if (id) set.add(id);
    }
  }, []);
  const historyAbortRetryTimerRef = useRef<number | null>(null);
  const historyCacheSaveTimerRef = useRef<number | null>(null);
  const lastPersistedHistorySigRef = useRef<Record<string, string>>({});
  const historyCacheHydratedScopeRef = useRef<string | null>(null);

  const setEntityHistoryLoadState = useCallback((entityId: string, status: HistoryLoadStatus) => {
    historyLoadStateRef.current = {
      ...historyLoadStateRef.current,
      [entityId]: status,
    };
    setHistoryLoadStateByEntity((prev) =>
      prev[entityId] === status ? prev : { ...prev, [entityId]: status }
    );
  }, []);
  const [presenceByEntity, setPresenceByEntity] = useState<Record<string, EntityPresenceState>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMoreByEntity, setHasMoreByEntity] = useState<Record<string, boolean>>({});
  const [sendingCountByEntity, setSendingCountByEntity] = useState<Record<string, number>>({});
  const [sendErrorByEntity, setSendErrorByEntity] = useState<Record<string, string | null>>({});
  const [draftByEntity, setDraftByEntity] = useState<Record<string, string>>(() =>
    loadPersistedDrafts()
  );
  const [pendingUploadsByEntity, setPendingUploadsByEntity] = useState<
    Record<string, PendingUpload[]>
  >({});
  const [uploadingCountByEntity] = useState<Record<string, number>>({});
  const [uploadProgressByEntity, setUploadProgressByEntity] = useState<
    Record<string, UploadProgressSnapshot>
  >({});
  const [uploadProgressByItemId, setUploadProgressByItemId] = useState<
    Record<string, UploadProgressSnapshot>
  >({});
  const uploadProgressClearTimersRef = useRef<Map<string, number>>(new Map());
  const uploadProgressTargetRef = useRef<
    Map<
      string,
      {
        entityId?: string;
        outboxItemId?: string;
        fileIndex?: number;
        fileCount?: number;
        onShareProgress?: (snap: UploadProgressSnapshot) => void;
      }
    >
  >(new Map());
  const [replyTargetByEntity, setReplyTargetByEntity] = useState<
    Record<string, CleanMessageView>
  >({});
  const [mentionsByEntity, setMentionsByEntity] = useState<Record<string, SelectedMention[]>>({});
  const [contextRefsByEntity, setContextRefsByEntity] = useState<
    Record<string, ContextReference[]>
  >({});
  const [quoteExcerptsByEntity, setQuoteExcerptsByEntity] = useState<
    Record<string, QuoteExcerptItem[]>
  >({});
  const [collapsedDoneBanners, setCollapsedDoneBanners] = useState<Record<string, string>>(() =>
    loadCollapsedDoneBanners()
  );
  const [queuedBurstCountByEntity, setQueuedBurstCountByEntity] = useState<Record<string, number>>({});
  const [queuedBurstDeadlineByEntity, setQueuedBurstDeadlineByEntity] = useState<Record<string, number>>({});
  const [queuedBurstPreviewByEntity, setQueuedBurstPreviewByEntity] = useState<Record<string, string>>({});
  const [imeNonce, setImeNonce] = useState(0);
  const [imeVisible, setImeVisible] = useState(false);
  const [appResumeNonce, setAppResumeNonce] = useState(0);
  const [imageCacheBytes, setImageCacheBytes] = useState(0);
  const [backendStorage, setBackendStorage] = useState<BackendStorageStats | null>(null);
  const [profileSyncStatus, setProfileSyncStatus] = useState<"synced" | "syncing" | "local_only" | "error">(
    "local_only"
  );
  const [profileSyncError, setProfileSyncError] = useState<string | null>(null);
  const [lastProfileSyncedAtMs, setLastProfileSyncedAtMs] = useState<number | null>(null);
  const [appRuntimeInfo, setAppRuntimeInfo] = useState<AppRuntimeInfo>(() => {
    const p = detectPlatform();
    return {
      platform: p,
      version: APP_FALLBACK_VERSION,
      canSelfUpdate: p !== "web",
    };
  });
  const [updateCheckResult, setUpdateCheckResult] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [androidAdbState, setAndroidAdbState] = useState<AndroidAdbStateSnapshot>(() => {
    const raw = getAndroidWirelessAdbStateRaw();
    return raw ? normalizeAndroidAdbState(raw) : EMPTY_ANDROID_ADB_STATE;
  });
  const [pendingIncomingShare, setPendingIncomingShare] = useState<IncomingSharePayload | null>(() =>
    normalizeIncomingSharePayload(getAndroidPendingShareRaw())
  );
  const pendingIncomingShareRef = useRef<IncomingSharePayload | null>(pendingIncomingShare);
  pendingIncomingShareRef.current = pendingIncomingShare;
  const [adbActionBusy, setAdbActionBusy] = useState(false);
  const [adbUpgradingBusy, setAdbUpgradingBusy] = useState(false);
  const [adbToastError, setAdbToastError] = useState<string | null>(null);
  const [remoteDevices, setRemoteDevices] = useState<RemoteDeviceCard[]>([]);
  const remoteDevicesRef = useRef<RemoteDeviceCard[]>([]);
  remoteDevicesRef.current = remoteDevices;
  const [remoteDevicesLoading, setRemoteDevicesLoading] = useState(false);
  const [remoteDevicesSupported, setRemoteDevicesSupported] = useState(true);
  const [remoteDevicesError, setRemoteDevicesError] = useState<string | null>(null);
  const remoteDevicesReqSeqRef = useRef(0);
  const remoteDevicesAppliedSeqRef = useRef(0);
  const remoteDevicesInFlightForceSeqRef = useRef(0);
  const remoteDevicesAppliedForceSeqRef = useRef(0);
  const remoteDevicesPendingNonSilentRef = useRef(false);
  const remoteDevicesLoadingEpochRef = useRef(0);
  const remoteDevicesLoadingCountRef = useRef(0);
  const remoteDevicesFetchControllersRef = useRef<Set<AbortController>>(new Set());
  const remoteDevicesHydrateEpochRef = useRef(0);
  const remoteDevicesHydrateAbortRef = useRef<AbortController | null>(null);
  const remoteDevicesHydrateRetryTimerRef = useRef<number | null>(null);
  const lastWallpaperHydrateRef = useRef<{ sig: string; atMs: number }>({ sig: "", atMs: 0 });
  const [transferSyncVersion, setTransferSyncVersion] = useState(0);
  const deletedTransferFileIdsRef = useRef<Set<string>>(new Set());
  const [selectedRemoteDeviceId, setSelectedRemoteDeviceId] = useState<string | null>(null);
  const [activeTerminalDeviceId, setActiveTerminalDeviceId] = useState<string | null>(null);
  const lastActiveTerminalDeviceRef = useRef<RemoteDeviceCard | null>(null);
  const [remotePrefs, setRemotePrefs] = useState<RemoteSessionPrefs>(() => loadRemotePrefs());
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteLaunchElapsedSec, setRemoteLaunchElapsedSec] = useState(0);
  const [remoteWarmupState, setRemoteWarmupState] = useState<RemoteWarmupState>("idle");
  const [desktopRemoteEvent, setDesktopRemoteEvent] = useState<DesktopRemoteEvent | null>(null);
  const [desktopRemoteRunning, setDesktopRemoteRunning] = useState(false);
  const [desktopRemoteActiveSession, setDesktopRemoteActiveSession] = useState<{
    deviceId: string;
    sessionId: string;
  } | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteReleasingByDevice, setRemoteReleasingByDevice] = useState<Record<string, boolean>>({});
  const [remoteReleaseNoticeByDevice, setRemoteReleaseNoticeByDevice] = useState<
    Record<string, string>
  >({});
  const [remotePrivacyTogglingByDevice, setRemotePrivacyTogglingByDevice] = useState<
    Record<string, boolean>
  >({});
  const [remotePrivacyAlertByDevice, setRemotePrivacyAlertByDevice] = useState<
    Record<string, string>
  >({});
  const [boardModalState, setBoardModalState] = useState<{
    open: boolean;
    mode: "create" | "invite";
    boardEntityId?: string;
  } | null>(null);
  const boardModalOpenRef = useRef(false);
  boardModalOpenRef.current = Boolean(boardModalState?.open);
  const [boardModalBusy, setBoardModalBusy] = useState(false);
  const [boardModalError, setBoardModalError] = useState<string | null>(null);
  const [boardMembersCacheByEntity, setBoardMembersCacheByEntity] = useState<
    Record<string, BoardMemberInfo[]>
  >({});
  const [loadingBoardMembersByEntity, setLoadingBoardMembersByEntity] = useState<
    Record<string, boolean>
  >({});
  const [scopedSearchEntityId, setScopedSearchEntityId] = useState<string | null>(null);
  const [chatJumpTarget, setChatJumpTarget] = useState<{
    entityId: string;
    msgId: string;
    cursorSeq?: number;
    nonce: number;
  } | null>(null);
  const [gatewayBootstrap, setGatewayBootstrap] = useState<GatewayBootstrapPayload | null>(null);
  const [gatewayCapabilities, setGatewayCapabilities] = useState<GatewayCapabilities>({});
  const [runStateByEntity, setRunStateByEntity] = useState<Record<string, ConversationRunStateEvent>>({});
  const [slashCommandsByEntity, setSlashCommandsByEntity] = useState<Record<string, SlashCommandItem[]>>({});
  const [loadingSlashCommands, setLoadingSlashCommands] = useState(false);
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [submittingPromptId, setSubmittingPromptId] = useState<string | null>(null);
  const submittingPromptIdsRef = useRef<Set<string>>(new Set());
  const gatewayCapabilitiesRef = useRef<GatewayCapabilities>(gatewayCapabilities);
  gatewayCapabilitiesRef.current = gatewayCapabilities;
  const runStateByEntityRef = useRef<Record<string, ConversationRunStateEvent>>(runStateByEntity);
  runStateByEntityRef.current = runStateByEntity;

  const clientRef = useRef<CatLinkGatewayClient | null>(null);
  const imageCacheRef = useRef<BoundedObjectUrlCache>(new BoundedObjectUrlCache(64, 24 * 1024 * 1024));
  const origImageCacheRef = useRef<BoundedObjectUrlCache>(new BoundedObjectUrlCache(6, 48 * 1024 * 1024));
  const unscaledImageUrlsRef = useRef<Set<string>>(new Set());
  const imageAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const inFlightImagesRef = useRef<Map<string, Promise<string>>>(new Map());
  const inFlightOrigImagesRef = useRef<Map<string, Promise<string>>>(new Map());
  const saveUiTimerRef = useRef<number | null>(null);
  const profileSyncTimerRef = useRef<number | null>(null);
  const profileSyncDirtyRef = useRef<boolean>(loadProfileSyncDirtyFlag());
  const avatarSyncMetaRef = useRef<LocalAvatarSyncMetaMap>(loadLocalAvatarSyncMeta());
  const avatarSyncInFlightRef = useRef<Promise<{ probedSupport: "supported" | "unsupported" | "unknown"; ok: boolean; errorMessage?: string }> | null>(null);
  const profileAvatarsV1SupportedRef = useRef<boolean>(false);
  const pendingAllowedEmptyCategoriesRef = useRef<Set<string>>(new Set());
  const profilePushGenRef = useRef<number>(0);
  const lastDraftTruncateToastAtRef = useRef<number>(0);
  const showSocialToastRef = useRef<(msg: string) => void>(() => {});
  const bootstrapRetriedRef = useRef(false);
  const selectedEntityRef = useRef<string | null>(null);
  const activeTabRef = useRef<MainNavTab>(activeTab);
  const mobileInChatRef = useRef<boolean>(mobileInChat);
  const inAssistantViewRef = useRef<boolean>(inAssistantView);
  const inArchivedViewRef = useRef<boolean>(inArchivedView);
  const scopedSearchEntityIdRef = useRef<string | null>(scopedSearchEntityId);
  const selectedRemoteDeviceIdRef = useRef<string | null>(selectedRemoteDeviceId);
  const activeTerminalDeviceIdRef = useRef<string | null>(activeTerminalDeviceId);
  const isNarrowViewportRef = useRef<boolean>(isNarrowViewport);
  const isDrawerOverlayViewportRef = useRef<boolean>(
    typeof window !== "undefined" ? window.innerWidth < 1024 : detectPlatform() === "android"
  );
  const gatewayStatusRef = useRef<GatewayStatusSnapshot | null>(gatewayStatus);
  const chatReturnOriginRef = useRef<ChatReturnOrigin | null>(null);
  const contactsPersistedStateRef = useRef<ContactsPersistedViewState | null>(null);
  const skipAutoLoadEntityRef = useRef<{ entityId: string; untilMs: number } | null>(null);
  const lastRootBackAtRef = useRef<number>(0);
  const msgNotesRef = useRef<Record<string, string>>(loadPersistedMsgNotes());
  const connectionRef = useRef<ConnectionProfile>(connection);
  const personalizationRef = useRef<UiPersonalization>(personalization);
  const presenceRef = useRef<Record<string, EntityPresenceState>>(presenceByEntity);
  const entitiesRef = useRef<DirectoryEntity[]>(entities);
  const adoptedEntitiesRef = useRef<DirectoryEntity[]>(adoptedEntities);
  adoptedEntitiesRef.current = adoptedEntities;
  const messagesByEntityRef = useRef<Record<string, CleanMessageView[]>>(messagesByEntity);
  const lastProfileSyncedAtRef = useRef<number | null>(lastProfileSyncedAtMs);
  const updateCheckResultRef = useRef<UpdateCheckResult | null>(updateCheckResult);
  const updateProgressRef = useRef<UpdateProgressEvent | null>(updateProgress);
  const manualUpdateCheckedRef = useRef(false);
  const lastAutoUpdateCheckRef = useRef(0);
  const lastSolarGeoAttemptRef = useRef(0);
  const lastForegroundSyncRef = useRef(0);
  const lastRemoteDiagPushRef = useRef(0);
  const connectedRef = useRef(false);
  const transportConnectedRef = useRef(false);
  const disconnectGraceTimerRef = useRef<number | null>(null);
  const pendingDisconnectDetailRef = useRef<string>("");
  const lastCurrentEntityMsgSyncRef = useRef<{ eid: string; atMs: number }>({ eid: "", atMs: 0 });
  const connectionDetailRef = useRef(connectionDetail);
  const isPageHiddenRef = useRef<boolean>(isPageHidden());
  const desktopColdBootSyncedRef = useRef<boolean>(false);
  const lastNativeResumedAtRef = useRef<number>(0);
  const boardGlitchGuardedMachinesRef = useRef<Set<string>>(new Set());
  const pendingResumeSyncRef = useRef<boolean>(false);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const dirRefreshAbortRef = useRef<AbortController | null>(null);
  const dirRefreshStartedAtRef = useRef<number>(0);
  const dirRefreshStartedHiddenRef = useRef<boolean>(false);
  const dirRefreshCrossedHiddenRef = useRef<boolean>(false);
  const dirRefreshGenRef = useRef<number>(0);
  const dirRetryTimerRef = useRef<number | null>(null);
  const refreshDirectoryAndStatusRef = useRef<
    | ((
        client: CatLinkGatewayClient,
        forceDirRefresh?: boolean,
        options?: { reason?: DirectoryRefreshReason; retryAttempt?: number }
      ) => Promise<void>)
    | null
  >(null);
  const autoCrashUploadedRef = useRef(false);
  const backfilledThumbIdsRef = useRef<Set<string>>(new Set());
  const prefetchedThumbStateRef = useRef<Map<string, { status: "ok" | "permanent_err" | "offline"; atMs: number }>>(new Map());
  const prefetchInFlightRef = useRef<Set<string>>(new Set());
  const prefetchedOrigStateRef = useRef<Map<string, { status: "ok" | "permanent_err" | "offline"; atMs: number }>>(new Map());
  const prefetchOrigInFlightRef = useRef<Set<string>>(new Set());
  const prefetchedFileStateRef = useRef<Map<string, { status: "ok" | "permanent_err" | "offline"; atMs: number }>>(new Map());
  const prefetchFileInFlightRef = useRef<Set<string>>(new Set());
  const prevPrefetchOnlineMachinesRef = useRef<Set<string>>(new Set());
  const offlinePrefetchPlanRef = useRef<ReturnType<typeof buildOfflinePrefetchPlan>>({
    thumbs: [],
    originalImages: [],
    files: [],
  });
  const onlineMachinesRef = useRef<string[]>([]);
  const [pageVisibleNonce, setPageVisibleNonce] = useState(0);
  const [bridgeReadyNonce, setBridgeReadyNonce] = useState(0);
  const [localOfflineCacheStats, setLocalOfflineCacheStats] = useState<LocalOfflineCacheSummary | null>(null);
  const [cacheEpoch, setCacheEpoch] = useState(0);
  const cacheEpochRef = useRef(0);
  cacheEpochRef.current = cacheEpoch;
  const gatewayBootstrapRef = useRef<GatewayBootstrapPayload | null>(gatewayBootstrap);
  gatewayBootstrapRef.current = gatewayBootstrap;
  const socialSelfUidRef = useRef<string | null>(null);
  const appMountedRef = useRef<boolean>(true);
  const remotePrefsRef = useRef<RemoteSessionPrefs>(remotePrefs);
  remotePrefsRef.current = remotePrefs;
  const remoteGestureUpdatedAtRef = useRef<number>(loadLocalRemoteGestureUpdatedAt());
  const remoteLaunchingRef = useRef(false);
  const remoteLaunchingDeviceIdRef = useRef<string | null>(null);
  const remoteLaunchTimerRef = useRef<number | null>(null);
  const remoteLaunchSeqRef = useRef(0);
  const msgDoneNotesRef = useRef<Record<string, string>>({});
  const desktopRemoteRunningRef = useRef<boolean>(false);
  desktopRemoteRunningRef.current = desktopRemoteRunning;
  const desktopRemoteActiveSessionRef = useRef<{ deviceId: string; sessionId: string } | null>(null);
  desktopRemoteActiveSessionRef.current = desktopRemoteActiveSession;
  const exitedDesktopSessionIdsRef = useRef<Set<string>>(new Set());
  const desktopErrorMessageBySessionRef = useRef<Map<string, string>>(new Map());
  const remoteWarmupUnsupportedRef = useRef(false);
  const manualStopSuppressWarmupUntilRef = useRef<Map<string, number>>(new Map());
  const remoteReleaseNoticeTimersRef = useRef<Map<string, number>>(new Map());
  const remoteReleasingInFlightRef = useRef<Set<string>>(new Set());
  const remoteWarmupSessionRef = useRef<{
    deviceId: string;
    initiated: boolean;
    launched: boolean;
  } | null>(null);
  const pendingUploadsByEntityRef = useRef<Record<string, PendingUpload[]>>(pendingUploadsByEntity);
  pendingUploadsByEntityRef.current = pendingUploadsByEntity;
  const machinePresenceRef = useRef<MachinePresenceState>(machinePresence);
  machinePresenceRef.current = machinePresence;
  const entityMessageSourceMachineRef = useRef<Record<string, string>>({});
  const outboxRef = useRef<OutboxController | null>(null);
  const enqueueOfflineShareRef = useRef<
    ((params: {
      batchId: string;
      targetEntityId: string;
      text: string;
      files: IncomingShareFileItem[];
      isForward: boolean;
      backgroundUpload?: boolean;
      individualPayloads?: IncomingSharePayload[];
      onUnitSettled?: (unitBatchId: string) => void;
      onProgress?: (label: string) => void;
      signal?: AbortSignal;
    }) => Promise<void>) | null
  >(null);
  const fetchShareItemAsBrowserFileRef = useRef<
    ((
      item: IncomingShareFileItem,
      signal?: AbortSignal,
      options?: {
        maxBytes?: number;
        limitErrorMessage?: string;
      }
    ) => Promise<File>) | null
  >(null);
  const handleUploadFileRef = useRef<
    ((
      file: Blob | File,
      explicitName?: string,
      options?: {
        scope?: "uploads" | "transfer";
        targetEntityId?: string;
        targetMachine?: string;
        signal?: AbortSignal;
        onProgress?: (progress: UploadProgressSnapshot) => void;
        clientUploadId?: string;
      }
    ) => Promise<{
      file_id: string;
      name?: string;
      mime_type?: string;
      bytes?: number;
      handled_by_machine?: string;
    }>) | null
  >(null);
  const socialClientRef = useRef<ReturnType<typeof useSocialController>["socialClient"] | null>(null);
  const socialPendingQueueRef = useRef<SocialPendingQueue | null>(null);

  const clearUploadProgressClearTimer = useCallback((itemId: string) => {
    const existing = uploadProgressClearTimersRef.current.get(itemId);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      uploadProgressClearTimersRef.current.delete(itemId);
    }
  }, []);

  const clearAllUploadProgressState = useCallback(() => {
    for (const timer of uploadProgressClearTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    uploadProgressClearTimersRef.current.clear();
    clearAllEphemeralOutboxBlobs();
    socialPendingQueueRef.current?.clearAll();
    setUploadProgressByItemId({});
    setUploadProgressByEntity({});
  }, []);

  const applyUploadProgressSnapshot = useCallback(
    (
      snap: UploadProgressSnapshot | null,
      fallback?: { outboxItemId?: string; entityId?: string }
    ) => {
      if (!appMountedRef.current) return;
      if (!snap) {
        const targetItemId = fallback?.outboxItemId?.trim();
        const targetEntityId = fallback?.entityId?.trim();
        if (targetItemId) {
          clearUploadProgressClearTimer(targetItemId);
          setUploadProgressByItemId((prev) => {
            if (!(targetItemId in prev)) return prev;
            const copy = { ...prev };
            delete copy[targetItemId];
            return copy;
          });
        }
        setUploadProgressByEntity((prev) => {
          let changed = false;
          const copy = { ...prev };
          if (targetEntityId && copy[targetEntityId]) {
            if (!targetItemId || copy[targetEntityId].outboxItemId === targetItemId) {
              delete copy[targetEntityId];
              changed = true;
            }
          } else if (targetItemId) {
            for (const [eid, entry] of Object.entries(copy)) {
              if (entry.outboxItemId === targetItemId) {
                delete copy[eid];
                changed = true;
              }
            }
          }
          return changed ? copy : prev;
        });
        return;
      }

      const itemId = snap.outboxItemId?.trim() || fallback?.outboxItemId?.trim() || undefined;
      const entityId =
        snap.entityId?.trim() ||
        fallback?.entityId?.trim() ||
        (itemId
          ? outboxRef.current?.items.find((it) => it.id === itemId)?.targetEntityId
          : undefined);
      const enriched: UploadProgressSnapshot = {
        ...snap,
        ...(itemId ? { outboxItemId: itemId } : {}),
        ...(entityId ? { entityId } : {}),
      };

      if (enriched.phase === "done" || enriched.phase === "error") {
        if (itemId) {
          clearUploadProgressClearTimer(itemId);
          setUploadProgressByItemId((prev) => ({ ...prev, [itemId]: enriched }));
          const cid = enriched.clientUploadId;
          const timer = window.setTimeout(() => {
            uploadProgressClearTimersRef.current.delete(itemId);
            if (!appMountedRef.current) return;
            setUploadProgressByItemId((prev) => {
              if (prev[itemId]?.clientUploadId !== cid) return prev;
              const copy = { ...prev };
              delete copy[itemId];
              return copy;
            });
          }, 1200);
          uploadProgressClearTimersRef.current.set(itemId, timer);
        }
        if (entityId) {
          setUploadProgressByEntity((prev) => {
            const cur = prev[entityId];
            if (!cur) return prev;
            if (
              cur.clientUploadId !== enriched.clientUploadId &&
              (!itemId || cur.outboxItemId !== itemId)
            ) {
              return prev;
            }
            const copy = { ...prev };
            delete copy[entityId];
            return copy;
          });
        }
        return;
      }

      if (itemId) {
        clearUploadProgressClearTimer(itemId);
        setUploadProgressByItemId((prev) => ({
          ...prev,
          [itemId]: mergeMonotonicUploadProgress(prev[itemId], enriched),
        }));
      }
      if (entityId) {
        setUploadProgressByEntity((prev) => ({
          ...prev,
          [entityId]: mergeMonotonicUploadProgress(prev[entityId], enriched),
        }));
      }
    },
    [clearUploadProgressClearTimer]
  );

  useEffect(() => {
    const timersMap = uploadProgressClearTimersRef.current;
    return () => {
      for (const timer of timersMap.values()) {
        window.clearTimeout(timer);
      }
      timersMap.clear();
    };
  }, []);
  const burstQueuesRef = useRef<Map<string, { items: QueuedBurstItem[]; timer: number | null; deadlineMs: number }>>(
    new Map()
  );

  selectedEntityRef.current = selectedEntityId;
  activeTabRef.current = activeTab;
  mobileInChatRef.current = mobileInChat;
  inAssistantViewRef.current = inAssistantView;
  inArchivedViewRef.current = inArchivedView;
  scopedSearchEntityIdRef.current = scopedSearchEntityId;
  selectedRemoteDeviceIdRef.current = selectedRemoteDeviceId;
  activeTerminalDeviceIdRef.current = activeTerminalDeviceId;
  isNarrowViewportRef.current = isNarrowViewport;
  gatewayStatusRef.current = gatewayStatus;
  connectionRef.current = connection;
  personalizationRef.current = personalization;
  presenceRef.current = presenceByEntity;
  entitiesRef.current = entities;
  messagesByEntityRef.current = messagesByEntity;
  lastProfileSyncedAtRef.current = lastProfileSyncedAtMs;
  updateCheckResultRef.current = updateCheckResult;
  updateProgressRef.current = updateProgress;
  connectedRef.current = connected;
  connectionDetailRef.current = connectionDetail;

  // Install global frontend error hooks once and confirm Android Web OTA boot health
  useEffect(() => {
    appMountedRef.current = true;
    installGlobalFrontendErrorHooks();
    markAndroidWebOtaHealthy();
    appendDiagLog("INFO", "BOOT", `platform=${detectPlatform()} version=${APP_FALLBACK_VERSION}`);
    return () => {
      appMountedRef.current = false;
      if (dirRetryTimerRef.current !== null) {
        window.clearTimeout(dirRetryTimerRef.current);
        dirRetryTimerRef.current = null;
      }
      if (disconnectGraceTimerRef.current !== null) {
        window.clearTimeout(disconnectGraceTimerRef.current);
        disconnectGraceTimerRef.current = null;
      }
      dirRefreshAbortRef.current?.abort();
      dirRefreshAbortRef.current = null;
      refreshInFlightRef.current = null;
    };
  }, []);

  // Track narrow vs wide viewport so mobile chat visibility stays accurate across orientation/window resizes
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const sync = () => {
      setIsNarrowViewport(mq.matches || window.innerWidth < 768);
      isDrawerOverlayViewportRef.current = window.innerWidth < 1024;
    };
    sync();
    mq.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  const handleUpdateDraft = useCallback(
    (entityId: string, updater: string | ((prev: string) => string)) => {
      setDraftByEntity((prev) => {
        const { nextMap, truncated } = updateDraftMapEntryWithInfo(prev, entityId, updater);
        if (nextMap !== prev) {
          savePersistedDrafts(nextMap);
        }
        if (truncated) {
          queueMicrotask(() => {
            const now = Date.now();
            if (now - lastDraftTruncateToastAtRef.current > 4000) {
              lastDraftTruncateToastAtRef.current = now;
              showSocialToastRef.current(
                `输入内容较长，已保留前 ${MAX_DRAFT_CHARS.toLocaleString()} 字；更长文本建议作为文件发送`
              );
            }
          });
        }
        return nextMap;
      });
    },
    []
  );

  const handleSetReplyTarget = useCallback(
    (
      targetEntityId: string,
      updater: CleanMessageView | null | ((prev: CleanMessageView | null) => CleanMessageView | null)
    ) => {
      if (!targetEntityId) return;
      setReplyTargetByEntity((prev) => {
        const cur = prev[targetEntityId] || null;
        const nextVal = typeof updater === "function" ? updater(cur) : updater;
        if (nextVal === cur) return prev;
        if (!nextVal) {
          if (!(targetEntityId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetEntityId];
          return copy;
        }
        return { ...prev, [targetEntityId]: nextVal };
      });
    },
    []
  );

  const handleUpdateQuoteExcerpts = useCallback(
    (targetEntityId: string, updater: (prev: QuoteExcerptItem[]) => QuoteExcerptItem[]) => {
      if (!targetEntityId) return;
      setQuoteExcerptsByEntity((prev) => {
        const cur = prev[targetEntityId] || [];
        const nextList = updater(cur);
        if (nextList === cur) return prev;
        if (nextList.length === 0) {
          if (!(targetEntityId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetEntityId];
          return copy;
        }
        return { ...prev, [targetEntityId]: nextList };
      });
    },
    []
  );

  const restoreBurstItemsToDraft = useCallback(
    (eid: string, items: QueuedBurstItem[]) => {
      if (!eid || items.length === 0) return;
      let restoredQuotes: QuoteExcerptItem[] = [];
      const plainBodies: string[] = [];
      for (const it of items) {
        const itemQuotes = extractQuoteExcerptsFromMeta(it.meta);
        for (const q of itemQuotes) {
          restoredQuotes = addQuoteExcerptItem(restoredQuotes, q, DEFAULT_QUOTE_EXCERPT_MAX_ITEMS);
        }
        const cleaned =
          itemQuotes.length > 0
            ? stripMatchingQuotePrefixFromBody(it.body, itemQuotes, {
                stripLeadingFullReplyLine: true,
              }).trim()
            : it.body.trim();
        if (cleaned) {
          plainBodies.push(cleaned);
        }
      }
      if (restoredQuotes.length > 0) {
        handleUpdateQuoteExcerpts(eid, (prev) => {
          let merged = [...prev];
          for (const q of restoredQuotes) {
            merged = addQuoteExcerptItem(merged, q, DEFAULT_QUOTE_EXCERPT_MAX_ITEMS);
          }
          return merged;
        });
      }
      const mergedText = plainBodies.join("\n");
      if (mergedText) {
        handleUpdateDraft(eid, (existing) =>
          existing.trim() ? `${mergedText}\n${existing}` : mergedText
        );
      }
      const explicitReplyItem = items.find((it) => Boolean(it.reply_target));
      const fallbackReplyItem =
        !explicitReplyItem && restoredQuotes.length === 0
          ? items.find((it) => Boolean(it.in_reply_to))
          : undefined;
      const resolvedReplyTarget =
        explicitReplyItem?.reply_target ||
        (fallbackReplyItem?.in_reply_to
          ? (messagesByEntityRef.current[eid] || []).find(
              (m) => m.msg_id === fallbackReplyItem.in_reply_to
            ) || null
          : null);
      if (resolvedReplyTarget) {
        handleSetReplyTarget(eid, (prev) => prev || resolvedReplyTarget);
      }
    },
    [handleSetReplyTarget, handleUpdateDraft, handleUpdateQuoteExcerpts]
  );

  const mergeNativeRemoteGesturePrefs = useCallback(
    (
      incoming: NativeRemoteGesturePrefs | null,
      options?: { forceApply?: boolean }
    ) => {
      if (!incoming) return;
      const nativeTs =
        typeof incoming.updated_at_ms === "number" && Number.isFinite(incoming.updated_at_ms)
          ? Math.round(incoming.updated_at_ms)
          : undefined;
      const localTs = remoteGestureUpdatedAtRef.current;

      // Native prefs still at factory initial state (updated_at_ms === 0): preserve newer local web prefs and sync them down.
      if (!options?.forceApply && nativeTs === 0) {
        if (localTs > 0) {
          writeNativeRemoteGesturePrefs({
            touch_mode: remotePrefsRef.current.touch_mode,
            single_finger_drag_mode: remotePrefsRef.current.single_finger_drag_mode,
            double_tap_drag_mode: remotePrefsRef.current.double_tap_drag_mode,
            auto_keyboard_on_input: remotePrefsRef.current.auto_keyboard_on_input,
            long_press_drag_enabled: remotePrefsRef.current.long_press_drag_enabled,
            idle_auto_disconnect_min: remotePrefsRef.current.idle_auto_disconnect_min,
            updated_at_ms: localTs,
          });
        }
        return;
      }

      if (!options?.forceApply && nativeTs !== undefined && nativeTs > 0 && localTs > nativeTs) {
        writeNativeRemoteGesturePrefs({
          touch_mode: remotePrefsRef.current.touch_mode,
          single_finger_drag_mode: remotePrefsRef.current.single_finger_drag_mode,
          double_tap_drag_mode: remotePrefsRef.current.double_tap_drag_mode,
          auto_keyboard_on_input: remotePrefsRef.current.auto_keyboard_on_input,
          long_press_drag_enabled: remotePrefsRef.current.long_press_drag_enabled,
          idle_auto_disconnect_min: remotePrefsRef.current.idle_auto_disconnect_min,
          updated_at_ms: localTs,
        });
        return;
      }

      const gesturePatch: Partial<RemoteSessionPrefs> = {};
      if (incoming.touch_mode !== undefined) gesturePatch.touch_mode = incoming.touch_mode;
      if (incoming.single_finger_drag_mode !== undefined) {
        gesturePatch.single_finger_drag_mode = incoming.single_finger_drag_mode;
      }
      if (incoming.double_tap_drag_mode !== undefined) {
        gesturePatch.double_tap_drag_mode = incoming.double_tap_drag_mode;
      }
      if (incoming.auto_keyboard_on_input !== undefined) {
        gesturePatch.auto_keyboard_on_input = incoming.auto_keyboard_on_input;
      }
      if (incoming.long_press_drag_enabled !== undefined) {
        gesturePatch.long_press_drag_enabled = incoming.long_press_drag_enabled;
      }
      if (incoming.idle_auto_disconnect_min !== undefined) {
        gesturePatch.idle_auto_disconnect_min = incoming.idle_auto_disconnect_min;
      }
      if (Object.keys(gesturePatch).length === 0) return;

      const effectiveTs = nativeTs !== undefined && nativeTs > 0 ? nativeTs : Date.now();
      remoteGestureUpdatedAtRef.current = Math.max(localTs, effectiveTs);
      saveLocalRemoteGestureUpdatedAt(remoteGestureUpdatedAtRef.current);

      setRemotePrefs((prev) => {
        const next = sanitizeRemotePrefs({ ...prev, ...gesturePatch });
        if (
          prev.touch_mode === next.touch_mode &&
          prev.single_finger_drag_mode === next.single_finger_drag_mode &&
          prev.double_tap_drag_mode === next.double_tap_drag_mode &&
          prev.auto_keyboard_on_input === next.auto_keyboard_on_input &&
          prev.long_press_drag_enabled === next.long_press_drag_enabled &&
          prev.idle_auto_disconnect_min === next.idle_auto_disconnect_min
        ) {
          return prev;
        }
        saveRemotePrefs(next);
        return next;
      });
    },
    []
  );

  const pullNativeRemoteGesturePrefs = useCallback(
    (options?: { forceApply?: boolean }) => {
      const nativePrefs = readNativeRemoteGesturePrefs();
      if (nativePrefs) {
        mergeNativeRemoteGesturePrefs(nativePrefs, options);
      }
    },
    [mergeNativeRemoteGesturePrefs]
  );

  const handleUpdateRemotePrefs = useCallback((patch: Partial<RemoteSessionPrefs>) => {
    const touchesNativeSyncedPref =
      patch.touch_mode !== undefined ||
      patch.single_finger_drag_mode !== undefined ||
      patch.double_tap_drag_mode !== undefined ||
      patch.auto_keyboard_on_input !== undefined ||
      patch.long_press_drag_enabled !== undefined ||
      patch.idle_auto_disconnect_min !== undefined;
    const nowMs = Date.now();
    setRemotePrefs((prev) => {
      const next = sanitizeRemotePrefs({ ...prev, ...patch });
      saveRemotePrefs(next);
      if (touchesNativeSyncedPref) {
        remoteGestureUpdatedAtRef.current = nowMs;
        saveLocalRemoteGestureUpdatedAt(nowMs);
        writeNativeRemoteGesturePrefs({
          touch_mode: next.touch_mode,
          single_finger_drag_mode: next.single_finger_drag_mode,
          double_tap_drag_mode: next.double_tap_drag_mode,
          auto_keyboard_on_input: next.auto_keyboard_on_input,
          long_press_drag_enabled: next.long_press_drag_enabled,
          idle_auto_disconnect_min: next.idle_auto_disconnect_min,
          updated_at_ms: nowMs,
        });
      }
      return next;
    });
  }, []);

  // Sync native Android remote gesture prefs on app boot
  useEffect(() => {
    pullNativeRemoteGesturePrefs();
  }, [pullNativeRemoteGesturePrefs]);

  const handleToggleDoneBannerCollapse = useCallback(
    (entityId: string, bannerKey: string, collapsed: boolean) => {
      setCollapsedDoneBanners((prev) =>
        saveCollapsedDoneBanner(prev, entityId, bannerKey, collapsed)
      );
    },
    []
  );

  const isActivelyViewingEntity = useCallback((eid: string | null): boolean => {
    const plat = detectPlatform();
    const isNarrow =
      typeof window !== "undefined" ? window.innerWidth < 768 : plat === "android";
    const isVisible =
      typeof document === "undefined" ? true : document.visibilityState === "visible";
    const isFocused =
      typeof document === "undefined" || typeof document.hasFocus !== "function"
        ? true
        : document.hasFocus();
    return isConversationActivelyViewed({
      entityId: eid,
      selectedEntityId: selectedEntityRef.current,
      activeTab: activeTabRef.current,
      mobileInChat: mobileInChatRef.current,
      isNarrowViewport: isNarrow,
      isDocumentVisible: isVisible,
      isWindowFocused: isFocused,
      requireFocus: plat === "tauri",
    });
  }, []);

  const triggerSilentUpdateCheckIfDue = useCallback((minIntervalMs = 120_000) => {
    const plat = detectPlatform();
    if (plat !== "tauri" && plat !== "android") return;
    const activePhase = updateProgressRef.current?.phase;
    if (
      activePhase === "downloading" ||
      activePhase === "verifying" ||
      activePhase === "installing" ||
      activePhase === "reloading"
    ) {
      return;
    }
    const now = Date.now();
    if (now - lastAutoUpdateCheckRef.current < minIntervalMs) return;
    lastAutoUpdateCheckRef.current = now;
    void (async () => {
      try {
        const runtime = await getAppRuntimeInfo();
        setAppRuntimeInfo(runtime);
        const res = await checkLatestRelease({
          platform: runtime.platform,
          currentVersion: runtime.version,
          currentVersionCode: runtime.versionCode,
          supportsWebOta: runtime.supportsWebOta,
          mirrorPrefix: personalizationRef.current.update_mirror_prefix,
          timeoutMs: 12000,
          nativeFetchText: fetchNativeHttpsText,
        });
        if (res.status === "available" || res.status === "up_to_date") {
          setUpdateCheckResult(res);
          if (res.status === "available" && res.sha256VerifiedAvailable) {
            let skippedVer = "";
            try {
              skippedVer = localStorage.getItem("catlink.skipped_update_version.v1") || "";
            } catch {
              // ignore
            }
            if (skippedVer !== res.latestVersion) {
              setUpdateModalOpen(true);
            }
          }
        }
      } catch {
        // silent
      }
    })();
  }, []);

  const effectiveThemeSchedule = useMemo(
    () => resolveEffectiveThemeSchedule(personalization, new Date(clockTick)),
    [
      personalization.theme_schedule,
      personalization.theme_auto_solar,
      personalization.solar_location,
      clockTick,
    ]
  );

  const resolvedTheme = useMemo(
    () =>
      resolveThemeBySchedule(
        personalization.theme_mode,
        effectiveThemeSchedule.schedule,
        new Date(clockTick),
        { useLocalClock: effectiveThemeSchedule.usingSolar }
      ),
    [personalization.theme_mode, effectiveThemeSchedule, clockTick]
  );

  // Sync theme tokens, spring motion toggle & independent transparency CSS variables
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", resolvedTheme);
    root.setAttribute("data-reduced-motion", personalization.reduced_motion ? "true" : "false");
    root.setAttribute("data-spring-animations", personalization.spring_animations ? "true" : "false");
    root.style.setProperty("--chrome-alpha", String(personalization.chrome_opacity));
    root.style.setProperty("--sidebar-alpha", String(personalization.sidebar_opacity));
    root.style.setProperty("--bubble-alpha", String(personalization.bubble_opacity));
    root.style.setProperty("--panel-alpha", String(personalization.panel_opacity));
    root.style.setProperty("--glass-blur", `${personalization.glass_blur_px}px`);
    root.style.setProperty("--wallpaper-dim", String(personalization.wallpaper_dim));
    root.style.setProperty("--font-scale", String(personalization.font_scale));
    syncSystemStatusBar(resolvedTheme);
    void syncDesktopRemoteToolbarTheme(resolvedTheme);
  }, [resolvedTheme, personalization]);

  // Track window visibility & focus on <html> so CSS pauses idle infinite animations in background/unfocused state
  useEffect(() => {
    const root = document.documentElement;
    const syncVisibilityAndFocus = () => {
      root.setAttribute("data-window-hidden", document.visibilityState === "hidden" ? "true" : "false");
      const focused = typeof document.hasFocus === "function" ? document.hasFocus() : true;
      root.setAttribute("data-window-blurred", focused ? "false" : "true");
    };
    const onBlur = () => root.setAttribute("data-window-blurred", "true");
    const onFocus = () => {
      root.setAttribute("data-window-hidden", document.visibilityState === "hidden" ? "true" : "false");
      root.setAttribute("data-window-blurred", "false");
      // Reconcile desktop remote state with Rust in case Moonlight exited while main window was unfocused or mid-launch
      if (detectPlatform() === "tauri" && desktopRemoteRunningRef.current) {
        void getDesktopRemoteRuntimeStatus().then((st) => {
          if (st && !st.running && desktopRemoteRunningRef.current) {
            desktopRemoteRunningRef.current = false;
            desktopRemoteActiveSessionRef.current = null;
            setDesktopRemoteRunning(false);
            setDesktopRemoteActiveSession(null);
          }
        });
      }
    };
    syncVisibilityAndFocus();
    document.addEventListener("visibilitychange", syncVisibilityAndFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibilityAndFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Yield heavy backdrop-filter compositing on the main window while desktop remote streaming is active
  useEffect(() => {
    document.documentElement.setAttribute(
      "data-remote-active",
      desktopRemoteRunning ? "true" : "false"
    );
  }, [desktopRemoteRunning]);

  // Sync Android native notification channel sound style whenever preset changes
  useEffect(() => {
    if (!booted) return;
    syncAndroidNotificationSound(personalization.sound_preset || "classic");
  }, [booted, personalization.sound_preset]);

  // 15s clock check & stale presence auto-idle guard
  // Android skips hidden ticks to save battery; desktop keeps a gentle 60s alignment even when minimized/tray-hidden
  // so crossing sunrise/sunset/midnight boundaries renders the fresh theme on the very first frame when reopened.
  useEffect(() => {
    const isDesktop = detectPlatform() !== "android";
    let hiddenTickCounter = 0;
    const timer = window.setInterval(() => {
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      if (hidden) {
        if (!isDesktop) return;
        hiddenTickCounter += 1;
        if (hiddenTickCounter % 4 !== 0) return;
        setClockTick(Date.now());
        return;
      }
      hiddenTickCounter = 0;
      const now = Date.now();
      setClockTick(now);
      setPresenceByEntity((prev) => {
        let changed = false;
        const next: Record<string, EntityPresenceState> = {};
        for (const [eid, st] of Object.entries(prev)) {
          const age = now - st.updated_at_ms;
          const activeTimeoutMs = st.custom_note
            ? CUSTOM_NOTE_GUARD_MS
            : st.phase === "typing"
              ? 10 * 60_000
              : 180_000;
          if (
            (st.phase === "queued" || st.phase === "thinking" || st.phase === "typing") &&
            age > activeTimeoutMs
          ) {
            changed = true;
            // Clear text on timeout so header shows clean machine/host/workspace metadata
            next[eid] = { phase: "idle", updated_at_ms: now };
          } else if (st.phase === "idle" && age > 180_000) {
            changed = true;
          } else if (st.phase === "done_no_reply" && age > DONE_BANNER_IDLE_GUARD_MS) {
            changed = true;
          } else {
            next[eid] = st;
          }
        }
        return changed ? next : prev;
      });
      // Auto-reclaim stale active run states so stop controls never lock forever after a bridge crash
      setRunStateByEntity((prev) => {
        let changed = false;
        const next: Record<string, ConversationRunStateEvent> = {};
        for (const [eid, rs] of Object.entries(prev)) {
          const age = now - rs.updated_at_ms;
          if (isRunStateActive(rs) && age > 120_000) {
            changed = true;
            next[eid] = { ...rs, phase: "idle", can_stop: false, updated_at_ms: now };
          } else if (!isRunStateActive(rs) && age > 180_000) {
            changed = true;
          } else {
            next[eid] = rs;
          }
        }
        return changed ? next : prev;
      });
    }, 15_000);
    return () => window.clearInterval(timer);
  }, []);

  // Load persisted config + Tauri automatic local gateway bootstrap (guaranteed booted)
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const stored = await loadStoredState();
        let conn = stored.connection;
        if (conn.endpoints.length === 0 || !conn.auth_token) {
          const boot = await readLocalGatewayBootstrap();
          if (boot.found && boot.gateway_url && boot.auth_token) {
            conn = {
              ...conn,
              endpoints: [{ url: boot.gateway_url, label: boot.source_label || "本机网关" }],
              auth_token: boot.auth_token,
            };
          }
        }
        if (!alive) return;
        const isNarrowInit = typeof window !== "undefined" && window.innerWidth < 1024;
        const rawResolvedTitles = stored.personalization.resolved_titles || {};
        const sanitizedResolvedTitles = sanitizeResolvedTitles(rawResolvedTitles);
        const nextPersonalization: UiPersonalization = {
          ...stored.personalization,
          resolved_titles: sanitizedResolvedTitles,
          show_right_drawer: isNarrowInit ? false : stored.personalization.show_right_drawer,
        };
        setConnection(conn);
        setPersonalization(nextPersonalization);
        if (Object.keys(sanitizedResolvedTitles).length !== Object.keys(rawResolvedTitles).length) {
          void saveStoredState({ connection: conn, personalization: nextPersonalization });
        }
      } catch {
        // fallback cleanly to defaults rather than hanging on boot
      } finally {
        if (alive) setBooted(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const syncIncrementalAvatars = useCallback(
    async (options?: {
      signal?: AbortSignal;
      notifyError?: boolean;
    }): Promise<{ probedSupport: "supported" | "unsupported" | "unknown"; ok: boolean; errorMessage?: string }> => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        return {
          probedSupport: profileAvatarsV1SupportedRef.current ? "supported" : "unknown",
          ok: false,
          errorMessage: "网关尚未连接",
        };
      }
      if (avatarSyncInFlightRef.current) {
        return avatarSyncInFlightRef.current;
      }
      const task = (async (): Promise<{
        probedSupport: "supported" | "unsupported" | "unknown";
        ok: boolean;
        errorMessage?: string;
      }> => {
        try {
          const manifestRes = await client.fetchProfileAvatarManifest({
            includeDeleted: true,
            signal: options?.signal,
          });
          if (manifestRes.supported === false) {
            profileAvatarsV1SupportedRef.current = false;
            return { probedSupport: "unsupported", ok: false };
          }
          if (manifestRes.transientError || manifestRes.supported !== true) {
            return {
              probedSupport: profileAvatarsV1SupportedRef.current ? "supported" : "unknown",
              ok: false,
              errorMessage: "拉取头像清单超时，稍后自动重试",
            };
          }
          profileAvatarsV1SupportedRef.current = true;
          const batchLimit = Math.max(1, Math.min(AVATAR_SYNC_BATCH_SIZE, manifestRes.max_batch_items || 24));
          const curPrefs = personalizationRef.current;
          const localAvatars = curPrefs.entity_avatars || {};
          const metaSnapshot: LocalAvatarSyncMetaMap = { ...avatarSyncMetaRef.current };
          const plan = planAvatarManifestReconcile({
            localAvatars,
            localMeta: metaSnapshot,
            remoteManifest: manifestRes.manifest,
            fallbackLocalTimestampMs: curPrefs.profile_updated_at_ms || Date.now(),
          });

          const metaPatches: LocalAvatarSyncMetaMap = {};
          let anyError: string | undefined;

          // 1. Push locally added / updated / legacy 65th+ avatars in bounded batches
          for (const batch of chunkArray(plan.toPushUpserts, batchLimit)) {
            if (options?.signal?.aborted) break;
            const pushRes = await client.upsertProfileAvatars(batch);
            if (!pushRes.supported) {
              profileAvatarsV1SupportedRef.current = false;
              return { probedSupport: "unsupported", ok: false };
            }
            if (pushRes.ok) {
              const savedById = new Map(pushRes.saved.map((s) => [s.entity_id, s]));
              const skippedIds = new Set(pushRes.skipped.map((s) => s.entity_id));
              for (const item of batch) {
                if (skippedIds.has(item.entity_id)) {
                  // Server rejected as stale_timestamp or invalid; do not falsely mark clean
                  continue;
                }
                const saved = savedById.get(item.entity_id);
                metaPatches[item.entity_id] = {
                  updated_at_ms: saved?.updated_at_ms || item.updated_at_ms,
                  local_digest: computeLocalAvatarFingerprint(item.data_url),
                  ...(saved?.sha256 ? { remote_sha256: saved.sha256 } : {}),
                };
              }
            } else {
              anyError = pushRes.rejected413
                ? "部分头像超过 32 KB 或达到 1024 上限，请重新裁剪后再试"
                : pushRes.errorMessage || "部分对话头像上传暂未完成，稍后自动重试";
            }
          }

          // 2. Push locally deleted avatar tombstones
          if (plan.toPushDeletes.length > 0 && !options?.signal?.aborted) {
            for (const batch of chunkArray(plan.toPushDeletes, batchLimit)) {
              const delRes = await client.deleteProfileAvatars(batch.map((d) => d.entity_id));
              if (delRes.ok) {
                for (const d of batch) {
                  metaPatches[d.entity_id] = {
                    updated_at_ms: d.updated_at_ms,
                    deleted: true,
                  };
                }
              } else {
                anyError = anyError || delRes.errorMessage || "头像删除同步暂未完成";
              }
            }
          }

          // 3. Pull missing / updated remote avatars and apply remote deletes cleanly
          const pulledAvatars: Record<string, string> = {};
          const pulledDeletes = new Set<string>(plan.toApplyLocalDeletes.map((d) => d.entity_id));
          for (const d of plan.toApplyLocalDeletes) {
            metaPatches[d.entity_id] = { updated_at_ms: d.updated_at_ms, deleted: true };
          }
          for (const keyBatch of chunkArray(plan.toPullKeys, batchLimit)) {
            if (options?.signal?.aborted) break;
            const fetchRes = await client.fetchProfileAvatarsByKeys(keyBatch, { signal: options?.signal });
            if (!fetchRes.supported || fetchRes.transientError) {
              anyError = anyError || "拉取远端头像超时，稍后自动重试";
              continue;
            }
            for (const [eid, item] of Object.entries(fetchRes.items)) {
              if (item.deleted) {
                pulledDeletes.add(eid);
                metaPatches[eid] = { updated_at_ms: item.updated_at_ms, deleted: true };
              } else if (item.data_url) {
                const safeUrl = sanitizeRasterImageDataUrl(item.data_url);
                if (safeUrl) {
                  pulledAvatars[eid] = safeUrl;
                  metaPatches[eid] = {
                    updated_at_ms: item.updated_at_ms,
                    local_digest: computeLocalAvatarFingerprint(safeUrl),
                    ...(item.sha256 ? { remote_sha256: item.sha256 } : {}),
                  };
                }
              }
            }
          }

          // Key-level merge against the LATEST avatarSyncMetaRef so concurrent edits/deletes made
          // while network batches were in flight are never clobbered or resurrected.
          const latestMeta: LocalAvatarSyncMetaMap = { ...avatarSyncMetaRef.current };
          const protectedDirtyKeys = new Set<string>();
          for (const [eid, patchEntry] of Object.entries(metaPatches)) {
            const curEntry = latestMeta[eid];
            if (
              curEntry &&
              curEntry.dirty === true &&
              (curEntry.updated_at_ms > patchEntry.updated_at_ms ||
                (curEntry.local_digest && patchEntry.local_digest && curEntry.local_digest !== patchEntry.local_digest))
            ) {
              protectedDirtyKeys.add(eid);
              continue;
            }
            latestMeta[eid] = patchEntry;
          }
          avatarSyncMetaRef.current = latestMeta;
          saveLocalAvatarSyncMeta(latestMeta);

          const filteredPulledAvatars: Record<string, string> = {};
          for (const [eid, url] of Object.entries(pulledAvatars)) {
            if (!protectedDirtyKeys.has(eid) && !avatarSyncMetaRef.current[eid]?.dirty) {
              filteredPulledAvatars[eid] = url;
            }
          }
          const filteredPulledDeletes = new Set<string>();
          for (const eid of pulledDeletes) {
            if (!protectedDirtyKeys.has(eid) && !avatarSyncMetaRef.current[eid]?.dirty) {
              filteredPulledDeletes.add(eid);
            }
          }

          if (
            appMountedRef.current &&
            (Object.keys(filteredPulledAvatars).length > 0 || filteredPulledDeletes.size > 0)
          ) {
            const prev = personalizationRef.current;
            const nextAvatars = { ...(prev.entity_avatars || {}) };
            let changed = false;
            for (const [eid, url] of Object.entries(filteredPulledAvatars)) {
              if (nextAvatars[eid] !== url) {
                nextAvatars[eid] = url;
                changed = true;
              }
            }
            for (const eid of filteredPulledDeletes) {
              if (eid in nextAvatars) {
                delete nextAvatars[eid];
                changed = true;
              }
            }
            if (changed) {
              const nextState: UiPersonalization = { ...prev, entity_avatars: nextAvatars };
              personalizationRef.current = nextState;
              setPersonalization(nextState);
              void saveStoredState({ connection: connectionRef.current, personalization: nextState });
            }
          }

          if (anyError && options?.notifyError) {
            showSocialToastRef.current(anyError);
          }
          return { probedSupport: "supported", ok: !anyError, errorMessage: anyError };
        } catch (err) {
          if (isAbortError(err) || options?.signal?.aborted) {
            return {
              probedSupport: profileAvatarsV1SupportedRef.current ? "supported" : "unknown",
              ok: false,
            };
          }
          const msg = err instanceof Error ? err.message : "头像增量同步失败";
          if (options?.notifyError) showSocialToastRef.current(msg);
          return {
            probedSupport: profileAvatarsV1SupportedRef.current ? "supported" : "unknown",
            ok: false,
            errorMessage: msg,
          };
        } finally {
          avatarSyncInFlightRef.current = null;
        }
      })();
      avatarSyncInFlightRef.current = task;
      return task;
    },
    []
  );

  const pushProfileSyncNow = useCallback(
    async (
      prefs: UiPersonalization,
      options?: { notifyOnFailure?: boolean; allowedEmptyCategories?: string[] }
    ): Promise<{ ok: boolean; message?: string }> => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        return { ok: false, message: "尚未连接在线电脑网关，已保存在本机" };
      }
      const gen = ++profilePushGenRef.current;
      setProfileSyncStatus("syncing");
      setProfileSyncError(null);

      // Step 1: Probe/sync incremental independent avatars first (Bridge v3.1.5+)
      const avatarSyncRes = await syncIncrementalAvatars({ notifyError: false });
      if (gen !== profilePushGenRef.current) {
        return { ok: false };
      }
      if (avatarSyncRes.probedSupport === "unknown") {
        // Never blindly send a slim { entity_avatars: {} } payload before confirming whether
        // the connected gateway supports profile_avatars_v1. Keep dirty and retry once reachable.
        profileSyncDirtyRef.current = true;
        saveProfileSyncDirtyFlag(true);
        const msg = avatarSyncRes.errorMessage || "网关连通波动，资料已保存在本机，恢复后将自动同步";
        setProfileSyncError(msg);
        setProfileSyncStatus("error");
        if (options?.notifyOnFailure) {
          showSocialToastRef.current(msg);
        }
        return { ok: false, message: msg };
      }
      const avatarsSeparate = avatarSyncRes.probedSupport === "supported";

      const mergedAllowedEmpty = Array.from(
        new Set([
          ...(options?.allowedEmptyCategories || []),
          ...Array.from(pendingAllowedEmptyCategoriesRef.current),
        ])
      );
      const latestPrefs = personalizationRef.current || prefs;
      const res = await client.pushOwnerProfileSync(buildOwnerProfileSyncPayload(latestPrefs), {
        avatarsManagedSeparately: avatarsSeparate,
        allowedEmptyCategories: mergedAllowedEmpty.length > 0 ? mergedAllowedEmpty : undefined,
      });

      if (gen !== profilePushGenRef.current) {
        return { ok: res.synced };
      }

      if (!res.supported) {
        setProfileSyncStatus("local_only");
        setProfileSyncError(null);
        return { ok: false, message: "当前网关暂不支持跨端资料同步，已保存在本机" };
      }
      if (res.synced && (!avatarsSeparate || avatarSyncRes.ok)) {
        profileSyncDirtyRef.current = false;
        saveProfileSyncDirtyFlag(false);
        pendingAllowedEmptyCategoriesRef.current.clear();
        setProfileSyncStatus("synced");
        setProfileSyncError(null);
        setLastProfileSyncedAtMs(Date.now());
        return { ok: true, message: "已完成备注名、头像与跨端偏好同步" };
      }

      profileSyncDirtyRef.current = true;
      saveProfileSyncDirtyFlag(true);
      let friendlyMsg = "跨端同步暂未完成，已保存在本机，连网后将自动补推";
      if (res.rejected409) {
        appendDiagLog("WARN", "PROFILE_SYNC", "Server rejected destructive profile overwrite (409); keeping cloud profile safe");
        friendlyMsg = "云端安全保护拦截了清空式覆盖（409），已保留云端数据并稍后重试";
      } else if (res.rejected413) {
        appendDiagLog(
          "WARN",
          "PROFILE_SYNC",
          `Server rejected oversized profile sync (413): ${res.errorMessage || "PROFILE_TOO_LARGE"}`
        );
        friendlyMsg = avatarsSeparate
          ? "资料包体积超过网关 1 MiB 限制（请检查自定义表情数量或体积）"
          : "对话头像或表情已达旧版网关上限（413），请升级电脑端网关至 v3.1.5 后自动补推";
      } else if (avatarsSeparate && !avatarSyncRes.ok && avatarSyncRes.errorMessage) {
        friendlyMsg = avatarSyncRes.errorMessage;
      } else if (res.errorMessage) {
        friendlyMsg = `跨端同步暂未完成：${res.errorMessage}`;
      }
      setProfileSyncError(friendlyMsg);
      setProfileSyncStatus("error");
      if (options?.notifyOnFailure || res.rejected413 || res.rejected409) {
        showSocialToastRef.current(friendlyMsg);
      }
      return { ok: false, message: friendlyMsg };
    },
    [syncIncrementalAvatars]
  );

  const pushAvatarDeltaNow = useCallback(
    async (
      upserts: Array<{ entity_id: string; data_url: string; updated_at_ms: number }>,
      deletes: Array<{ entity_id: string; updated_at_ms: number }>
    ) => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      let anyFailure: string | null = null;
      if (upserts.length > 0) {
        const res = await client.upsertProfileAvatars(upserts);
        if (!res.supported) {
          profileAvatarsV1SupportedRef.current = false;
          // Fall back to full profile sync on legacy gateways
          void pushProfileSyncNow(personalizationRef.current, { notifyOnFailure: true });
          return;
        }
        if (res.ok) {
          const nextMeta: LocalAvatarSyncMetaMap = { ...avatarSyncMetaRef.current };
          const savedById = new Map(res.saved.map((s) => [s.entity_id, s]));
          const skippedIds = new Set(res.skipped.map((s) => s.entity_id));
          for (const item of upserts) {
            if (skippedIds.has(item.entity_id)) continue;
            const saved = savedById.get(item.entity_id);
            nextMeta[item.entity_id] = {
              updated_at_ms: saved?.updated_at_ms || item.updated_at_ms,
              local_digest: computeLocalAvatarFingerprint(item.data_url),
              ...(saved?.sha256 ? { remote_sha256: saved.sha256 } : {}),
            };
          }
          avatarSyncMetaRef.current = nextMeta;
          saveLocalAvatarSyncMeta(nextMeta);
          const hasOtherDirtyAvatars = Object.values(nextMeta).some((m) => m.dirty === true);
          if (!profileSyncDirtyRef.current && !hasOtherDirtyAvatars) {
            setProfileSyncStatus("synced");
            setProfileSyncError(null);
            setLastProfileSyncedAtMs(Date.now());
          }
        } else {
          anyFailure = res.rejected413
            ? "头像体积超过 32 KB 限制或已达 1024 上限，请重新裁剪后再试"
            : res.errorMessage || "头像已保存本机，跨端同步暂未完成，稍后自动补推";
        }
      }
      if (deletes.length > 0) {
        const res = await client.deleteProfileAvatars(deletes.map((d) => d.entity_id));
        if (!res.supported) {
          profileAvatarsV1SupportedRef.current = false;
          void pushProfileSyncNow(personalizationRef.current, { notifyOnFailure: true });
          return;
        }
        if (res.ok) {
          const nextMeta: LocalAvatarSyncMetaMap = { ...avatarSyncMetaRef.current };
          for (const d of deletes) {
            nextMeta[d.entity_id] = { updated_at_ms: d.updated_at_ms, deleted: true };
          }
          avatarSyncMetaRef.current = nextMeta;
          saveLocalAvatarSyncMeta(nextMeta);
          const hasOtherDirtyAvatars = Object.values(nextMeta).some((m) => m.dirty === true);
          if (!profileSyncDirtyRef.current && !hasOtherDirtyAvatars) {
            setProfileSyncStatus("synced");
            setProfileSyncError(null);
            setLastProfileSyncedAtMs(Date.now());
          }
        } else {
          anyFailure = anyFailure || res.errorMessage || "头像删除已保存本机，跨端同步稍后自动补推";
        }
      }
      if (anyFailure) {
        setProfileSyncError(anyFailure);
        setProfileSyncStatus("error");
        showSocialToastRef.current(anyFailure);
      }
    },
    [pushProfileSyncNow]
  );

  const updatePersonalization = useCallback(
    (patch: Partial<UiPersonalization>, opts?: { skipCloudSync?: boolean }) => {
      const nowMs = Date.now();
      const nonAvatarCloudDirty = !opts?.skipCloudSync && hasCloudSyncedNonAvatarChanges(patch);
      const avatarChanged = !opts?.skipCloudSync && patch.entity_avatars !== undefined;
      const prev = personalizationRef.current;

      // Compute next state and side effects synchronously outside setState updater
      // so React 19 automatic batching & <StrictMode> never duplicate network PUTs or read stale refs.
      const avatarUpserts: Array<{ entity_id: string; data_url: string; updated_at_ms: number }> = [];
      const avatarDeletes: Array<{ entity_id: string; updated_at_ms: number }> = [];
      if (avatarChanged && patch.entity_avatars) {
        const prevAv = prev.entity_avatars || {};
        const nextAv = patch.entity_avatars;
        const nextMeta: LocalAvatarSyncMetaMap = { ...avatarSyncMetaRef.current };
        for (const [eid, url] of Object.entries(nextAv)) {
          if (typeof url === "string" && url.startsWith("data:image/") && prevAv[eid] !== url) {
            avatarUpserts.push({ entity_id: eid, data_url: url, updated_at_ms: nowMs });
            nextMeta[eid] = {
              updated_at_ms: nowMs,
              local_digest: computeLocalAvatarFingerprint(url),
              dirty: true,
            };
          }
        }
        for (const eid of Object.keys(prevAv)) {
          if (!(eid in nextAv)) {
            avatarDeletes.push({ entity_id: eid, updated_at_ms: nowMs });
            nextMeta[eid] = {
              updated_at_ms: nowMs,
              dirty: true,
              deleted: true,
            };
          }
        }
        if (avatarUpserts.length > 0 || avatarDeletes.length > 0) {
          avatarSyncMetaRef.current = nextMeta;
          saveLocalAvatarSyncMeta(nextMeta);
        }
      }

      const shouldBumpProfileTs =
        patch.profile_updated_at_ms === undefined &&
        !opts?.skipCloudSync &&
        (nonAvatarCloudDirty || (avatarChanged && !profileAvatarsV1SupportedRef.current));

      const nextUpdatedAt =
        patch.profile_updated_at_ms !== undefined
          ? patch.profile_updated_at_ms
          : shouldBumpProfileTs
            ? nowMs
            : prev.profile_updated_at_ms;
      const next: UiPersonalization = {
        ...prev,
        ...patch,
        profile_updated_at_ms: nextUpdatedAt,
      };
      personalizationRef.current = next;
      setPersonalization(next);

      if (saveUiTimerRef.current !== null) {
        window.clearTimeout(saveUiTimerRef.current);
      }
      saveUiTimerRef.current = window.setTimeout(() => {
        saveUiTimerRef.current = null;
        void saveStoredState({ connection: connectionRef.current, personalization: personalizationRef.current });
      }, 220);

      if (opts?.skipCloudSync) {
        if (patch.profile_updated_at_ms !== undefined && profileSyncTimerRef.current !== null) {
          window.clearTimeout(profileSyncTimerRef.current);
          profileSyncTimerRef.current = null;
        }
      } else if (nonAvatarCloudDirty) {
        profileSyncDirtyRef.current = true;
        saveProfileSyncDirtyFlag(true);
        if (profileSyncTimerRef.current !== null) {
          window.clearTimeout(profileSyncTimerRef.current);
        }
        profileSyncTimerRef.current = window.setTimeout(() => {
          profileSyncTimerRef.current = null;
          void pushProfileSyncNow(personalizationRef.current);
        }, 900);
      } else if (avatarChanged && (avatarUpserts.length > 0 || avatarDeletes.length > 0)) {
        if (profileAvatarsV1SupportedRef.current) {
          // Fast incremental single-avatar push (~10 KiB) without touching the full profile JSON
          const up = [...avatarUpserts];
          const del = [...avatarDeletes];
          window.setTimeout(() => {
            void pushAvatarDeltaNow(up, del);
          }, 120);
        } else {
          profileSyncDirtyRef.current = true;
          saveProfileSyncDirtyFlag(true);
          if (profileSyncTimerRef.current !== null) {
            window.clearTimeout(profileSyncTimerRef.current);
          }
          profileSyncTimerRef.current = window.setTimeout(() => {
            profileSyncTimerRef.current = null;
            void pushProfileSyncNow(personalizationRef.current, { notifyOnFailure: true });
          }, 900);
        }
      }
    },
    [pushAvatarDeltaNow, pushProfileSyncNow]
  );

  // Flush pending debounced local config & profile sync right before page hide/unload so rapid exits never drop edits
  useEffect(() => {
    const flushPending = () => {
      if (saveUiTimerRef.current !== null) {
        window.clearTimeout(saveUiTimerRef.current);
        saveUiTimerRef.current = null;
        void saveStoredState({
          connection: connectionRef.current,
          personalization: personalizationRef.current,
        });
      }
      if (profileSyncTimerRef.current !== null) {
        window.clearTimeout(profileSyncTimerRef.current);
        profileSyncTimerRef.current = null;
        void pushProfileSyncNow(personalizationRef.current);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        flushPending();
      }
    };
    window.addEventListener("pagehide", flushPending);
    window.addEventListener("beforeunload", flushPending);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flushPending);
      window.removeEventListener("beforeunload", flushPending);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [pushProfileSyncNow]);

  const refreshSolarLocation = useCallback(
    async (options?: { force?: boolean }): Promise<{ ok: boolean; label?: string; error?: string }> => {
      const force = Boolean(options?.force);
      const cur = personalizationRef.current;
      if (!force && (cur.theme_mode !== "auto" || cur.theme_auto_solar === false)) {
        return { ok: false };
      }

      const nowMs = Date.now();
      const cachedLoc = sanitizeSolarLocationSnapshot(cur.solar_location);
      if (
        !force &&
        cachedLoc &&
        cachedLoc.updated_at_ms > 0 &&
        nowMs - cachedLoc.updated_at_ms < SOLAR_GEO_CACHE_TTL_MS
      ) {
        return { ok: true, label: cachedLoc.label };
      }

      if (
        !force &&
        lastSolarGeoAttemptRef.current > 0 &&
        nowMs - lastSolarGeoAttemptRef.current < SOLAR_GEO_RETRY_BACKOFF_MS
      ) {
        return { ok: false };
      }

      lastSolarGeoAttemptRef.current = nowMs;
      try {
        const raw = await fetchIpGeoLocation();
        const normalized = normalizeSolarLocation(raw, Date.now());
        if (!normalized) {
          return {
            ok: false,
            error: raw.error || "暂未能获取大致位置，当前继续沿用已有或预设时刻",
          };
        }
        if (appMountedRef.current) {
          updatePersonalization(
            { solar_location: normalized },
            { skipCloudSync: true }
          );
        }
        return { ok: true, label: normalized.label };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : "获取大致位置失败，请稍后重试",
        };
      }
    },
    [updatePersonalization]
  );

  // Silently fetch/refresh coarse location for real sunrise/sunset theme switching (6h cache, 15m failure backoff)
  useEffect(() => {
    if (!booted) return;
    if (personalization.theme_mode !== "auto" || personalization.theme_auto_solar === false) {
      return;
    }
    void refreshSolarLocation();
  }, [
    booted,
    personalization.theme_mode,
    personalization.theme_auto_solar,
    refreshSolarLocation,
  ]);

  useEffect(() => {
    return () => {
      if (saveUiTimerRef.current !== null) window.clearTimeout(saveUiTimerRef.current);
      if (profileSyncTimerRef.current !== null) window.clearTimeout(profileSyncTimerRef.current);
      for (const q of burstQueuesRef.current.values()) {
        if (q.timer !== null) window.clearTimeout(q.timer);
      }
    };
  }, []);

  const getThumbCacheScope = useCallback((): string | null => {
    const boot = gatewayBootstrapRef.current;
    const domId = boot?.array_summary?.domain_id?.trim() || "";
    const accUid = boot?.account?.uid?.trim() || socialSelfUidRef.current?.trim() || "";
    if (domId && accUid) {
      const scoped = normalizeThumbCacheScope(`dom:${domId}:${accUid}`);
      if (scoped) {
        try {
          localStorage.setItem("catlink.thumb_scope.v1", scoped);
        } catch {
          // ignore storage restrictions
        }
        return scoped;
      }
    }
    if (domId) {
      const scoped = normalizeThumbCacheScope(`dom:${domId}`);
      if (scoped) {
        try {
          localStorage.setItem("catlink.thumb_scope.v1", scoped);
        } catch {
          // ignore
        }
        return scoped;
      }
    }
    try {
      const persisted = normalizeThumbCacheScope(localStorage.getItem("catlink.thumb_scope.v1"));
      if (persisted) return persisted;
    } catch {
      // ignore
    }
    if (accUid) {
      return normalizeThumbCacheScope(`uid:${accUid}`);
    }
    const ownerPeer = connectionRef.current.owner_peer_id?.trim() || "";
    if (ownerPeer) {
      return normalizeThumbCacheScope(`peer:${ownerPeer}`);
    }
    return null;
  }, []);

  const refreshLocalOfflineCacheStats = useCallback(async () => {
    try {
      const [thumbStats, mediaStats] = await Promise.all([
        getThumbDiskCacheStats().catch(() => ({ count: 0, approxBytes: 0 })),
        getOfflineMediaCacheStats().catch(() => ({ count: 0, approxBytes: 0, origCount: 0, fileCount: 0 })),
      ]);
      const isAndroid = detectPlatform() === "android";
      const nativeStats = isAndroid
        ? getAndroidAttachmentCacheStats()
        : { bytes: 0, files: 0, budgetBytes: 0 };
      const budgetBytes =
        THUMB_DISK_CACHE_MAX_BYTES +
        OFFLINE_MEDIA_CACHE_MAX_BYTES +
        (isAndroid ? nativeStats.budgetBytes : 0);
      if (appMountedRef.current) {
        setLocalOfflineCacheStats({
          totalBytes: thumbStats.approxBytes + mediaStats.approxBytes + nativeStats.bytes,
          budgetBytes,
          itemCount: thumbStats.count + mediaStats.count + nativeStats.files,
          thumbBytes: thumbStats.approxBytes,
          mediaBytes: mediaStats.approxBytes,
          nativeAttachmentBytes: nativeStats.bytes,
        });
      }
    } catch {
      // ignore stats read error
    }
  }, []);

  const resetRemoteDevicesRuntimeState = useCallback(
    (opts?: { clearDevices?: boolean; clearGatewayAndTerminal?: boolean }) => {
      remoteDevicesReqSeqRef.current += 1;
      remoteDevicesAppliedSeqRef.current = remoteDevicesReqSeqRef.current;
      remoteDevicesInFlightForceSeqRef.current = 0;
      remoteDevicesAppliedForceSeqRef.current = 0;
      remoteDevicesPendingNonSilentRef.current = false;
      remoteDevicesLoadingEpochRef.current += 1;
      remoteDevicesLoadingCountRef.current = 0;
      for (const ctrl of remoteDevicesFetchControllersRef.current) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
      }
      remoteDevicesFetchControllersRef.current.clear();
      remoteDevicesHydrateEpochRef.current += 1;
      remoteDevicesHydrateAbortRef.current?.abort();
      remoteDevicesHydrateAbortRef.current = null;
      if (remoteDevicesHydrateRetryTimerRef.current !== null) {
        window.clearTimeout(remoteDevicesHydrateRetryTimerRef.current);
        remoteDevicesHydrateRetryTimerRef.current = null;
      }
      lastWallpaperHydrateRef.current = { sig: "", atMs: 0 };
      setRemoteDevicesLoading(false);
      setRemoteDevicesError(null);
      setRemoteDevicesSupported(true);
      if (opts?.clearDevices) {
        remoteDevicesRef.current = [];
        setRemoteDevices([]);
      }
      if (opts?.clearGatewayAndTerminal) {
        setGatewayStatus(null);
        setSelectedRemoteDeviceId(null);
        setActiveTerminalDeviceId(null);
        lastActiveTerminalDeviceRef.current = null;
        setRemoteError(null);
      }
    },
    []
  );

  const invalidateLocalMediaCaches = useCallback(
    async (clearScopeHint = false, clearPersistentOffline = false) => {
      cacheEpochRef.current += 1;
      setCacheEpoch((e) => e + 1);
      for (const ctrl of imageAbortControllersRef.current) {
        try {
          ctrl.abort();
        } catch {
          // ignore abort error
        }
      }
      imageAbortControllersRef.current.clear();
      imageCacheRef.current.clear();
      origImageCacheRef.current.clear();
      unscaledImageUrlsRef.current.clear();
      inFlightImagesRef.current.clear();
      inFlightOrigImagesRef.current.clear();
      setImageCacheBytes(0);
      if (clearScopeHint) {
        clearAllUploadProgressState();
        clearCachedMessagesHistory();
        lastPersistedHistorySigRef.current = {};
        try {
          localStorage.removeItem("catlink.thumb_scope.v1");
        } catch {
          // ignore
        }
        historyCacheHydratedScopeRef.current = null;
        // Invalidate all in-flight history requests and purge non-friend in-memory messages on account/domain switch
        for (const k of Object.keys(historyLoadSeqByEntityRef.current)) {
          historyLoadSeqByEntityRef.current[k] = (historyLoadSeqByEntityRef.current[k] || 0) + 1;
        }
        setMessagesByEntity((prev) => {
          const next: Record<string, CleanMessageView[]> = {};
          for (const [eid, list] of Object.entries(prev)) {
            if (isFriendEntityId(eid)) {
              next[eid] = list;
            }
          }
          messagesByEntityRef.current = next;
          const nextSeen: Record<string, Set<string>> = {};
          for (const [eid, list] of Object.entries(next)) {
            nextSeen[eid] = new Set(list.map((m) => m.msg_id));
          }
          seenMsgIdsByEntityRef.current = nextSeen;
          return next;
        });
        historyLoadStateRef.current = {};
        setHistoryLoadStateByEntity({});
        setHistoryLoadErrorByEntity({});
        resetRemoteDevicesRuntimeState({ clearDevices: true, clearGatewayAndTerminal: true });
      }
      if (clearScopeHint || clearPersistentOffline) {
        if (clearScopeHint) {
          clearSuppressedRetriedMsgIds();
        }
        prefetchedThumbStateRef.current.clear();
        prefetchInFlightRef.current.clear();
        prefetchedOrigStateRef.current.clear();
        prefetchOrigInFlightRef.current.clear();
        prefetchedFileStateRef.current.clear();
        prefetchFileInFlightRef.current.clear();
        await Promise.all([
          clearThumbDiskCache().catch(() => {}),
          clearOfflineMediaCache().catch(() => {}),
        ]);
        clearAndroidAttachmentCache();
      }
      await refreshLocalOfflineCacheStats();
    },
    [clearAllUploadProgressState, refreshLocalOfflineCacheStats, resetRemoteDevicesRuntimeState]
  );

  const clearAllCaches = useCallback(
    async (options?: {
      clearUploads?: boolean;
      clearUploadsMode?: ClearUploadsMode;
      minAgeMs?: number;
      clearOfflineMedia?: boolean;
    }): Promise<{
      backendCleared?: boolean;
      backendError?: string;
      clearResult?: ClearBackendCacheResult;
    }> => {
      const clearOffline = Boolean(options?.clearOfflineMedia);
      const requestedUploadsMode: ClearUploadsMode =
        options?.clearUploadsMode ?? (options?.clearUploads ? "all_uploads" : "none");
      if (!clearOffline) {
        const supportsSelective =
          gatewayBootstrapRef.current?.capabilities?.selective_clear_uploads_v1 === true;
        const plan = buildClearBackendCacheRequest({
          clearUploads: options?.clearUploads,
          clearUploadsMode: requestedUploadsMode,
          minAgeMs: options?.minAgeMs,
          supportsSelectiveClearUploads: supportsSelective,
        });
        if (!plan.allowed) {
          return { backendCleared: false, backendError: plan.reason };
        }
        if (!clientRef.current?.hasCredentials()) {
          if (plan.mode !== "none") {
            return { backendCleared: false, backendError: "当前尚未连接电脑网关" };
          }
          await invalidateLocalMediaCaches(false, false);
          return { backendCleared: true };
        }
        // For temporary-only cleanup, always release local memory LRU immediately;
        // for PC upload cache cleanup, wait until backend succeeds so a failed/offline call never wipes local LRU prematurely.
        if (plan.mode === "none") {
          await invalidateLocalMediaCaches(false, false);
        }
        const cleared = await clientRef.current.clearBackendCache({
          clearUploadsMode: plan.mode,
          minAgeMs: options?.minAgeMs,
          requestBodyOverride: plan.body,
        });
        if (!cleared.ok) {
          return {
            backendCleared: false,
            backendError: cleared.error || "电脑网关当前离线或响应超时",
          };
        }
        if (plan.mode !== "none") {
          await invalidateLocalMediaCaches(false, false);
        }
        const nextStats = await clientRef.current.fetchStorageStats();
        if (nextStats) setBackendStorage(nextStats);
        return { backendCleared: true, clearResult: cleared.data };
      }
      await invalidateLocalMediaCaches(false, true);
      return { backendCleared: true };
    },
    [invalidateLocalMediaCaches]
  );

  useEffect(() => {
    if (activeTab === "settings") {
      void refreshLocalOfflineCacheStats();
    }
  }, [activeTab, settingsSection, refreshLocalOfflineCacheStats]);

  // Resolve runtime app version & platform info once on startup
  useEffect(() => {
    let alive = true;
    void getAppRuntimeInfo().then((info) => {
      if (alive) {
        setAppRuntimeInfo(info);
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  // Listen to native desktop self-update progress events (Tauri)
  useEffect(() => {
    if (detectPlatform() !== "tauri") return;
    let cancelled = false;
    let cleanup = () => {};
    void listenDesktopUpdateProgress((progress) => {
      if (!cancelled) {
        setUpdateProgress(progress);
      }
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        cleanup = fn;
      }
    });
    return () => {
      cancelled = true;
      cleanup();
    };
  }, []);

  // Auto update check 2.5 seconds after boot (pops centered UpdateModal automatically when a newer version is ready)
  useEffect(() => {
    if (!booted) return;
    const platform = detectPlatform();
    if (platform !== "tauri" && platform !== "android") return;

    let alive = true;
    const timer = window.setTimeout(() => {
      if (!alive || manualUpdateCheckedRef.current) return;
      lastAutoUpdateCheckRef.current = Date.now();
      void (async () => {
        try {
          const runtime = await getAppRuntimeInfo();
          if (!alive) return;
          setAppRuntimeInfo(runtime);
          const result = await checkLatestRelease({
            platform: runtime.platform,
            currentVersion: runtime.version,
            currentVersionCode: runtime.versionCode,
            supportsWebOta: runtime.supportsWebOta,
            mirrorPrefix: personalizationRef.current.update_mirror_prefix,
            timeoutMs: 12000,
            nativeFetchText: fetchNativeHttpsText,
          });
          if (!alive || manualUpdateCheckedRef.current) return;
          if (result.status === "available" || result.status === "up_to_date") {
            setUpdateCheckResult(result);
            if (result.status === "available" && result.sha256VerifiedAvailable) {
              let skippedVer = "";
              try {
                skippedVer = localStorage.getItem("catlink.skipped_update_version.v1") || "";
              } catch {
                // ignore storage errors
              }
              if (skippedVer !== result.latestVersion) {
                setUpdateModalOpen(true);
              }
            }
          }
        } catch {
          // silent background check never surfaces errors
        }
      })();
    }, 2500);

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [booted]);

  // Periodic 30-minute foreground update check so long-running desktop/mobile sessions never miss a release
  useEffect(() => {
    if (!booted) return;
    const platform = detectPlatform();
    if (platform !== "tauri" && platform !== "android") return;
    const interval = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      triggerSilentUpdateCheckIfDue(1_795_000);
    }, 1_800_000);
    return () => window.clearInterval(interval);
  }, [booted, triggerSilentUpdateCheckIfDue]);

  const handleCheckForUpdates = useCallback(async (mirrorPrefixOverride?: string) => {
    manualUpdateCheckedRef.current = true;
    setCheckingUpdate(true);
    try {
      const runtime = await getAppRuntimeInfo();
      setAppRuntimeInfo(runtime);
      const effectiveMirror =
        mirrorPrefixOverride !== undefined
          ? mirrorPrefixOverride
          : personalizationRef.current.update_mirror_prefix;
      const result = await checkLatestRelease({
        platform: runtime.platform,
        currentVersion: runtime.version,
        currentVersionCode: runtime.versionCode,
        supportsWebOta: runtime.supportsWebOta,
        mirrorPrefix: effectiveMirror,
        nativeFetchText: fetchNativeHttpsText,
      });
      setUpdateCheckResult(result);
    } finally {
      setCheckingUpdate(false);
    }
  }, []);

  const handleStartSelfUpdate = useCallback(async (mirrorPrefixOverride?: string) => {
    const latest = updateCheckResultRef.current;
    if (!latest || latest.status !== "available" || !latest.asset) return;
    if (!isValidSha256Hex(latest.asset.sha256)) {
      setUpdateProgress({
        phase: "error",
        percent: 0,
        downloaded_bytes: 0,
        total_bytes: latest.asset.sizeBytes,
        message: "缺少有效的 64 位 SHA-256 验签指纹，已中止更新以保护安全",
      });
      return;
    }

    const effectiveMirror =
      mirrorPrefixOverride !== undefined
        ? mirrorPrefixOverride
        : personalizationRef.current.update_mirror_prefix;
    const candidateUrls = buildCandidateDownloadUrls(
      latest.asset.originalDownloadUrl,
      effectiveMirror
    );
    const primaryUrl = candidateUrls[0] || latest.asset.downloadUrl;
    const versionTag = latest.tagName || `v${latest.latestVersion}`;
    const isWebOta = latest.updateKind === "web_ota";

    setUpdateProgress({
      phase: "downloading",
      percent: 0,
      downloaded_bytes: 0,
      total_bytes: latest.asset.sizeBytes,
      message: isWebOta
        ? "正在高速下载轻量流量包并准备 SHA-256 校验…"
        : "正在连接高速下载通道并准备 SHA-256 安全校验…",
    });

    const res = await startNativeSelfUpdate({
      downloadUrl: primaryUrl,
      downloadUrls: candidateUrls,
      expectedSha256: latest.asset.sha256,
      expectedBytes: latest.asset.sizeBytes,
      versionTag,
      updateKind: latest.updateKind,
    });
    if (!res.started) {
      setUpdateProgress({
        phase: "error",
        percent: 0,
        downloaded_bytes: 0,
        total_bytes: latest.asset.sizeBytes,
        message: res.error || "未能启动自动更新任务，请稍后重试",
      });
    }
  }, []);

  const handleResumeAndroidInstall = useCallback(() => {
    const res = resumePendingAndroidInstall();
    setUpdateProgress((prev) => {
      if (res.ok) {
        return {
          phase: "installing",
          percent: 100,
          downloaded_bytes: prev?.downloaded_bytes ?? 0,
          total_bytes: prev?.total_bytes ?? 0,
          message: res.message || "正在拉起系统安装界面…",
        };
      }
      return {
        phase: prev?.phase === "need_install_permission" ? "need_install_permission" : "error",
        percent: prev?.percent ?? 100,
        downloaded_bytes: prev?.downloaded_bytes ?? 0,
        total_bytes: prev?.total_bytes ?? 0,
        message: res.message || "系统尚未授予安装未知应用权限，请开启权限后再次点击继续安装",
      };
    });
  }, []);

  // Listen to enhanced Windows system tray menu actions (StrictMode safe)
  useEffect(() => {
    let cancelled = false;
    let cleanup = () => {};
    void listenDesktopTrayActions((action) => {
      if (cancelled) return;
      const cur = personalizationRef.current;
      if (action === "toggle_dnd") {
        updatePersonalization({
          global_notify_mode: cur.global_notify_mode === "dnd" ? "normal" : "dnd",
        });
      } else if (action === "toggle_sound") {
        updatePersonalization({ sound_enabled: !cur.sound_enabled });
      } else if (action === "cycle_theme") {
        const order: ThemeMode[] = ["auto", "light", "warm_dark", "midnight_blue"];
        const idx = order.indexOf(cur.theme_mode);
        updatePersonalization({ theme_mode: order[(idx + 1) % order.length] });
      } else if (action === "open_appearance") {
        setActiveTab("appearance");
        setMobileInChat(false);
      } else if (action === "open_updates") {
        setSettingsSection("updates");
        setSectionNavNonce((n) => n + 1);
        setActiveTab("settings");
        setMobileInChat(false);
      } else if (action === "open_pairing" || action === "open_settings") {
        setSettingsSection("connection");
        setSectionNavNonce((n) => n + 1);
        setActiveTab("settings");
        setMobileInChat(false);
      } else if (action === "clear_cache") {
        void clearAllCaches().then((res) => {
          void pushDesktopNotification(
            "猫猫连线",
            res.backendCleared
              ? "已清理前后端图片与临时附件缓存"
              : `已清理本机缓存（网关暂不可达：${res.backendError || "已跳过"}）`
          );
        });
      }
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        cleanup = fn;
      }
    });
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [clearAllCaches, updatePersonalization]);

  const loadCachedImageUrl = useCallback(async (bubbleUrl: string): Promise<string> => {
    if (!bubbleUrl) return "";
    const existing = imageCacheRef.current.get(bubbleUrl);
    if (existing) return existing;
    const scope = getThumbCacheScope();
    const dedupeKey = normalizeThumbCacheKey(bubbleUrl, scope ?? undefined) || bubbleUrl;
    const inflight = inFlightImagesRef.current.get(dedupeKey);
    if (inflight) return inflight;

    const startCacheEpoch = cacheEpochRef.current;
    const startDiskGen = getThumbDiskCacheGeneration();
    const promise = (async () => {
      // Layer 2: Scoped persistent IndexedDB thumbnail disk cache (instant hit even offline)
      if (scope) {
        try {
          const diskBlob = await readThumbFromDiskCache(bubbleUrl, scope);
          if (
            diskBlob &&
            diskBlob.size > 0 &&
            startCacheEpoch === cacheEpochRef.current &&
            startDiskGen === getThumbDiskCacheGeneration()
          ) {
            const objUrl = imageCacheRef.current.put(bubbleUrl, diskBlob);
            setImageCacheBytes(
              imageCacheRef.current.stats().approxBytes + origImageCacheRef.current.stats().approxBytes
            );
            return objUrl;
          }
        } catch {
          // Disk cache read failure must never block network fetch
        }
      }

      const controller = new AbortController();
      imageAbortControllersRef.current.add(controller);
      const timer = window.setTimeout(() => controller.abort(), 60_000);
      try {
        const isThumbReq = /[?&]variant=thumb(?:&|$)/i.test(bubbleUrl);
        let resp = await fetch(bubbleUrl, { signal: controller.signal });
        let usedFallbackOriginal = false;

        if (resp.status === 503) {
          try {
            const errText = await resp.text();
            if (/SOURCE_MACHINE_OFFLINE|TARGET_MACHINE_OFFLINE|NO_ONLINE_BRIDGE/i.test(errText)) {
              return `${SOURCE_OFFLINE_SENTINEL_PREFIX}${parseFileFetchErrorHint(resp.status, errText)}`;
            }
          } catch {
            // ignore
          }
          return `${SOURCE_OFFLINE_SENTINEL_PREFIX}来源电脑离线，上线后可查看`;
        }
        if (!resp.ok && isThumbReq && (resp.status === 404 || resp.status === 410)) {
          const fallbackUrl = bubbleUrl
            .replace(/([?&])variant=thumb(&?)/i, (_m, sep: string, tail: string) =>
              sep === "?" && tail ? "?" : tail ? sep : ""
            )
            .replace(/[?&]$/, "");
          if (fallbackUrl && fallbackUrl !== bubbleUrl) {
            resp = await fetch(fallbackUrl, { signal: controller.signal });
            if (resp.status === 503) {
              try {
                const errText = await resp.text();
                if (/SOURCE_MACHINE_OFFLINE|TARGET_MACHINE_OFFLINE|NO_ONLINE_BRIDGE/i.test(errText)) {
                  return `${SOURCE_OFFLINE_SENTINEL_PREFIX}${parseFileFetchErrorHint(resp.status, errText)}`;
                }
              } catch {
                // ignore
              }
              return `${SOURCE_OFFLINE_SENTINEL_PREFIX}来源电脑离线，上线后可查看`;
            }
            usedFallbackOriginal = resp.ok;
          }
        }
        if (!resp.ok) return "";
        const fetchedBlob = await resp.blob();
        if (
          startCacheEpoch !== cacheEpochRef.current ||
          startDiskGen !== getThumbDiskCacheGeneration()
        ) {
          return "";
        }

        // If server already returned a compact persistent thumbnail, store directly to avoid double re-encoding
        const serverVariant = resp.headers.get("x-catlink-variant") || "";
        const alreadyCompactThumb =
          (isThumbReq && !usedFallbackOriginal && fetchedBlob.size <= 320 * 1024) ||
          serverVariant === "thumb";

        let objUrl: string;
        if (alreadyCompactThumb) {
          objUrl = imageCacheRef.current.put(bubbleUrl, fetchedBlob);
          unscaledImageUrlsRef.current.delete(bubbleUrl);
          if (scope) {
            void writeThumbToDiskCache(bubbleUrl, fetchedBlob, scope).catch(() => {});
          }
        } else {
          const { blob: thumbBlob, downscaled } = await createBubbleThumbnailBlob(fetchedBlob, 960, 0.88);
          if (
            startCacheEpoch !== cacheEpochRef.current ||
            startDiskGen !== getThumbDiskCacheGeneration()
          ) {
            return "";
          }
          objUrl = imageCacheRef.current.put(bubbleUrl, thumbBlob);
          if (scope) {
            if (thumbBlob.size <= 512 * 1024) {
              void writeThumbToDiskCache(bubbleUrl, thumbBlob, scope).catch(() => {});
            } else {
              void createPersistentThumbBlob(fetchedBlob)
                .then((compact) => (compact ? writeThumbToDiskCache(bubbleUrl, compact, scope) : false))
                .catch(() => {});
            }
          }
          const strippedBaseUrl = bubbleUrl
            .replace(/([?&])variant=thumb(&?)/i, (_m, sep: string, tail: string) =>
              sep === "?" && tail ? "?" : tail ? sep : ""
            )
            .replace(/[?&]$/, "");
          if (!downscaled) {
            unscaledImageUrlsRef.current.add(bubbleUrl);
            if (strippedBaseUrl) unscaledImageUrlsRef.current.add(strippedBaseUrl);
          } else {
            unscaledImageUrlsRef.current.delete(bubbleUrl);
            if (strippedBaseUrl) unscaledImageUrlsRef.current.delete(strippedBaseUrl);
          }
          // Opportunistically backfill persistent server thumbnail for older images (best-effort, idempotent)
          if (usedFallbackOriginal) {
            const fidMatch = /\/api\/v1\/files\/([^/?#]+)/.exec(bubbleUrl);
            const fid = fidMatch ? decodeURIComponent(fidMatch[1]) : "";
            if (fid && !backfilledThumbIdsRef.current.has(fid) && clientRef.current) {
              backfilledThumbIdsRef.current.add(fid);
              void createPersistentThumbBlob(fetchedBlob)
                .then((pThumb) => (pThumb ? clientRef.current?.uploadFileThumbnail(fid, pThumb) : false))
                .catch(() => {
                  // ignore best-effort backfill errors
                });
            }
          }
        }

        setImageCacheBytes(
          imageCacheRef.current.stats().approxBytes + origImageCacheRef.current.stats().approxBytes
        );
        return objUrl;
      } catch {
        return "";
      } finally {
        window.clearTimeout(timer);
        imageAbortControllersRef.current.delete(controller);
        inFlightImagesRef.current.delete(dedupeKey);
      }
    })();
    inFlightImagesRef.current.set(dedupeKey, promise);
    return promise;
  }, [getThumbCacheScope]);

  const loadOriginalImageUrl = useCallback(
    async (rawUrl: string): Promise<string> => {
      if (!rawUrl) return "";
      const existing = origImageCacheRef.current.get(rawUrl);
      if (existing) return existing;
      if (unscaledImageUrlsRef.current.has(rawUrl)) {
        const thumbKey = rawUrl.includes("variant=thumb")
          ? rawUrl
          : `${rawUrl}${rawUrl.includes("?") ? "&" : "?"}variant=thumb`;
        const cachedFull = imageCacheRef.current.get(rawUrl) || imageCacheRef.current.get(thumbKey);
        if (cachedFull) return cachedFull;
      }
      const scope = getThumbCacheScope();
      const dedupeKey = normalizeThumbCacheKey(rawUrl, scope ?? undefined) || rawUrl;
      const inflight = inFlightOrigImagesRef.current.get(dedupeKey);
      if (inflight) return inflight;

      const startCacheEpoch = cacheEpochRef.current;
      const startMediaGen = getOfflineMediaCacheGeneration();
      const promise = (async () => {
        // Layer 2: Scoped persistent IndexedDB original image cache (instant offline hit)
        if (scope) {
          try {
            const diskOrig = await readOfflineOriginalImage(rawUrl, scope);
            if (
              diskOrig &&
              diskOrig.size > 0 &&
              startCacheEpoch === cacheEpochRef.current &&
              startMediaGen === getOfflineMediaCacheGeneration()
            ) {
              const objUrl = origImageCacheRef.current.put(rawUrl, diskOrig);
              setImageCacheBytes(
                imageCacheRef.current.stats().approxBytes + origImageCacheRef.current.stats().approxBytes
              );
              return objUrl;
            }
          } catch {
            // Disk read failure must never block network fetch
          }
        }

        const controller = new AbortController();
        imageAbortControllersRef.current.add(controller);
        const timer = window.setTimeout(() => controller.abort(), 90_000);
        try {
          const resp = await fetch(rawUrl, { signal: controller.signal });
          if (resp.status === 410) {
            return ORIGINAL_EVICTED_SENTINEL;
          }
          if (!resp.ok) {
            try {
              const errText = await resp.text();
              if (/ORIGINAL_EVICTED/i.test(errText)) {
                return ORIGINAL_EVICTED_SENTINEL;
              }
              const errCode = extractFileFetchErrorCode(errText);
              if (
                isAuthoritativeOriginErrorCode(errCode) ||
                (resp.status === 409 && /ORIGIN_FILE_MODIFIED/i.test(errText)) ||
                (resp.status === 404 && /ORIGIN_FILE_MISSING/i.test(errText)) ||
                (resp.status === 403 && /ORIGIN_FILE_FORBIDDEN/i.test(errText))
              ) {
                return `${ORIGIN_UNAVAILABLE_SENTINEL_PREFIX}${parseFileFetchErrorHint(resp.status, errText)}`;
              }
              if (
                resp.status === 503 &&
                /SOURCE_MACHINE_OFFLINE|TARGET_MACHINE_OFFLINE|NO_ONLINE_BRIDGE/i.test(errText)
              ) {
                return `${SOURCE_OFFLINE_SENTINEL_PREFIX}${parseFileFetchErrorHint(resp.status, errText)}`;
              }
              if (resp.status === 503) {
                return `${SOURCE_OFFLINE_SENTINEL_PREFIX}来源电脑离线，上线后可查看`;
              }
            } catch {
              // ignore
            }
            return "";
          }
          const origBlob = await resp.blob();
          if (
            startCacheEpoch !== cacheEpochRef.current ||
            startMediaGen !== getOfflineMediaCacheGeneration()
          ) {
            return "";
          }
          if (scope && origBlob.size > 0 && origBlob.size <= OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES) {
            void writeOfflineOriginalImage(rawUrl, origBlob, scope).catch(() => {});
          }
          const objUrl = origImageCacheRef.current.put(rawUrl, origBlob);
          setImageCacheBytes(
            imageCacheRef.current.stats().approxBytes + origImageCacheRef.current.stats().approxBytes
          );
          return objUrl;
        } catch {
          return "";
        } finally {
          window.clearTimeout(timer);
          imageAbortControllersRef.current.delete(controller);
          inFlightOrigImagesRef.current.delete(dedupeKey);
        }
      })();
      inFlightOrigImagesRef.current.set(dedupeKey, promise);
      return promise;
    },
    [getThumbCacheScope]
  );

  const handleSaveConnection = useCallback(
    async (next: ConnectionProfile, options?: { forceReconnect?: boolean }) => {
      const prev = connectionRef.current;
      const identityChanged =
        prev.auth_token.trim() !== next.auth_token.trim() ||
        (prev.cluster_secret || "").trim() !== (next.cluster_secret || "").trim() ||
        (prev.domain_id || "").trim() !== (next.domain_id || "").trim() ||
        (prev.tenant_uid || "").trim() !== (next.tenant_uid || "").trim() ||
        (prev.owner_peer_id || "").trim() !== (next.owner_peer_id || "").trim();
      const transportChanged =
        identityChanged || JSON.stringify(prev.endpoints) !== JSON.stringify(next.endpoints);
      if (transportChanged) {
        profileAvatarsV1SupportedRef.current = false;
        setGatewayBootstrap(null);
        setGatewayCapabilities({});
        setRunStateByEntity({});
        setSlashCommandsByEntity({});
        resetRemoteDevicesRuntimeState({ clearDevices: true, clearGatewayAndTerminal: true });
        if (identityChanged) {
          clearAllUploadProgressState();
          void invalidateLocalMediaCaches(true);
        }
      }
      setConnection(next);
      await saveStoredState(
        { connection: next, personalization: personalizationRef.current },
        { forceReconnect: Boolean(options?.forceReconnect) }
      );
      if (options?.forceReconnect) {
        // On Android, when transport config changed, MainActivity.saveConnectionConfig already dispatches one ACTION_RELOAD_CONFIG;
        // only issue a single explicit forceReconnect when re-importing identical config or on desktop/web.
        if (detectPlatform() !== "android" || !transportChanged) {
          clientRef.current?.updateProfile(next, { forceReconnect: true });
        }
      } else {
        clientRef.current?.updateProfile(next);
      }
    },
    [clearAllUploadProgressState]
  );

  const applyRemoteProfile = useCallback(
    (
      remote: OwnerProfileSyncPayload,
      options?: { forceAvatarsSeparate?: boolean }
    ): "applied" | "merged_dirty" | "skipped" => {
      const cur = personalizationRef.current;
      const avatarsSeparate = Boolean(
        options?.forceAvatarsSeparate ||
          remote.avatars_managed_separately ||
          profileAvatarsV1SupportedRef.current
      );
      const guard = evaluateRemoteProfileSync(cur, remote, {
        avatarsManagedSeparately: avatarsSeparate,
      });
      if (!guard.accept) {
        if (guard.reason === "incomplete_schema" || guard.reason === "destructive_wipe_guard") {
          appendDiagLog("WARN", "PROFILE_SYNC_GUARD", `Rejected remote profile overwrite (${guard.reason})`);
        }
        return "skipped";
      }
      const remoteTs = Number(remote.updated_at_ms || 0);
      const localTs = Number(cur.profile_updated_at_ms || 0);

      const safeRemoteAvatars = avatarsSeparate
        ? cur.entity_avatars || {}
        : sanitizeAvatarMap(remote.entity_avatars);
      const safeRemoteOwnerAvatar = sanitizeRasterImageDataUrl(remote.owner_avatar_data_url);
      const safeRemoteStickers = sanitizeStickers(remote.custom_stickers);

      // Protect local presets whenever the sender is on a local-only "custom" asset or this device has a custom asset
      const hasLocalCustomWp = Boolean(
        cur.wallpaper_preset === "custom" && sanitizeRasterImageDataUrl(cur.custom_wallpaper_data_url)
      );
      const nextWallpaperPreset =
        remote.wallpaper_preset_is_custom === true || remote.wallpaper_preset === "custom"
          ? cur.wallpaper_preset
          : hasLocalCustomWp && remote.wallpaper_preset === "sky-mist"
            ? "custom"
            : (remote.wallpaper_preset ?? cur.wallpaper_preset);

      const hasLocalCustomSound = Boolean(cur.sound_preset === "custom" && cur.custom_sound_data_url);
      const nextSoundPreset =
        remote.sound_preset_is_custom === true || remote.sound_preset === "custom"
          ? cur.sound_preset
          : hasLocalCustomSound && remote.sound_preset === "classic"
            ? "custom"
            : (remote.sound_preset ?? cur.sound_preset);

      const mergedFolderOrder =
        Array.isArray(remote.folder_order) ? remote.folder_order : cur.folder_order;
      const mergedFolderItemOrder =
        remote.folder_item_order && typeof remote.folder_item_order === "object"
          ? remote.folder_item_order
          : cur.folder_item_order;
      const mergedCustomFolders =
        remote.custom_entity_folders && typeof remote.custom_entity_folders === "object"
          ? remote.custom_entity_folders
          : cur.custom_entity_folders;
      const mergedArchived =
        Array.isArray(remote.archived_entities) ? remote.archived_entities : cur.archived_entities;
      const mergedUnarchived =
        Array.isArray(remote.unarchived_entities) ? remote.unarchived_entities : cur.unarchived_entities;
      const mergedSlashCmds =
        Array.isArray(remote.custom_slash_commands) ? remote.custom_slash_commands : cur.custom_slash_commands;

      // If migrating from unversioned v0.1 OR local has unsynced dirty edits (e.g. previous 413/offline),
      // union key-level maps/sets instead of clobbering local work and push the merged result back up!
      const hasLocalMigrationOrDirtyData =
        profileSyncDirtyRef.current ||
        (localTs === 0 &&
          (Object.keys(cur.entity_aliases).length > 0 ||
            Object.keys(cur.entity_avatars).length > 0 ||
            cur.my_contact_ids.length > 0 ||
            cur.custom_stickers.length > 0));

      if (hasLocalMigrationOrDirtyData) {
        const localRemovedSet = new Set(cur.removed_contact_ids || []);
        const localAddedSet = new Set(cur.my_contact_ids || []);
        const localArchivedSet = new Set(cur.archived_entities || []);
        const localUnarchivedSet = new Set(cur.unarchived_entities || []);
        const mergedContactsList = Array.from(
          new Set([
            ...(remote.my_contact_ids || []).filter((id) => !localRemovedSet.has(id)),
            ...cur.my_contact_ids,
          ])
        );
        const mergedRemovedList = Array.from(
          new Set([
            ...(remote.removed_contact_ids || []).filter((id) => !localAddedSet.has(id)),
            ...cur.removed_contact_ids,
          ])
        );
        const mergedArchivedList = Array.from(
          new Set([
            ...(mergedArchived || []).filter((id) => !localUnarchivedSet.has(id)),
            ...(cur.archived_entities || []),
          ])
        );
        const mergedUnarchivedList = Array.from(
          new Set([
            ...(mergedUnarchived || []).filter((id) => !localArchivedSet.has(id)),
            ...(cur.unarchived_entities || []),
          ])
        );
        updatePersonalization({
          owner_display_name: cur.owner_display_name || remote.owner_display_name,
          owner_avatar_data_url: sanitizeRasterImageDataUrl(cur.owner_avatar_data_url) ?? safeRemoteOwnerAvatar,
          entity_aliases: { ...(remote.entity_aliases || {}), ...cur.entity_aliases },
          entity_avatars: avatarsSeparate
            ? cur.entity_avatars
            : { ...safeRemoteAvatars, ...sanitizeAvatarMap(cur.entity_avatars) },
          entity_notify_modes: { ...(remote.entity_notify_modes || {}), ...cur.entity_notify_modes },
          resolved_titles: sanitizeResolvedTitles(cur.resolved_titles),
          pinned_entities: Array.from(new Set([...(remote.pinned_entities || []), ...cur.pinned_entities])),
          my_contact_ids: mergedContactsList,
          removed_contact_ids: mergedRemovedList,
          hidden_from_messages: Array.from(new Set([...(remote.hidden_from_messages || []), ...cur.hidden_from_messages])),
          custom_stickers: sanitizeStickers([...cur.custom_stickers, ...safeRemoteStickers]),
          folder_order: Array.from(new Set([...(mergedFolderOrder || []), ...(cur.folder_order || [])])),
          folder_item_order: { ...(mergedFolderItemOrder || {}), ...(cur.folder_item_order || {}) },
          folder_split_by_host:
            typeof cur.folder_split_by_host === "boolean"
              ? cur.folder_split_by_host
              : typeof remote.folder_split_by_host === "boolean"
                ? remote.folder_split_by_host
                : true,
          custom_entity_folders: { ...(mergedCustomFolders || {}), ...(cur.custom_entity_folders || {}) },
          archived_entities: mergedArchivedList,
          unarchived_entities: mergedUnarchivedList,
          custom_slash_commands:
            (cur.custom_slash_commands && cur.custom_slash_commands.length > 0)
              ? cur.custom_slash_commands
              : mergedSlashCmds,
          theme_auto_solar:
            typeof cur.theme_auto_solar === "boolean"
              ? cur.theme_auto_solar
              : typeof remote.theme_auto_solar === "boolean"
                ? remote.theme_auto_solar
                : true,
          // Ensure merged dirty timestamp strictly dominates remoteTs even if local clock lags
          profile_updated_at_ms: Math.max(Date.now(), remoteTs + 1),
        });
        return "merged_dirty";
      }

      // Authoritative remote snapshot replacement prevents deleted aliases/avatars from resurrecting
      updatePersonalization(
        {
          owner_display_name: remote.owner_display_name ?? cur.owner_display_name,
          owner_avatar_data_url: safeRemoteOwnerAvatar,
          entity_aliases: remote.entity_aliases && typeof remote.entity_aliases === "object" ? remote.entity_aliases : {},
          entity_avatars: safeRemoteAvatars,
          entity_notify_modes:
            remote.entity_notify_modes && typeof remote.entity_notify_modes === "object"
              ? remote.entity_notify_modes
              : {},
          resolved_titles: sanitizeResolvedTitles(cur.resolved_titles),
          pinned_entities: Array.isArray(remote.pinned_entities) ? remote.pinned_entities : [],
          my_contact_ids: Array.isArray(remote.my_contact_ids) ? remote.my_contact_ids : [],
          removed_contact_ids: Array.isArray(remote.removed_contact_ids) ? remote.removed_contact_ids : [],
          hidden_from_messages: Array.isArray(remote.hidden_from_messages) ? remote.hidden_from_messages : [],
          custom_stickers: safeRemoteStickers,
          theme_mode: remote.theme_mode ?? cur.theme_mode,
          theme_schedule: remote.theme_schedule ?? cur.theme_schedule,
          theme_auto_solar:
            typeof remote.theme_auto_solar === "boolean"
              ? remote.theme_auto_solar
              : cur.theme_auto_solar ?? true,
          wallpaper_preset: nextWallpaperPreset,
          chrome_opacity: remote.chrome_opacity ?? cur.chrome_opacity,
          sidebar_opacity: remote.sidebar_opacity ?? cur.sidebar_opacity,
          bubble_opacity: remote.bubble_opacity ?? cur.bubble_opacity,
          panel_opacity: remote.panel_opacity ?? cur.panel_opacity,
          glass_blur_px: remote.glass_blur_px ?? cur.glass_blur_px,
          wallpaper_dim: remote.wallpaper_dim ?? cur.wallpaper_dim,
          font_scale: remote.font_scale ?? cur.font_scale,
          compact_bubbles: remote.compact_bubbles ?? cur.compact_bubbles,
          global_notify_mode: remote.global_notify_mode ?? cur.global_notify_mode,
          sound_enabled: remote.sound_enabled ?? cur.sound_enabled,
          sound_preset: nextSoundPreset,
          send_on_enter: remote.send_on_enter ?? cur.send_on_enter,
          burst_merge_ms: remote.burst_merge_ms ?? cur.burst_merge_ms,
          folder_order: mergedFolderOrder,
          folder_item_order: mergedFolderItemOrder,
          folder_split_by_host:
            typeof remote.folder_split_by_host === "boolean"
              ? remote.folder_split_by_host
              : cur.folder_split_by_host,
          custom_entity_folders: mergedCustomFolders,
          archived_entities: mergedArchived,
          unarchived_entities: mergedUnarchived,
          custom_slash_commands: mergedSlashCmds,
          profile_updated_at_ms: remoteTs,
        },
        { skipCloudSync: true }
      );
      setLastProfileSyncedAtMs(remoteTs);
      return "applied";
    },
    [updatePersonalization]
  );

  const [socialToast, setSocialToast] = useState<string | null>(null);
  const socialToastTimerRef = useRef<number | null>(null);
  const showSocialToast = useCallback((msg: string) => {
    setSocialToast(msg);
    if (socialToastTimerRef.current !== null) {
      window.clearTimeout(socialToastTimerRef.current);
    }
    socialToastTimerRef.current = window.setTimeout(() => {
      setSocialToast(null);
      socialToastTimerRef.current = null;
    }, 3600);
  }, []);
  showSocialToastRef.current = showSocialToast;

  const hasGatewayCreds = Boolean(
    connection.auth_token?.trim() && connection.endpoints.length > 0
  );
  const pureSocialMode = !hasGatewayCreds;
  const activeGatewayBaseUrl = clientRef.current?.getEffectiveBaseUrl() || connection.endpoints[0]?.url || null;
  const [arrayRefreshNonce, setArrayRefreshNonce] = useState(0);
  const bumpArrayRefresh = useCallback(() => setArrayRefreshNonce((n) => n + 1), []);
  const supportsLogicalArrayV3 = Boolean(
    gatewayCapabilities?.logical_array_v3 ||
      (detectPlatform() === "android" &&
        (() => {
          try {
            const raw = window.CatLinkAndroid?.getPlatformInfo?.();
            if (!raw) return true;
            const parsed = JSON.parse(raw) as { supports_logical_array_v3?: boolean };
            return parsed.supports_logical_array_v3 !== false;
          } catch {
            return true;
          }
        })()) ||
      detectPlatform() === "tauri"
  );

  const social = useSocialController({
    gatewayBaseUrl: hasGatewayCreds ? activeGatewayBaseUrl : null,
    gatewayAuthToken: hasGatewayCreds ? connection.auth_token : null,
    gatewayConnected: connected,
    bridgeSupportsSocial: Boolean(gatewayCapabilities?.p2p_friends),
    bridgeSupportsLogicalArray: Boolean(gatewayCapabilities?.logical_array_v3),
    bridgeAccountUid: gatewayBootstrap?.account?.uid ?? null,
    bridgeAccountDisplayName: gatewayBootstrap?.account?.display_name ?? null,
    bridgeAccountSafetyCode: gatewayBootstrap?.account?.safety_code ?? null,
    onOpenFriendChat: (eid, tempEntity) => {
      if (tempEntity) {
        setEntities((prev) =>
          prev.some((e) => e.entity_id === eid) ? prev : [tempEntity, ...prev]
        );
      }
      chatReturnOriginRef.current = null;
      setInAssistantView(false);
      setInArchivedView(false);
      setSelectedEntityId(eid);
      setActiveTab("messages");
      setMobileInChat(true);
    },
    onOpenGatewayPairingUri: (uri) => {
      try {
        const parsed = parseCatLinkPairingInput(uri);
        const nextConn = mergePairingIntoConnection(connectionRef.current, parsed);
        void handleSaveConnection(nextConn, { forceReconnect: true });
        setActiveTab("messages");
        showSocialToast("电脑配对码已导入，正在建立加密连接");
      } catch {
        setSettingsSection("connection");
        setSectionNavNonce((n) => n + 1);
        setActiveTab("settings");
      }
    },
    onOpenIdentitySettings: () => {
      setSettingsSection("identity");
      setSectionNavNonce((n) => n + 1);
      setActiveTab("settings");
      setMobileInChat(false);
    },
    onShowToast: showSocialToast,
  });

  // Reconcile native/local social friends into the unified entities directory:
  // add/update current friends, drop removed dm:* friends, and trust authoritative unread_count.
  useEffect(() => {
    if (!social.socialSupported) return;
    const friends = social.socialFriendEntities;
    const friendById = new Map<string, DirectoryEntity>();
    for (const f of friends) friendById.set(f.entity_id, f);
    setEntities((prev) => {
      const next: DirectoryEntity[] = [];
      const seen = new Set<string>();
      for (const e of prev) {
        if (isFriendEntityId(e.entity_id)) {
          const fresh = friendById.get(e.entity_id);
          if (!fresh) {
            // Friend removed on this or another synced device -> purge stale ghost entry
            continue;
          }
          seen.add(e.entity_id);
          next.push({
            ...e,
            ...fresh,
            title: fresh.title || e.title,
            alias: fresh.alias ?? e.alias,
            avatar_url: fresh.avatar_url || e.avatar_url,
            last_preview: fresh.last_preview || e.last_preview,
            last_message_at_ms:
              Math.max(e.last_message_at_ms ?? 0, fresh.last_message_at_ms ?? 0) || undefined,
            last_activity_ms:
              Math.max(e.last_activity_ms ?? 0, fresh.last_activity_ms ?? 0) || undefined,
            unread_count: fresh.unread_count ?? 0,
          });
        } else {
          next.push(e);
        }
      }
      for (const f of friends) {
        if (!seen.has(f.entity_id)) {
          next.push(f);
        }
      }
      return next;
    });
  }, [social.socialFriendEntities, social.socialSupported]);

  const applySocialReadReceiptToMessages = useCallback(
    (payload: { entity_id?: string; msg_id?: string; read_until_ts_ms?: number; receipt?: string }) => {
      const eid = payload.entity_id;
      if (!eid) return;
      const targetReceipt = (payload.receipt || "read") as CleanMessageView["social_receipt"];
      setMessagesByEntity((prev) => {
        const list = prev[eid];
        if (!list || list.length === 0) return prev;
        let changed = false;
        const updated = list.map((m) => {
          const matchesId = Boolean(payload.msg_id && m.msg_id === payload.msg_id);
          const matchesTs = Boolean(
            payload.read_until_ts_ms &&
              m.created_at_ms <= payload.read_until_ts_ms &&
              isOwnerMessage(m, connectionRef.current.owner_peer_id, social.selfUid)
          );
          if ((matchesId || matchesTs) && m.social_receipt !== targetReceipt) {
            changed = true;
            return { ...m, social_receipt: targetReceipt };
          }
          return m;
        });
        return changed ? { ...prev, [eid]: updated } : prev;
      });
    },
    [social.selfUid]
  );

  const applySocialRecallToMessages = useCallback(
    (payload: { entity_id?: string; msg_id?: string; body?: string }) => {
      const eid = payload.entity_id;
      const mid = payload.msg_id;
      if (!eid || !mid) return;
      setMessagesByEntity((prev) => {
        const list = prev[eid];
        if (!list || list.length === 0) return prev;
        let changed = false;
        const updated = list.map((m) => {
          if (m.msg_id !== mid) return m;
          changed = true;
          return {
            ...m,
            op: "dm_recall",
            in_reply_to: null,
            body: payload.body || "[消息已撤回]",
            meta: {},
            bundle_ref: null,
          };
        });
        if (!changed) return prev;
        messagesByEntityRef.current = { ...messagesByEntityRef.current, [eid]: updated };
        return { ...prev, [eid]: updated };
      });
    },
    []
  );

  // Listen for Tauri native social events and deep-link URIs (`catlink://f1#` / `d1#`)
  useEffect(() => {
    if (detectPlatform() !== "tauri") return;
    let active = true;
    const unlisteners: Array<() => void> = [];
    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const u1 = await listen<{ type?: string; event?: string; data?: unknown }>(
          "catlink://social-event",
          (event) => {
            if (!active) return;
            const payload = event.payload;
            const evType = payload?.type || payload?.event || "";
            if (evType === "message" && payload?.data) {
              const msg = payload.data as CleanMessageView;
              if (msg.target_entity && msg.msg_id) {
                if (msg.op === "dm_recall") {
                  applySocialRecallToMessages({
                    entity_id: msg.target_entity,
                    msg_id: msg.msg_id,
                    body: msg.body,
                  });
                } else {
                  const normalizedSocialMsg = normalizeIncomingCleanMessage(msg);
                  const socialEid = normalizedSocialMsg.target_entity;
                  const socialPushDedupeKey =
                    (typeof normalizedSocialMsg.dedupe_key === "string" &&
                      normalizedSocialMsg.dedupe_key.trim()) ||
                    (typeof normalizedSocialMsg.meta?.dedupe_key === "string" &&
                      normalizedSocialMsg.meta.dedupe_key.trim()) ||
                    "";
                  if (socialPushDedupeKey) {
                    socialPendingQueueRef.current?.reconcileDeliveredByDedupeKey(
                      socialEid,
                      socialPushDedupeKey,
                      normalizedSocialMsg
                    );
                  }
                  const alreadyObserved = Boolean(
                    seenMsgIdsByEntityRef.current[socialEid]?.has(normalizedSocialMsg.msg_id)
                  );
                  markMsgIdsObserved(socialEid, [normalizedSocialMsg.msg_id]);
                  const curSnap = messagesByEntityRef.current[socialEid] || [];
                  const snapRes = upsertCleanMessageInList(curSnap, normalizedSocialMsg);
                  if (snapRes.changed) {
                    messagesByEntityRef.current = {
                      ...messagesByEntityRef.current,
                      [socialEid]: snapRes.list,
                    };
                  }
                  setMessagesByEntity((prev) => {
                    const list = prev[socialEid] || [];
                    const upRes = upsertCleanMessageInList(list, normalizedSocialMsg);
                    if (!upRes.changed) return prev;
                    return {
                      ...prev,
                      [socialEid]: upRes.list,
                    };
                  });
                  const isSelfMsg = isOwnerMessage(
                    normalizedSocialMsg,
                    connectionRef.current.owner_peer_id,
                    social.selfUid
                  );
                  if (
                    !alreadyObserved &&
                    snapRes.inserted &&
                    !isSelfMsg &&
                    isActivelyViewingEntity(socialEid)
                  ) {
                    void social.socialClient
                      .markFriendRead(
                        socialEid,
                        normalizedSocialMsg.created_at_ms,
                        normalizedSocialMsg.msg_id
                      )
                      .catch(() => {});
                  }
                }
              }
            } else if (
              (evType === "social_read_receipt" || evType === "social_receipt_updated") &&
              payload?.data
            ) {
              applySocialReadReceiptToMessages(
                payload.data as {
                  entity_id?: string;
                  msg_id?: string;
                  read_until_ts_ms?: number;
                  receipt?: string;
                }
              );
            } else if (evType === "social_message_recalled" && payload?.data) {
              applySocialRecallToMessages(
                payload.data as { entity_id?: string; msg_id?: string; body?: string }
              );
            } else if (evType === "array_status_updated" || evType === "domain_topology_updated" || evType === "tenant_grant_updated") {
              bumpArrayRefresh();
              void handleRefreshCapabilities();
            } else if (evType === "tenant_kicked") {
              showSocialToast("你已被当前逻辑阵列管理员移出，本地历史记录已完整保留");
              void invalidateLocalMediaCaches(true);
              bumpArrayRefresh();
            } else if (evType === "delegation_revoked") {
              showSocialToast("本设备的逻辑阵列日常运维证已被主力电脑挂失吊销");
              bumpArrayRefresh();
              void handleRefreshCapabilities();
            }
            void social.refreshSocialState();
          }
        );
        const u2 = await listen<string>("catlink://open-uri", (event) => {
          if (!active || typeof event.payload !== "string") return;
          social.handleRouteCatLinkUri(event.payload);
        });
        if (!active) {
          u1();
          u2();
        } else {
          unlisteners.push(u1, u2);
          // Drain cold-start CLI deep-link URIs that arrived before WebView listeners mounted
          const pendingUris = await social.socialClient.consumePendingOpenUris();
          if (active) {
            for (const u of pendingUris) {
              social.handleRouteCatLinkUri(u);
            }
          }
        }
      } catch {
        // ignore outside Tauri runtime
      }
    })();
    return () => {
      active = false;
      for (const fn of unlisteners) fn();
    };
  }, [
    applySocialReadReceiptToMessages,
    applySocialRecallToMessages,
    isActivelyViewingEntity,
    social.handleRouteCatLinkUri,
    social.refreshSocialState,
    social.selfUid,
    social.socialClient,
  ]);

  const isPageEffectivelyHidden = useCallback(() => {
    if (isPageHiddenRef.current) return true;
    // Android WebView updates document.visibilityState asynchronously one frame after MainActivity.onResume()
    // delivers `app_resumed`; trust the native foreground signal briefly so resume sync is never self-deferred.
    if (Date.now() - lastNativeResumedAtRef.current < 450) return false;
    return isPageHidden();
  }, []);

  const scheduleAndroidWallpaperHydration = useCallback(
    (
      client: CatLinkGatewayClient,
      devices: readonly RemoteDeviceCard[],
      opts?: { bypassCooldown?: boolean; retryAttempt?: number }
    ) => {
      const plat = detectPlatform();
      if (plat !== "android") return;
      if (activeTabRef.current !== "devices" || isPageEffectivelyHidden()) return;
      const androidLanConnected = Boolean(getAndroidConnectionState()?.lan_connected);
      if (!needsInlineWallpaperHydration(devices, plat, { androidLanConnected })) return;

      const sig = computeWallpaperHydrationSignature(devices);
      if (!sig) return;
      const nowMs = Date.now();
      const prevHydrate = lastWallpaperHydrateRef.current;
      const retryAttempt = opts?.retryAttempt ?? 0;
      if (
        !opts?.bypassCooldown &&
        retryAttempt === 0 &&
        prevHydrate.sig === sig &&
        nowMs - prevHydrate.atMs < 30_000
      ) {
        return;
      }

      if (remoteDevicesHydrateRetryTimerRef.current !== null) {
        window.clearTimeout(remoteDevicesHydrateRetryTimerRef.current);
        remoteDevicesHydrateRetryTimerRef.current = null;
      }
      remoteDevicesHydrateAbortRef.current?.abort();
      const ctrl = new AbortController();
      remoteDevicesHydrateAbortRef.current = ctrl;
      const hydrateEpoch = ++remoteDevicesHydrateEpochRef.current;
      lastWallpaperHydrateRef.current = { sig, atMs: nowMs };

      void client
        .fetchRemoteDevices({
          forceRefresh: false,
          includeWallpaperB64: true,
          signal: ctrl.signal,
        })
        .then((wpRes) => {
          if (
            !appMountedRef.current ||
            clientRef.current !== client ||
            hydrateEpoch !== remoteDevicesHydrateEpochRef.current
          ) {
            return;
          }
          if (!wpRes.supported || !wpRes.ok || wpRes.aborted) {
            // Never lock out future retries for 30s when hydration failed or was aborted
            if (lastWallpaperHydrateRef.current.sig === sig) {
              lastWallpaperHydrateRef.current = { sig: "", atMs: 0 };
            }
            return;
          }
          let mergedAfterWp: RemoteDeviceCard[] = remoteDevicesRef.current;
          if (wpRes.devices.length > 0) {
            setRemoteDevices((prev) => {
              const next = mergeRemoteDeviceWallpapers(prev, wpRes.devices);
              remoteDevicesRef.current = next;
              mergedAfterWp = next;
              return next;
            });
          }
          // If the bridge downgraded inline wallpaper due to its short 1.8s budget while warming cache,
          // schedule up to 2 short retries so 5G cards still populate automatically without user tapping refresh.
          const stillMissing = needsInlineWallpaperHydration(mergedAfterWp, "android", {
            androidLanConnected: Boolean(getAndroidConnectionState()?.lan_connected),
          });
          if (stillMissing && retryAttempt < 2 && activeTabRef.current === "devices" && !isPageEffectivelyHidden()) {
            if (lastWallpaperHydrateRef.current.sig === sig) {
              lastWallpaperHydrateRef.current = { sig: "", atMs: 0 };
            }
            remoteDevicesHydrateRetryTimerRef.current = window.setTimeout(() => {
              remoteDevicesHydrateRetryTimerRef.current = null;
              if (
                !appMountedRef.current ||
                clientRef.current !== client ||
                hydrateEpoch !== remoteDevicesHydrateEpochRef.current
              ) {
                return;
              }
              scheduleAndroidWallpaperHydration(client, remoteDevicesRef.current, {
                bypassCooldown: true,
                retryAttempt: retryAttempt + 1,
              });
            }, 2_500);
          } else if (stillMissing) {
            // Cap retries reached; clear cooldown so manual refresh or next entry can try again cleanly
            if (lastWallpaperHydrateRef.current.sig === sig) {
              lastWallpaperHydrateRef.current = { sig: "", atMs: 0 };
            }
          }
        })
        .catch(() => {
          if (
            hydrateEpoch === remoteDevicesHydrateEpochRef.current &&
            lastWallpaperHydrateRef.current.sig === sig
          ) {
            lastWallpaperHydrateRef.current = { sig: "", atMs: 0 };
          }
        })
        .finally(() => {
          if (remoteDevicesHydrateAbortRef.current === ctrl) {
            remoteDevicesHydrateAbortRef.current = null;
          }
        });
    },
    [isPageEffectivelyHidden]
  );

  const refreshRemoteDevicesNow = useCallback(
    async (
      client: CatLinkGatewayClient,
      opts?: { forceRefresh?: boolean; showLoading?: boolean; silent?: boolean }
    ): Promise<FetchRemoteDevicesResult> => {
      if (!client || !client.hasCredentials()) {
        return { supported: true, ok: false, devices: [], error: "尚未连接网关" };
      }
      const isForce = Boolean(opts?.forceRefresh);
      const seq = ++remoteDevicesReqSeqRef.current;
      if (isForce) {
        remoteDevicesInFlightForceSeqRef.current = Math.max(
          remoteDevicesInFlightForceSeqRef.current,
          seq
        );
      }
      if (!opts?.silent) {
        remoteDevicesPendingNonSilentRef.current = true;
      }
      const loadingEpoch = remoteDevicesLoadingEpochRef.current;
      const trackLoading = Boolean(opts?.showLoading);
      if (trackLoading) {
        remoteDevicesLoadingCountRef.current += 1;
        setRemoteDevicesLoading(true);
      }
      const fetchCtrl = new AbortController();
      remoteDevicesFetchControllersRef.current.add(fetchCtrl);
      try {
        const res = await client.fetchRemoteDevices({
          forceRefresh: isForce,
          includeWallpaperB64: false,
          signal: fetchCtrl.signal,
        });
        if (
          !appMountedRef.current ||
          clientRef.current !== client ||
          loadingEpoch !== remoteDevicesLoadingEpochRef.current
        ) {
          return res;
        }
        // Prevent a fast cached non-force response from discarding an in-flight/fresher forceRefresh,
        // and prevent genuinely stale responses from overwriting newer applied snapshots.
        const supersededByNewerForce = isForce
          ? seq < remoteDevicesAppliedForceSeqRef.current
          : seq < remoteDevicesAppliedForceSeqRef.current ||
            remoteDevicesInFlightForceSeqRef.current > seq;
        const supersededByNewerSameTier = !isForce && seq < remoteDevicesAppliedSeqRef.current;
        if (supersededByNewerForce || supersededByNewerSameTier) {
          return res;
        }

        if (res.supported === false) {
          remoteDevicesAppliedSeqRef.current = Math.max(remoteDevicesAppliedSeqRef.current, seq);
          if (isForce) {
            remoteDevicesAppliedForceSeqRef.current = Math.max(
              remoteDevicesAppliedForceSeqRef.current,
              seq
            );
          }
          remoteDevicesPendingNonSilentRef.current = false;
          setRemoteDevicesSupported(false);
          setRemoteDevicesError(null);
          return res;
        }

        if (res.supported && res.ok) {
          remoteDevicesAppliedSeqRef.current = Math.max(remoteDevicesAppliedSeqRef.current, seq);
          if (isForce) {
            remoteDevicesAppliedForceSeqRef.current = Math.max(
              remoteDevicesAppliedForceSeqRef.current,
              seq
            );
          }
          remoteDevicesPendingNonSilentRef.current = false;
          setRemoteDevicesSupported(true);
          let nextMerged: RemoteDeviceCard[] = res.devices;
          setRemoteDevices((prev) => {
            const merged = mergeRemoteDeviceLists(prev, res.devices);
            remoteDevicesRef.current = merged;
            nextMerged = merged;
            return merged;
          });
          setRemoteDevicesError(null);
          scheduleAndroidWallpaperHydration(client, nextMerged, {
            bypassCooldown: isForce,
          });
        } else if (!res.aborted && res.supported && !res.ok) {
          const shouldSurfaceError =
            !opts?.silent ||
            remoteDevicesPendingNonSilentRef.current ||
            (activeTabRef.current === "devices" && remoteDevicesRef.current.length === 0);
          if (shouldSurfaceError) {
            remoteDevicesPendingNonSilentRef.current = false;
            setRemoteDevicesError(res.error || "获取设备列表失败，请重试");
          }
        }
        return res;
      } finally {
        remoteDevicesFetchControllersRef.current.delete(fetchCtrl);
        if (isForce && remoteDevicesInFlightForceSeqRef.current === seq) {
          remoteDevicesInFlightForceSeqRef.current = 0;
        }
        if (trackLoading && loadingEpoch === remoteDevicesLoadingEpochRef.current) {
          remoteDevicesLoadingCountRef.current = Math.max(
            0,
            remoteDevicesLoadingCountRef.current - 1
          );
          if (appMountedRef.current && remoteDevicesLoadingCountRef.current === 0) {
            setRemoteDevicesLoading(false);
          }
        }
      }
    },
    [scheduleAndroidWallpaperHydration]
  );

  const clearDirRetryTimer = useCallback(() => {
    if (dirRetryTimerRef.current !== null) {
      window.clearTimeout(dirRetryTimerRef.current);
      dirRetryTimerRef.current = null;
    }
  }, []);

  const markEntityNotRunning = useCallback((eid: string) => {
    if (!eid) return;
    setEntities((prev) => {
      if (!prev.some((e) => e.entity_id === eid && e.running === true)) return prev;
      return prev.map((e) => (e.entity_id === eid ? { ...e, running: false } : e));
    });
  }, []);

  const refreshDirectoryAndStatus = useCallback(
    async (
      client: CatLinkGatewayClient,
      forceDirRefresh = false,
      options?: { reason?: DirectoryRefreshReason; retryAttempt?: number }
    ): Promise<void> => {
      if (!client.hasCredentials()) return;
      const rawReason: DirectoryRefreshReason =
        options?.reason ?? (forceDirRefresh ? "force" : "normal");
      const retryAttempt = options?.retryAttempt ?? 0;
      const hadPendingRetry = dirRetryTimerRef.current !== null;
      // If a normal refresh fires while a foreground self-heal retry chain is pending,
      // inherit retry eligibility instead of silently cancelling the recovery chain.
      const reason: DirectoryRefreshReason =
        retryAttempt === 0 && rawReason === "normal" && hadPendingRetry
          ? "reconnected"
          : rawReason;
      const currentlyHidden = isPageEffectivelyHidden();
      const allowDesktopSilentColdBoot =
        currentlyHidden &&
        detectPlatform() === "tauri" &&
        !desktopColdBootSyncedRef.current &&
        entitiesRef.current.length === 0;

      if (currentlyHidden && reason !== "force" && !forceDirRefresh && !allowDesktopSilentColdBoot) {
        pendingResumeSyncRef.current = true;
        appendDiagLog("INFO", "SYNC", `deferred refreshDirectoryAndStatus(${reason}) while page hidden`);
        return;
      }
      if (allowDesktopSilentColdBoot) {
        desktopColdBootSyncedRef.current = true;
        appendDiagLog("INFO", "SYNC", `running initial silent desktop cold-boot sync (${reason})`);
      }

      const nowMs = Date.now();
      const hasInFlight = Boolean(refreshInFlightRef.current);
      if (hasInFlight) {
        const shouldAbortOld =
          forceDirRefresh ||
          shouldAbortStaleInFlightRefresh({
            hasInFlight: true,
            startedAtMs: dirRefreshStartedAtRef.current,
            nowMs,
            reason,
            startedWhileHidden: dirRefreshStartedHiddenRef.current,
            crossedHidden: dirRefreshCrossedHiddenRef.current,
          });
        if (!shouldAbortOld) {
          return refreshInFlightRef.current!;
        }
        appendDiagLog(
          "WARN",
          "SYNC",
          `aborting stale directory refresh (reason=${reason}, age=${Math.max(0, nowMs - dirRefreshStartedAtRef.current)}ms, crossedHidden=${dirRefreshCrossedHiddenRef.current})`
        );
        dirRefreshAbortRef.current?.abort();
        dirRefreshAbortRef.current = null;
        refreshInFlightRef.current = null;
      }

      if (retryAttempt === 0) {
        clearDirRetryTimer();
      }

      const abortController = new AbortController();
      const gen = ++dirRefreshGenRef.current;
      dirRefreshAbortRef.current = abortController;
      dirRefreshStartedAtRef.current = nowMs;
      dirRefreshStartedHiddenRef.current = currentlyHidden;
      dirRefreshCrossedHiddenRef.current = false;

      // Slow lane: secondary telemetry/sync endpoints run in parallel without blocking directory UI.
      const runSlowLane = () => {
        void client
          .fetchStatus({ signal: abortController.signal, timeoutMs: 10_000 })
          .then((st) => {
            if (
              !st ||
              !appMountedRef.current ||
              clientRef.current !== client ||
              abortController.signal.aborted
            ) {
              return;
            }
            setGatewayStatus(st);
            const statusSource =
              detectPlatform() === "android" && !getAndroidConnectionState()?.lan_connected
                ? "cloud_5g"
                : "lan_ws";
            setMachinePresence((prev) => applyStatusToMachinePresence(prev, st, statusSource));
          })
          .catch(async (err) => {
            if (isAbortError(err) || abortController.signal.aborted) return;
            if (!appMountedRef.current || clientRef.current !== client) return;
            if (
              err instanceof GatewayHttpError &&
              err.status === 503 &&
              err.code === "NO_ONLINE_BRIDGE"
            ) {
              setMachinePresence({
                known: true,
                source: "cloud_5g",
                onlineMachines: [],
                onlinePeers: [],
                updatedAtMs: Date.now(),
              });
              return;
            }
            if (
              detectPlatform() === "tauri" &&
              !bootstrapRetriedRef.current &&
              err instanceof Error &&
              /401|UNAUTH/i.test(err.message)
            ) {
              bootstrapRetriedRef.current = true;
              const boot = await readLocalGatewayBootstrap();
              if (
                boot.found &&
                boot.gateway_url &&
                boot.auth_token &&
                boot.auth_token !== connectionRef.current.auth_token
              ) {
                const refreshedConn: ConnectionProfile = {
                  ...connectionRef.current,
                  endpoints: [{ url: boot.gateway_url, label: "本机网关" }],
                  auth_token: boot.auth_token,
                };
                setConnection(refreshedConn);
                void saveStoredState({
                  connection: refreshedConn,
                  personalization: personalizationRef.current,
                });
              }
            }
          });

        void client
          .fetchStorageStats({ signal: abortController.signal })
          .then((storage) => {
            if (
              storage &&
              appMountedRef.current &&
              clientRef.current === client &&
              !abortController.signal.aborted
            ) {
              setBackendStorage(storage);
            }
          })
          .catch(() => {});

        void (async () => {
          try {
            const avatarRes = await syncIncrementalAvatars({ signal: abortController.signal });
            if (
              !appMountedRef.current ||
              clientRef.current !== client ||
              abortController.signal.aborted
            ) {
              return;
            }
            const avatarsSupported = avatarRes.probedSupport === "supported";
            const syncRes = await client.fetchOwnerProfileSync({
              signal: abortController.signal,
              omitAvatars: avatarsSupported,
            });
            if (
              !appMountedRef.current ||
              clientRef.current !== client ||
              abortController.signal.aborted ||
              syncRes.transientError
            ) {
              return;
            }
            if (syncRes.supported) {
              let applyOutcome: "applied" | "merged_dirty" | "skipped" = "skipped";
              if (syncRes.profile) {
                applyOutcome = applyRemoteProfile(syncRes.profile, {
                  forceAvatarsSeparate: avatarsSupported,
                });
                if (!lastProfileSyncedAtRef.current && syncRes.profile.updated_at_ms) {
                  setLastProfileSyncedAtMs(syncRes.profile.updated_at_ms);
                }
              }
              const localTs = Number(personalizationRef.current.profile_updated_at_ms || 0);
              const remoteTs = Number(syncRes.profile?.updated_at_ms || 0);
              const needsAutoRepush =
                profileSyncDirtyRef.current || (localTs > 0 && localTs > remoteTs);
              if (applyOutcome === "merged_dirty") {
                // updatePersonalization already scheduled debounced push of the merged snapshot
                return;
              }
              if (needsAutoRepush) {
                // Never wash an unsynced local state green; automatically push back up instead
                void pushProfileSyncNow(personalizationRef.current);
              } else if (avatarRes.probedSupport === "unsupported" || avatarRes.ok) {
                setProfileSyncStatus("synced");
                setProfileSyncError(null);
              } else {
                setProfileSyncStatus("error");
                setProfileSyncError(avatarRes.errorMessage || "部分头像同步暂未完成，稍后自动重试");
              }
            } else {
              setProfileSyncStatus("local_only");
            }
          } catch {
            // aborted or offline
          }
        })();

        void client
          .fetchBootstrapCapabilities(forceDirRefresh, { signal: abortController.signal })
          .then((bootRes) => {
            if (
              bootRes &&
              appMountedRef.current &&
              clientRef.current === client &&
              !abortController.signal.aborted
            ) {
              if (typeof bootRes.capabilities?.profile_avatars_v1 === "boolean") {
                profileAvatarsV1SupportedRef.current = bootRes.capabilities.profile_avatars_v1;
              }
              client.setBootstrapCapabilities(bootRes);
              setGatewayBootstrap(bootRes);
              setGatewayCapabilities(bootRes.capabilities || {});
            }
          })
          .catch(() => {});
      };

      if (retryAttempt === 0) {
        runSlowLane();
      }

      // Fast lane: directory list updates immediately without waiting for slow-lane endpoints.
      let fastLaneTask: Promise<void> | null = null;
      fastLaneTask = (async () => {
        let dirSucceeded = false;
        try {
          const dir = await client.fetchDirectory(forceDirRefresh, {
            signal: abortController.signal,
            timeoutMs: 10_000,
          });
          if (
            !appMountedRef.current ||
            clientRef.current !== client ||
            dirRefreshGenRef.current !== gen ||
            abortController.signal.aborted
          ) {
            return;
          }
          if (dir.length > 0) {
            dirSucceeded = true;
            clearDirRetryTimer();
            if (retryAttempt > 0) {
              runSlowLane();
            }

            const rawPrevResolved = personalizationRef.current.resolved_titles || {};
            const nextResolved = sanitizeResolvedTitles(rawPrevResolved);
            let resolvedChanged =
              Object.keys(nextResolved).length !== Object.keys(rawPrevResolved).length;

            for (const item of dir) {
              const convId =
                item.conversation_id || parseEntityCoordinates(item).conversation_id;
              const incomingTitle = (item.title || "").trim();
              if (
                item.entity_id.startsWith("conv:") &&
                incomingTitle &&
                !isGenericOrRawTitle(incomingTitle, convId) &&
                nextResolved[item.entity_id] !== incomingTitle
              ) {
                nextResolved[item.entity_id] = incomingTitle;
                resolvedChanged = true;
              }
            }

            const curSelected = selectedEntityRef.current;
            const activelyViewedEntityId =
              curSelected && isActivelyViewingEntity(curSelected) ? curSelected : null;
            const prevEntitiesSnapshot = entitiesRef.current;

            const applyResolvedTitles = (
              prevList: DirectoryEntity[],
              incomingList: DirectoryEntity[]
            ): DirectoryEntity[] => {
              const prevById = new Map(prevList.map((e) => [e.entity_id, e]));
              return incomingList.map((item) => {
                const prevItem = prevById.get(item.entity_id);
                const convId =
                  item.conversation_id || parseEntityCoordinates(item).conversation_id;
                const incomingTitle = (item.title || "").trim();
                let finalTitle = item.title;
                if (isGenericOrRawTitle(incomingTitle, convId)) {
                  const prevTitle = (prevItem?.title || "").trim();
                  const cachedTitle = nextResolved[item.entity_id]?.trim() || "";
                  if (prevTitle && !isGenericOrRawTitle(prevTitle, convId)) {
                    finalTitle = prevTitle;
                  } else if (cachedTitle && !isGenericOrRawTitle(cachedTitle, convId)) {
                    finalTitle = cachedTitle;
                  }
                }
                return finalTitle === item.title ? item : { ...item, title: finalTitle };
              });
            };

            const glitchRes = preserveBoardsOnPartialDirectoryGlitch(
              prevEntitiesSnapshot,
              dir,
              {
                forceRefresh: forceDirRefresh,
                skipMachines: boardGlitchGuardedMachinesRef.current,
              }
            );
            const effectiveDir = glitchRes.entities;
            boardGlitchGuardedMachinesRef.current = new Set(glitchRes.preservedMachines);
            if (glitchRes.preservedMachines.length > 0) {
              appendDiagLog(
                "WARN",
                "SYNC",
                `preserved cached boards for transient empty board slice (machines=${glitchRes.preservedMachines.join(",")})`
              );
            }

            const preservedEntityIds = collectPreservedEntityIds({
              selectedEntityId: selectedEntityRef.current,
              adoptedEntities: adoptedEntitiesRef.current,
              personalization: personalizationRef.current,
            });
            setEntities((prev) =>
              mergeDirectoryEntitiesPreservingFresherRealtime(
                prev,
                applyResolvedTitles(prev, effectiveDir),
                { activelyViewedEntityId, preservedEntityIds }
              )
            );
            const cachedMerged = mergeDirectoryEntitiesPreservingFresherRealtime(
              prevEntitiesSnapshot,
              applyResolvedTitles(prevEntitiesSnapshot, effectiveDir),
              { activelyViewedEntityId, preservedEntityIds }
            );
            saveCachedDirectoryEntities(cachedMerged);
            setPresenceByEntity((pPrev) =>
              reconcilePresenceWithDirectory(
                pPrev,
                prevEntitiesSnapshot,
                effectiveDir,
                activelyViewedEntityId
              )
            );

            if (resolvedChanged) {
              updatePersonalization({ resolved_titles: nextResolved }, { skipCloudSync: true });
            }
            if (!selectedEntityRef.current && dir[0]) {
              setSelectedEntityId(dir[0].entity_id);
            }
          }
        } catch (err) {
          if (isAbortError(err) || abortController.signal.aborted) {
            return;
          }
          appendDiagLog(
            "WARN",
            "SYNC",
            `fast-lane fetchDirectory failed (reason=${reason}, attempt=${retryAttempt}): ${
              err instanceof Error ? err.message : String(err)
            }`
          );
        } finally {
          if (refreshInFlightRef.current === fastLaneTask) {
            refreshInFlightRef.current = null;
          }
          if (dirRefreshAbortRef.current === abortController) {
            dirRefreshAbortRef.current = null;
          }
        }

        if (
          !dirSucceeded &&
          !abortController.signal.aborted &&
          (reason === "resume" || reason === "reconnected") &&
          appMountedRef.current &&
          clientRef.current === client &&
          dirRefreshGenRef.current === gen &&
          !isPageEffectivelyHidden()
        ) {
          const delayMs = computeResumeRetryDelayMs(retryAttempt);
          if (delayMs !== null) {
            const nextAttempt = retryAttempt + 1;
            clearDirRetryTimer();
            appendDiagLog(
              "INFO",
              "SYNC",
              `scheduling resume directory retry #${nextAttempt} in ${delayMs}ms (reason=${reason})`
            );
            dirRetryTimerRef.current = window.setTimeout(() => {
              dirRetryTimerRef.current = null;
              if (
                !appMountedRef.current ||
                clientRef.current !== client ||
                isPageHiddenRef.current ||
                isPageHidden()
              ) {
                pendingResumeSyncRef.current = true;
                return;
              }
              void refreshDirectoryAndStatusRef.current?.(client, forceDirRefresh, {
                reason,
                retryAttempt: nextAttempt,
              });
            }, delayMs);
          }
        }
      })();

      refreshInFlightRef.current = fastLaneTask;
      return fastLaneTask;
    },
    [applyRemoteProfile, clearDirRetryTimer, isActivelyViewingEntity, updatePersonalization]
  );
  refreshDirectoryAndStatusRef.current = refreshDirectoryAndStatus;

  const cacheResolvedTitleFromMessage = useCallback(
    (eid: string, msg: CleanMessageView) => {
      if (!eid.startsWith("conv:")) return;
      const isSelf =
        msg.origin_kind === "human_owner" || msg.from_peer === connectionRef.current.owner_peer_id;
      if (isSelf) return;
      // Never churn resolved_titles when owner already set a custom alias or directory carries an authoritative title/alias
      if (personalizationRef.current.entity_aliases?.[eid]?.trim()) return;
      const entityConvId = parseEntityCoordinates({ entity_id: eid }).conversation_id;
      const existingEntity = entitiesRef.current.find((e) => e.entity_id === eid);
      if (
        (existingEntity?.alias && existingEntity.alias.trim()) ||
        (existingEntity?.title && !isGenericOrRawTitle(existingEntity.title, entityConvId))
      ) {
        return;
      }
      const candidate = msg.sender_display?.title?.trim();
      if (!candidate || isGenericOrRawTitle(candidate, entityConvId)) return;
      const prev = personalizationRef.current.resolved_titles?.[eid];
      if (prev !== candidate) {
        updatePersonalization(
          {
            resolved_titles: sanitizeResolvedTitles({
              ...personalizationRef.current.resolved_titles,
              [eid]: candidate,
            }),
          },
          { skipCloudSync: true }
        );
      }
    },
    [updatePersonalization]
  );

  const convertBoardPostsToCleanMessages = useCallback(
    (entityId: string, machineId: string, boardId: string, rawPosts: BoardPostItem[]): CleanMessageView[] => {
      const ownerPeer = connectionRef.current.owner_peer_id;
      const ownerName = (personalizationRef.current.owner_display_name || "主人").trim() || "主人";
      const boardEntity = entitiesRef.current.find((e) => e.entity_id === entityId);
      const boardMembers = boardEntity?.members || [];
      const resolveCtx = {
        entities: entitiesRef.current,
        personalization: personalizationRef.current,
        ownerPeerId: ownerPeer,
      };

      return rawPosts.map((p, idx) => {
        const rawPost = p as unknown as Record<string, unknown>;
        const rawMeta =
          rawPost.meta && typeof rawPost.meta === "object"
            ? (rawPost.meta as Record<string, unknown>)
            : undefined;
        const resolvedActor = resolveBoardPostAuthor(p, boardMembers, resolveCtx);
        const authorRole = String(
          rawPost.origin_kind || rawPost.author_role || rawPost.author_kind || ""
        ).toLowerCase();
        const authorPeer = String(
          rawPost.author_peer || rawPost.from_peer || rawPost.author_id || ""
        );
        const isSelfPost =
          resolvedActor.isOwner ||
          authorRole === "human_owner" ||
          authorRole === "owner" ||
          (Boolean(ownerPeer) && authorPeer === ownerPeer) ||
          p.author_title === "主人" ||
          (Boolean(ownerName) && p.author_title === ownerName);
        const topMentions = Array.isArray(rawPost.mentions) ? rawPost.mentions : undefined;
        const topContextRefs = Array.isArray(rawPost.context_refs)
          ? rawPost.context_refs
          : undefined;
        const mergedMeta: Record<string, unknown> = {
          ...(rawMeta || {}),
          ...(p.attachments ? { attachments: p.attachments } : {}),
          ...(topMentions && !rawMeta?.mentions ? { mentions: topMentions } : {}),
          ...(topContextRefs && !rawMeta?.context_refs ? { context_refs: topContextRefs } : {}),
          ...(p.author_entity_id ? { author_entity_id: p.author_entity_id } : {}),
          ...(p.author_key ? { author_key: p.author_key } : {}),
          ...(p.author ? { author: p.author } : {}),
          ...(p.author_title ? { author_title: p.author_title } : {}),
        };
        return {
          msg_id: p.post_id || `board_${boardId}_${p.seq ?? p.floor ?? idx}`,
          dedupe_key: p.origin_client_post_id || p.post_id,
          target_entity: entityId,
          from_peer: isSelfPost
            ? ownerPeer || "P_owner"
            : p.author_entity_id || p.author_key || p.author_title || "成员",
          from_machine: resolvedActor.machineId || p.author_machine || machineId,
          origin_kind: isSelfPost ? "human_owner" : "agent_peer",
          created_at_ms: p.created_at_ms || (p.created_at ? Date.parse(p.created_at) : Date.now()),
          local_cursor_seq: p.seq ?? p.floor ?? idx + 1,
          op: "board_post",
          recipients: [entityId],
          floor_number: p.floor ?? p.seq ?? idx + 1,
          body: p.body || "",
          meta: mergedMeta,
          sender_display: {
            title: isSelfPost ? ownerName : resolvedActor.displayName,
            host: resolvedActor.host || p.author_host || (isSelfPost ? "owner" : "board"),
            machine_id: resolvedActor.machineId || p.author_machine || machineId,
          },
          states: [],
        };
      });
    },
    []
  );

  const loadMessagesForEntity = useCallback(
    async (entityId: string, beforeCursor?: number, jumpBoardSeq?: number) => {
      if (
        beforeCursor === undefined &&
        jumpBoardSeq === undefined &&
        isPageEffectivelyHidden()
      ) {
        pendingResumeSyncRef.current = true;
        return;
      }
      if (beforeCursor === undefined && jumpBoardSeq === undefined) {
        lastCurrentEntityMsgSyncRef.current = { eid: entityId, atMs: Date.now() };
      }
      const client = clientRef.current;
      const isInitialFetch = beforeCursor === undefined && jumpBoardSeq === undefined;
      if (isFriendEntityId(entityId)) {
        const reqSeq = isInitialFetch
          ? (historyLoadSeqByEntityRef.current[entityId] || 0) + 1
          : 0;
        if (isInitialFetch) {
          historyLoadSeqByEntityRef.current[entityId] = reqSeq;
          setEntityHistoryLoadState(entityId, "loading");
          setHistoryLoadErrorByEntity((prev) => {
            if (!(entityId in prev)) return prev;
            const copy = { ...prev };
            delete copy[entityId];
            return copy;
          });
        }
        const isLatestFriendReq = () =>
          isInitialFetch && historyLoadSeqByEntityRef.current[entityId] === reqSeq;
        if (beforeCursor !== undefined) setLoadingMore(true);
        try {
          const rawList = await social.socialClient.fetchFriendMessages(entityId, 60, beforeCursor);
          const list = rawList.map(normalizeIncomingCleanMessage);
          markMsgIdsObserved(
            entityId,
            list.map((m) => m.msg_id)
          );
          setMessagesByEntity((prev) => {
            const existing = prev[entityId] || [];
            const mergedMap = new Map<string, CleanMessageView>();
            const ordered = beforeCursor !== undefined ? [...list, ...existing] : [...existing, ...list];
            for (const m of ordered) {
              const cur = mergedMap.get(m.msg_id);
              mergedMap.set(m.msg_id, cur ? mergeCleanMessages(cur, m) : m);
            }
            const sorted = Array.from(mergedMap.values()).sort(
              (a, b) => a.created_at_ms - b.created_at_ms
            );
            messagesByEntityRef.current = { ...messagesByEntityRef.current, [entityId]: sorted };
            return { ...prev, [entityId]: sorted };
          });
          if (isLatestFriendReq()) {
            setEntityHistoryLoadState(entityId, "loaded");
          }
          setHasMoreByEntity((prev) => ({ ...prev, [entityId]: list.length >= 60 }));
          const newest = list.length > 0 ? list[list.length - 1] : null;
          if (newest && isActivelyViewingEntity(entityId)) {
            void social.socialClient
              .markFriendRead(entityId, newest.created_at_ms, newest.msg_id)
              .catch(() => {});
          }
        } catch (err) {
          if (isLatestFriendReq()) {
            if (isAbortError(err)) {
              if (historyLoadStateRef.current[entityId] === "loading") {
                setEntityHistoryLoadState(entityId, "idle");
              }
            } else {
              setEntityHistoryLoadState(entityId, "error");
              setHistoryLoadErrorByEntity((prev) => ({
                ...prev,
                [entityId]: formatHistoryLoadErrorMessage(err),
              }));
            }
          }
        } finally {
          if (beforeCursor !== undefined) setLoadingMore(false);
        }
        return;
      }
      if (!client || !client.hasCredentials()) {
        if (isInitialFetch && historyLoadStateRef.current[entityId] === "loading") {
          setEntityHistoryLoadState(entityId, "idle");
        }
        return;
      }
      const reqSeq = isInitialFetch
        ? (historyLoadSeqByEntityRef.current[entityId] || 0) + 1
        : 0;
      if (isInitialFetch) {
        historyLoadSeqByEntityRef.current[entityId] = reqSeq;
      }
      const isLatestInitialReq = () =>
        isInitialFetch && historyLoadSeqByEntityRef.current[entityId] === reqSeq;
      if (beforeCursor !== undefined) setLoadingMore(true);
      if (isInitialFetch) {
        setEntityHistoryLoadState(entityId, "loading");
        setHistoryLoadErrorByEntity((prev) => {
          if (!(entityId in prev)) return prev;
          const copy = { ...prev };
          delete copy[entityId];
          return copy;
        });
      }
      try {
        const boardMatch = /^board:([^:]+):(.+)$/.exec(entityId);
        if (boardMatch) {
          try {
            const boardEntity = entitiesRef.current.find((e) => e.entity_id === entityId);
            const knownLatestFloor =
              typeof boardEntity?.latest_floor === "number" && boardEntity.latest_floor > 0
                ? boardEntity.latest_floor
                : 0;

            let reqAfterSeq = 0;
            let reqLimit = 50;
            if (typeof jumpBoardSeq === "number" && jumpBoardSeq > 0) {
              reqAfterSeq = Math.max(0, jumpBoardSeq - 25);
              reqLimit = 50;
            } else if (beforeCursor !== undefined) {
              const targetEnd = Math.max(1, beforeCursor - 1);
              reqAfterSeq = Math.max(0, targetEnd - 50);
              reqLimit = Math.max(1, targetEnd - reqAfterSeq);
            } else if (knownLatestFloor > 50) {
              reqAfterSeq = Math.max(0, knownLatestFloor - 50);
              reqLimit = 50;
            }

            let res = await client.fetchBoardPosts(boardMatch[1], boardMatch[2], reqAfterSeq, reqLimit);
            let rawPosts = res.posts || res.items || [];

            // When latest_floor was stale/missing and >50 posts exist, chase forward to the latest tail
            if (beforeCursor === undefined && jumpBoardSeq === undefined && rawPosts.length >= 50) {
              let guardHops = 0;
              while (rawPosts.length >= 50 && guardHops < 6) {
                const lastSeq = rawPosts[rawPosts.length - 1]?.seq ?? rawPosts[rawPosts.length - 1]?.floor ?? 0;
                if (!lastSeq || lastSeq <= reqAfterSeq) break;
                const nextRes = await client.fetchBoardPosts(boardMatch[1], boardMatch[2], lastSeq, 50);
                const morePosts = nextRes.posts || nextRes.items || [];
                if (morePosts.length === 0) break;
                rawPosts = [...rawPosts, ...morePosts].slice(-50);
                reqAfterSeq = lastSeq;
                guardHops += 1;
                if (morePosts.length < 50) break;
              }
            }

            if (rawPosts.length > 0) {
              const converted = convertBoardPostsToCleanMessages(
                entityId,
                boardMatch[1],
                boardMatch[2],
                rawPosts
              );
              for (const item of converted) {
                if (item.dedupe_key) {
                  outboxRef.current?.suppressDeliveredByMessage(entityId, item.dedupe_key);
                }
              }
              let mergedOldestSeq = converted[0]?.local_cursor_seq ?? 1;
              setMessagesByEntity((prev) => {
                const existing = prev[entityId] || [];
                const map = new Map<string, CleanMessageView>();
                const ordered =
                  beforeCursor !== undefined
                    ? [...converted, ...existing]
                    : jumpBoardSeq !== undefined
                      ? [...existing, ...converted]
                      : [...existing, ...converted];
                for (const item of ordered) {
                  map.set(item.msg_id, item);
                }
                const sorted = Array.from(map.values()).sort(
                  (a, b) => (a.local_cursor_seq ?? a.created_at_ms) - (b.local_cursor_seq ?? b.created_at_ms)
                );
                mergedOldestSeq = sorted[0]?.local_cursor_seq ?? 1;
                return { ...prev, [entityId]: sorted };
              });
              if (isLatestInitialReq()) {
                setEntityHistoryLoadState(entityId, "loaded");
                setHistoryLoadErrorByEntity((prev) => {
                  if (!(entityId in prev)) return prev;
                  const copy = { ...prev };
                  delete copy[entityId];
                  return copy;
                });
                if (isCacheableHistoryEntityId(entityId)) {
                  const snapExisting = messagesByEntityRef.current[entityId] || [];
                  const boardCacheMap = new Map<string, CleanMessageView>();
                  for (const item of [...snapExisting, ...converted]) {
                    boardCacheMap.set(item.msg_id, item);
                  }
                  const boardSorted = Array.from(boardCacheMap.values()).sort(
                    (a, b) =>
                      (a.local_cursor_seq ?? a.created_at_ms) -
                      (b.local_cursor_seq ?? b.created_at_ms)
                  );
                  saveCachedMessagesForEntity(getThumbCacheScope(), entityId, boardSorted);
                }
              }
              setHasMoreByEntity((prev) => ({ ...prev, [entityId]: mergedOldestSeq > 1 }));
              return;
            }
            // Empty board confirmed by dedicated endpoint: finish cleanly without redundant fetchMessages RPC
            if (isLatestInitialReq()) {
              setEntityHistoryLoadState(entityId, "loaded");
              setHistoryLoadErrorByEntity((prev) => {
                if (!(entityId in prev)) return prev;
                const copy = { ...prev };
                delete copy[entityId];
                return copy;
              });
            }
            setHasMoreByEntity((prev) => ({ ...prev, [entityId]: false }));
            return;
          } catch (boardErr) {
            const isLegacyUnsupported =
              boardErr instanceof GatewayHttpError &&
              (boardErr.status === 404 || boardErr.status === 405 || boardErr.status === 501);
            if (!isLegacyUnsupported) {
              throw boardErr;
            }
            // Legacy Bridge without /boards/:m/:b/posts -> fall back to generic ring messages
          }
        }

        const res = await client.fetchMessages({
          target_entity: entityId === "owner:inbox" ? "P_owner" : entityId,
          before_cursor: beforeCursor,
          latest: beforeCursor === undefined,
          limit: 50,
          order: "asc",
        });
        if (res.handled_by_machine) {
          entityMessageSourceMachineRef.current[entityId] = res.handled_by_machine;
        }
        const rawFetched = (res.messages || []).filter((m) => !isInternalControlOrStagingLeakMessage(m));
        const fetched = (
          entityId === "owner:inbox"
            ? rawFetched.filter((m) => !shouldFilterOutOfInbox(m))
            : rawFetched
        ).map(normalizeIncomingCleanMessage);
        const extractMessageDedupeKey = (m: CleanMessageView): string | null => {
          if (typeof m.dedupe_key === "string" && m.dedupe_key.trim()) return m.dedupe_key.trim();
          const metaObj = m.meta && typeof m.meta === "object" ? m.meta : null;
          if (!metaObj) return null;
          for (const k of ["dedupe_key", "client_msg_id", "origin_client_post_id"] as const) {
            const v = metaObj[k];
            if (typeof v === "string" && v.trim()) return v.trim();
          }
          return null;
        };
        for (const m of fetched) {
          const dk = extractMessageDedupeKey(m);
          if (dk && !hasTerminalDeliveryFailureState(m)) {
            outboxRef.current?.suppressDeliveredByMessage(entityId, dk);
          }
          cacheResolvedTitleFromMessage(entityId, m);
          if (Array.isArray(m.states)) {
            for (const s of m.states) {
              if (isMeaningfulStateNote(s.note)) {
                if (s.stage === 5 && s.result === "done") {
                  msgDoneNotesRef.current = {
                    ...msgDoneNotesRef.current,
                    [m.msg_id]: s.note!.trim(),
                  };
                } else {
                  msgNotesRef.current = persistMsgNote(msgNotesRef.current, m.msg_id, s.note!);
                }
              }
            }
          }
        }

        markMsgIdsObserved(
          entityId,
          fetched.map((m) => m.msg_id)
        );
        setHasMoreByEntity((prev) => ({
          ...prev,
          [entityId]: res.has_more !== undefined ? Boolean(res.has_more) : rawFetched.length >= 50,
        }));
        setMessagesByEntity((prev) => {
          const existing = prev[entityId] || [];
          const existingById = new Map<string, CleanMessageView>();
          for (const em of existing) existingById.set(em.msg_id, em);

          const mergedMap = new Map<string, CleanMessageView>();
          for (const m of beforeCursor !== undefined ? [...fetched, ...existing] : [...existing, ...fetched]) {
            const prevMerged = mergedMap.get(m.msg_id);
            const combined = prevMerged ? mergeCleanMessages(prevMerged, m) : m;
            const enriched = mergeMessageWithCachedNote(
              existingById.get(m.msg_id),
              combined,
              msgNotesRef.current[m.msg_id],
              msgDoneNotesRef.current[m.msg_id] ?? null
            );
            mergedMap.set(m.msg_id, enriched);
          }
          const sorted = Array.from(mergedMap.values())
            .map((msg) => {
              if (entityId !== TRANSFER_ENTITY_ID || deletedTransferFileIdsRef.current.size === 0) {
                return msg;
              }
              const delSet = deletedTransferFileIdsRef.current;
              const rawMeta = (msg.meta || {}) as {
                attachments?: SafeAttachmentMeta[];
                voice?: { file_id?: string };
              };
              const atts = Array.isArray(rawMeta.attachments) ? rawMeta.attachments : null;
              const keptAtts = atts ? atts.filter((a) => !a.file_id || !delSet.has(a.file_id)) : null;
              const voiceDeleted = Boolean(rawMeta.voice?.file_id && delSet.has(rawMeta.voice.file_id));
              const attsChanged = Boolean(atts && keptAtts && keptAtts.length !== atts.length);
              if (!attsChanged && !voiceDeleted) return msg;
              const nextMeta: Record<string, unknown> = { ...(msg.meta || {}) };
              if (keptAtts) nextMeta.attachments = keptAtts;
              if (voiceDeleted) delete nextMeta.voice;
              const hasAnyContent =
                Boolean(msg.body.trim()) ||
                Boolean(keptAtts && keptAtts.length > 0) ||
                Boolean(nextMeta.voice);
              if (!hasAnyContent) return null;
              return { ...msg, meta: nextMeta };
            })
            .filter((msg): msg is CleanMessageView => msg !== null)
            .sort((a, b) => a.created_at_ms - b.created_at_ms);
          messagesByEntityRef.current = { ...messagesByEntityRef.current, [entityId]: sorted };
          return { ...prev, [entityId]: sorted };
        });
        if (isLatestInitialReq()) {
          setEntityHistoryLoadState(entityId, "loaded");
          setHistoryLoadErrorByEntity((prev) => {
            if (!(entityId in prev)) return prev;
            const copy = { ...prev };
            delete copy[entityId];
            return copy;
          });
          if (isCacheableHistoryEntityId(entityId)) {
            const snapExisting = messagesByEntityRef.current[entityId] || [];
            const existingById = new Map<string, CleanMessageView>();
            for (const em of snapExisting) existingById.set(em.msg_id, em);
            const cacheMap = new Map<string, CleanMessageView>();
            for (const m of [...snapExisting, ...fetched]) {
              const prevMerged = cacheMap.get(m.msg_id);
              const combined = prevMerged ? mergeCleanMessages(prevMerged, m) : m;
              cacheMap.set(
                m.msg_id,
                mergeMessageWithCachedNote(
                  existingById.get(m.msg_id),
                  combined,
                  msgNotesRef.current[m.msg_id],
                  msgDoneNotesRef.current[m.msg_id] ?? null
                )
              );
            }
            const delSet = deletedTransferFileIdsRef.current;
            const cacheSorted = Array.from(cacheMap.values())
              .map((msg) => {
                if (entityId !== TRANSFER_ENTITY_ID || delSet.size === 0) return msg;
                const rawMeta = (msg.meta || {}) as {
                  attachments?: SafeAttachmentMeta[];
                  voice?: { file_id?: string };
                };
                const atts = Array.isArray(rawMeta.attachments) ? rawMeta.attachments : null;
                const keptAtts = atts ? atts.filter((a) => !a.file_id || !delSet.has(a.file_id)) : null;
                const voiceDeleted = Boolean(rawMeta.voice?.file_id && delSet.has(rawMeta.voice.file_id));
                if (!(atts && keptAtts && keptAtts.length !== atts.length) && !voiceDeleted) return msg;
                const nextMeta: Record<string, unknown> = { ...(msg.meta || {}) };
                if (keptAtts) nextMeta.attachments = keptAtts;
                if (voiceDeleted) delete nextMeta.voice;
                if (!msg.body.trim() && (!keptAtts || keptAtts.length === 0) && !nextMeta.voice) {
                  return null;
                }
                return { ...msg, meta: nextMeta };
              })
              .filter((msg): msg is CleanMessageView => msg !== null)
              .sort((a, b) => a.created_at_ms - b.created_at_ms);
            saveCachedMessagesForEntity(getThumbCacheScope(), entityId, cacheSorted);
          }
        }

        // Backfill media-only sidebar preview (e.g. `[图片]`) when directory summary omitted meta
        if (beforeCursor === undefined && fetched.length > 0) {
          const latestMsg = fetched[fetched.length - 1];
          const derivedLatestPreview = deriveLastMessagePreview(latestMsg);
          if (derivedLatestPreview) {
            setEntities((prev) =>
              prev.map((e) => {
                if (e.entity_id !== entityId) return e;
                if (e.last_preview && e.last_preview.trim()) return e;
                return {
                  ...e,
                  last_preview: derivedLatestPreview,
                  last_message_at_ms: Math.max(e.last_message_at_ms ?? 0, latestMsg.created_at_ms),
                };
              })
            );
          }
        }

        // Hydrate persisted custom progress note OUTSIDE state updater when reopening app while peer is still processing
        if (beforeCursor === undefined && entityId !== TRANSFER_ENTITY_ID) {
          const existingList = messagesByEntityRef.current[entityId] || [];
          const existingById = new Map<string, CleanMessageView>();
          for (const em of existingList) existingById.set(em.msg_id, em);
          const mergedForHydrate = new Map<string, CleanMessageView>();
          for (const m of [...existingList, ...fetched]) {
            mergedForHydrate.set(
              m.msg_id,
              mergeMessageWithCachedNote(
                existingById.get(m.msg_id),
                m,
                msgNotesRef.current[m.msg_id],
                msgDoneNotesRef.current[m.msg_id] ?? null
              )
            );
          }
          const sortedForHydrate = Array.from(mergedForHydrate.values()).sort(
            (a, b) => a.created_at_ms - b.created_at_ms
          );
          messagesByEntityRef.current = {
            ...messagesByEntityRef.current,
            [entityId]: sortedForHydrate,
          };
          const hydrated = deriveTrailingProcessingNote(
            sortedForHydrate,
            connectionRef.current.owner_peer_id
          );
          if (hydrated) {
            const nowMs = Date.now();
            setPresenceByEntity((pPrev) => {
              const cur = pPrev[entityId];
              if (cur?.custom_note && cur.text === hydrated.text) return pPrev;
              if (
                cur &&
                cur.phase !== "thinking" &&
                cur.phase !== "typing" &&
                cur.phase !== "queued" &&
                cur.phase !== "idle"
              ) {
                return pPrev;
              }
              return {
                ...pPrev,
                [entityId]: {
                  phase: cur?.phase === "typing" ? "typing" : "thinking",
                  text: hydrated.text,
                  updated_at_ms: Math.max(cur?.updated_at_ms || 0, nowMs),
                  last_msg_id: hydrated.msgId,
                  custom_note: true,
                },
              };
            });
          } else if (isLatestMessageFromAgent(sortedForHydrate, connectionRef.current.owner_peer_id)) {
            const curPresence = presenceRef.current[entityId];
            const shouldClear = shouldClearPresenceOnHistoryAgentTail({
              messages: sortedForHydrate,
              ownerPeerId: connectionRef.current.owner_peer_id,
              curPresence,
            });
            if (shouldClear) {
              setPresenceByEntity((pPrev) => {
                const cur = pPrev[entityId];
                if (!cur || cur.phase === "idle") return pPrev;
                const copy = { ...pPrev };
                delete copy[entityId];
                return copy;
              });
              setRunStateByEntity((rPrev) => {
                const cur = rPrev[entityId];
                if (!cur || !isRunStateActive(cur)) return rPrev;
                return {
                  ...rPrev,
                  [entityId]: { ...cur, phase: "idle", can_stop: false, updated_at_ms: Date.now() },
                };
              });
              markEntityNotRunning(entityId);
            } else if (!curPresence) {
              markEntityNotRunning(entityId);
            }
          } else {
            const curPresence = presenceRef.current[entityId];
            if (
              shouldClearStaleActivePresenceFromHistory({
                messages: sortedForHydrate,
                ownerPeerId: connectionRef.current.owner_peer_id,
                curPresence,
              })
            ) {
              setPresenceByEntity((pPrev) => {
                if (!pPrev[entityId]) return pPrev;
                const copy = { ...pPrev };
                delete copy[entityId];
                return copy;
              });
              setRunStateByEntity((rPrev) => {
                const cur = rPrev[entityId];
                if (!cur || !isRunStateActive(cur)) return rPrev;
                return {
                  ...rPrev,
                  [entityId]: { ...cur, phase: "idle", can_stop: false, updated_at_ms: Date.now() },
                };
              });
              markEntityNotRunning(entityId);
            }
          }
        }
        const maxCursor = rawFetched.reduce(
          (acc, m) => Math.max(acc, m.local_cursor_seq ?? 0),
          res.newest_cursor || res.next_cursor || 0
        );
        const latestFetchedMsg = rawFetched.length > 0 ? rawFetched[rawFetched.length - 1] : null;
        if ((maxCursor > 0 || latestFetchedMsg) && isActivelyViewingEntity(entityId)) {
          const cursorOwnerMachine =
            res.handled_by_machine ||
            entityMessageSourceMachineRef.current[entityId] ||
            undefined;
          const presenceSnap = machinePresenceRef.current;
          const activeOnlineMachines = presenceSnap.onlineMachines;
          const boundTarget = extractEntityMachineId(entityId);
          const primaryPeer = presenceSnap.onlinePeers.find(
            (p) => p.is_primary === true && activeOnlineMachines.includes(p.machine_id)
          );
          const expectedReadMachine =
            boundTarget && activeOnlineMachines.includes(boundTarget)
              ? boundTarget
              : primaryPeer?.machine_id || activeOnlineMachines[0] || undefined;
          const omitCursorSeq = Boolean(
            presenceSnap.known &&
              cursorOwnerMachine &&
              (!activeOnlineMachines.includes(cursorOwnerMachine) ||
                (expectedReadMachine && expectedReadMachine !== cursorOwnerMachine))
          );
          void client.markRead(entityId, maxCursor, {
            readUntilTsMs: latestFetchedMsg?.created_at_ms,
            readMsgId: latestFetchedMsg?.msg_id,
            sourceMachine: cursorOwnerMachine,
            omitCursorSeq,
          });
        }
      } catch (err) {
        if (isAbortError(err)) {
          if (isLatestInitialReq()) {
            if (historyLoadStateRef.current[entityId] === "loading") {
              setEntityHistoryLoadState(entityId, "idle");
            }
            if (
              selectedEntityRef.current === entityId &&
              transportConnectedRef.current &&
              !isPageEffectivelyHidden()
            ) {
              if (historyAbortRetryTimerRef.current !== null) {
                window.clearTimeout(historyAbortRetryTimerRef.current);
              }
              historyAbortRetryTimerRef.current = window.setTimeout(() => {
                historyAbortRetryTimerRef.current = null;
                if (
                  selectedEntityRef.current === entityId &&
                  historyLoadStateRef.current[entityId] === "idle" &&
                  transportConnectedRef.current &&
                  !isPageEffectivelyHidden()
                ) {
                  void loadMessagesForEntity(entityId);
                }
              }, 350);
            }
          }
        } else {
          appendDiagLog(
            "WARN",
            "HISTORY",
            `loadMessagesForEntity(${entityId}) failed: ${err instanceof Error ? err.message : String(err)}`
          );
          if (isLatestInitialReq()) {
            setEntityHistoryLoadState(entityId, "error");
            setHistoryLoadErrorByEntity((prev) => ({
              ...prev,
              [entityId]: formatHistoryLoadErrorMessage(err),
            }));
          }
        }
      } finally {
        if (beforeCursor !== undefined) setLoadingMore(false);
      }
    },
    [
      cacheResolvedTitleFromMessage,
      convertBoardPostsToCleanMessages,
      getThumbCacheScope,
      isActivelyViewingEntity,
      markEntityNotRunning,
      setEntityHistoryLoadState,
    ]
  );

  const machineDisplayNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const dev of remoteDevices) {
      if (dev.machine_id && dev.display_name) {
        map[dev.machine_id] = dev.display_name;
      }
    }
    return map;
  }, [remoteDevices]);

  const connectedGatewayMachineRef = useRef<string>("");

  const handleOutboxItemDelivered = useCallback(
    (ev: OutboxDeliveredEvent) => {
      const eid = ev.item.targetEntityId;
      if (!eid) return;
      if (ev.message) {
        const itemMeta = ev.item.meta && typeof ev.item.meta === "object" ? ev.item.meta : {};
        const serverMeta = ev.message.meta && typeof ev.message.meta === "object" ? ev.message.meta : {};
        const mergedDeliveredMeta: Record<string, unknown> = mergeCleanMessageMeta(
          itemMeta,
          serverMeta
        );
        // Fallback for older Bridges that don't echo `client_created_at_ms` back from POST /messages
        const validatedDeliveredClientTs = resolveValidClientCreatedAtMs(
          mergedDeliveredMeta,
          Number.isFinite(ev.item.createdAtMs) ? Math.floor(ev.item.createdAtMs) : 0
        );
        if (
          Number.isSafeInteger(validatedDeliveredClientTs) &&
          validatedDeliveredClientTs >= 1_577_836_800_000
        ) {
          mergedDeliveredMeta.client_created_at_ms = validatedDeliveredClientTs;
        }
        const itemVoice =
          itemMeta.voice && typeof itemMeta.voice === "object"
            ? (itemMeta.voice as Record<string, unknown>)
            : null;
        const serverVoice =
          serverMeta.voice && typeof serverMeta.voice === "object"
            ? (serverMeta.voice as Record<string, unknown>)
            : null;
        if (itemVoice || serverVoice) {
          const mergedVoice: Record<string, unknown> = {
            ...(itemVoice || {}),
            ...(serverVoice || {}),
          };
          if (typeof mergedVoice.file_id !== "string" || !mergedVoice.file_id.trim()) {
            const voiceAtt = (ev.item.attachments || []).find(
              (a) => a.role === "voice" && a.uploadedFileId
            );
            if (voiceAtt?.uploadedFileId) {
              mergedVoice.file_id = voiceAtt.uploadedFileId;
            }
          }
          mergedDeliveredMeta.voice = mergedVoice;
        }
        const finalMsg: CleanMessageView = normalizeIncomingCleanMessage({
          ...ev.message,
          in_reply_to: ev.message.in_reply_to || ev.item.inReplyTo || null,
          meta: mergedDeliveredMeta,
        });
        markMsgIdsObserved(eid, [finalMsg.msg_id]);
        {
          const curSnap = messagesByEntityRef.current[eid] || [];
          const snapRes = upsertCleanMessageInList(curSnap, finalMsg);
          if (snapRes.changed) {
            messagesByEntityRef.current = {
              ...messagesByEntityRef.current,
              [eid]: snapRes.list,
            };
          }
        }
        setMessagesByEntity((prev) => {
          const list = prev[eid] || [];
          const upRes = upsertCleanMessageInList(list, finalMsg);
          if (!upRes.changed) return prev;
          return {
            ...prev,
            [eid]: upRes.list,
          };
        });
        setEntities((prev) =>
          prev.map((e) =>
            e.entity_id === eid
              ? {
                  ...e,
                  last_preview: deriveLastMessagePreview(finalMsg) || "[附件]",
                  last_message_at_ms: Math.max(e.last_message_at_ms ?? 0, finalMsg.created_at_ms),
                  last_activity_ms: Math.max(e.last_activity_ms ?? 0, finalMsg.created_at_ms),
                }
              : e
          )
        );
      } else if (eid.startsWith("board:")) {
        void loadMessagesForEntity(eid);
      }
      if (eid === TRANSFER_ENTITY_ID) {
        setTransferSyncVersion((v) => v + 1);
        void clientRef.current?.fetchStorageStats().then((st) => {
          if (st) setBackendStorage(st);
        });
      }
      if (eid.startsWith("conv:") && ev.message) {
        setPresenceByEntity((prev) => {
          const cur = prev[eid];
          if (
            cur &&
            cur.last_msg_id === ev.message!.msg_id &&
            (cur.phase === "thinking" || cur.phase === "typing" || cur.phase === "done_no_reply")
          ) {
            return prev;
          }
          return {
            ...prev,
            [eid]: {
              phase: "queued",
              text: "已自动补投至目标电脑，等待对方查收...",
              updated_at_ms: Date.now(),
              last_msg_id: ev.message!.msg_id,
            },
          };
        });
      }
    },
    [loadMessagesForEntity]
  );

  const outbox = useOutboxController({
    clientRef,
    authToken: connection.auth_token || "",
    connected: transportConnected,
    socialConnected: social.socialConnected,
    machinePresence,
    entities,
    machineNames: machineDisplayNames,
    getThumbCacheScope,
    createThumbnailBlob: (blob) => createPersistentThumbBlob(blob),
    fetchRemoteForwardBlob: async ({ attachment, signal }) => {
      const fetcher = fetchShareItemAsBrowserFileRef.current;
      if (!fetcher) {
        throw new Error("转发拉取模块尚未就绪");
      }
      const src = attachment.remoteSource;
      if (!src) {
        throw new Error(`待转发附件「${attachment.name}」缺少来源信息`);
      }
      const syntheticItem: IncomingShareFileItem = {
        id: attachment.id,
        name: attachment.name,
        mime_type: attachment.mimeType || "application/octet-stream",
        size_bytes: attachment.sizeBytes,
        url: src.url,
        ...(src.sourceUrl ? { source_url: src.sourceUrl } : {}),
        ...(src.fileId ? { file_id: src.fileId } : {}),
        ...(src.sourceScope ? { source_scope: src.sourceScope } : {}),
        is_image:
          Boolean(src.isImage) ||
          /^image\//i.test(attachment.mimeType || ""),
      };
      return fetcher(syntheticItem, signal);
    },
    onItemDelivered: handleOutboxItemDelivered,
    onUploadProgress: (progress, item) => {
      applyUploadProgressSnapshot(progress, {
        outboxItemId: item.id,
        entityId: item.targetEntityId,
      });
    },
    onToast: showSocialToast,
  });
  outboxRef.current = outbox;
  socialClientRef.current = social.socialClient;

  if (!socialPendingQueueRef.current) {
    socialPendingQueueRef.current = createSocialPendingQueue({
      fetchRemoteBlob: async (source, att, signal) => {
        const fetcher = fetchShareItemAsBrowserFileRef.current;
        if (!fetcher) {
          throw new Error("附件拉取模块尚未就绪");
        }
        const syntheticItem: IncomingShareFileItem = {
          id: att.id,
          name: att.name,
          mime_type: att.mimeType || "application/octet-stream",
          size_bytes: att.sizeBytes,
          url: source.url,
          ...(source.sourceUrl ? { source_url: source.sourceUrl } : {}),
          ...(source.fileId ? { file_id: source.fileId } : {}),
          ...(source.sourceScope ? { source_scope: source.sourceScope } : {}),
          is_image: Boolean(source.isImage) || /^image\//i.test(att.mimeType || ""),
        };
        return fetcher(syntheticItem, signal, {
          maxBytes: FRIEND_MAX_UPLOAD_BYTES,
          limitErrorMessage: `好友端到端加密单文件上限 32 MiB，「${att.name}」超出限额，请改发至文件传输助手`,
        });
      },
      uploadSocialAttachment: async (file, name, entityId, signal) => {
        const uploader = handleUploadFileRef.current;
        if (!uploader) {
          throw new Error("好友附件加密上传模块尚未就绪");
        }
        return uploader(file, name, {
          targetEntityId: entityId,
          signal,
        });
      },
      sendFriendMessage: async (params) => {
        const sc = socialClientRef.current;
        if (!sc) {
          throw new Error("好友加密通道尚未就绪");
        }
        return sc.sendFriendMessage(params);
      },
      onUpsertOptimisticMessage: (entityId, rawMsg) => {
        if (!appMountedRef.current) return;
        const normalized = normalizeIncomingCleanMessage(rawMsg);
        const curSnap = messagesByEntityRef.current[entityId] || [];
        const snapRes = upsertCleanMessageInList(curSnap, normalized);
        if (snapRes.changed) {
          messagesByEntityRef.current = {
            ...messagesByEntityRef.current,
            [entityId]: snapRes.list,
          };
        }
        setMessagesByEntity((prev) => {
          const list = prev[entityId] || [];
          const upRes = upsertCleanMessageInList(list, normalized);
          if (!upRes.changed) return prev;
          return { ...prev, [entityId]: upRes.list };
        });
        setEntities((prev) =>
          prev.map((e) =>
            e.entity_id === entityId
              ? {
                  ...e,
                  last_preview: deriveLastMessagePreview(normalized, normalized.body) || "[附件]",
                  last_message_at_ms: Math.max(e.last_message_at_ms ?? 0, normalized.created_at_ms),
                  last_activity_ms: Math.max(e.last_activity_ms ?? 0, normalized.created_at_ms),
                }
              : e
          )
        );
      },
      onReplaceOptimisticMessage: (entityId, tempMsgId, rawFinalMsg) => {
        if (!appMountedRef.current) return;
        const finalMsg = normalizeIncomingCleanMessage(rawFinalMsg);
        markMsgIdsObserved(entityId, [finalMsg.msg_id]);
        const curSnap = (messagesByEntityRef.current[entityId] || []).filter(
          (m) => m.msg_id !== tempMsgId
        );
        const snapRes = upsertCleanMessageInList(curSnap, finalMsg);
        messagesByEntityRef.current = {
          ...messagesByEntityRef.current,
          [entityId]: snapRes.list,
        };
        setMessagesByEntity((prev) => {
          const filtered = (prev[entityId] || []).filter((m) => m.msg_id !== tempMsgId);
          const upRes = upsertCleanMessageInList(filtered, finalMsg);
          return { ...prev, [entityId]: upRes.list };
        });
        setEntities((prev) =>
          prev.map((e) =>
            e.entity_id === entityId
              ? {
                  ...e,
                  last_preview: deriveLastMessagePreview(finalMsg, finalMsg.body) || "[附件]",
                  last_message_at_ms: Math.max(e.last_message_at_ms ?? 0, finalMsg.created_at_ms),
                  last_activity_ms: Math.max(e.last_activity_ms ?? 0, finalMsg.created_at_ms),
                }
              : e
          )
        );
      },
      onRemoveOptimisticMessage: (entityId, tempMsgId) => {
        if (!appMountedRef.current) return;
        const curSnap = messagesByEntityRef.current[entityId] || [];
        if (curSnap.some((m) => m.msg_id === tempMsgId)) {
          messagesByEntityRef.current = {
            ...messagesByEntityRef.current,
            [entityId]: curSnap.filter((m) => m.msg_id !== tempMsgId),
          };
        }
        setMessagesByEntity((prev) => {
          const list = prev[entityId] || [];
          if (!list.some((m) => m.msg_id === tempMsgId)) return prev;
          return { ...prev, [entityId]: list.filter((m) => m.msg_id !== tempMsgId) };
        });
      },
      onDiscardStagedAttachment: (fileId) => {
        socialClientRef.current?.discardStagedAttachment(fileId);
      },
      onClearStagedAttachments: () => {
        socialClientRef.current?.clearStagedAttachments();
      },
      onJobError: (_entityId, errorMessage) => {
        if (!appMountedRef.current) return;
        showSocialToastRef.current(`发送失败：${errorMessage}`);
      },
    });
  }

  // Strictly purge in-memory social E2EE pending jobs, staged Base64, optimistic bubbles & composer blobs on account switch or unmount
  useEffect(() => {
    const queue = socialPendingQueueRef.current;
    return () => {
      queue?.clearAll();
      if (appMountedRef.current) {
        setMessagesByEntity((prev) => {
          let changed = false;
          const next: Record<string, CleanMessageView[]> = {};
          for (const [eid, list] of Object.entries(prev)) {
            const filtered = list.filter((m) => !isSocialPendingMessageId(m.msg_id));
            if (filtered.length !== list.length) changed = true;
            next[eid] = filtered;
          }
          if (changed) {
            messagesByEntityRef.current = next;
          }
          return changed ? next : prev;
        });
        setPendingUploadsByEntity((prev) => {
          let changed = false;
          const next: Record<string, PendingUpload[]> = {};
          for (const [eid, list] of Object.entries(prev)) {
            if (isFriendEntityId(eid) || isRoomEntityId(eid)) {
              changed = true;
              for (const u of list) {
                if (u.previewUrl && u.previewUrl.startsWith("blob:")) {
                  try {
                    URL.revokeObjectURL(u.previewUrl);
                  } catch {
                    // ignore revoke errors
                  }
                }
              }
              continue;
            }
            next[eid] = list;
          }
          return changed ? next : prev;
        });
      }
    };
  }, [social.selfUid]);

  const effectiveEntities = useMemo(
    () =>
      synthesizeOfflineRequiredEntities(entities, outbox.items, pureSocialMode, {
        adoptedEntities,
        selectedEntityId,
        personalization,
      }),
    [adoptedEntities, entities, outbox.items, personalization, pureSocialMode, selectedEntityId]
  );

  // Never trap mobile users on a blank wallpaper if mobileInChat is active with no selected entity ID
  useEffect(() => {
    if (mobileInChat && !selectedEntityId) {
      setMobileInChat(false);
    }
  }, [mobileInChat, selectedEntityId]);

  const handleForceReconnect = useCallback(
    async (reason = "manual") => {
      const client = clientRef.current;
      if (!client) return;
      client.forceReconnect(reason);
      window.setTimeout(() => {
        if (clientRef.current === client && client.hasCredentials()) {
          void refreshDirectoryAndStatus(client);
          const curEid = selectedEntityRef.current;
          if (curEid) {
            void loadMessagesForEntity(curEid);
          }
        }
      }, 1200);
    },
    [loadMessagesForEntity, refreshDirectoryAndStatus]
  );

  const handleSyncDiagnosticLogs = useCallback(
    async (note?: string): Promise<{ ok: boolean; message: string }> => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        return { ok: false, message: "当前尚未连接网关，连上网关后可一键将诊断日志同步到本机电脑" };
      }
      const runtime = await getAppRuntimeInfo();
      const nativeReport = getAndroidDiagnosticReport(note || "manual_sync");
      const crashTrace = nativeReport?.crash_trace || nativeReport?.last_crash || null;
      const endpointSummary = connectionRef.current.endpoints.map((ep) => ({
        label: ep.label || "",
        mode: ep.mode || "http",
        node_id: ep.node_id || undefined,
        scheme: /^https:/i.test(ep.url) ? "https" : "http",
        has_pin: Boolean(ep.cert_sha256),
      }));
      const sections: string[] = [];
      if (nativeReport?.logs && nativeReport.logs.trim()) {
        sections.push("=== ANDROID NATIVE LOGS ===\n" + nativeReport.logs.trim());
      }
      const feLogs = formatFrontendDiagLogs();
      if (feLogs) {
        sections.push("=== FRONTEND LOGS ===\n" + feLogs);
      }
      let combinedLogs = sections.join("\n\n");
      const MAX_LOGS_CHARS = 340_000;
      if (combinedLogs.length > MAX_LOGS_CHARS) {
        combinedLogs = "...(older logs truncated)\n" + combinedLogs.slice(combinedLogs.length - MAX_LOGS_CHARS);
      }
      const payload: Record<string, unknown> = {
        device_id: nativeReport?.device_id || `${runtime.platform}_local`,
        platform: runtime.platform,
        app_version: runtime.version,
        version_code: runtime.versionCode ?? nativeReport?.version_code ?? null,
        os: runtime.os || (runtime.platform === "android" ? `Android API ${runtime.sdk ?? "?"}` : "web"),
        sdk: runtime.sdk ?? nativeReport?.sdk ?? null,
        model: runtime.model || nativeReport?.model || null,
        reason: note || "manual_sync",
        has_crash: Boolean(nativeReport?.has_pending_crash || crashTrace),
        crash_trace: crashTrace,
        logs: combinedLogs || "(empty diagnostic buffer)",
        extra: {
          connected: connectedRef.current,
          connection_detail: connectionDetailRef.current,
          endpoint_count: endpointSummary.length,
          endpoints_summary: endpointSummary,
          native_connection_state: nativeReport?.connection_state || null,
          collected_at_ms: Date.now(),
        },
      };
      const res = await client.uploadDiagnosticLogs(payload);
      if (res.ok) {
        if (nativeReport?.has_pending_crash) {
          markAndroidCrashReportUploaded();
        }
        const fileTag = res.saved_file ? `（已存为 ${res.saved_file}）` : "";
        return {
          ok: true,
          message: `诊断与网络日志已同步到本机电脑${fileTag}`,
        };
      }
      return {
        ok: false,
        message: res.error || "诊断日志上传失败，请稍后重试",
      };
    },
    []
  );

  // Manage gateway client lifecycle & realtime WebSocket events
  useEffect(() => {
    if (!booted) return;
    const client = new CatLinkGatewayClient(connection);
    clientRef.current = client;
    connectedRef.current = false;
    transportConnectedRef.current = false;
    setTransportConnected(false);
    pendingDisconnectDetailRef.current = "";
    setConnected(false);

    const clearDisconnectGraceTimer = () => {
      if (disconnectGraceTimerRef.current !== null) {
        window.clearTimeout(disconnectGraceTimerRef.current);
        disconnectGraceTimerRef.current = null;
      }
      pendingDisconnectDetailRef.current = "";
    };

    const commitDisconnectedUiState = (detailText: string) => {
      connectedRef.current = false;
      setConnected(false);
      setConnectionDetail(detailText);
      connectedGatewayMachineRef.current = "";
      setRemoteDevicesError(null);
      setMachinePresence((prev) => resetMachinePresenceOnDisconnect(prev));
      setPresenceByEntity((prev) => retainCustomPresenceOnDisconnect(prev));
      setRunStateByEntity((prev) => {
        const hasActive = Object.values(prev).some((r) => isRunStateActive(r));
        return hasActive ? {} : prev;
      });
    };

    const offConn = client.onConnectionChange((isOk, detail) => {
      const wasTransportConnected = transportConnectedRef.current;
      const wasUiConnected = connectedRef.current;
      transportConnectedRef.current = isOk;
      setTransportConnected(isOk);

      if (!isOk) {
        if (shouldDeferTransientDisconnect(detail, wasUiConnected)) {
          // Smooth brief mobile Wi-Fi <-> 4G handovers (typically 300-500ms) so the UI header,
          // online dots, and active processing bubble never flicker or vanish/re-pop.
          pendingDisconnectDetailRef.current = detail;
          if (disconnectGraceTimerRef.current === null) {
            appendDiagLog(
              "INFO",
              "CONN",
              `deferring transient disconnect UI for ${TRANSIENT_DISCONNECT_GRACE_MS}ms (${detail})`
            );
            disconnectGraceTimerRef.current = window.setTimeout(() => {
              disconnectGraceTimerRef.current = null;
              const finalDetail = pendingDisconnectDetailRef.current || detail;
              pendingDisconnectDetailRef.current = "";
              if (!appMountedRef.current || clientRef.current !== client) return;
              if (!transportConnectedRef.current) {
                commitDisconnectedUiState(finalDetail);
              }
            }, TRANSIENT_DISCONNECT_GRACE_MS);
          }
          return;
        }
        clearDisconnectGraceTimer();
        commitDisconnectedUiState(detail);
        return;
      }

      const recoveredWithinGrace = disconnectGraceTimerRef.current !== null && wasUiConnected;
      clearDisconnectGraceTimer();
      connectedRef.current = true;
      setConnected(true);
      setConnectionDetail(detail);

      if (!wasTransportConnected || recoveredWithinGrace) {
        void outboxRef.current?.reconcileNativeBackgroundTasks().finally(() => {
          void outboxRef.current?.flushAll("transport_reconnected");
        });
      }

      if (detectPlatform() === "android") {
        const snap = getAndroidOnlineMachinesSnapshot();
        if (snap) {
          const lanActive = Boolean(getAndroidConnectionState()?.lan_connected);
          setMachinePresence((prev) =>
            applyAndroidSnapshotToMachinePresence(prev, snap, lanActive)
          );
        }
      }
      if (isPageHiddenRef.current || isPageHidden()) {
        pendingResumeSyncRef.current = true;
        if (
          detectPlatform() === "tauri" &&
          !desktopColdBootSyncedRef.current &&
          entitiesRef.current.length === 0
        ) {
          void refreshDirectoryAndStatus(client, false, { reason: "reconnected" });
        }
      } else {
        const refreshReason: DirectoryRefreshReason =
          !wasUiConnected || !wasTransportConnected ? "reconnected" : "normal";
        void refreshDirectoryAndStatus(client, false, { reason: refreshReason });
        const curEid = selectedEntityRef.current;
        if (curEid) {
          void loadMessagesForEntity(curEid);
        }
        // Auto-upload any unuploaded Android crash stack silently once connection is healthy
        if (!autoCrashUploadedRef.current && detectPlatform() === "android") {
          const nativeReport = getAndroidDiagnosticReport("auto_crash_upload");
          const crashTrace = nativeReport?.crash_trace || nativeReport?.last_crash || null;
          if (nativeReport?.has_pending_crash || crashTrace) {
            autoCrashUploadedRef.current = true;
            const autoSections: string[] = [];
            if (nativeReport?.logs && nativeReport.logs.trim()) {
              autoSections.push("=== ANDROID NATIVE LOGS ===\n" + nativeReport.logs.trim());
            }
            const feLogs = formatFrontendDiagLogs();
            if (feLogs) {
              autoSections.push("=== FRONTEND LOGS ===\n" + feLogs);
            }
            let autoLogs = autoSections.join("\n\n");
            if (autoLogs.length > 340_000) {
              autoLogs = "...(older logs truncated)\n" + autoLogs.slice(autoLogs.length - 340_000);
            }
            void client
              .uploadDiagnosticLogs({
                device_id: nativeReport?.device_id || "android_local",
                platform: "android",
                app_version: nativeReport?.app_version || nativeReport?.version || APP_FALLBACK_VERSION,
                version_code: nativeReport?.version_code ?? null,
                os: `Android API ${nativeReport?.sdk ?? "?"}`,
                sdk: nativeReport?.sdk ?? null,
                model: nativeReport?.model || null,
                reason: "auto_crash_upload",
                has_crash: true,
                crash_trace: crashTrace,
                logs: autoLogs || "(auto crash upload)",
                extra: {
                  connected: true,
                  connection_detail: detail,
                  native_connection_state: nativeReport?.connection_state || null,
                  collected_at_ms: Date.now(),
                },
              })
              .then((res) => {
                if (res.ok) {
                  markAndroidCrashReportUploaded();
                  appendDiagLog("INFO", "DIAG", "auto-uploaded pending Android crash report");
                } else {
                  autoCrashUploadedRef.current = false;
                }
              })
              .catch(() => {
                autoCrashUploadedRef.current = false;
              });
          }
        }
      }
    });

    const offEv = client.onEvent((ev: GatewayRealtimeEvent) => {
      if (ev.type === "hello" && ev.data) {
        const st = ev.data as GatewayStatusSnapshot;
        if (typeof st.machine_id === "string" && st.machine_id.trim()) {
          connectedGatewayMachineRef.current = st.machine_id.trim();
        }
        setGatewayStatus(st);
        setMachinePresence((prev) => applyStatusToMachinePresence(prev, st, "lan_ws"));
        void refreshDirectoryAndStatus(client);
        if (!isPageHiddenRef.current && !isPageHidden() && client.hasCredentials()) {
          void refreshRemoteDevicesNow(client, { silent: true });
        }
      } else if (ev.type === "machine_presence" && ev.data) {
        const payload = ev.data as MachinePresenceEventPayload;
        const prevPresence = machinePresenceRef.current;
        const nextPresence = applyMachinePresenceEvent(prevPresence, payload);
        const hasNewlyOnlineMachine = nextPresence.onlineMachines.some(
          (m) => !prevPresence.onlineMachines.includes(m)
        );
        const presenceChanged =
          normalizeOnlineMachinesKey(prevPresence.onlineMachines) !==
          normalizeOnlineMachinesKey(nextPresence.onlineMachines);
        setMachinePresence(nextPresence);
        if ((payload.online === true || hasNewlyOnlineMachine) && client.hasCredentials()) {
          void refreshDirectoryAndStatus(client, false);
        }
        if (presenceChanged && client.hasCredentials()) {
          if (isPageEffectivelyHidden()) {
            pendingResumeSyncRef.current = true;
          } else {
            void refreshRemoteDevicesNow(client, { silent: true });
          }
        }
      } else if ((ev.type === "message" || ev.type === "owner_notification") && ev.data) {
        const msg = normalizeIncomingCleanMessage(ev.data as CleanMessageView);
        if (isInternalControlOrStagingLeakMessage(msg)) {
          return;
        }
        const convMeta =
          typeof msg.meta?.conversation_entity === "string" ? msg.meta.conversation_entity : "";
        const logicalMeta =
          typeof msg.meta?.logical_entity === "string" ? msg.meta.logical_entity : "";
        const isTransferMsg =
          convMeta === TRANSFER_ENTITY_ID ||
          logicalMeta === TRANSFER_ENTITY_ID ||
          msg.target_entity === TRANSFER_ENTITY_ID;
        if (
          ev.type === "owner_notification" &&
          (isTransferMsg || (convMeta && (convMeta.startsWith("conv:") || convMeta.startsWith("board:"))))
        ) {
          return;
        }
        if (isTransferMsg) {
          setTransferSyncVersion((v) => v + 1);
        }
        let eid = isTransferMsg
          ? TRANSFER_ENTITY_ID
          : ev.type === "owner_notification"
            ? "owner:inbox"
            : convMeta && (convMeta.startsWith("conv:") || convMeta.startsWith("board:"))
              ? convMeta
              : msg.target_entity;
        if (eid === "P_owner") {
          eid = "owner:inbox";
        }

        cacheResolvedTitleFromMessage(eid, msg);

        if (msg.op === "dm_recall" && msg.msg_id) {
          applySocialRecallToMessages({
            entity_id: eid,
            msg_id: msg.msg_id,
            body: msg.body,
          });
          return;
        }
        if (isFriendEntityId(eid) || isRoomEntityId(eid)) {
          const wsSocialDedupe =
            (typeof msg.dedupe_key === "string" && msg.dedupe_key.trim()) ||
            (typeof msg.meta?.dedupe_key === "string" && msg.meta.dedupe_key.trim()) ||
            "";
          if (wsSocialDedupe) {
            socialPendingQueueRef.current?.reconcileDeliveredByDedupeKey(eid, wsSocialDedupe, msg);
          }
        }
        const alreadyObserved = Boolean(seenMsgIdsByEntityRef.current[eid]?.has(msg.msg_id));
        markMsgIdsObserved(eid, [msg.msg_id]);
        const curListSnap = messagesByEntityRef.current[eid] || [];
        const snapUpsert = upsertCleanMessageInList(curListSnap, msg);
        if (snapUpsert.changed) {
          messagesByEntityRef.current = {
            ...messagesByEntityRef.current,
            [eid]: snapUpsert.list,
          };
        }
        setMessagesByEntity((prev) => {
          const list = prev[eid] || [];
          const upRes = upsertCleanMessageInList(list, msg);
          if (!upRes.changed) return prev;
          return {
            ...prev,
            [eid]: upRes.list,
          };
        });
        if (alreadyObserved || !snapUpsert.inserted) return;
        {
          const wsMeta = msg.meta && typeof msg.meta === "object" ? msg.meta : null;
          const wsDedupeKey =
            (typeof msg.dedupe_key === "string" && msg.dedupe_key.trim()) ||
            (wsMeta && typeof wsMeta.dedupe_key === "string" && wsMeta.dedupe_key.trim()) ||
            (wsMeta && typeof wsMeta.client_msg_id === "string" && wsMeta.client_msg_id.trim()) ||
            (wsMeta && typeof wsMeta.origin_client_post_id === "string" && wsMeta.origin_client_post_id.trim()) ||
            "";
          if (wsDedupeKey && !hasTerminalDeliveryFailureState(msg)) {
            outboxRef.current?.suppressDeliveredByMessage(eid, wsDedupeKey);
          }
        }

        const isSelf = isOwnerMessage(
          msg,
          connectionRef.current.owner_peer_id,
          social.selfUid
        );
        if (!isSelf) {
          setPresenceByEntity((prev) => {
            if (!prev[eid]) return prev;
            const copy = { ...prev };
            delete copy[eid];
            return copy;
          });
          setRunStateByEntity((prev) => {
            const cur = prev[eid];
            if (!cur || !isRunStateActive(cur)) return prev;
            return {
              ...prev,
              [eid]: { ...cur, phase: "idle", can_stop: false, updated_at_ms: Date.now() },
            };
          });
        }

        if (!isSelf && personalizationRef.current.hidden_from_messages.includes(eid)) {
          updatePersonalization(
            {
              hidden_from_messages: personalizationRef.current.hidden_from_messages.filter(
                (id) => id !== eid
              ),
            },
            { skipCloudSync: true }
          );
        }

        const isViewing = isActivelyViewingEntity(eid);
        const notifyMode = getEffectiveNotifyMode(
          eid,
          personalizationRef.current,
          new Set(connectionRef.current.muted_entities)
        );
        const shouldCountUnread =
          eid !== TRANSFER_ENTITY_ID && !isSelf && !isViewing && notifyMode !== "mute";
        if (isViewing && !isSelf) {
          if (isFriendEntityId(eid)) {
            void social.socialClient
              .markFriendRead(eid, msg.created_at_ms, msg.msg_id)
              .catch(() => {});
          } else if ((msg.local_cursor_seq ?? 0) > 0 || msg.created_at_ms > 0) {
            const cursorOwnerMachine =
              connectedGatewayMachineRef.current ||
              entityMessageSourceMachineRef.current[eid] ||
              undefined;
            const presenceSnap = machinePresenceRef.current;
            const onlineMachines = presenceSnap.onlineMachines;
            const boundTarget = extractEntityMachineId(eid);
            const primaryPeer = presenceSnap.onlinePeers.find(
              (p) => p.is_primary === true && onlineMachines.includes(p.machine_id)
            );
            const expectedReadMachine =
              boundTarget && onlineMachines.includes(boundTarget)
                ? boundTarget
                : primaryPeer?.machine_id || onlineMachines[0] || undefined;
            const omitCursorSeq = Boolean(
              presenceSnap.known &&
                cursorOwnerMachine &&
                (!onlineMachines.includes(cursorOwnerMachine) ||
                  (expectedReadMachine && expectedReadMachine !== cursorOwnerMachine))
            );
            void client.markRead(eid, msg.local_cursor_seq ?? 0, {
              readUntilTsMs: msg.created_at_ms,
              readMsgId: msg.msg_id,
              sourceMachine: cursorOwnerMachine,
              omitCursorSeq,
            });
          }
        }

        setEntities((prev) => {
          const exists = prev.some((e) => e.entity_id === eid);
          if (!exists) {
            const coords = parseEntityCoordinates({
              entity_id: eid,
              machine_id: msg.sender_display?.machine_id || msg.from_machine,
              host: msg.sender_display?.host,
            });
            const rawSenderTitle = msg.sender_display?.title?.trim() || "";
            const safeDynamicTitle =
              rawSenderTitle && !isGenericOrRawTitle(rawSenderTitle, coords.conversation_id)
                ? rawSenderTitle
                : getFriendlyDisplayTitle(
                    {
                      entity_id: eid,
                      title: rawSenderTitle || eid,
                      conversation_id: coords.conversation_id,
                      machine_id: coords.machine_id,
                      host: coords.host,
                    },
                    personalizationRef.current
                  );
            return [
              {
                entity_id: eid,
                title:
                  eid === TRANSFER_ENTITY_ID
                    ? "文件传输助手"
                    : eid === "owner:inbox"
                      ? "主人通知收件箱"
                      : safeDynamicTitle,
                kind:
                  eid === TRANSFER_ENTITY_ID
                    ? "transfer"
                    : eid === "owner:inbox"
                      ? "inbox"
                      : isFriendEntityId(eid)
                        ? "friend"
                        : isRoomEntityId(eid)
                          ? "room"
                          : eid.startsWith("L_board") || eid.startsWith("board:")
                            ? "board"
                            : "conversation",
                machine_id: isFriendEntityId(eid) || isRoomEntityId(eid) ? undefined : coords.machine_id,
                host: isFriendEntityId(eid) || isRoomEntityId(eid) ? undefined : coords.host,
                conversation_id: isFriendEntityId(eid) || isRoomEntityId(eid) ? undefined : coords.conversation_id,
                peer_uid: isFriendEntityId(eid)
                  ? parseDmPeerUid(eid, social.selfUid) || undefined
                  : undefined,
                board_id: coords.board_id,
                online: true,
                unread_count: shouldCountUnread ? 1 : 0,
                last_preview: deriveLastMessagePreview(msg) || "[附件]",
                last_message_at_ms: msg.created_at_ms,
                last_activity_ms: msg.created_at_ms,
              },
              ...prev,
            ];
          }
          return prev.map((e) =>
            e.entity_id === eid
              ? {
                  ...e,
                  running: isSelf ? e.running : false,
                  last_preview: deriveLastMessagePreview(msg) || "[附件]",
                  last_message_at_ms: Math.max(e.last_message_at_ms ?? 0, msg.created_at_ms),
                  last_activity_ms: Math.max(e.last_activity_ms ?? 0, msg.created_at_ms),
                  unread_count:
                    eid === TRANSFER_ENTITY_ID
                      ? 0
                      : shouldCountUnread
                        ? (e.unread_count ?? 0) + 1
                        : isViewing
                          ? 0
                          : e.unread_count ?? 0,
                }
              : e
          );
        });

        if (
          !isSelf &&
          !isViewing &&
          connectionRef.current.notifications_enabled &&
          personalizationRef.current.global_notify_mode !== "dnd" &&
          notifyMode === "notify"
        ) {
          const existingEntity = entitiesRef.current.find((e) => e.entity_id === eid);
          const coords = parseEntityCoordinates({
            entity_id: eid,
            machine_id:
              existingEntity?.machine_id || msg.sender_display?.machine_id || msg.from_machine,
            host: existingEntity?.host || msg.sender_display?.host,
            conversation_id: existingEntity?.conversation_id,
          });
          const rawSenderTitle = msg.sender_display?.title?.trim() || "";
          const safeFromPeer =
            msg.from_peer && !isGenericOrRawTitle(msg.from_peer, coords.conversation_id)
              ? msg.from_peer
              : "";
          const preferredTitle =
            rawSenderTitle && !isGenericOrRawTitle(rawSenderTitle, coords.conversation_id)
              ? rawSenderTitle
              : existingEntity?.title || safeFromPeer || eid;
          const title = getFriendlyDisplayTitle(
            {
              entity_id: eid,
              title: preferredTitle,
              alias: existingEntity?.alias,
              conversation_id: coords.conversation_id,
              machine_id: coords.machine_id,
              host: coords.host,
            },
            personalizationRef.current
          );
          const bodyText = personalizationRef.current.show_notif_preview
            ? msg.body || "收到一条新附件消息"
            : "收到一条新消息";
          if (
            shouldPlayForegroundMessageSound({
              soundEnabled: personalizationRef.current.sound_enabled,
              documentVisible:
                typeof document === "undefined" || document.visibilityState === "visible",
              systemAudioSilenced: isAndroidSystemNotificationSilenced(),
              messageCreatedAtMs: msg.created_at_ms,
            })
          ) {
            playSoftNotificationChime(
              personalizationRef.current.sound_preset,
              personalizationRef.current.custom_sound_data_url
            );
          }
          void pushDesktopNotification(title, bodyText);
        }
      } else if (ev.type === "state_update" && ev.data) {
        const st = ev.data as StateTrackEntry;
        const targetEid = st.target_entity === "P_owner" ? "owner:inbox" : st.target_entity;
        const isAutoReplyCleared = isReplyClearedDoneState(st);
        const isDoneState = st.stage === 5 && st.result === "done";
        if (st.msg_id && isMeaningfulStateNote(st.note)) {
          if (isDoneState) {
            msgDoneNotesRef.current = {
              ...msgDoneNotesRef.current,
              [st.msg_id]: st.note!.trim(),
            };
          } else {
            msgNotesRef.current = persistMsgNote(msgNotesRef.current, st.msg_id, st.note!);
          }
        }
        const alreadyReplied =
          Boolean(targetEid && targetEid !== TRANSFER_ENTITY_ID) &&
          st.stage === 5 &&
          st.result === "done" &&
          hasAgentReplyAfterMessage(
            messagesByEntityRef.current[targetEid],
            st.msg_id,
            connectionRef.current.owner_peer_id
          );
        const fallbackCachedNote = isDoneState
          ? msgDoneNotesRef.current[st.msg_id]
          : msgNotesRef.current[st.msg_id];
        const effectiveState: StateTrackEntry =
          isAutoReplyCleared || alreadyReplied
            ? { ...st, note: "对方已回复" }
            : st.msg_id && !isMeaningfulStateNote(st.note) && fallbackCachedNote
              ? { ...st, note: fallbackCachedNote }
              : st;
        setMessagesByEntity((prev) => {
          const list = prev[targetEid];
          if (!list) return prev;
          const updated = mergeMessageStateUpdate(list, effectiveState);
          return updated === list ? prev : { ...prev, [targetEid]: updated };
        });
        if (targetEid && targetEid !== TRANSFER_ENTITY_ID) {
          const now = Date.now();
          setPresenceByEntity((prev) => {
            const cur = prev[targetEid];
            const nextState = reducePresenceFromStateUpdate(cur, effectiveState, now);
            if (!nextState || nextState === cur) return prev;
            return {
              ...prev,
              [targetEid]: nextState,
            };
          });
          if (st.stage === 5 && (st.result === "done" || st.result === "failed")) {
            markEntityNotRunning(targetEid);
          }
        }
      } else if (ev.type === "presence_update" && ev.data) {
        const d = ev.data as {
          entity_id?: string;
          phase?: EntityPresenceState["phase"];
          text?: string;
          updated_at_ms?: number;
        };
        if (d.entity_id && d.entity_id !== TRANSFER_ENTITY_ID && d.phase) {
          const eid = d.entity_id;
          // When rich `conversation_run_state` is active for this entity, avoid legacy `presence_update` clobbering it
          const activeRun = runStateByEntityRef.current[eid];
          if (
            activeRun &&
            isRunStateActive(activeRun) &&
            Date.now() - activeRun.updated_at_ms < 20_000
          ) {
            return;
          }
          const effectivePhase =
            d.phase === "done_no_reply" &&
            isLatestMessageFromAgent(messagesByEntityRef.current[eid], connectionRef.current.owner_peer_id)
              ? "idle"
              : d.phase;
          setPresenceByEntity((prev) => {
            let cur = prev[eid];
            if (
              (!cur || cur.phase === "idle" || !cur.custom_note) &&
              (effectivePhase === "thinking" || effectivePhase === "typing" || effectivePhase === "queued")
            ) {
              const hydrated = deriveTrailingProcessingNote(
                messagesByEntityRef.current[eid],
                connectionRef.current.owner_peer_id
              );
              if (hydrated) {
                cur = {
                  phase: "thinking",
                  text: hydrated.text,
                  updated_at_ms: Date.now(),
                  last_msg_id: hydrated.msgId,
                  custom_note: true,
                };
              }
            }
            const nextState = reducePresenceFromPresenceUpdate(
              cur,
              {
                phase: effectivePhase,
                text: effectivePhase === "idle" && d.phase === "done_no_reply" ? "对方已回复" : d.text,
                updated_at_ms: d.updated_at_ms,
              },
              Date.now()
            );
            if (nextState === cur && prev[eid] === cur) return prev;
            return {
              ...prev,
              [eid]: nextState,
            };
          });
          if (
            effectivePhase === "idle" ||
            effectivePhase === "done_no_reply" ||
            effectivePhase === "offline"
          ) {
            markEntityNotRunning(eid);
          }
        }
      } else if (ev.type === "message_delta" && ev.data) {
        const delta = normalizeMessageDeltaEvent(ev.data);
        if (delta && delta.entity_id) {
          const eid = delta.entity_id === "P_owner" ? "owner:inbox" : delta.entity_id;
          const matchedEntity = entitiesRef.current.find((e) => e.entity_id === eid) || null;
          const prevList = messagesByEntityRef.current[eid] || [];
          const { nextList, applied } = applyMessageDeltaToList(prevList, delta, matchedEntity);
          if (applied) {
            messagesByEntityRef.current = { ...messagesByEntityRef.current, [eid]: nextList };
            const updatedMsg = nextList.find((m) => m.msg_id === delta.msg_id);
            const latestPreviewText = updatedMsg?.body || "";
            setMessagesByEntity((prev) => {
              const cur = prev[eid] || [];
              const res = applyMessageDeltaToList(cur, delta, matchedEntity);
              return res.applied ? { ...prev, [eid]: res.nextList } : prev;
            });
            if (latestPreviewText) {
              setEntities((prev) =>
                prev.map((e) =>
                  e.entity_id === eid
                    ? {
                        ...e,
                        last_preview: latestPreviewText.slice(0, 160),
                        last_message_at_ms: Math.max(
                          e.last_message_at_ms ?? 0,
                          delta.updated_at_ms || Date.now()
                        ),
                        last_activity_ms: Math.max(
                          e.last_activity_ms ?? 0,
                          delta.updated_at_ms || Date.now()
                        ),
                      }
                    : e
                )
              );
            }
          }
          if (delta.status === "final" || delta.status === "aborted") {
            setRunStateByEntity((prev) => {
              const cur = prev[eid];
              if (!cur || !isRunStateActive(cur)) return prev;
              return {
                ...prev,
                [eid]: {
                  ...cur,
                  phase: "idle",
                  can_stop: false,
                  updated_at_ms: Date.now(),
                },
              };
            });
            setPresenceByEntity((prev) => {
              if (!prev[eid]) return prev;
              const copy = { ...prev };
              delete copy[eid];
              return copy;
            });
            markEntityNotRunning(eid);
          }
        }
      } else if (ev.type === "message_upsert" && ev.data) {
        const raw = ev.data as Partial<CleanMessageView> & {
          message_id?: string;
          entity_id?: string;
        };
        const msgId = String(raw.msg_id || raw.message_id || "").trim();
        const rawEid = String(raw.target_entity || raw.entity_id || "").trim();
        if (msgId && rawEid) {
          const eid = rawEid === "P_owner" ? "owner:inbox" : rawEid;
          const normalizedMsg: CleanMessageView = {
            msg_id: msgId,
            dedupe_key: typeof raw.dedupe_key === "string" && raw.dedupe_key.trim() ? raw.dedupe_key.trim() : undefined,
            target_entity: eid,
            from_peer: raw.from_peer || "agent_peer",
            from_machine: raw.from_machine || "local",
            origin_kind: raw.origin_kind || "agent_peer",
            created_at_ms: raw.created_at_ms || Date.now(),
            local_cursor_seq: raw.local_cursor_seq,
            op: raw.op || "chat",
            source: raw.source,
            recipients: Array.isArray(raw.recipients) ? raw.recipients : [],
            in_reply_to: raw.in_reply_to,
            floor_number: raw.floor_number,
            body: typeof raw.body === "string" ? raw.body : "",
            meta: raw.meta && typeof raw.meta === "object" ? raw.meta : {},
            sender_display: raw.sender_display || {
              title:
                raw.from_peer && !isGenericOrRawTitle(raw.from_peer)
                  ? raw.from_peer
                  : "",
              host: "",
              machine_id: raw.from_machine || "local",
            },
            states: Array.isArray(raw.states) ? raw.states : [],
          };
          if (!isInternalControlOrStagingLeakMessage(normalizedMsg)) {
            const nextListSnap = applyMessageUpsertToList(
              messagesByEntityRef.current[eid] || [],
              normalizedMsg
            );
            messagesByEntityRef.current = { ...messagesByEntityRef.current, [eid]: nextListSnap };
            setMessagesByEntity((prev) => ({
              ...prev,
              [eid]: applyMessageUpsertToList(prev[eid] || [], normalizedMsg),
            }));
            {
              const uMeta = normalizedMsg.meta && typeof normalizedMsg.meta === "object" ? normalizedMsg.meta : null;
              const uDedupeKey =
                (typeof normalizedMsg.dedupe_key === "string" && normalizedMsg.dedupe_key.trim()) ||
                (uMeta && typeof uMeta.dedupe_key === "string" && uMeta.dedupe_key.trim()) ||
                (uMeta && typeof uMeta.client_msg_id === "string" && uMeta.client_msg_id.trim()) ||
                (uMeta && typeof uMeta.origin_client_post_id === "string" && uMeta.origin_client_post_id.trim()) ||
                "";
              if (uDedupeKey && !hasTerminalDeliveryFailureState(normalizedMsg)) {
                outboxRef.current?.suppressDeliveredByMessage(eid, uDedupeKey);
              }
            }
            const streamSt = normalizedMsg.meta?.stream_status;
            const isTerminalAgentUpsert =
              normalizedMsg.origin_kind !== "human_owner" && streamSt !== "streaming";
            setEntities((prev) =>
              prev.map((e) =>
                e.entity_id === eid
                  ? {
                      ...e,
                      running: isTerminalAgentUpsert ? false : e.running,
                      last_preview: deriveLastMessagePreview(normalizedMsg) || "[附件]",
                      last_message_at_ms: Math.max(
                        e.last_message_at_ms ?? 0,
                        normalizedMsg.created_at_ms
                      ),
                      last_activity_ms: Math.max(
                        e.last_activity_ms ?? 0,
                        normalizedMsg.created_at_ms
                      ),
                    }
                  : e
              )
            );
            if (isTerminalAgentUpsert) {
              setPresenceByEntity((prev) => {
                if (!prev[eid]) return prev;
                const copy = { ...prev };
                delete copy[eid];
                return copy;
              });
              setRunStateByEntity((prev) => {
                const cur = prev[eid];
                if (!cur || !isRunStateActive(cur)) return prev;
                return {
                  ...prev,
                  [eid]: { ...cur, phase: "idle", can_stop: false, updated_at_ms: Date.now() },
                };
              });
            }
          }
        }
      } else if (ev.type === "conversation_run_state" && ev.data) {
        const rs = normalizeRunStateEvent(ev.data);
        if (rs && rs.entity_id && rs.entity_id !== TRANSFER_ENTITY_ID) {
          const eid = rs.entity_id === "P_owner" ? "owner:inbox" : rs.entity_id;
          const normalizedRs: ConversationRunStateEvent = { ...rs, entity_id: eid };
          setRunStateByEntity((prev) => ({ ...prev, [eid]: normalizedRs }));
          setPresenceByEntity((prev) => ({
            ...prev,
            [eid]: runStateToPresence(normalizedRs),
          }));
          if (!isRunStateActive(normalizedRs)) {
            markEntityNotRunning(eid);
          }
        }
      } else if (ev.type === "interactive_prompt" && ev.data) {
        const prompt = parseInteractivePrompt(ev.data);
        if (prompt) {
          const eid =
            (prompt.entity_id === "P_owner" ? "owner:inbox" : prompt.entity_id) ||
            selectedEntityRef.current;
          if (eid) {
            const upsertPrompt = (cur: CleanMessageView[]): CleanMessageView[] => {
              // 1. Match by explicit msg_id first
              if (prompt.msg_id) {
                const idx = cur.findIndex((m) => m.msg_id === prompt.msg_id);
                if (idx >= 0) {
                  const next = [...cur];
                  next[idx] = {
                    ...cur[idx],
                    meta: { ...(cur[idx].meta || {}), interactive_prompt: prompt },
                  };
                  return next;
                }
              }
              // 2. Match any existing message already carrying this prompt_id (prevents duplicate cards when msg_id is omitted on update)
              const byPromptIdx = cur.findIndex((m) => {
                const existing = parseInteractivePrompt(m.meta?.interactive_prompt, m.msg_id);
                return Boolean(existing && existing.prompt_id === prompt.prompt_id);
              });
              if (byPromptIdx >= 0) {
                const next = [...cur];
                next[byPromptIdx] = {
                  ...cur[byPromptIdx],
                  meta: { ...(cur[byPromptIdx].meta || {}), interactive_prompt: prompt },
                };
                return next;
              }
              // 3. Create synthetic prompt card bubble
              const syntheticId = prompt.msg_id || `prompt_${prompt.prompt_id}`;
              const matchedEnt = entitiesRef.current.find((e) => e.entity_id === eid);
              const syntheticMsg: CleanMessageView = {
                msg_id: syntheticId,
                target_entity: eid,
                from_peer: "agent_prompt",
                from_machine: matchedEnt?.machine_id || "local",
                origin_kind: "agent_peer",
                created_at_ms: Date.now(),
                op: "chat",
                source: "direct_agent",
                recipients: [],
                body: "",
                meta: { interactive_prompt: prompt },
                sender_display: {
                  title: matchedEnt?.title || "Agent",
                  host: matchedEnt?.host || "",
                  machine_id: matchedEnt?.machine_id || "local",
                },
                states: [],
              };
              return [...cur, syntheticMsg];
            };
            const nextSnap = upsertPrompt(messagesByEntityRef.current[eid] || []);
            messagesByEntityRef.current = { ...messagesByEntityRef.current, [eid]: nextSnap };
            setMessagesByEntity((prev) => ({
              ...prev,
              [eid]: upsertPrompt(prev[eid] || []),
            }));
          }
        }
      } else if (ev.type === "agent_block_upsert" && ev.data) {
        const blkEvent = normalizeAgentBlockUpsertEvent(ev.data);
        if (blkEvent && blkEvent.entity_id && blkEvent.entity_id !== TRANSFER_ENTITY_ID) {
          const eid = blkEvent.entity_id === "P_owner" ? "owner:inbox" : blkEvent.entity_id;
          const normalizedEvt = { ...blkEvent, entity_id: eid };
          const matchedEntity = entitiesRef.current.find((e) => e.entity_id === eid);
          const nextSnap = applyAgentBlockUpsertToList(
            messagesByEntityRef.current[eid] || [],
            normalizedEvt,
            matchedEntity
          );
          messagesByEntityRef.current = { ...messagesByEntityRef.current, [eid]: nextSnap };
          setMessagesByEntity((prev) => ({
            ...prev,
            [eid]: applyAgentBlockUpsertToList(prev[eid] || [], normalizedEvt, matchedEntity),
          }));
        }
      } else if (ev.type === "profile_sync" && ev.data) {
        const raw = ev.data as { profile?: OwnerProfileSyncPayload } & Partial<OwnerProfileSyncPayload>;
        const payload = raw.profile || (raw as OwnerProfileSyncPayload);
        if (payload && typeof payload === "object") {
          applyRemoteProfile(payload);
        }
      } else if (ev.type === "profile_sync_invalidated") {
        // Lightweight folded signal from Android BackgroundEventBuffer when an oversized profile_sync arrived in bg
        const activeClient = clientRef.current;
        if (activeClient && activeClient.hasCredentials()) {
          void syncIncrementalAvatars().then((avRes) => {
            const avatarsSupported = avRes.probedSupport === "supported";
            return activeClient
              .fetchOwnerProfileSync({ omitAvatars: avatarsSupported })
              .then((res) => {
                if (res.supported && res.profile) {
                  applyRemoteProfile(res.profile, { forceAvatarsSeparate: avatarsSupported });
                }
              })
              .catch(() => {});
          });
        }
      } else if (ev.type === "profile_avatars_updated" && ev.data) {
        const d = ev.data as {
          bg_oversized_folded?: boolean;
          items?: Array<{
            entity_id?: string;
            data_url?: string;
            sha256?: string;
            updated_at_ms?: number;
            deleted?: boolean;
          }>;
        };
        const items = Array.isArray(d.items) ? d.items : [];
        if (d.bg_oversized_folded && items.length === 0) {
          profileAvatarsV1SupportedRef.current = true;
          if (clientRef.current?.hasCredentials()) {
            void syncIncrementalAvatars();
          }
        } else if (items.length > 0) {
          profileAvatarsV1SupportedRef.current = true;
          const nextMeta: LocalAvatarSyncMetaMap = { ...avatarSyncMetaRef.current };
          const toPullKeys: string[] = [];
          const applyItems: Array<{ entity_id: string; data_url?: string; deleted: boolean; updated_at_ms: number; sha256: string }> = [];
          for (const rawItem of items) {
            const eid = typeof rawItem?.entity_id === "string" ? rawItem.entity_id.trim() : "";
            if (!eid) continue;
            const ts = Number(rawItem.updated_at_ms || Date.now());
            const sha = typeof rawItem.sha256 === "string" ? rawItem.sha256 : "";
            const del = Boolean(rawItem.deleted);
            const localEntry = nextMeta[eid];
            if (localEntry && localEntry.dirty && localEntry.updated_at_ms > ts) {
              continue;
            }
            if (del) {
              applyItems.push({ entity_id: eid, deleted: true, updated_at_ms: ts, sha256: "" });
              nextMeta[eid] = { updated_at_ms: ts, deleted: true };
            } else if (typeof rawItem.data_url === "string" && rawItem.data_url.startsWith("data:image/")) {
              const safeUrl = sanitizeRasterImageDataUrl(rawItem.data_url);
              if (safeUrl) {
                applyItems.push({ entity_id: eid, data_url: safeUrl, deleted: false, updated_at_ms: ts, sha256: sha });
                nextMeta[eid] = {
                  updated_at_ms: ts,
                  local_digest: computeLocalAvatarFingerprint(safeUrl),
                  ...(sha ? { remote_sha256: sha } : {}),
                };
              }
            } else {
              toPullKeys.push(eid);
            }
          }
          avatarSyncMetaRef.current = nextMeta;
          saveLocalAvatarSyncMeta(nextMeta);
          if (applyItems.length > 0) {
            setPersonalization((prev) => {
              const nextAv = { ...(prev.entity_avatars || {}) };
              let changed = false;
              for (const it of applyItems) {
                if (it.deleted) {
                  if (it.entity_id in nextAv) {
                    delete nextAv[it.entity_id];
                    changed = true;
                  }
                } else if (it.data_url && nextAv[it.entity_id] !== it.data_url) {
                  nextAv[it.entity_id] = it.data_url;
                  changed = true;
                }
              }
              if (!changed) return prev;
              const nextState: UiPersonalization = { ...prev, entity_avatars: nextAv };
              personalizationRef.current = nextState;
              void saveStoredState({ connection: connectionRef.current, personalization: nextState });
              return nextState;
            });
          }
          if (toPullKeys.length > 0 && clientRef.current?.hasCredentials()) {
            void syncIncrementalAvatars();
          }
        }
      } else if (ev.type === "read_sync" && ev.data) {
        const d = ev.data as { entity_id?: string };
        const eid = d.entity_id === "P_owner" ? "owner:inbox" : d.entity_id;
        if (eid) {
          setEntities((prev) =>
            prev.map((e) => (e.entity_id === eid ? { ...e, unread_count: 0 } : e))
          );
        }
      } else if (ev.type === "conversation_pref_updated" && ev.data) {
        const d = ev.data as { entity_id?: string; muted?: boolean; pinned?: boolean };
        if (d.entity_id) {
          const eid = d.entity_id;
          setEntities((prev) =>
            prev.map((e) =>
              e.entity_id === eid
                ? { ...e, muted: d.muted ?? e.muted, pinned: d.pinned ?? e.pinned }
                : e
            )
          );
          if (typeof d.muted === "boolean") {
            const cur =
              (detectPlatform() === "android" ? reloadAndroidConnectionConfig() : null) ??
              connectionRef.current;
            const nextMuted = d.muted
              ? Array.from(new Set([...cur.muted_entities, eid]))
              : cur.muted_entities.filter((id) => id !== eid);
            const nextConn = { ...cur, muted_entities: nextMuted };
            connectionRef.current = nextConn;
            setConnection(nextConn);
            void saveStoredState({ connection: nextConn, personalization: personalizationRef.current });
            const curMode = personalizationRef.current.entity_notify_modes?.[eid];
            if (!d.muted && (curMode === "quiet" || curMode === "mute")) {
              updatePersonalization(
                { entity_notify_modes: { ...personalizationRef.current.entity_notify_modes, [eid]: "notify" } },
                { skipCloudSync: true }
              );
            } else if (d.muted && (!curMode || curMode === "notify")) {
              updatePersonalization(
                { entity_notify_modes: { ...personalizationRef.current.entity_notify_modes, [eid]: "quiet" } },
                { skipCloudSync: true }
              );
            }
          }
          if (typeof d.pinned === "boolean") {
            const curPinned = personalizationRef.current.pinned_entities || [];
            const hasPinned = curPinned.includes(eid);
            if (d.pinned && !hasPinned) {
              updatePersonalization({ pinned_entities: [eid, ...curPinned] }, { skipCloudSync: true });
            } else if (!d.pinned && hasPinned) {
              updatePersonalization(
                { pinned_entities: curPinned.filter((id) => id !== eid) },
                { skipCloudSync: true }
              );
            }
          }
        }
      } else if (ev.type === "transfer_item_deleted") {
        const deletedIds = extractDeletedTransferFileIds(ev);
        if (deletedIds.length > 0) {
          const delSet = new Set(deletedIds);
          for (const fid of deletedIds) {
            deletedTransferFileIdsRef.current.add(fid);
          }
          if (deletedTransferFileIdsRef.current.size > 500) {
            const recent = Array.from(deletedTransferFileIdsRef.current).slice(-400);
            deletedTransferFileIdsRef.current = new Set(recent);
          }
          const matchesDeletedFile = (urlKey: string) =>
            deletedIds.some((fid) => urlKey.includes(`/api/v1/files/${encodeURIComponent(fid)}`));
          const evictedA = imageCacheRef.current.deleteByPredicate(matchesDeletedFile);
          const evictedB = origImageCacheRef.current.deleteByPredicate(matchesDeletedFile);
          const activeScope = getThumbCacheScope();
          if (activeScope) {
            for (const fid of deletedIds) {
              void deleteThumbFromDiskCache(fid, activeScope).catch(() => {});
              void deleteOfflineMediaItem(fid, activeScope).catch(() => {});
            }
          }
          if (evictedA > 0 || evictedB > 0) {
            setImageCacheBytes(
              imageCacheRef.current.stats().approxBytes + origImageCacheRef.current.stats().approxBytes
            );
          }
          setMessagesByEntity((prev) => {
            const list = prev[TRANSFER_ENTITY_ID];
            if (!list || list.length === 0) return prev;
            let changed = false;
            const nextList: CleanMessageView[] = [];
            for (const m of list) {
              const rawMeta = (m.meta || {}) as {
                attachments?: SafeAttachmentMeta[];
                voice?: { file_id?: string };
              };
              const atts = Array.isArray(rawMeta.attachments) ? rawMeta.attachments : null;
              const kept = atts ? atts.filter((a) => !a.file_id || !delSet.has(a.file_id)) : null;
              const voiceDeleted = Boolean(rawMeta.voice?.file_id && delSet.has(rawMeta.voice.file_id));
              const attsChanged = Boolean(atts && kept && kept.length !== atts.length);
              if (!attsChanged && !voiceDeleted) {
                nextList.push(m);
                continue;
              }
              changed = true;
              const nextMeta: Record<string, unknown> = { ...(m.meta || {}) };
              if (kept) nextMeta.attachments = kept;
              if (voiceDeleted) delete nextMeta.voice;
              if ((!kept || kept.length === 0) && !nextMeta.voice && !m.body.trim()) {
                continue;
              }
              nextList.push({ ...m, meta: nextMeta });
            }
            if (!changed) return prev;
            return { ...prev, [TRANSFER_ENTITY_ID]: nextList };
          });
          setTransferSyncVersion((v) => v + 1);
        }
      } else if (ev.type === "remote_devices_updated" || ev.type === "remote_session_state") {
        const payload = ev.data as
          | {
              device_id?: string;
              apollo_running?: boolean;
              apollo_stop_action?: string;
              active_session_count?: number;
            }
          | undefined;
        const stoppedByEvent = Boolean(
          payload?.device_id &&
            (payload.apollo_running === false ||
              payload.apollo_stop_action === "stopped_immediately" ||
              payload.apollo_stop_action === "idle_reclaimed" ||
              payload.apollo_stop_action === "stop_attempted")
        );
        if (stoppedByEvent && payload?.device_id) {
          // Cross-device stop sync: suppress local auto-warmup for 90s so another open client never re-wakes GPU
          manualStopSuppressWarmupUntilRef.current.set(payload.device_id, Date.now() + 90_000);
          if (remoteWarmupSessionRef.current?.deviceId === payload.device_id) {
            remoteWarmupSessionRef.current = null;
          }
          setRemoteWarmupState((prev) => (prev === "unsupported" ? prev : "idle"));
          setRemoteDevices((prev) =>
            prev.map((d) =>
              d.device_id === payload.device_id
                ? {
                    ...d,
                    apollo_running: false,
                    active_session: null,
                    privacy_active: false,
                    privacy_mode: "none",
                    privacy_warning: null,
                  }
                : d
            )
          );
        }
        if (isPageHiddenRef.current || isPageHidden()) {
          pendingResumeSyncRef.current = true;
        } else {
          void refreshRemoteDevicesNow(client, { forceRefresh: true, silent: true });
        }
      } else if (ev.type === "remote_privacy_state" && ev.data) {
        const p = ev.data as Partial<RemotePrivacyStateEvent> & {
          privacy_warning?: string | null;
        };
        const devId = typeof p.device_id === "string" ? p.device_id.trim() : "";
        const nextActive = Boolean(p.privacy_active);
        const nextMode = normalizeRemotePrivacyMode(p.privacy_mode);
        const formattedWarn = resolveRemotePrivacyStateWarning(p) || "";
        if (devId) {
          const matchedKeys = new Set<string>([devId]);
          const lowDevId = devId.toLowerCase();
          setRemoteDevices((prev) =>
            prev.map((d) => {
              if (
                d.device_id.toLowerCase() === lowDevId ||
                d.machine_id.toLowerCase() === lowDevId
              ) {
                matchedKeys.add(d.device_id);
                if (d.lockscreen_rescue) {
                  return d;
                }
                return {
                  ...d,
                  privacy_supported: true,
                  privacy_active: nextActive,
                  privacy_mode: nextMode,
                  privacy_warning: formattedWarn || null,
                };
              }
              return d;
            })
          );
          if (formattedWarn) {
            setRemotePrivacyAlertByDevice((prev) => {
              const next = { ...prev };
              for (const key of matchedKeys) {
                next[key] = formattedWarn;
              }
              return next;
            });
          } else {
            setRemotePrivacyAlertByDevice((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const key of matchedKeys) {
                if (key in next) {
                  delete next[key];
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          }
        }
        if (detectPlatform() === "tauri" && desktopRemoteRunningRef.current) {
          const activeDev = desktopRemoteActiveSessionRef.current?.deviceId;
          if (!devId || !activeDev || devId.toLowerCase() === activeDev.toLowerCase()) {
            void syncDesktopRemotePrivacy({
              deviceId: devId || activeDev,
              privacyActive: nextActive,
              privacyMode: nextMode,
              privacyWarning: formattedWarn || null,
            });
          }
        }
      } else if (ev.type === "remote_clipboard" && ev.data) {
        const clip = ev.data as { device_id?: string; origin_device_id?: string };
        if (
          detectPlatform() === "tauri" &&
          desktopRemoteRunningRef.current &&
          clip.origin_device_id?.toLowerCase() !== "catlink_desktop"
        ) {
          const activeDev = desktopRemoteActiveSessionRef.current?.deviceId;
          if (
            !activeDev ||
            !clip.device_id ||
            clip.device_id.toLowerCase() === activeDev.toLowerCase()
          ) {
            void notifyDesktopRemoteClipboard(clip.device_id || activeDev);
          }
        }
      } else if (
        ev.type === "directory_updated" ||
        ev.type === "topology_updated" ||
        ev.type === "drain_notice" ||
        ev.type === "peer_presence" ||
        ev.type === "bridge_ready"
      ) {
        if (ev.type === "bridge_ready") {
          setBridgeReadyNonce((n) => n + 1);
        }
        void refreshDirectoryAndStatus(client);
        if (ev.type === "peer_presence" || ev.type === "bridge_ready") {
          if (isPageHiddenRef.current || isPageHidden()) {
            pendingResumeSyncRef.current = true;
          } else {
            void refreshRemoteDevicesNow(client, { silent: true });
          }
        }
      } else if (
        ev.type === "social_read_receipt" ||
        ev.type === "social_receipt_updated"
      ) {
        if (ev.data) {
          applySocialReadReceiptToMessages(
            ev.data as {
              entity_id?: string;
              msg_id?: string;
              read_until_ts_ms?: number;
              receipt?: string;
            }
          );
        }
      } else if (ev.type === "social_message_recalled") {
        if (ev.data) {
          applySocialRecallToMessages(
            ev.data as { entity_id?: string; msg_id?: string; body?: string }
          );
        }
      } else if (
        ev.type === "social_identity_updated" ||
        ev.type === "social_friend_updated" ||
        ev.type === "social_friend_removed" ||
        ev.type === "social_device_revoked" ||
        ev.type === "social_presence_updated" ||
        ev.type === "social_room_updated"
      ) {
        void social.refreshSocialState();
      } else if (ev.type === "connection_config_updated") {
        const prevConn = connectionRef.current;
        const refreshedConn = reloadAndroidConnectionConfig();
        if (refreshedConn) {
          const identityChanged =
            prevConn.auth_token.trim() !== refreshedConn.auth_token.trim() ||
            (prevConn.cluster_secret || "").trim() !== (refreshedConn.cluster_secret || "").trim() ||
            (prevConn.domain_id || "").trim() !== (refreshedConn.domain_id || "").trim() ||
            (prevConn.tenant_uid || "").trim() !== (refreshedConn.tenant_uid || "").trim() ||
            (prevConn.owner_peer_id || "").trim() !== (refreshedConn.owner_peer_id || "").trim();
          connectionRef.current = refreshedConn;
          setConnection(refreshedConn);
          clientRef.current?.updateProfile(refreshedConn);
          if (identityChanged) {
            void invalidateLocalMediaCaches(true);
          }
        }
        bumpArrayRefresh();
      } else if (ev.type === "array_status_updated" || ev.type === "domain_topology_updated" || ev.type === "tenant_grant_updated") {
        if (ev.type === "domain_topology_updated") {
          const refreshedConn = reloadAndroidConnectionConfig();
          if (refreshedConn) {
            connectionRef.current = refreshedConn;
            setConnection(refreshedConn);
            clientRef.current?.updateProfile(refreshedConn);
          }
        }
        bumpArrayRefresh();
        void social.refreshSocialState();
        void handleRefreshCapabilities();
      } else if (ev.type === "tenant_kicked") {
        showSocialToast("你已被当前逻辑阵列管理员移出，本地历史记录已完整保留");
        void invalidateLocalMediaCaches(true);
        bumpArrayRefresh();
        void social.refreshSocialState();
      } else if (ev.type === "delegation_revoked") {
        showSocialToast("本设备的逻辑阵列日常运维证已被主力电脑挂失吊销");
        bumpArrayRefresh();
        void handleRefreshCapabilities();
      } else if (ev.type === "open_entity" && ev.data) {
        const d = ev.data as { entity_id?: string };
        if (d.entity_id) {
          const nextEid = d.entity_id === "P_owner" ? "owner:inbox" : d.entity_id;
          const nextTab = resolveDefaultTabForEntity(nextEid);
          const wasSameEntity = selectedEntityRef.current === nextEid;
          const existingEntity = entitiesRef.current.find((e) => e.entity_id === nextEid);
          const needsDirRefresh = !existingEntity || (existingEntity.unread_count ?? 0) > 0;
          chatReturnOriginRef.current = null;
          activeTabRef.current = nextTab;
          selectedEntityRef.current = nextEid;
          mobileInChatRef.current = true;
          setInAssistantView(false);
          setInArchivedView(false);
          setScopedSearchEntityId(null);
          setActiveTab(nextTab);
          setSelectedEntityId(nextEid);
          setMobileInChat(true);
          setEntities((prev) =>
            prev.map((e) => (e.entity_id === nextEid ? { ...e, unread_count: 0 } : e))
          );
          if (isPageHiddenRef.current || isPageHidden()) {
            pendingResumeSyncRef.current = true;
          } else {
            if (!wasSameEntity) {
              skipAutoLoadEntityRef.current = { entityId: nextEid, untilMs: Date.now() + 800 };
            }
            void loadMessagesForEntity(nextEid);
            if (needsDirRefresh && clientRef.current?.hasCredentials()) {
              void refreshDirectoryAndStatus(clientRef.current, false, { reason: "resume" });
            }
          }
        }
      } else if (ev.type === "open_pairing_uri" && ev.data) {
        const d = ev.data as { uri?: string };
        if (d.uri) {
          if (!social.handleRouteCatLinkUri(d.uri)) {
            try {
              const parsed = parseCatLinkPairingInput(d.uri);
              const nextConn = mergePairingIntoConnection(connectionRef.current, parsed);
              void handleSaveConnection(nextConn, { forceReconnect: true });
              setActiveTab("messages");
            } catch {
              setSettingsSection("connection");
              setSectionNavNonce((n) => n + 1);
              setActiveTab("settings");
            }
          }
        }
      } else if (ev.type === "update_progress" && ev.data) {
        const normalized = normalizeUpdateProgress(ev.data);
        if (normalized) {
          setUpdateProgress(normalized);
        }
      } else if (ev.type === "upload_progress" && ev.data) {
        const normalized = normalizeUploadProgressEvent(ev.data);
        if (normalized) {
          const binding = uploadProgressTargetRef.current.get(normalized.clientUploadId);
          const resolvedOutboxItemId = normalized.outboxItemId || binding?.outboxItemId;
          const resolvedEntityId = normalized.entityId || binding?.entityId;
          const resolvedFileIndex = normalized.fileIndex ?? binding?.fileIndex;
          const resolvedFileCount = normalized.fileCount ?? binding?.fileCount;
          const enriched: UploadProgressSnapshot = {
            ...normalized,
            ...(resolvedOutboxItemId ? { outboxItemId: resolvedOutboxItemId } : {}),
            ...(resolvedEntityId ? { entityId: resolvedEntityId } : {}),
            ...(resolvedFileIndex !== undefined ? { fileIndex: resolvedFileIndex } : {}),
            ...(resolvedFileCount !== undefined ? { fileCount: resolvedFileCount } : {}),
          };
          if (binding?.onShareProgress) {
            try {
              binding.onShareProgress(enriched);
            } catch {
              // isolate modal progress callback errors
            }
          }
          if (resolvedOutboxItemId) {
            const matchedOutboxItem = outboxRef.current?.items.find(
              (it) => it.id === resolvedOutboxItemId
            );
            if (!matchedOutboxItem || matchedOutboxItem.status !== "sending") {
              applyUploadProgressSnapshot(null, {
                outboxItemId: resolvedOutboxItemId,
                entityId: resolvedEntityId,
              });
              return;
            }
          }
          if (resolvedOutboxItemId || resolvedEntityId) {
            applyUploadProgressSnapshot(enriched, {
              outboxItemId: resolvedOutboxItemId,
              entityId: resolvedEntityId,
            });
          }
        }
      } else if (ev.type === "outbox_bg_task_update" && ev.data) {
        const bgTask = normalizeAndroidBackgroundOutboxTask(ev.data);
        if (bgTask) {
          void outboxRef.current?.applyNativeBackgroundTask(bgTask);
        }
      } else if (ev.type === "ime_changed" && ev.data) {
        const d = ev.data as { visible?: boolean };
        const visible = Boolean(d.visible);
        setImeVisible(visible);
        if (visible) {
          setImeNonce((n) => n + 1);
        }
      } else if (ev.type === "remote_gesture_prefs_changed") {
        const parsed = parseNativeRemoteGesturePrefsPayload(ev.data);
        if (parsed) {
          mergeNativeRemoteGesturePrefs(parsed, { forceApply: true });
        } else {
          pullNativeRemoteGesturePrefs({ forceApply: true });
        }
      } else if (ev.type === "phone_diag_result" && ev.data) {
        handleAndroidPhoneDiagResultEvent(ev.data);
      } else if (ev.type === "adb_state_changed" && ev.data) {
        const nextAdb = normalizeAndroidAdbState(ev.data);
        setAndroidAdbState(nextAdb);
        setAdbActionBusy(false);
        setAdbUpgradingBusy(false);
        if ((nextAdb.status === "idle" || nextAdb.status === "active") && nextAdb.last_error) {
          setAdbToastError(nextAdb.last_error);
        } else if (nextAdb.status === "active") {
          setAdbToastError(null);
        }
      } else if (ev.type === "incoming_share" && ev.data) {
        const nextShare = normalizeIncomingSharePayload(ev.data);
        if (nextShare) {
          setPendingIncomingShare((prev) =>
            prev && prev.batch_id === nextShare.batch_id ? prev : nextShare
          );
        }
      } else if (ev.type === "app_resumed") {
        const nowMs = Date.now();
        isPageHiddenRef.current = false;
        lastNativeResumedAtRef.current = nowMs;
        setClockTick(nowMs);
        setAppResumeNonce((n) => n + 1);
        const resumeData = (ev.data && typeof ev.data === "object" ? ev.data : {}) as {
          has_missed_events?: boolean;
          replayed_count?: number;
          needs_directory_refresh?: boolean;
        };
        const hasResumeSignal =
          Boolean(resumeData.has_missed_events) ||
          Boolean(resumeData.needs_directory_refresh) ||
          (typeof resumeData.replayed_count === "number" && resumeData.replayed_count > 0);
        if (detectPlatform() === "android") {
          const refreshedConn = reloadAndroidConnectionConfig();
          if (refreshedConn) {
            connectionRef.current = refreshedConn;
            setConnection(refreshedConn);
            clientRef.current?.updateProfile(refreshedConn);
          }
          const nativeState = getAndroidConnectionState();
          if (
            !transportConnectedRef.current &&
            nativeState &&
            (nativeState.local_bridge_port === undefined || nativeState.local_bridge_port > 0) &&
            (nativeState.connected || nativeState.lan_connected || nativeState.cloud_5g_connected)
          ) {
            clearDisconnectGraceTimer();
            transportConnectedRef.current = true;
            setTransportConnected(true);
            connectedRef.current = true;
            setConnected(true);
            if (nativeState.label) setConnectionDetail(nativeState.label);
          }
          const snap = getAndroidOnlineMachinesSnapshot();
          if (snap) {
            const lanActive = Boolean(nativeState?.lan_connected);
            setMachinePresence((prev) =>
              applyAndroidSnapshotToMachinePresence(prev, snap, lanActive)
            );
          }
        }
        void outboxRef.current?.reconcileNativeBackgroundTasks().finally(() => {
          void outboxRef.current?.flushAll("app_resumed");
        });
        const latestAdb = getAndroidWirelessAdbStateRaw();
        if (latestAdb) {
          setAndroidAdbState(normalizeAndroidAdbState(latestAdb));
        }
        const latestShare = normalizeIncomingSharePayload(getAndroidPendingShareRaw());
        if (latestShare) {
          setPendingIncomingShare((prev) =>
            prev && prev.batch_id === latestShare.batch_id ? prev : latestShare
          );
        }
        pullNativeRemoteGesturePrefs();
        triggerSilentUpdateCheckIfDue(120_000);
        void refreshSolarLocation();
        void social.refreshSocialState();

        const hadPendingSync = pendingResumeSyncRef.current;
        const hasFreshForegroundRequest =
          Boolean(refreshInFlightRef.current) &&
          !dirRefreshStartedHiddenRef.current &&
          !dirRefreshCrossedHiddenRef.current &&
          nowMs - dirRefreshStartedAtRef.current < 500;
        const withinCoalesceWindow = nowMs - lastForegroundSyncRef.current < 500;
        const curEid = selectedEntityRef.current;
        let loadedCurrentEntity = false;

        if (transportConnectedRef.current) {
          pendingResumeSyncRef.current = false;
          const shouldSyncDir =
            !hasFreshForegroundRequest &&
            !withinCoalesceWindow &&
            (nowMs - lastForegroundSyncRef.current >= 2000 || hadPendingSync || hasResumeSignal);
          if (shouldSyncDir) {
            lastForegroundSyncRef.current = nowMs;
            if (clientRef.current?.hasCredentials()) {
              void refreshDirectoryAndStatus(clientRef.current, false, { reason: "resume" });
            }
          }
          const lastCurMsgSync = lastCurrentEntityMsgSyncRef.current;
          const curMsgRecentlySynced =
            Boolean(curEid) &&
            lastCurMsgSync.eid === curEid &&
            nowMs - lastCurMsgSync.atMs < 500;
          const shouldSyncCurMessages =
            Boolean(curEid) &&
            (shouldSyncDir ||
              (!curMsgRecentlySynced &&
                (hasResumeSignal || hadPendingSync || nowMs - lastCurMsgSync.atMs >= 500)));
          if (curEid && shouldSyncCurMessages) {
            if (isActivelyViewingEntity(curEid)) {
              setEntities((prev) =>
                prev.map((e) => (e.entity_id === curEid ? { ...e, unread_count: 0 } : e))
              );
            }
            loadedCurrentEntity = true;
            void loadMessagesForEntity(curEid);
          }
          if (activeTabRef.current === "devices" && clientRef.current?.hasCredentials()) {
            const hasExisting = remoteDevicesRef.current.length > 0;
            void refreshRemoteDevicesNow(clientRef.current, {
              showLoading: !hasExisting,
              silent: hasExisting,
            });
          }
        }
        if (!loadedCurrentEntity && curEid && isFriendEntityId(curEid) && !withinCoalesceWindow) {
          void loadMessagesForEntity(curEid);
        }
      } else if (ev.type === "request_client_logs") {
        const d = (ev.data || {}) as {
          request_id?: string;
          target_device_id?: string;
          target_platform?: string;
          reason?: string;
        };
        const nowMs = Date.now();
        if (nowMs - lastRemoteDiagPushRef.current >= 15_000) {
          const plat = detectPlatform();
          const platformMatch =
            !d.target_platform || d.target_platform.toLowerCase() === plat.toLowerCase();
          if (platformMatch) {
            lastRemoteDiagPushRef.current = nowMs;
            const reqTag = d.request_id ? `remote_fetch_${d.request_id}` : d.reason || "remote_fetch";
            void (async () => {
              try {
                if (d.target_device_id) {
                  const native = getAndroidDiagnosticReport("check_id");
                  const myId = native?.device_id || `${plat}_local`;
                  if (myId !== d.target_device_id) return;
                }
                await handleSyncDiagnosticLogs(reqTag);
              } catch {
                // silent remote diagnostic pull
              }
            })();
          }
        }
      }
    });

    if (client.hasCredentials()) {
      client.connectRealtime();
      void refreshDirectoryAndStatus(client);
      if (!isPageEffectivelyHidden()) {
        void refreshRemoteDevicesNow(client, { silent: true });
      }
    } else {
      resetRemoteDevicesRuntimeState({ clearDevices: true, clearGatewayAndTerminal: false });
      if (detectPlatform() === "android") {
        // Ensure Android native event bridge (update_progress / pairing URI) is mounted even before pairing
        client.connectRealtime();
      }
      setConnected(false);
      setConnectionDetail("待配对");
    }

    return () => {
      clearDisconnectGraceTimer();
      clearDirRetryTimer();
      dirRefreshAbortRef.current?.abort();
      dirRefreshAbortRef.current = null;
      refreshInFlightRef.current = null;
      resetRemoteDevicesRuntimeState({ clearDevices: false, clearGatewayAndTerminal: false });
      offConn();
      offEv();
      client.dispose();
      clientRef.current = null;
    };
  }, [
    booted,
    connection.endpoints,
    connection.auth_token,
    refreshDirectoryAndStatus,
    refreshRemoteDevicesNow,
    resetRemoteDevicesRuntimeState,
    isPageEffectivelyHidden,
    clearDirRetryTimer,
    markEntityNotRunning,
    loadMessagesForEntity,
    cacheResolvedTitleFromMessage,
    applyRemoteProfile,
    updatePersonalization,
    handleSaveConnection,
    isActivelyViewingEntity,
    mergeNativeRemoteGesturePrefs,
    pullNativeRemoteGesturePrefs,
    triggerSilentUpdateCheckIfDue,
    refreshSolarLocation,
    handleSyncDiagnosticLogs,
    applyUploadProgressSnapshot,
  ]);

  // Catch up active conversation & directory whenever app returns to foreground or network recovers
  useEffect(() => {
    if (!booted) return;
    let onlineFallbackTimer: number | null = null;
    const handleResumeSync = () => {
      if (isPageHidden()) {
        isPageHiddenRef.current = true;
        if (refreshInFlightRef.current || dirRefreshAbortRef.current) {
          dirRefreshCrossedHiddenRef.current = true;
        }
        if (dirRetryTimerRef.current !== null) {
          clearDirRetryTimer();
          pendingResumeSyncRef.current = true;
        }
        return;
      }
      isPageHiddenRef.current = false;
      const now = Date.now();
      setClockTick(now);
      void refreshSolarLocation();

      const hadPendingSync = pendingResumeSyncRef.current;
      const hasFreshForegroundRequest =
        Boolean(refreshInFlightRef.current) &&
        !dirRefreshStartedHiddenRef.current &&
        !dirRefreshCrossedHiddenRef.current &&
        now - dirRefreshStartedAtRef.current < 500;
      const withinCoalesceWindow = now - lastForegroundSyncRef.current < 500;
      if (hasFreshForegroundRequest || withinCoalesceWindow) {
        pendingResumeSyncRef.current = false;
        const curEid = selectedEntityRef.current;
        const lastCurMsgSync = lastCurrentEntityMsgSyncRef.current;
        if (
          curEid &&
          transportConnectedRef.current &&
          (lastCurMsgSync.eid !== curEid || now - lastCurMsgSync.atMs >= 500)
        ) {
          void loadMessagesForEntity(curEid);
        }
        return;
      }
      if (!hadPendingSync && now - lastForegroundSyncRef.current < 2000) return;

      void social.refreshSocialState();
      const activeSocialEid = selectedEntityRef.current;
      let loadedCurrentEntity = false;
      if (activeSocialEid && isFriendEntityId(activeSocialEid)) {
        loadedCurrentEntity = true;
        void loadMessagesForEntity(activeSocialEid);
      }
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        pendingResumeSyncRef.current = false;
        lastForegroundSyncRef.current = now;
        triggerSilentUpdateCheckIfDue(120_000);
        return;
      }
      if (!transportConnectedRef.current) {
        if (detectPlatform() === "android") {
          const refreshedConn = reloadAndroidConnectionConfig();
          if (refreshedConn) {
            connectionRef.current = refreshedConn;
            setConnection(refreshedConn);
            clientRef.current?.updateProfile(refreshedConn);
          }
          const nativeState = getAndroidConnectionState();
          if (
            nativeState &&
            (nativeState.local_bridge_port === undefined || nativeState.local_bridge_port > 0) &&
            (nativeState.connected || nativeState.lan_connected || nativeState.cloud_5g_connected)
          ) {
            if (disconnectGraceTimerRef.current !== null) {
              window.clearTimeout(disconnectGraceTimerRef.current);
              disconnectGraceTimerRef.current = null;
            }
            pendingDisconnectDetailRef.current = "";
            transportConnectedRef.current = true;
            setTransportConnected(true);
            connectedRef.current = true;
            setConnected(true);
            if (nativeState.label) setConnectionDetail(nativeState.label);
            appendDiagLog("INFO", "RESUME", "foreground resumed: native transport already online, skipping redundant forceReconnect");
          } else if (
            !shouldTriggerAndroidOnlineFallback({
              connected: false,
              nativeState,
              nowMs: now,
            })
          ) {
            pendingResumeSyncRef.current = true;
            appendDiagLog(
              "INFO",
              "RESUME",
              "foreground resumed while native transport is recovering; skipping redundant forceReconnect"
            );
            triggerSilentUpdateCheckIfDue(120_000);
            return;
          } else {
            pendingResumeSyncRef.current = true;
            appendDiagLog("INFO", "RESUME", "foreground resumed while disconnected -> forcing reconnect");
            client.forceReconnect("foreground_resume");
            triggerSilentUpdateCheckIfDue(120_000);
            return;
          }
        } else {
          pendingResumeSyncRef.current = true;
          appendDiagLog("INFO", "RESUME", "foreground resumed while disconnected -> forcing reconnect");
          client.forceReconnect("foreground_resume");
          triggerSilentUpdateCheckIfDue(120_000);
          return;
        }
      }
      pendingResumeSyncRef.current = false;
      lastForegroundSyncRef.current = now;
      void refreshDirectoryAndStatus(client, false, { reason: "resume" });
      if (activeTabRef.current === "devices" && client.hasCredentials()) {
        const hasExisting = remoteDevicesRef.current.length > 0;
        void refreshRemoteDevicesNow(client, { showLoading: !hasExisting, silent: hasExisting });
      }
      const curEid = selectedEntityRef.current;
      if (curEid) {
        if (isActivelyViewingEntity(curEid)) {
          setEntities((prev) =>
            prev.map((e) => (e.entity_id === curEid ? { ...e, unread_count: 0 } : e))
          );
        }
        if (!loadedCurrentEntity) {
          void loadMessagesForEntity(curEid);
        }
      }
      // Also re-check for updates on foreground resume if >= 2 min since last check
      triggerSilentUpdateCheckIfDue(120_000);
    };
    const handleOnline = () => {
      appendDiagLog("INFO", "NET", "browser/system online event fired");
      if (!sanitizeSolarLocationSnapshot(personalizationRef.current.solar_location)) {
        lastSolarGeoAttemptRef.current = 0;
      }
      if (!isPageHiddenRef.current && !isPageHidden()) {
        void refreshSolarLocation();
      }
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      if (detectPlatform() === "android") {
        // On Android, native ConnectivityManager.NetworkCallback drives the primary instant transition;
        // only fall back to JS forceReconnect if still disconnected and native is not already recovering.
        if (onlineFallbackTimer !== null) window.clearTimeout(onlineFallbackTimer);
        onlineFallbackTimer = window.setTimeout(() => {
          onlineFallbackTimer = null;
          if (clientRef.current !== client) return;
          const nowMs = Date.now();
          const nativeState = getAndroidConnectionState();
          if (
            !transportConnectedRef.current &&
            nativeState &&
            (nativeState.local_bridge_port === undefined || nativeState.local_bridge_port > 0) &&
            (nativeState.connected || nativeState.lan_connected || nativeState.cloud_5g_connected)
          ) {
            if (disconnectGraceTimerRef.current !== null) {
              window.clearTimeout(disconnectGraceTimerRef.current);
              disconnectGraceTimerRef.current = null;
            }
            pendingDisconnectDetailRef.current = "";
            transportConnectedRef.current = true;
            setTransportConnected(true);
            connectedRef.current = true;
            setConnected(true);
            if (nativeState.label) setConnectionDetail(nativeState.label);
          }
          if (
            shouldTriggerAndroidOnlineFallback({
              connected: transportConnectedRef.current,
              nativeState,
              nowMs,
            })
          ) {
            appendDiagLog("INFO", "NET", "android_online_fallback triggering forceReconnect");
            client.forceReconnect("android_online_fallback");
          } else if (!transportConnectedRef.current) {
            appendDiagLog(
              "INFO",
              "NET",
              `android_online_fallback skipped forceReconnect (reconnecting=${Boolean(nativeState?.reconnecting)})`
            );
          }
          if (isPageHiddenRef.current || isPageHidden()) {
            pendingResumeSyncRef.current = true;
            return;
          }
          if (transportConnectedRef.current) {
            void refreshDirectoryAndStatus(client, false, { reason: "normal" });
            const curEid = selectedEntityRef.current;
            if (curEid) void loadMessagesForEntity(curEid);
            if (activeTabRef.current === "devices" && client.hasCredentials()) {
              const hasExisting = remoteDevicesRef.current.length > 0;
              void refreshRemoteDevicesNow(client, { showLoading: !hasExisting, silent: hasExisting });
            }
          }
        }, 1500);
        return;
      }
      client.forceReconnect("system_online");
      window.setTimeout(() => {
        if (clientRef.current === client) {
          if (isPageHiddenRef.current || isPageHidden()) {
            pendingResumeSyncRef.current = true;
            return;
          }
          void refreshDirectoryAndStatus(client, false, { reason: "normal" });
          const curEid = selectedEntityRef.current;
          if (curEid) void loadMessagesForEntity(curEid);
          if (activeTabRef.current === "devices" && client.hasCredentials()) {
            const hasExisting = remoteDevicesRef.current.length > 0;
            void refreshRemoteDevicesNow(client, { showLoading: !hasExisting, silent: hasExisting });
          }
        }
      }, 900);
    };
    const handleOffline = () => {
      appendDiagLog("WARN", "NET", "browser/system offline event fired");
    };
    document.addEventListener("visibilitychange", handleResumeSync);
    window.addEventListener("focus", handleResumeSync);
    window.addEventListener("pageshow", handleResumeSync);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      if (onlineFallbackTimer !== null) window.clearTimeout(onlineFallbackTimer);
      document.removeEventListener("visibilitychange", handleResumeSync);
      window.removeEventListener("focus", handleResumeSync);
      window.removeEventListener("pageshow", handleResumeSync);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [booted, clearDirRetryTimer, loadMessagesForEntity, refreshDirectoryAndStatus, refreshRemoteDevicesNow, isActivelyViewingEntity, triggerSilentUpdateCheckIfDue, refreshSolarLocation]);

  // Load messages and mark read ONLY when the user genuinely enters/views the conversation
  useEffect(() => {
    if (!selectedEntityId) return;
    const skip = skipAutoLoadEntityRef.current;
    const shouldSkipDuplicateLoad =
      skip !== null && skip.entityId === selectedEntityId && Date.now() <= skip.untilMs;
    if (shouldSkipDuplicateLoad) {
      skipAutoLoadEntityRef.current = null;
      if (isActivelyViewingEntity(selectedEntityId)) {
        setEntities((prev) =>
          prev.map((e) => (e.entity_id === selectedEntityId ? { ...e, unread_count: 0 } : e))
        );
      }
      return;
    }
    if (isActivelyViewingEntity(selectedEntityId)) {
      setEntities((prev) =>
        prev.map((e) => (e.entity_id === selectedEntityId ? { ...e, unread_count: 0 } : e))
      );
      void loadMessagesForEntity(selectedEntityId);
    } else if (!messagesByEntityRef.current[selectedEntityId]) {
      void loadMessagesForEntity(selectedEntityId);
    }
  }, [selectedEntityId, mobileInChat, activeTab, loadMessagesForEntity, isActivelyViewingEntity]);

  // 0ms pre-warm recent self-owned conversation history snapshots for the active scope
  useEffect(() => {
    if (!booted) return;
    const scope = getThumbCacheScope();
    if (!scope || historyCacheHydratedScopeRef.current === scope) return;
    historyCacheHydratedScopeRef.current = scope;
    const cached = loadCachedMessagesForScope(scope);
    if (Object.keys(cached).length === 0) return;
    setMessagesByEntity((prev) => {
      const merged = mergeCachedMessagesIntoState(prev, cached);
      messagesByEntityRef.current = merged;
      return merged;
    });
  }, [booted, gatewayBootstrap, social.selfUid, connection.owner_peer_id, getThumbCacheScope]);

  // Debounced incremental persistence so realtime sends/receives and transfer deletions stay fresh in local cache
  useEffect(() => {
    if (!booted) return;
    const scope = getThumbCacheScope();
    if (!scope) return;
    if (historyCacheSaveTimerRef.current !== null) {
      window.clearTimeout(historyCacheSaveTimerRef.current);
    }
    historyCacheSaveTimerRef.current = window.setTimeout(() => {
      historyCacheSaveTimerRef.current = null;
      const curScope = getThumbCacheScope();
      if (!curScope) return;
      for (const [eid, list] of Object.entries(messagesByEntityRef.current)) {
        if (!isCacheableHistoryEntityId(eid)) continue;
        const st = historyLoadStateRef.current[eid];
        if (list.length === 0 && st !== "loaded") continue;
        const last = list.length > 0 ? list[list.length - 1] : null;
        const lastAtts = Array.isArray((last?.meta as { attachments?: unknown[] } | undefined)?.attachments)
          ? ((last?.meta as { attachments: unknown[] }).attachments.length)
          : 0;
        const lastReplyId = typeof last?.in_reply_to === "string" ? last.in_reply_to : "";
        const hasLastReplyPreview = extractReplyPreviewMeta(last?.meta) ? 1 : 0;
        const sig = `${curScope}|${list.length}|${last?.msg_id || ""}|${last?.body?.length || 0}|${lastAtts}|${lastReplyId}|${hasLastReplyPreview}`;
        if (lastPersistedHistorySigRef.current[eid] === sig) continue;
        lastPersistedHistorySigRef.current[eid] = sig;
        saveCachedMessagesForEntity(curScope, eid, list);
      }
    }, 180);
    return () => {
      if (historyCacheSaveTimerRef.current !== null) {
        window.clearTimeout(historyCacheSaveTimerRef.current);
        historyCacheSaveTimerRef.current = null;
      }
    };
  }, [booted, messagesByEntity, getThumbCacheScope]);

  // Auto-retry failed or unconfirmed current conversation history when transport or target machine recovers
  const onlineMachinesKey = normalizeOnlineMachinesKey(machinePresence.onlineMachines);
  useEffect(() => {
    if (!booted || !connected || !selectedEntityId) return;
    if (isFriendEntityId(selectedEntityId)) return;
    const curState = historyLoadStateRef.current[selectedEntityId] ?? "idle";
    if (curState === "loading") return;
    const hasMsgs = (messagesByEntityRef.current[selectedEntityId]?.length ?? 0) > 0;
    if (curState !== "error" && !(curState === "idle" && !hasMsgs)) return;
    const boundMachine = extractEntityMachineId(selectedEntityId);
    if (machinePresence.known) {
      if (boundMachine && !machinePresence.onlineMachines.includes(boundMachine)) return;
      if (!boundMachine && machinePresence.onlineMachines.length === 0) return;
    }
    void loadMessagesForEntity(selectedEntityId);
  }, [
    booted,
    connected,
    machinePresence.known,
    onlineMachinesKey,
    selectedEntityId,
    loadMessagesForEntity,
  ]);

  // Keep Android native active-entity suppression strictly aligned with whether the user is actively viewing that chat
  useEffect(() => {
    const viewingChat =
      (activeTab === "messages" || activeTab === "boards") &&
      Boolean(selectedEntityId) &&
      (detectPlatform() !== "android" || mobileInChat);
    notifyActiveEntityToNative(viewingChat && selectedEntityId ? selectedEntityId : "");
  }, [activeTab, mobileInChat, selectedEntityId]);

  // Refresh remote control device cards & sync native gesture prefs whenever entering the Devices tab
  useEffect(() => {
    if (activeTab !== "devices") {
      return;
    }
    pullNativeRemoteGesturePrefs();
    if (!connected) {
      return;
    }
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) {
      return;
    }
    const hasExisting = remoteDevicesRef.current.length > 0;
    void refreshRemoteDevicesNow(client, {
      showLoading: !hasExisting,
      silent: hasExisting,
    });
  }, [activeTab, connected, pullNativeRemoteGesturePrefs, refreshRemoteDevicesNow]);

  // If cloud presence reports online machines while the Devices list is still empty (e.g. cold boot race),
  // automatically retry fetching once without disturbing active detail-panel GPU warmup.
  useEffect(() => {
    if (activeTab !== "devices" || !connected || !onlineMachinesKey) return;
    if (selectedRemoteDeviceId || remoteDevicesRef.current.length > 0) return;
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    void refreshRemoteDevicesNow(client, { showLoading: true, silent: false });
  }, [activeTab, connected, onlineMachinesKey, selectedRemoteDeviceId, refreshRemoteDevicesNow]);

  const effectiveRemoteDevices = useMemo(
    () =>
      resolveEffectiveRemoteDevices(
        remoteDevices,
        gatewayStatus?.machine_id,
        connected,
        gatewayStatus?.online_peers
      ),
    [remoteDevices, gatewayStatus?.machine_id, connected, gatewayStatus?.online_peers]
  );
  const { remoteTargets: remoteSelectableDevices, localHost: localDesktopHost } = useMemo(
    () =>
      partitionDevicesForPlatform(effectiveRemoteDevices, {
        platform: detectPlatform(),
        localMachineId: gatewayStatus?.machine_id,
        localPeerId: gatewayStatus?.peer_id,
      }),
    [effectiveRemoteDevices, gatewayStatus?.machine_id, gatewayStatus?.peer_id]
  );
  const selectedRemoteDevice = useMemo(
    () => findEffectiveRemoteDevice(remoteSelectableDevices, selectedRemoteDeviceId),
    [remoteSelectableDevices, selectedRemoteDeviceId]
  );
  const activeTerminalDevice = useMemo(() => {
    if (!activeTerminalDeviceId) {
      lastActiveTerminalDeviceRef.current = null;
      return null;
    }
    const matched = findEffectiveRemoteDevice(effectiveRemoteDevices, activeTerminalDeviceId);
    if (matched) {
      lastActiveTerminalDeviceRef.current = matched;
      return matched;
    }
    const cached = lastActiveTerminalDeviceRef.current;
    if (
      cached &&
      (cached.device_id === activeTerminalDeviceId || cached.machine_id === activeTerminalDeviceId)
    ) {
      return cached;
    }
    return null;
  }, [effectiveRemoteDevices, activeTerminalDeviceId]);
  const isTerminalTargetLocalDesktopHost = Boolean(
    activeTerminalDevice &&
      localDesktopHost &&
      activeTerminalDevice.device_id === localDesktopHost.device_id
  );
  const canSwitchTerminalToDesktop = Boolean(
    activeTerminalDevice &&
      !isTerminalTargetLocalDesktopHost &&
      isDeviceRemoteReady(activeTerminalDevice)
  );
  const selectedRemoteDeviceRef = useRef<RemoteDeviceCard | null>(selectedRemoteDevice);
  selectedRemoteDeviceRef.current = selectedRemoteDevice;
  const activeRemoteDetailDeviceId =
    activeTab === "devices" && !activeTerminalDeviceId && selectedRemoteDevice
      ? selectedRemoteDevice.device_id
      : null;
  const activeRemoteDetailKey =
    activeTab === "devices" && !activeTerminalDeviceId && selectedRemoteDevice
      ? selectedRemoteDevice.machine_id || selectedRemoteDevice.device_id
      : null;

  // Single-source-of-truth cleanup: leaving the Devices tab via any route (NavRail, tray, notification, TitleBar)
  // always clears activeTerminalDeviceId so returning to Devices never ghost-reopens a remote PTY.
  useEffect(() => {
    if (activeTab !== "devices" && activeTerminalDeviceId !== null) {
      setActiveTerminalDeviceId(null);
    }
  }, [activeTab, activeTerminalDeviceId]);
  const selectedRemoteOnline = Boolean(selectedRemoteDevice?.online);
  const selectedRemoteIsFallback = Boolean(selectedRemoteDevice?.is_fallback);
  const selectedRemoteReady = isDeviceRemoteReady(selectedRemoteDevice);

  const handleCancelRemoteLaunch = useCallback(() => {
    const wasLaunching = remoteLaunchingRef.current;
    remoteLaunchSeqRef.current += 1;
    remoteLaunchingRef.current = false;
    if (remoteLaunchTimerRef.current !== null) {
      window.clearInterval(remoteLaunchTimerRef.current);
      remoteLaunchTimerRef.current = null;
    }
    setRemoteBusy(false);
    setRemoteLaunchElapsedSec(0);
    setRemoteError(null);
    if (wasLaunching && detectPlatform() === "tauri") {
      remoteLaunchingDeviceIdRef.current = null;
      desktopRemoteRunningRef.current = false;
      desktopRemoteActiveSessionRef.current = null;
      setDesktopRemoteRunning(false);
      setDesktopRemoteActiveSession(null);
      setDesktopRemoteEvent(null);
      void stopDesktopRemoteSession();
    } else {
      remoteLaunchingDeviceIdRef.current = null;
    }
  }, []);

  // Always cancel any in-flight remote launch UI wait when leaving or switching to another device detail page
  useEffect(() => {
    return () => {
      if (remoteLaunchingRef.current) {
        handleCancelRemoteLaunch();
      }
    };
  }, [activeRemoteDetailKey, handleCancelRemoteLaunch]);

  // Reset warmup capability cache whenever connection drops so upgraded hosts are detected on reconnect
  useEffect(() => {
    if (!connected) {
      remoteWarmupUnsupportedRef.current = false;
    }
  }, [connected]);

  const scheduleRemoteReleaseNotice = useCallback((deviceId: string, text: string, autoClearMs?: number) => {
    const prevTimer = remoteReleaseNoticeTimersRef.current.get(deviceId);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      remoteReleaseNoticeTimersRef.current.delete(deviceId);
    }
    setRemoteReleaseNoticeByDevice((prev) => ({ ...prev, [deviceId]: text }));
    if (autoClearMs && autoClearMs > 0) {
      const t = window.setTimeout(() => {
        remoteReleaseNoticeTimersRef.current.delete(deviceId);
        setRemoteReleaseNoticeByDevice((prev) => {
          if (!(deviceId in prev)) return prev;
          const next = { ...prev };
          delete next[deviceId];
          return next;
        });
      }, autoClearMs);
      remoteReleaseNoticeTimersRef.current.set(deviceId, t);
    }
  }, []);

  const triggerBackgroundRemoteRelease = useCallback(
    (
      deviceId: string,
      opts?: { sessionId?: string; immediate?: boolean; source?: "manual" | "window_exit" | "toolbar" }
    ) => {
      const client = clientRef.current;
      if (!deviceId || !client || !client.hasCredentials()) return;
      // Suppress automatic detail-page warmup for 90s after any explicit stop/close so it never re-wakes GPU
      manualStopSuppressWarmupUntilRef.current.set(deviceId, Date.now() + 90_000);
      if (remoteWarmupSessionRef.current?.deviceId === deviceId) {
        remoteWarmupSessionRef.current = null;
      }
      setRemoteWarmupState((prev) => (prev === "unsupported" ? prev : "idle"));

      if (remoteReleasingInFlightRef.current.has(deviceId)) {
        return;
      }
      remoteReleasingInFlightRef.current.add(deviceId);
      setRemoteReleasingByDevice((prev) => ({ ...prev, [deviceId]: true }));
      scheduleRemoteReleaseNotice(deviceId, "正在后台释放远端显存，无需等待…");

      const immediate = opts?.immediate !== false;
      void client
        .stopRemoteSession({
          device_id: deviceId,
          ...(opts?.sessionId ? { session_id: opts.sessionId } : {}),
          immediate,
          idle_shutdown_sec: immediate ? 0 : 45,
        })
        .then(async (res) => {
          if (!appMountedRef.current) return;
          if (res.ok) {
            // Optimistically clear running badge immediately so stale cross-machine cache never sticks
            setRemoteDevices((prev) =>
              prev.map((d) =>
                d.device_id === deviceId
                  ? {
                      ...d,
                      apollo_running: false,
                      active_session: null,
                      privacy_active: false,
                      privacy_mode: "none",
                      privacy_warning: null,
                    }
                  : d
              )
            );
            scheduleRemoteReleaseNotice(deviceId, "远端显存已释放", 4500);
            window.setTimeout(() => {
              if (!appMountedRef.current) return;
              const c = clientRef.current;
              if (!c || !c.hasCredentials()) return;
              void refreshRemoteDevicesNow(c, { forceRefresh: true, silent: true });
            }, 1800);
          } else {
            const errText = res.error || "";
            const isTimeout = /timeout|abort|timed out|504|502/i.test(errText);
            if (isTimeout) {
              scheduleRemoteReleaseNotice(
                deviceId,
                "释放指令已发往目标电脑，正在后台回收显存…",
                12_000
              );
              for (const delayMs of [6_000, 15_000]) {
                window.setTimeout(() => {
                  if (!appMountedRef.current) return;
                  const c = clientRef.current;
                  if (!c || !c.hasCredentials()) return;
                  void refreshRemoteDevicesNow(c, { forceRefresh: true, silent: true }).then((r) => {
                    if (appMountedRef.current && r.supported && r.ok) {
                      const matched = r.devices.find((d) => d.device_id === deviceId);
                      if (matched && !matched.apollo_running) {
                        scheduleRemoteReleaseNotice(deviceId, "远端显存已释放", 4000);
                      }
                    }
                  });
                }, delayMs);
              }
            } else {
              scheduleRemoteReleaseNotice(deviceId, "", 1);
              setRemoteError(errText ? `释放显存失败：${errText}` : "释放显存失败，请点击「立即对账」后重试");
            }
          }
        })
        .catch(() => {
          if (appMountedRef.current) {
            scheduleRemoteReleaseNotice(deviceId, "释放指令已发往后台处理…", 8000);
          }
        })
        .finally(() => {
          remoteReleasingInFlightRef.current.delete(deviceId);
          if (appMountedRef.current) {
            setRemoteReleasingByDevice((prev) => {
              if (!prev[deviceId]) return prev;
              const next = { ...prev };
              delete next[deviceId];
              return next;
            });
          }
        });
    },
    [scheduleRemoteReleaseNotice]
  );

  // Subscribe to Tauri desktop remote lifecycle events (download progress, pairing, connected, exited)
  useEffect(() => {
    if (detectPlatform() !== "tauri") return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    let unlistenToolbarDisconnect: (() => void) | null = null;
    let unlistenPrivacyChanged: (() => void) | null = null;
    void getDesktopRemoteRuntimeStatus().then((st) => {
      if (!disposed && st) {
        const running = Boolean(st.running);
        setDesktopRemoteRunning(running);
        if (running && st.active_device_id && st.active_session_id) {
          setDesktopRemoteActiveSession({
            deviceId: st.active_device_id,
            sessionId: st.active_session_id,
          });
        } else if (!running) {
          setDesktopRemoteActiveSession(null);
        }
      }
    });
    void subscribeDesktopRemoteEvents((ev) => {
      if (disposed) return;
      const active = desktopRemoteActiveSessionRef.current;
      const isStaleSessionEvent =
        Boolean(active?.sessionId) &&
        Boolean(ev.session_id) &&
        ev.session_id !== active?.sessionId;
      const isAlreadyEndedSession =
        typeof ev.session_id === "string" &&
        ev.session_id.length > 0 &&
        exitedDesktopSessionIdsRef.current.has(ev.session_id) &&
        ev.phase !== "exited" &&
        ev.phase !== "error";
      if (isAlreadyEndedSession) {
        return;
      }
      if (!isStaleSessionEvent) {
        setDesktopRemoteEvent(ev);
      }
      if (
        ev.phase === "tunnel_connecting" ||
        ev.phase === "launching" ||
        ev.phase === "connected" ||
        ev.phase === "exited" ||
        ev.phase === "error"
      ) {
        const level =
          ev.phase === "error"
            ? "ERROR"
            : ev.phase === "exited" && typeof ev.exit_code === "number" && ev.exit_code !== 0
              ? "WARN"
              : "INFO";
        const codePart =
          typeof ev.exit_code === "number"
            ? ` exit_code=${ev.exit_code} (0x${(ev.exit_code >>> 0).toString(16).toUpperCase().padStart(8, "0")})`
            : "";
        appendDiagLog(
          level,
          "DesktopRemote",
          `phase=${ev.phase} device=${ev.device_id || "-"} transport=${ev.transport || "-"}${codePart}${ev.message ? ` msg=${ev.message}` : ""}`
        );
      }
      if (ev.phase === "connected") {
        desktopRemoteRunningRef.current = true;
        setDesktopRemoteRunning(true);
        if (ev.device_id && ev.session_id) {
          const nextSess = {
            deviceId: ev.device_id,
            sessionId: ev.session_id,
          };
          desktopRemoteActiveSessionRef.current = nextSess;
          setDesktopRemoteActiveSession(nextSess);
        }
      } else if (ev.phase === "exited") {
        if (ev.session_id) {
          exitedDesktopSessionIdsRef.current.add(ev.session_id);
          if (exitedDesktopSessionIdsRef.current.size > 32) {
            const first = exitedDesktopSessionIdsRef.current.values().next().value;
            if (first) exitedDesktopSessionIdsRef.current.delete(first);
          }
        }
        if (!isStaleSessionEvent) {
          desktopRemoteRunningRef.current = false;
          desktopRemoteActiveSessionRef.current = null;
          setDesktopRemoteRunning(false);
          setDesktopRemoteActiveSession(null);
        }
        if (ev.device_id) {
          triggerBackgroundRemoteRelease(ev.device_id, {
            sessionId: ev.session_id,
            immediate: true,
            source: "window_exit",
          });
        }
      } else if (ev.phase === "error") {
        if (ev.session_id) {
          exitedDesktopSessionIdsRef.current.add(ev.session_id);
          if (exitedDesktopSessionIdsRef.current.size > 32) {
            const first = exitedDesktopSessionIdsRef.current.values().next().value;
            if (first) exitedDesktopSessionIdsRef.current.delete(first);
          }
          if (ev.message) {
            desktopErrorMessageBySessionRef.current.set(ev.session_id, ev.message);
            if (desktopErrorMessageBySessionRef.current.size > 32) {
              const firstKey = desktopErrorMessageBySessionRef.current.keys().next().value;
              if (firstKey) desktopErrorMessageBySessionRef.current.delete(firstKey);
            }
          }
        }
        if (!isStaleSessionEvent) {
          desktopRemoteRunningRef.current = false;
          desktopRemoteActiveSessionRef.current = null;
          setDesktopRemoteRunning(false);
          setDesktopRemoteActiveSession(null);
          if (ev.message) {
            setRemoteError(ev.message);
          }
          if (ev.device_id) {
            triggerBackgroundRemoteRelease(ev.device_id, {
              ...(ev.session_id ? { sessionId: ev.session_id } : {}),
              immediate: true,
              source: "window_exit",
            });
          }
        }
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlisten = fn;
      }
    });
    void subscribeDesktopRemoteToolbarDisconnect((payload) => {
      if (disposed) return;
      const activeSnap = desktopRemoteActiveSessionRef.current;
      desktopRemoteRunningRef.current = false;
      desktopRemoteActiveSessionRef.current = null;
      setDesktopRemoteRunning(false);
      setDesktopRemoteActiveSession(null);
      setDesktopRemoteEvent(null);
      const targetId = payload.device_id || activeSnap?.deviceId;
      const sessionId = payload.session_id || activeSnap?.sessionId;
      if (sessionId) {
        exitedDesktopSessionIdsRef.current.add(sessionId);
      }
      if (targetId) {
        triggerBackgroundRemoteRelease(targetId, {
          ...(sessionId ? { sessionId } : {}),
          immediate: true,
          source: "toolbar",
        });
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenToolbarDisconnect = fn;
      }
    });
    void subscribeDesktopRemotePrivacyChanged((payload) => {
      if (disposed) return;
      const devId = payload.device_id.trim();
      if (!devId) return;
      const nextMode = normalizeRemotePrivacyMode(payload.privacy_mode);
      const formattedWarn = formatRemotePrivacyWarning(payload.privacy_warning);
      const matchedKeys = new Set<string>([devId]);
      const lowDevId = devId.toLowerCase();
      setRemoteDevices((prev) =>
        prev.map((d) => {
          if (
            d.device_id.toLowerCase() === lowDevId ||
            d.machine_id.toLowerCase() === lowDevId
          ) {
            matchedKeys.add(d.device_id);
            if (d.lockscreen_rescue) {
              return d;
            }
            return {
              ...d,
              privacy_supported: true,
              privacy_active: payload.privacy_active,
              privacy_mode: nextMode,
              privacy_warning: formattedWarn,
            };
          }
          return d;
        })
      );
      if (formattedWarn) {
        setRemotePrivacyAlertByDevice((prev) => {
          const next = { ...prev };
          for (const key of matchedKeys) next[key] = formattedWarn;
          return next;
        });
      } else {
        setRemotePrivacyAlertByDevice((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const key of matchedKeys) {
            if (key in next) {
              delete next[key];
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }).then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenPrivacyChanged = fn;
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
      unlistenToolbarDisconnect?.();
      unlistenPrivacyChanged?.();
    };
  }, [triggerBackgroundRemoteRelease]);

  // Fallback frontend heartbeat only if Rust native 30s heartbeat could not receive a gateway URL
  useEffect(() => {
    if (detectPlatform() !== "tauri") return;
    if (!desktopRemoteRunning || !desktopRemoteActiveSession) return;
    const { deviceId, sessionId } = desktopRemoteActiveSession;
    if (!deviceId || !sessionId) return;
    const client = clientRef.current;
    if (client && client.getEffectiveBaseUrl()) {
      // Rust native Tokio 30s heartbeat owns keepalive for this session without WebView timer throttling
      return;
    }
    let disposed = false;
    const sendBeat = () => {
      if (disposed) return;
      const c = clientRef.current;
      if (!c || !c.hasCredentials()) return;
      void c.sendRemoteHeartbeat({ device_id: deviceId, session_id: sessionId });
    };
    sendBeat();
    const timer = window.setInterval(sendBeat, 45_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [desktopRemoteRunning, desktopRemoteActiveSession]);

  // On-demand short-lived remote warmup: enabled on Android and Tauri desktop when entering an online device detail page.
  // Automatically cancels warmup when leaving the detail page, switching device, or backgrounding without launching.
  useEffect(() => {
    const plat = detectPlatform();
    if (!activeRemoteDetailDeviceId || !connected || !selectedRemoteOnline || (plat !== "android" && plat !== "tauri")) {
      setRemoteWarmupState("idle");
      return;
    }
    if (selectedRemoteIsFallback && remoteDevicesLoading) {
      setRemoteWarmupState("idle");
      return;
    }
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) {
      setRemoteWarmupState("idle");
      return;
    }
    if (remoteWarmupUnsupportedRef.current) {
      setRemoteWarmupState("unsupported");
      return;
    }
    const dev = selectedRemoteDeviceRef.current;
    if (!dev || !isDeviceRemoteReady(dev)) {
      setRemoteWarmupState("idle");
      return;
    }
    if (dev.apollo_running) {
      setRemoteWarmupState("ready");
      return;
    }
    const suppressUntil = manualStopSuppressWarmupUntilRef.current.get(activeRemoteDetailDeviceId) || 0;
    if (Date.now() < suppressUntil || remoteReleasingInFlightRef.current.has(activeRemoteDetailDeviceId)) {
      setRemoteWarmupState("idle");
      return;
    }

    let disposed = false;
    const warmupAbort = new AbortController();
    let pollTimer: number | null = null;
    let startDelayTimer: number | null = null;
    const targetDeviceId = activeRemoteDetailDeviceId;

    const session = {
      deviceId: targetDeviceId,
      initiated: false,
      launched: false,
    };
    remoteWarmupSessionRef.current = session;
    setRemoteWarmupState("idle");

    const clearPollTimer = () => {
      if (pollTimer !== null) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const scheduleReadyPoll = (attempt: number) => {
      if (disposed) return;
      if (attempt > REMOTE_WARMUP_MAX_POLL_ATTEMPTS) {
        setRemoteWarmupState((prev) => (prev === "warming" ? "idle" : prev));
        return;
      }
      pollTimer = window.setTimeout(() => {
        pollTimer = null;
        if (disposed) return;
        const curSession = remoteWarmupSessionRef.current;
        if (
          !curSession ||
          curSession !== session ||
          curSession.deviceId !== targetDeviceId ||
          !curSession.initiated ||
          curSession.launched
        ) {
          return;
        }
        const activeClient = clientRef.current;
        if (!activeClient || !activeClient.hasCredentials()) {
          setRemoteWarmupState((prev) => (prev === "warming" ? "idle" : prev));
          return;
        }
        void refreshRemoteDevicesNow(activeClient, { silent: true })
          .then((listRes) => {
            if (disposed) return;
            const latestSession = remoteWarmupSessionRef.current;
            if (
              !latestSession ||
              latestSession !== session ||
              !latestSession.initiated ||
              latestSession.launched
            ) {
              return;
            }
            if (listRes.supported && listRes.ok) {
              const refreshedDev = listRes.devices.find((d) => d.device_id === targetDeviceId);
              if (refreshedDev?.apollo_running) {
                setRemoteWarmupState("ready");
                return;
              }
              if (refreshedDev && !isDeviceRemoteReady(refreshedDev)) {
                setRemoteWarmupState("idle");
                return;
              }
            }
            scheduleReadyPoll(attempt + 1);
          })
          .catch(() => {
            if (!disposed) scheduleReadyPoll(attempt + 1);
          });
      }, REMOTE_WARMUP_POLL_INTERVAL_MS);
    };

    const isTargetRemoteActive = () =>
      (desktopRemoteRunningRef.current &&
        desktopRemoteActiveSessionRef.current?.deviceId === targetDeviceId) ||
      (remoteLaunchingRef.current && remoteLaunchingDeviceIdRef.current === targetDeviceId);

    const onVisibilityChange = () => {
      if (disposed || document.visibilityState !== "hidden") return;
      const curSession = remoteWarmupSessionRef.current;
      if (
        !curSession ||
        curSession.deviceId !== targetDeviceId ||
        !curSession.initiated ||
        curSession.launched ||
        isTargetRemoteActive()
      ) {
        return;
      }
      clearPollTimer();
      curSession.initiated = false;
      setRemoteWarmupState((prev) => (prev === "unsupported" ? prev : "idle"));
      if (!remoteWarmupUnsupportedRef.current) {
        void clientRef.current?.warmupRemoteHost(targetDeviceId, { cancel: true });
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    // Wait 2.5s before sending warmup so glancing at device status or clicking Stop never wakes remote GPU
    startDelayTimer = window.setTimeout(() => {
      startDelayTimer = null;
      if (disposed || document.visibilityState === "hidden") return;
      const curSuppress = manualStopSuppressWarmupUntilRef.current.get(targetDeviceId) || 0;
      if (Date.now() < curSuppress || remoteReleasingInFlightRef.current.has(targetDeviceId)) {
        return;
      }
      if (selectedRemoteDeviceRef.current?.apollo_running) {
        setRemoteWarmupState("ready");
        return;
      }
      setRemoteWarmupState("warming");
      void client
        .warmupRemoteHost(targetDeviceId, { ttl_sec: 60, signal: warmupAbort.signal })
        .then((res) => {
          if (disposed) return;
          if (!res.supported) {
            if (!selectedRemoteDeviceRef.current?.lockscreen_rescue) {
              remoteWarmupUnsupportedRef.current = true;
            }
            if (remoteWarmupSessionRef.current === session) {
              remoteWarmupSessionRef.current = null;
            }
            setRemoteWarmupState("unsupported");
            return;
          }
          if (!res.ok) {
            setRemoteWarmupState("idle");
            return;
          }
          if (isRemoteWarmupSkipped(res)) {
            setRemoteWarmupState("idle");
            return;
          }
          const curSession = remoteWarmupSessionRef.current;
          if (!curSession || curSession !== session) {
            return;
          }
          if (curSession.launched || isTargetRemoteActive()) {
            setRemoteWarmupState("ready");
            return;
          }
          if (document.visibilityState === "hidden" && !isTargetRemoteActive()) {
            setRemoteWarmupState("idle");
            void clientRef.current?.warmupRemoteHost(targetDeviceId, { cancel: true });
            return;
          }
          curSession.initiated = true;
          const isReady = isRemoteWarmupReady(res);
          if (isReady) {
            setRemoteWarmupState("ready");
            setRemoteDevices((prev) =>
              prev.map((item) =>
                item.device_id === targetDeviceId ? { ...item, apollo_running: true } : item
              )
            );
          } else {
            setRemoteWarmupState("warming");
            scheduleReadyPoll(1);
          }
        })
        .catch(() => {
          if (!disposed) {
            setRemoteWarmupState("idle");
          }
        });
    }, 2500);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (startDelayTimer !== null) {
        window.clearTimeout(startDelayTimer);
        startDelayTimer = null;
      }
      warmupAbort.abort();
      clearPollTimer();
      const curSession = remoteWarmupSessionRef.current;
      if (
        curSession &&
        curSession.deviceId === targetDeviceId &&
        curSession.initiated &&
        !curSession.launched &&
        !isTargetRemoteActive() &&
        !remoteWarmupUnsupportedRef.current
      ) {
        remoteWarmupSessionRef.current = null;
        void clientRef.current?.warmupRemoteHost(targetDeviceId, { cancel: true });
      } else if (curSession?.deviceId === targetDeviceId) {
        remoteWarmupSessionRef.current = null;
      }
    };
  }, [
    activeRemoteDetailDeviceId,
    connected,
    selectedRemoteOnline,
    selectedRemoteIsFallback,
    selectedRemoteReady,
    remoteDevicesLoading,
  ]);

  // Keep warmup badge in sync when remoteDevices refresh updates apollo_running while staying on detail page
  useEffect(() => {
    const plat = detectPlatform();
    if (!activeRemoteDetailDeviceId || !connected || (plat !== "android" && plat !== "tauri")) return;
    if (remoteWarmupUnsupportedRef.current) return;
    if (!selectedRemoteDevice || !isDeviceRemoteReady(selectedRemoteDevice)) {
      setRemoteWarmupState("idle");
    } else if (selectedRemoteDevice.apollo_running) {
      setRemoteWarmupState("ready");
    } else {
      setRemoteWarmupState((prev) => (prev === "ready" ? "idle" : prev));
    }
  }, [
    activeRemoteDetailDeviceId,
    connected,
    selectedRemoteReady,
    selectedRemoteDevice?.online,
    selectedRemoteDevice?.apollo_running,
  ]);

  const handleLaunchRemoteDesktop = useCallback(
    async (
      device: RemoteDeviceCard,
      prefs: RemoteSessionPrefs,
      override?: { viewOnly?: boolean }
    ) => {
      if (!isDeviceRemoteReady(device)) {
        setRemoteError(
          device.online
            ? "该设备当前仅开启消息与多机文件同步，尚未启用远程控制"
            : "该设备当前离线，请待其上线后再尝试远控"
        );
        return;
      }
      const platform = detectPlatform();
      if (platform !== "android" && platform !== "tauri") {
        setRemoteError("当前浏览器预览模式不支持拉流，请在电脑版或手机版 CatLink 内一键进入高刷远控桌面");
        return;
      }
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        setRemoteError("当前尚未连接猫猫连线网关，请先确保在线");
        return;
      }
      if (remoteLaunchTimerRef.current !== null) {
        window.clearInterval(remoteLaunchTimerRef.current);
        remoteLaunchTimerRef.current = null;
      }

      const launchSeq = ++remoteLaunchSeqRef.current;
      remoteLaunchingRef.current = true;
      remoteLaunchingDeviceIdRef.current = device.device_id;
      const launchStartMs = Date.now();
      let preparedSessionId = "";
      let launchedSuccessfully = false;

      const cleanupOrphanSession = (sessionId?: string) => {
        if (!sessionId) return;
        void client.stopRemoteSession({
          device_id: device.device_id,
          session_id: sessionId,
          immediate: false,
          idle_shutdown_sec: 0,
        });
      };

      setRemoteBusy(true);
      setRemoteLaunchElapsedSec(0);
      setRemoteError(null);
      if (platform === "tauri") {
        setDesktopRemoteEvent(null);
      }
      remoteLaunchTimerRef.current = window.setInterval(() => {
        if (remoteLaunchSeqRef.current !== launchSeq) return;
        setRemoteLaunchElapsedSec(Math.max(0, Math.floor((Date.now() - launchStartMs) / 1000)));
      }, 1000);

      try {
        const androidConn = platform === "android" ? getAndroidConnectionState() : null;
        const preferRelay =
          platform === "android" &&
          (androidConn?.mode === "cloud_5g" ||
            (!androidConn?.lan_connected &&
              Boolean(androidConn?.cloud_5g_connected || androidConn?.has_wifi === false)));
        const effectiveTransport =
          prefs.transport_pref === "lan"
            ? "lan"
            : prefs.transport_pref === "relay_443" || prefs.transport_pref === "p2p"
              ? "relay_443"
              : platform === "tauri"
                ? "auto"
                : preferRelay
                  ? "relay_443"
                  : "lan";
        const bitrateKbps = resolveEffectiveBitrateKbps(
          prefs,
          effectiveTransport === "relay_443" ? "relay_443" : "lan"
        );
        const primaryDisp = device.displays?.find((d) => d.primary) || device.displays?.[0];
        const reqWidth =
          prefs.display_mode === "virtual_20_9"
            ? 2480
            : prefs.display_mode === "virtual_custom"
              ? prefs.custom_width
              : primaryDisp?.width || 2560;
        const reqHeight =
          prefs.display_mode === "virtual_20_9"
            ? 1116
            : prefs.display_mode === "virtual_custom"
              ? prefs.custom_height
              : primaryDisp?.height || 1600;

        // Do not hard-abort prepareRemoteSession on UI cancel: keep its 25s timeout so a newly created
        // session_id is received and explicitly stopped below without leaving an orphaned host session.
        const effectivePrivacyPref = resolveEffectivePrivacyPrefMode(prefs.privacy_mode, device);
        const prepared = await client.prepareRemoteSession({
          device_id: device.device_id,
          display_mode: prefs.display_mode,
          width: reqWidth,
          height: reqHeight,
          fps: prefs.fps,
          bitrate_kbps: bitrateKbps,
          transport: effectiveTransport,
          auto_spawn_relay_tunnel: platform === "tauri" && effectiveTransport === "auto",
          privacy_mode: effectivePrivacyPref !== "none" ? effectivePrivacyPref : undefined,
        });
        preparedSessionId = prepared.session_id || "";
        const preparedPrivacyWarn = formatRemotePrivacyWarning(prepared.privacy_warning);
        if (
          prepared.privacy_active !== undefined ||
          prepared.privacy_mode !== undefined ||
          preparedPrivacyWarn
        ) {
          setRemoteDevices((prev) =>
            prev.map((d) =>
              d.device_id === device.device_id
                ? {
                    ...d,
                    privacy_active:
                      prepared.privacy_active !== undefined
                        ? prepared.privacy_active
                        : d.privacy_active,
                    privacy_mode:
                      prepared.privacy_mode !== undefined ? prepared.privacy_mode : d.privacy_mode,
                    privacy_warning: preparedPrivacyWarn,
                  }
                : d
            )
          );
        }
        if (preparedPrivacyWarn) {
          setRemotePrivacyAlertByDevice((prev) => ({
            ...prev,
            [device.device_id]: preparedPrivacyWarn,
          }));
        } else {
          setRemotePrivacyAlertByDevice((prev) => {
            if (!(device.device_id in prev)) return prev;
            const next = { ...prev };
            delete next[device.device_id];
            return next;
          });
        }

        if (remoteLaunchSeqRef.current !== launchSeq) {
          cleanupOrphanSession(preparedSessionId);
          return;
        }

        const lanEndpoints = prepared.lan_endpoints || [];
        let activeGatewayHost = "";
        try {
          const baseUrl = client.getEffectiveBaseUrl();
          if (baseUrl) activeGatewayHost = new URL(baseUrl).hostname;
        } catch {
          activeGatewayHost = "";
        }
        const lanEp =
          (activeGatewayHost && activeGatewayHost !== "127.0.0.1" && activeGatewayHost !== "localhost"
            ? lanEndpoints.find((e) => e.host === activeGatewayHost)
            : undefined) || lanEndpoints[0];
        const relayNodes = prepared.relay_endpoints || [];
        const preferredRelayNodeId = prepared.relay_tunnel?.node_id;
        const relayEp =
          (preferredRelayNodeId
            ? relayNodes.find((n) => n.node_id === preferredRelayNodeId)
            : undefined) ||
          relayNodes.find((n) => Boolean(n.cert_sha256 && n.cert_sha256.length === 64)) ||
          relayNodes[0];

        const relayHostStr = (relayEp?.host || "").trim();
        const lanHosts = Array.from(
          new Set(
            [
              ...(lanEp?.host ? [lanEp.host] : []),
              ...lanEndpoints.map((e) => e.host),
              ...(device.lan_hosts || []),
            ]
              .map((h) => (h || "").trim())
              .filter((h) => Boolean(h) && h !== relayHostStr)
          )
        );
        const primaryLanHost = lanHosts[0] || "";

        const hostAddress =
          effectiveTransport === "relay_443"
            ? relayHostStr || primaryLanHost
            : primaryLanHost || relayHostStr;

        if (!hostAddress) {
          cleanupOrphanSession(preparedSessionId);
          setRemoteError("未获取到可用远控地址，请先点击「立即对账」并确认目标电脑在线");
          return;
        }
        if (effectiveTransport === "lan" && !primaryLanHost) {
          cleanupOrphanSession(preparedSessionId);
          setRemoteError("未获取到目标电脑的局域网直连地址，请切回「自动择优」或点击「立即对账」重试");
          return;
        }
        if (effectiveTransport === "relay_443") {
          if (!relayEp?.host || !relayEp?.cert_sha256 || !prepared.ticket) {
            cleanupOrphanSession(preparedSessionId);
            setRemoteError("当前 5G 中继节点信息不完整（缺少钉扎指纹或票据），请先点击「立即对账」重试");
            return;
          }
          if (prepared.relay_tunnel && !prepared.relay_tunnel.spawned) {
            cleanupOrphanSession(preparedSessionId);
            setRemoteError(
              `主机 5G 中继隧道未就绪（${prepared.relay_tunnel.reason || "spawn_failed"}），请稍后重试`
            );
            return;
          }
        }

        const primaryW = primaryDisp?.width || 2560;
        const primaryH = primaryDisp?.height || 1600;

        // Reconcile once with native Android gesture & idle prefs right before launch so drawer edits never roll back
        let launchPrefs = prefs;
        const latestNativeGesture = readNativeRemoteGesturePrefs();
        if (latestNativeGesture) {
          const nativeTs =
            typeof latestNativeGesture.updated_at_ms === "number" &&
            Number.isFinite(latestNativeGesture.updated_at_ms)
              ? Math.round(latestNativeGesture.updated_at_ms)
              : undefined;
          if (
            (nativeTs !== undefined && nativeTs > 0 && nativeTs >= remoteGestureUpdatedAtRef.current) ||
            (nativeTs === undefined && remoteGestureUpdatedAtRef.current === 0)
          ) {
            launchPrefs = sanitizeRemotePrefs({
              ...prefs,
              ...(latestNativeGesture.touch_mode !== undefined
                ? { touch_mode: latestNativeGesture.touch_mode }
                : {}),
              ...(latestNativeGesture.single_finger_drag_mode !== undefined
                ? { single_finger_drag_mode: latestNativeGesture.single_finger_drag_mode }
                : {}),
              ...(latestNativeGesture.double_tap_drag_mode !== undefined
                ? { double_tap_drag_mode: latestNativeGesture.double_tap_drag_mode }
                : {}),
              ...(latestNativeGesture.auto_keyboard_on_input !== undefined
                ? { auto_keyboard_on_input: latestNativeGesture.auto_keyboard_on_input }
                : {}),
              ...(latestNativeGesture.long_press_drag_enabled !== undefined
                ? { long_press_drag_enabled: latestNativeGesture.long_press_drag_enabled }
                : {}),
              ...(latestNativeGesture.idle_auto_disconnect_min !== undefined
                ? { idle_auto_disconnect_min: latestNativeGesture.idle_auto_disconnect_min }
                : {}),
            });
            mergeNativeRemoteGesturePrefs(latestNativeGesture);
          }
        }

        if (remoteLaunchSeqRef.current !== launchSeq) {
          cleanupOrphanSession(preparedSessionId);
          return;
        }

        if (platform === "tauri") {
          setDesktopRemoteEvent({
            phase: "launching",
            message: "正在启动高刷远控引擎…",
            device_id: device.device_id,
            session_id: prepared.session_id,
          });
          const desktopStatus = await launchDesktopRemoteSession({
            device_id: device.device_id,
            device_name: prepared.host_name || device.name,
            host_address: primaryLanHost,
            lan_hosts: lanHosts,
            https_port: prepared.apollo_https_port || lanEp?.https_port || 47984,
            http_port: prepared.apollo_http_port || lanEp?.http_port || 47989,
            session_id: prepared.session_id,
            ticket: prepared.ticket || "",
            transport: effectiveTransport,
            display_mode: prepared.display_mode || launchPrefs.display_mode,
            window_mode: launchPrefs.desktop_window_mode || "windowed",
            width: prepared.width || reqWidth,
            height: prepared.height || reqHeight,
            fps: prepared.fps || launchPrefs.fps,
            bitrate_kbps: prepared.bitrate_kbps || bitrateKbps,
            prefer_hevc: launchPrefs.prefer_hevc,
            audio_enabled: launchPrefs.audio_enabled,
            view_only: override?.viewOnly ?? launchPrefs.view_only,
            relay_host: relayEp?.host || "",
            relay_port: relayEp?.https_port || 443,
            relay_sni: relayEp?.sni || "catremote-v1.internal",
            relay_cert_sha256: relayEp?.cert_sha256 || "",
            relay_node_id: relayEp?.node_id || "",
            gateway_base_url: client.getEffectiveBaseUrl() || "",
            gateway_token: client.getAuthToken(),
            mirror_prefix: personalizationRef.current.update_mirror_prefix || "",
            theme_mode: resolvedTheme,
            privacy_supported: device.lockscreen_rescue
              ? false
              : Boolean(
                  device.privacy_supported || (device.privacy_modes && device.privacy_modes.length > 0)
                ),
            privacy_active: device.lockscreen_rescue
              ? false
              : Boolean(prepared.privacy_active ?? device.privacy_active),
            privacy_mode: device.lockscreen_rescue
              ? "none"
              : prepared.privacy_mode || device.privacy_mode || "none",
            privacy_warning: device.lockscreen_rescue ? null : preparedPrivacyWarn,
            recommended_app_name: prepared.recommended_app_name ?? null,
          });
          if (remoteLaunchSeqRef.current !== launchSeq) {
            void stopDesktopRemoteSession();
            cleanupOrphanSession(preparedSessionId);
            return;
          }
          if (desktopStatus?.running) {
            const alreadyExitedDuringLaunch = exitedDesktopSessionIdsRef.current.has(prepared.session_id);
            launchedSuccessfully = !alreadyExitedDuringLaunch;
            // Clear launching flag synchronously BEFORE awaiting fetchRemoteDevices so switching tabs
            // right after the remote window appears never triggers handleCancelRemoteLaunch().
            remoteLaunchingRef.current = false;
            remoteLaunchingDeviceIdRef.current = null;
            if (remoteLaunchTimerRef.current !== null) {
              window.clearInterval(remoteLaunchTimerRef.current);
              remoteLaunchTimerRef.current = null;
            }
            setRemoteBusy(false);
            setRemoteLaunchElapsedSec(0);
            if (!alreadyExitedDuringLaunch) {
              const nextSess = {
                deviceId: device.device_id,
                sessionId: prepared.session_id,
              };
              desktopRemoteRunningRef.current = true;
              desktopRemoteActiveSessionRef.current = nextSess;
              setDesktopRemoteRunning(true);
              setDesktopRemoteActiveSession(nextSess);
            } else {
              desktopRemoteRunningRef.current = false;
              desktopRemoteActiveSessionRef.current = null;
              setDesktopRemoteRunning(false);
              setDesktopRemoteActiveSession(null);
              const specificErr = desktopErrorMessageBySessionRef.current.get(prepared.session_id);
              if (specificErr) {
                setRemoteError(specificErr);
              }
              triggerBackgroundRemoteRelease(device.device_id, {
                sessionId: prepared.session_id,
                immediate: true,
                source: "window_exit",
              });
            }
            if (remoteWarmupSessionRef.current?.deviceId === device.device_id) {
              remoteWarmupSessionRef.current.launched = true;
            }
            setRemoteWarmupState((prev) => (prev === "unsupported" ? prev : "ready"));
          } else {
            desktopRemoteRunningRef.current = false;
            desktopRemoteActiveSessionRef.current = null;
            setDesktopRemoteRunning(false);
            setDesktopRemoteActiveSession(null);
            cleanupOrphanSession(preparedSessionId);
            const specificErr = desktopErrorMessageBySessionRef.current.get(prepared.session_id);
            setRemoteError(specificErr || "启动电脑远控窗口失败，请检查网络连接后重试");
          }
          await refreshRemoteDevicesNow(client, { silent: true });
          return;
        }

        const launchRes = launchAndroidRemoteSession({
          device_id: device.device_id,
          device_name: prepared.host_name || device.name,
          host_address: hostAddress,
          https_port: prepared.apollo_https_port || lanEp?.https_port || 47984,
          http_port: prepared.apollo_http_port || lanEp?.http_port || 47989,
          session_id: prepared.session_id,
          ticket: prepared.ticket,
          transport: effectiveTransport,
          display_mode: prepared.display_mode || launchPrefs.display_mode,
          width: prepared.width || reqWidth,
          height: prepared.height || reqHeight,
          primary_width: primaryW,
          primary_height: primaryH,
          fps: prepared.fps || launchPrefs.fps,
          bitrate_kbps: prepared.bitrate_kbps || bitrateKbps,
          prefer_hevc: launchPrefs.prefer_hevc,
          audio_enabled: launchPrefs.audio_enabled,
          view_only: override?.viewOnly ?? launchPrefs.view_only,
          touch_mode: launchPrefs.touch_mode,
          single_finger_drag_mode: launchPrefs.single_finger_drag_mode,
          double_tap_drag_mode: launchPrefs.double_tap_drag_mode,
          auto_keyboard_on_input: launchPrefs.auto_keyboard_on_input,
          long_press_drag_enabled: launchPrefs.long_press_drag_enabled,
          gesture_prefs_updated_at_ms: remoteGestureUpdatedAtRef.current,
          virtual_mouse_enabled: launchPrefs.virtual_mouse_enabled,
          clipboard_auto_sync: launchPrefs.clipboard_auto_sync,
          rail_dock: launchPrefs.rail_dock,
          idle_auto_disconnect_min: launchPrefs.idle_auto_disconnect_min,
          bg_auto_disconnect_sec: launchPrefs.bg_auto_disconnect_sec,
          relay_host: relayEp?.host || "",
          relay_port: relayEp?.https_port || 443,
          relay_sni: relayEp?.sni || "catremote-v1.internal",
          relay_cert_sha256: relayEp?.cert_sha256 || "",
          relay_node_id: relayEp?.node_id || "",
          privacy_supported: device.lockscreen_rescue
            ? false
            : Boolean(
                device.privacy_supported || (device.privacy_modes && device.privacy_modes.length > 0)
              ),
          privacy_active: device.lockscreen_rescue
            ? false
            : Boolean(prepared.privacy_active ?? device.privacy_active),
          privacy_mode: device.lockscreen_rescue
            ? "none"
            : prepared.privacy_mode || device.privacy_mode || "none",
          recommended_app_name: prepared.recommended_app_name ?? null,
        });
        if (launchRes.ok) {
          launchedSuccessfully = true;
          if (remoteWarmupSessionRef.current?.deviceId === device.device_id) {
            remoteWarmupSessionRef.current.launched = true;
          }
          setRemoteWarmupState((prev) => (prev === "unsupported" ? prev : "ready"));
        } else {
          cleanupOrphanSession(preparedSessionId);
          setRemoteError(launchRes.error || "启动远控桌面失败，请稍后重试");
        }
        await refreshRemoteDevicesNow(client, { silent: true });
      } catch (err) {
        if (preparedSessionId && !launchedSuccessfully) {
          cleanupOrphanSession(preparedSessionId);
        }
        if (isAbortError(err) || remoteLaunchSeqRef.current !== launchSeq) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err || "建立远控会话失败");
        appendDiagLog("ERROR", "RemoteLaunch", `device=${device.device_id} err=${msg}`);
        setRemoteError(
          /404|NOT_FOUND/i.test(msg)
            ? "底座远控控制面正在上线中，待底座热切完成后即可一键进入高刷桌面"
            : msg
        );
      } finally {
        if (remoteLaunchSeqRef.current === launchSeq) {
          remoteLaunchingRef.current = false;
          remoteLaunchingDeviceIdRef.current = null;
          if (remoteLaunchTimerRef.current !== null) {
            window.clearInterval(remoteLaunchTimerRef.current);
            remoteLaunchTimerRef.current = null;
          }
          setRemoteBusy(false);
          setRemoteLaunchElapsedSec(0);
        }
      }
    },
    [mergeNativeRemoteGesturePrefs, resolvedTheme]
  );

  const handleToggleRemotePrivacy = useCallback(
    async (device: RemoteDeviceCard, enabled: boolean, mode?: RemotePrivacyPrefMode) => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      const devId = device.device_id;
      setRemotePrivacyTogglingByDevice((prev) => ({ ...prev, [devId]: true }));
      setRemoteError(null);
      try {
        const effectiveToggleMode = enabled
          ? resolveEffectivePrivacyPrefMode(mode || "capture_exempt_curtain", device)
          : "none";
        const res = await client.toggleRemotePrivacy({
          device_id: devId,
          enabled,
          mode: enabled
            ? effectiveToggleMode !== "none"
              ? effectiveToggleMode
              : "capture_exempt_curtain"
            : "none",
        });
        if (!res.ok) {
          setRemoteError(res.error || "切换隐私黑屏失败，请确认目标电脑底座在线并已更新");
          return;
        }
        const formattedWarn = formatRemotePrivacyWarning(res.privacy_warning);
        setRemoteDevices((prev) =>
          prev.map((d) =>
            d.device_id === devId && !d.lockscreen_rescue
              ? {
                  ...d,
                  privacy_supported: true,
                  privacy_active: res.privacy_active,
                  privacy_mode: res.privacy_mode,
                  privacy_warning: formattedWarn,
                }
              : d
          )
        );
        if (formattedWarn) {
          setRemotePrivacyAlertByDevice((prev) => ({ ...prev, [devId]: formattedWarn }));
        } else {
          setRemotePrivacyAlertByDevice((prev) => {
            if (!(devId in prev)) return prev;
            const next = { ...prev };
            delete next[devId];
            return next;
          });
        }
        const activeDevId = desktopRemoteActiveSessionRef.current?.deviceId;
        if (
          detectPlatform() === "tauri" &&
          desktopRemoteRunningRef.current &&
          activeDevId &&
          activeDevId.toLowerCase() === devId.toLowerCase()
        ) {
          void syncDesktopRemotePrivacy({
            deviceId: devId,
            privacyActive: res.privacy_active,
            privacyMode: res.privacy_mode,
            privacyWarning: formattedWarn,
          });
        }
      } finally {
        setRemotePrivacyTogglingByDevice((prev) => {
          if (!prev[devId]) return prev;
          const next = { ...prev };
          delete next[devId];
          return next;
        });
      }
    },
    []
  );

  const handleDismissRemotePrivacyAlert = useCallback((deviceId: string) => {
    setRemotePrivacyAlertByDevice((prev) => {
      if (!(deviceId in prev)) return prev;
      const next = { ...prev };
      delete next[deviceId];
      return next;
    });
  }, []);

  const handleStopRemoteSession = useCallback(async (device: RemoteDeviceCard) => {
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    handleCancelRemoteLaunch();
    setRemoteError(null);
    if (
      detectPlatform() === "tauri" &&
      desktopRemoteActiveSessionRef.current?.deviceId === device.device_id
    ) {
      try {
        await stopDesktopRemoteSession();
      } catch {
        // best-effort local window stop
      }
      setDesktopRemoteRunning(false);
      setDesktopRemoteActiveSession(null);
      setDesktopRemoteEvent(null);
    }
    // Release remote GPU asynchronously in background so UI never freezes waiting for Apollo stop
    triggerBackgroundRemoteRelease(device.device_id, {
      immediate: true,
      source: "manual",
    });
  }, [handleCancelRemoteLaunch, triggerBackgroundRemoteRelease]);

  // Refresh live backend storage stats & force-refresh capabilities when opening Settings/Storage
  // so hot-upgraded bridges (e.g. v3.1.13 selective cleanup / origin rehydration) unlock immediately.
  useEffect(() => {
    if (activeTab !== "settings" && activeTab !== "appearance") return;
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    let alive = true;
    void client
      .fetchStorageStats()
      .then((st) => {
        if (alive && st) setBackendStorage(st);
      })
      .catch(() => null);
    if (activeTab === "settings") {
      void client
        .fetchBootstrapCapabilities(true)
        .then((bootRes) => {
          if (!alive || !bootRes || clientRef.current !== client) return;
          if (typeof bootRes.capabilities?.profile_avatars_v1 === "boolean") {
            profileAvatarsV1SupportedRef.current = bootRes.capabilities.profile_avatars_v1;
          }
          client.setBootstrapCapabilities(bootRes);
          setGatewayBootstrap(bootRes);
          setGatewayCapabilities(bootRes.capabilities || {});
        })
        .catch(() => null);
    }
    return () => {
      alive = false;
    };
  }, [activeTab, settingsSection, connected]);

  const handleSelectMainTab = useCallback(
    (nextTab: MainNavTab) => {
      const plan = computeTabSwitchCleanup(
        activeTabRef.current,
        nextTab,
        isDrawerOverlayViewportRef.current
      );
      if (plan.resetActiveTerminal && activeTerminalDeviceIdRef.current) {
        setActiveTerminalDeviceId(null);
      }
      if (plan.resetSelectedRemoteDevice && selectedRemoteDeviceIdRef.current) {
        setSelectedRemoteDeviceId(null);
        setRemoteError(null);
      }
      if (plan.resetAssistantView && inAssistantViewRef.current) {
        setInAssistantView(false);
      }
      if (plan.resetArchivedView && inArchivedViewRef.current) {
        setInArchivedView(false);
      }
      if (plan.resetScopedSearch && scopedSearchEntityIdRef.current) {
        setScopedSearchEntityId(null);
      }
      if (plan.closeRightDrawer && personalizationRef.current.show_right_drawer) {
        updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true });
      }
      if (plan.clearChatReturnOrigin) {
        chatReturnOriginRef.current = null;
      }
      setActiveTab(nextTab);
      if (plan.resetMobileInChat) {
        setMobileInChat(false);
      }
    },
    [updatePersonalization]
  );

  const handleExitMobileChat = useCallback(() => {
    const resolution = resolveChatBackTarget(chatReturnOriginRef.current, activeTabRef.current);
    chatReturnOriginRef.current = null;
    if (resolution.nextTab !== activeTabRef.current) {
      setActiveTab(resolution.nextTab);
    }
    setInAssistantView(resolution.nextInAssistantView);
    setInArchivedView(resolution.nextInArchivedView);
    if (resolution.nextSelectedRemoteDeviceId !== undefined) {
      setSelectedRemoteDeviceId(resolution.nextSelectedRemoteDeviceId);
    }
    setMobileInChat(resolution.nextMobileInChat);
  }, []);

  const handleCloseScopedSearch = useCallback(() => {
    setScopedSearchEntityId(null);
    const origin = chatReturnOriginRef.current;
    chatReturnOriginRef.current = null;
    if (origin?.restoreChatEntityId && isNarrowViewportRef.current) {
      setSelectedEntityId(origin.restoreChatEntityId);
      setActiveTab(resolveDefaultTabForEntity(origin.restoreChatEntityId));
      setMobileInChat(true);
    }
  }, []);

  const handleSelectMainTabRef = useRef(handleSelectMainTab);
  handleSelectMainTabRef.current = handleSelectMainTab;
  const handleExitMobileChatRef = useRef(handleExitMobileChat);
  handleExitMobileChatRef.current = handleExitMobileChat;
  showSocialToastRef.current = showSocialToast;

  // Android hardware/gesture back button handling (single stable priority-0 handler reading latest refs)
  useEffect(() => {
    return registerCatLinkBackHandler(() => {
      const curTab = activeTabRef.current;
      const curIsChatMode = curTab === "messages" || curTab === "boards";
      if (curTab === "devices" && activeTerminalDeviceIdRef.current) {
        setActiveTerminalDeviceId(null);
        return true;
      }
      if (curTab === "devices" && selectedRemoteDeviceIdRef.current) {
        setSelectedRemoteDeviceId(null);
        setRemoteError(null);
        return true;
      }
      if (mobileInChatRef.current) {
        handleExitMobileChatRef.current();
        return true;
      }
      if (curIsChatMode && inAssistantViewRef.current) {
        setInAssistantView(false);
        return true;
      }
      if (curIsChatMode && inArchivedViewRef.current) {
        setInArchivedView(false);
        return true;
      }
      if (curTab !== "messages") {
        handleSelectMainTabRef.current("messages");
        return true;
      }
      if (detectPlatform() === "android") {
        const decision = evaluateDoubleBackExit(Date.now(), lastRootBackAtRef.current);
        lastRootBackAtRef.current = decision.nextLastBackAtMs;
        if (decision.shouldShowToast) {
          showSocialToastRef.current("再按一次返回退出到桌面");
        }
        return decision.handled;
      }
      return false;
    }, 0);
  }, []);

  const mutedSet = useMemo(() => new Set(connection.muted_entities), [connection.muted_entities]);

  const chattedEntityIds = useMemo(() => {
    const set = new Set<string>();
    for (const [eid, list] of Object.entries(messagesByEntity)) {
      if (list.length > 0) set.add(eid);
    }
    return set;
  }, [messagesByEntity]);

  // Only "notify" tier drives loud red badges & tray unread counter (quiet/assistant/mute stay calm)
  const { unreadMessages, unreadBoards } = useMemo(() => {
    let msgs = 0;
    let boards = 0;
    for (const e of entities) {
      if (e.entity_id === TRANSFER_ENTITY_ID || e.kind === "transfer") continue;
      const mode = getEffectiveNotifyMode(e.entity_id, personalization, mutedSet);
      if (mode !== "notify") continue;
      const c = e.unread_count ?? 0;
      if (e.kind === "board") boards += c;
      else msgs += c;
    }
    return { unreadMessages: msgs, unreadBoards: boards };
  }, [entities, personalization, mutedSet]);

  useEffect(() => {
    const trayStatus = connected ? "online" : connection.endpoints.length > 0 ? "degraded" : "offline";
    void syncTrayStatus(trayStatus, unreadMessages + unreadBoards, {
      dnd: personalization.global_notify_mode === "dnd",
      soundEnabled: personalization.sound_enabled,
      themeMode: personalization.theme_mode,
    });
  }, [
    connected,
    connection.endpoints.length,
    unreadMessages,
    unreadBoards,
    personalization.global_notify_mode,
    personalization.sound_enabled,
    personalization.theme_mode,
  ]);

  useEffect(() => {
    const cache = imageCacheRef.current;
    const origCache = origImageCacheRef.current;
    const controllers = imageAbortControllersRef.current;
    const unscaled = unscaledImageUrlsRef.current;
    return () => {
      for (const ctrl of controllers) {
        try {
          ctrl.abort();
        } catch {
          // ignore
        }
      }
      controllers.clear();
      unscaled.clear();
      cache.clear();
      origCache.clear();
      for (const list of Object.values(pendingUploadsByEntityRef.current)) {
        for (const item of list) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
    };
  }, []);

  const selectedEntity = useMemo(
    () => effectiveEntities.find((e) => e.entity_id === selectedEntityId) || null,
    [effectiveEntities, selectedEntityId]
  );
  const currentMessages = useMemo(() => {
    const raw = selectedEntityId ? messagesByEntity[selectedEntityId] || [] : [];
    return raw.length > 1 ? deduplicateHybridMessages(raw) : raw;
  }, [messagesByEntity, selectedEntityId]);

  const effectiveGlobalCapabilities = useMemo<GatewayCapabilities>(() => {
    const inferred: GatewayCapabilities = {};
    if (gatewayStatus?.peer_id || entities.some((e) => e.kind === "board")) {
      inferred.communication_core = true;
      inferred.boards = true;
    }
    if (remoteDevices.length > 0) {
      inferred.remote_control = true;
    }
    if (remoteDevices.some((d) => Boolean(d.terminal_supported))) {
      inferred.remote_terminal = true;
    }
    if (detectPlatform() === "android" || Boolean(gatewayStatus?.peer_id)) {
      inferred.wireless_adb = true;
    }
    // Always advertise client-side hybrid deduplication readiness
    inferred.hybrid_dedup = true;
    if (social.socialSupported) {
      inferred.p2p_friends = true;
      inferred.direct_relay_v2 = true;
      inferred.mixed_rooms_reserved = true;
      inferred.friend_context_refs = true;
    }
    return { ...inferred, ...gatewayCapabilities };
  }, [entities, gatewayCapabilities, gatewayStatus?.peer_id, remoteDevices, social.socialSupported]);

  const selectedEntityEffectiveCaps = useMemo(
    () => resolveEffectiveCapabilities(effectiveGlobalCapabilities, selectedEntity),
    [effectiveGlobalCapabilities, selectedEntity]
  );

  // Lazily fetch entity slash commands / skills when backend declares `slash_commands`
  useEffect(() => {
    if (!selectedEntityId || !connected || !selectedEntityEffectiveCaps.slash_commands) {
      setLoadingSlashCommands(false);
      return;
    }
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    let alive = true;
    setLoadingSlashCommands(true);
    void client
      .fetchSlashCommands(selectedEntityId)
      .then((cmds) => {
        if (!alive) return;
        if (Array.isArray(cmds) && cmds.length > 0) {
          setSlashCommandsByEntity((prev) => ({
            ...prev,
            [selectedEntityId]: cmds,
          }));
        }
      })
      .finally(() => {
        if (alive) setLoadingSlashCommands(false);
      });
    return () => {
      alive = false;
    };
  }, [connected, selectedEntityEffectiveCaps.slash_commands, selectedEntityId]);

  const myContactEntityIds = useMemo(() => {
    const set = new Set<string>();
    for (const ent of entities) {
      if (isEntityInMyContacts(ent, personalization, chattedEntityIds)) {
        set.add(ent.entity_id);
      }
    }
    return set;
  }, [chattedEntityIds, entities, personalization]);

  const activeBoardMembersForSelected = useMemo(() => {
    if (!selectedEntityId || !selectedEntityId.startsWith("board:")) return undefined;
    const cached = boardMembersCacheByEntity[selectedEntityId];
    if (cached && cached.length > 0) return cached;
    return selectedEntity?.members;
  }, [boardMembersCacheByEntity, selectedEntity?.members, selectedEntityId]);

  const boardModalTargetEntity = useMemo(() => {
    if (!boardModalState?.boardEntityId) return null;
    return entities.find((e) => e.entity_id === boardModalState.boardEntityId) || null;
  }, [boardModalState?.boardEntityId, entities]);

  const boardModalExistingMemberIds = useMemo(() => {
    if (!boardModalState?.boardEntityId) return [];
    const roster =
      boardMembersCacheByEntity[boardModalState.boardEntityId] ||
      boardModalTargetEntity?.members ||
      [];
    return roster
      .map((m) => m.entity_id || m.member_key || "")
      .filter((v): v is string => Boolean(v));
  }, [boardMembersCacheByEntity, boardModalState?.boardEntityId, boardModalTargetEntity?.members]);

  const handleChangeNotifyMode = useCallback(
    async (eid: string, mode: NotifyMode) => {
      const nextModes = { ...personalizationRef.current.entity_notify_modes, [eid]: mode };
      updatePersonalization({ entity_notify_modes: nextModes });
      const willMute = mode === "mute" || mode === "quiet" || mode === "assistant";
      const cur = connectionRef.current;
      const nextMuted = willMute
        ? Array.from(new Set([...cur.muted_entities, eid]))
        : cur.muted_entities.filter((id) => id !== eid);
      await handleSaveConnection({ ...cur, muted_entities: nextMuted });
      if (isFriendEntityId(eid)) {
        const peerUid =
          entitiesRef.current.find((e) => e.entity_id === eid)?.peer_uid ||
          parseDmPeerUid(eid, social.selfUid);
        if (peerUid) {
          void social.socialClient.updateFriendPref(peerUid, { muted: willMute }, eid).catch(() => {
            showSocialToastRef.current("提醒偏好已保存本机，同步好友端暂未完成");
          });
        }
      } else {
        const res = await clientRef.current?.updateConversationPref(eid, { muted: willMute });
        if (res && !res.ok) {
          appendDiagLog("WARN", "PREF_SYNC", `updateConversationPref(muted) failed: ${res.error || "unknown"}`);
        }
      }
    },
    [handleSaveConnection, social.selfUid, social.socialClient, updatePersonalization]
  );

  const handleTogglePin = useCallback(
    (eid: string) => {
      const cur = personalizationRef.current.pinned_entities;
      const exists = cur.includes(eid);
      if (!exists) {
        const currentEnt = entitiesRef.current.find((e) => e.entity_id === eid);
        if (currentEnt && isAdoptableDirectoryEntity(currentEnt)) {
          setAdoptedEntities((prev) => {
            const next = upsertAdoptedEntity(prev, currentEnt);
            adoptedEntitiesRef.current = next;
            return next;
          });
        }
      }
      const next = exists ? cur.filter((id) => id !== eid) : [eid, ...cur];
      updatePersonalization({ pinned_entities: next });
      if (isFriendEntityId(eid)) {
        const peerUid =
          entitiesRef.current.find((e) => e.entity_id === eid)?.peer_uid ||
          parseDmPeerUid(eid, social.selfUid);
        if (peerUid) {
          void social.socialClient.updateFriendPref(peerUid, { pinned: !exists }, eid).catch(() => {
            showSocialToastRef.current("置顶已保存本机，同步好友端暂未完成");
          });
        }
      } else {
        void clientRef.current?.updateConversationPref(eid, { pinned: !exists });
      }
    },
    [social.selfUid, social.socialClient, updatePersonalization]
  );

  const handleRenameAlias = useCallback(
    (eid: string, alias: string, opts?: { skipFriendSync?: boolean }) => {
      const trimmed = alias.trim();
      if (trimmed) {
        const currentEnt = entitiesRef.current.find((e) => e.entity_id === eid);
        if (currentEnt && isAdoptableDirectoryEntity(currentEnt)) {
          setAdoptedEntities((prev) => {
            const next = upsertAdoptedEntity(prev, currentEnt);
            adoptedEntitiesRef.current = next;
            return next;
          });
        }
      }
      const nextMap = { ...personalizationRef.current.entity_aliases };
      if (trimmed) nextMap[eid] = trimmed;
      else delete nextMap[eid];
      updatePersonalization({ entity_aliases: nextMap });
      if (!opts?.skipFriendSync && isFriendEntityId(eid)) {
        const peerUid =
          entitiesRef.current.find((e) => e.entity_id === eid)?.peer_uid ||
          parseDmPeerUid(eid, social.selfUid);
        if (peerUid) {
          void social.handleUpdateFriendAlias(peerUid, trimmed).catch(() => {
            showSocialToastRef.current("备注已保存本机，同步好友备注失败，请稍后重试");
          });
        }
      }
    },
    [social.handleUpdateFriendAlias, social.selfUid, updatePersonalization]
  );

  const persistAdoptedEntity = useCallback(
    (
      entity: DirectoryEntity,
      opts?: { addToMyContacts?: boolean; unhideFromMessages?: boolean }
    ) => {
      if (!entity?.entity_id) return;
      const eid = entity.entity_id;
      if (isAdoptableDirectoryEntity(entity)) {
        setAdoptedEntities((prev) => {
          const next = upsertAdoptedEntity(prev, entity);
          adoptedEntitiesRef.current = next;
          return next;
        });
      }
      setEntities((prev) => (prev.some((e) => e.entity_id === eid) ? prev : [entity, ...prev]));

      const cur = personalizationRef.current;
      const patch: Partial<UiPersonalization> = {};
      let needsCloudSync = false;

      if (opts?.unhideFromMessages && cur.hidden_from_messages.includes(eid)) {
        patch.hidden_from_messages = cur.hidden_from_messages.filter((id) => id !== eid);
        needsCloudSync = true;
      }
      if (opts?.addToMyContacts && isAdoptableDirectoryEntity(entity) && entity.kind === "conversation") {
        if (!cur.my_contact_ids.includes(eid)) {
          patch.my_contact_ids = Array.from(new Set([...cur.my_contact_ids, eid]));
          needsCloudSync = true;
        }
        if (cur.removed_contact_ids.includes(eid)) {
          patch.removed_contact_ids = cur.removed_contact_ids.filter((id) => id !== eid);
          needsCloudSync = true;
        }
      }
      const cleanTitle = typeof entity.title === "string" ? entity.title.trim() : "";
      if (
        cleanTitle &&
        !isGenericOrRawTitle(cleanTitle, entity.conversation_id) &&
        cur.resolved_titles?.[eid] !== cleanTitle
      ) {
        patch.resolved_titles = { ...(cur.resolved_titles || {}), [eid]: cleanTitle };
      }

      if (Object.keys(patch).length > 0) {
        updatePersonalization(patch, needsCloudSync ? undefined : { skipCloudSync: true });
      }
    },
    [updatePersonalization]
  );

  const handleToggleMyContact = useCallback(
    (eid: string, add: boolean, tempEntity?: DirectoryEntity) => {
      const curMy = personalizationRef.current.my_contact_ids;
      const curRemoved = personalizationRef.current.removed_contact_ids;
      if (add) {
        const candidate = tempEntity || entitiesRef.current.find((e) => e.entity_id === eid);
        if (candidate && isAdoptableDirectoryEntity(candidate)) {
          persistAdoptedEntity(candidate, { addToMyContacts: true });
          return;
        }
        updatePersonalization({
          my_contact_ids: Array.from(new Set([...curMy, eid])),
          removed_contact_ids: curRemoved.filter((id) => id !== eid),
        });
      } else {
        setAdoptedEntities((prev) => {
          const next = removeAdoptedEntity(prev, eid);
          adoptedEntitiesRef.current = next;
          return next;
        });
        updatePersonalization({
          my_contact_ids: curMy.filter((id) => id !== eid),
          removed_contact_ids: Array.from(new Set([...curRemoved, eid])),
        });
      }
    },
    [persistAdoptedEntity, updatePersonalization]
  );

  const handleHideFromMessages = useCallback(
    (eid: string) => {
      const nextHidden = Array.from(new Set([...personalizationRef.current.hidden_from_messages, eid]));
      updatePersonalization({ hidden_from_messages: nextHidden });
      if (selectedEntityRef.current === eid) {
        chatReturnOriginRef.current = null;
        if (isDrawerOverlayViewportRef.current && personalizationRef.current.show_right_drawer) {
          updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true });
        }
        setMobileInChat(false);
        const fallback = entitiesRef.current.find(
          (e) => e.entity_id !== eid && !nextHidden.includes(e.entity_id)
        );
        setSelectedEntityId(fallback ? fallback.entity_id : null);
      }
    },
    [updatePersonalization]
  );

  const resolveOutboxTargetKind = useCallback((eid: string): OutboxTargetKind => {
    if (eid === TRANSFER_ENTITY_ID) return "transfer";
    if (eid === "owner:inbox" || eid === "P_owner") return "inbox";
    if (eid.startsWith("board:")) return "board";
    return "conversation";
  }, []);

  const buildOutboxAttachmentsFromPendingUploads = useCallback(
    (
      uploads: PendingUpload[],
      meta?: Record<string, unknown>
    ): EnqueueOutboxAttachmentInput[] => {
      const voiceMetaRaw =
        meta?.voice && typeof meta.voice === "object"
          ? (meta.voice as { duration_ms?: number; mime_type?: string; name?: string })
          : null;
      return uploads.map((u, idx) => {
        const isVoice = Boolean(voiceMetaRaw && uploads.length === 1 && idx === 0);
        const localBlob = u.deferredLocalFile ?? u.localFile;
        return {
          role: isVoice ? "voice" : "attachment",
          name: u.name,
          mimeType: u.mime_type || "application/octet-stream",
          sizeBytes: u.bytes,
          ...(localBlob ? { blob: localBlob } : {}),
          ...(u.localVaultId ? { vaultId: u.localVaultId } : {}),
          ...(u.file_id ? { uploadedFileId: u.file_id } : {}),
          ...(u.remoteForwardSource ? { remoteSource: u.remoteForwardSource } : {}),
          ...(u.uploadedByMachine ? { uploadedByMachine: u.uploadedByMachine } : {}),
          ...(u.file_id
            ? {
                uploadedMeta: {
                  name: u.name,
                  mime_type: u.mime_type,
                  bytes: u.bytes,
                },
              }
            : {}),
          ...(isVoice && voiceMetaRaw
            ? {
                voiceMeta: {
                  duration_ms: Number(voiceMetaRaw.duration_ms || 1000),
                  mime_type: voiceMetaRaw.mime_type || u.mime_type || "audio/mp4",
                  name: voiceMetaRaw.name || u.name,
                },
              }
            : {}),
        };
      });
    },
    []
  );

  const mergeOutgoingBatchMetaAndBody = useCallback(
    (entityId: string, items: QueuedBurstItem[]): { mergedMeta: Record<string, unknown>; mergedBody: string } => {
      const mergedMeta: Record<string, unknown> = {};
      let mergedQuoteExcerpts: QuoteExcerptItem[] = [];
      const firstBatchReplyId = items.find((i) => i.in_reply_to)?.in_reply_to ?? null;
      let pinnedReplyPreview: unknown = undefined;
      for (const it of items) {
        if (!it.meta) continue;
        const { reply_preview: itemReplyPreview, ...restMeta } = it.meta;
        Object.assign(mergedMeta, restMeta);
        if (itemReplyPreview !== undefined && pinnedReplyPreview === undefined) {
          const parsedRp = extractReplyPreviewMeta({ reply_preview: itemReplyPreview });
          if (!firstBatchReplyId || !parsedRp?.msg_id || parsedRp.msg_id === firstBatchReplyId) {
            pinnedReplyPreview = itemReplyPreview;
          }
        }
        const itemQuotes = extractQuoteExcerptsFromMeta(it.meta);
        for (const q of itemQuotes) {
          mergedQuoteExcerpts = addQuoteExcerptItem(
            mergedQuoteExcerpts,
            q,
            DEFAULT_QUOTE_EXCERPT_MAX_ITEMS
          );
        }
      }
      if (pinnedReplyPreview !== undefined) {
        mergedMeta.reply_preview = pinnedReplyPreview;
      }
      if (mergedQuoteExcerpts.length > 0) {
        mergedMeta.quote_excerpts = mergedQuoteExcerpts;
      }
      if (entityId === TRANSFER_ENTITY_ID) {
        mergedMeta.logical_entity = TRANSFER_ENTITY_ID;
        mergedMeta.conversation_entity = TRANSFER_ENTITY_ID;
      }
      // Enforce protocol cleanliness: never let client-only `preview_items` enter meta.context_refs,
      // and never attach internal context_refs onto external friend DMs.
      const sanitizedMeta =
        sanitizeOutgoingMetaContextRefs(mergedMeta, {
          dropContextRefs: isFriendEntityId(entityId),
        }) ?? {};
      let mergedBody: string;
      if (items.length > 1 && mergedQuoteExcerpts.length > 0) {
        const plainParts = items
          .map((it) => {
            const itemQuotes = extractQuoteExcerptsFromMeta(it.meta);
            return itemQuotes.length > 0
              ? stripMatchingQuotePrefixFromBody(it.body, itemQuotes, {
                  stripLeadingFullReplyLine: true,
                }).trim()
              : it.body.trim();
          })
          .filter(Boolean);
        const unifiedPrefix = formatQuoteExcerptsPrefix(mergedQuoteExcerpts);
        const joinedPlain = plainParts.join("\n");
        mergedBody = joinedPlain ? `${unifiedPrefix}\n\n${joinedPlain}` : unifiedPrefix;
      } else {
        mergedBody = items
          .map((i) => i.body.trim())
          .filter(Boolean)
          .join("\n");
      }
      return { mergedMeta: sanitizedMeta, mergedBody };
    },
    []
  );

  const dispatchSendBatch = useCallback(
    async (
      entityId: string,
      items: QueuedBurstItem[],
      recoverOnError = false,
      suppressEntityError = false,
      allowOutbox = true,
      signal?: AbortSignal
    ): Promise<"sent" | "queued_outbox" | "failed_in_stream" | "skipped"> => {
      const client = clientRef.current;
      const isFriendTarget = isFriendEntityId(entityId) || isRoomEntityId(entityId);
      if (items.length === 0) return "skipped";
      const { mergedMeta, mergedBody } = mergeOutgoingBatchMetaAndBody(entityId, items);
      if (!isFriendTarget && !client) {
        if (allowOutbox && outboxRef.current) {
          const allUploads = items.flatMap((i) => i.pending_uploads || []);
          const ent = effectiveEntities.find((e) => e.entity_id === entityId);
          await outboxRef.current.enqueueMessage({
            targetEntityId: entityId,
            targetKind: resolveOutboxTargetKind(entityId),
            targetTitleSnapshot: ent ? getFriendlyDisplayTitle(ent, personalizationRef.current) : undefined,
            scope: entityId === TRANSFER_ENTITY_ID ? "transfer" : "uploads",
            body: mergedBody,
            inReplyTo: items.find((i) => i.in_reply_to)?.in_reply_to ?? null,
            mentions: Array.from(new Set(items.flatMap((i) => i.mentions || []))),
            contextRefs: stripContextRefPreviewItems(
              items.flatMap((i) => i.context_refs || []) as unknown as Array<Record<string, unknown>>
            ) as ContextReference[] | undefined,
            deliveryMode: [...items].reverse().find((i) => i.delivery_mode)?.delivery_mode,
            bundleRef: items.find((i) => i.bundle_ref)?.bundle_ref ?? null,
            meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
            attachments: buildOutboxAttachmentsFromPendingUploads(allUploads, mergedMeta),
          });
          return "queued_outbox";
        }
        return "skipped";
      }
      const mergedPendingUploads = items.flatMap((i) => i.pending_uploads || []);
      const stickyMachineCandidates = Array.from(
        new Set(
          mergedPendingUploads
            .map((u) => u.uploadedByMachine?.trim() || "")
            .filter(Boolean)
        )
      );
      const batchTargetMachine =
        stickyMachineCandidates.length === 1
          ? stickyMachineCandidates[0]
          : extractEntityMachineId(entityId) || undefined;
      const stableDedupeKey = generateOutboxDedupeKey("catlink");
      setSendingCountByEntity((prev) => ({ ...prev, [entityId]: (prev[entityId] || 0) + 1 }));
      setSendErrorByEntity((prev) => ({ ...prev, [entityId]: null }));
      try {
        const boardMatch = /^board:([^:]+):(.+)$/.exec(entityId);
        const mergedFileIds = items.flatMap((i) => i.file_ids).filter(Boolean);
        // Security redline: never leak internal context_refs to external human friends;
        // also strip client-only preview_items before putting context_refs on the wire.
        const mergedContextRefs = isFriendTarget
          ? []
          : items.flatMap((i) => i.context_refs || []).map((ref) => {
              if (!ref.preview_items) return ref;
              const { preview_items: _uiOnly, ...wireRef } = ref;
              return wireRef;
            });
        const mergedMentions = isFriendTarget
          ? []
          : Array.from(new Set(items.flatMap((i) => i.mentions || [])));
        const firstReply = items.find((i) => i.in_reply_to)?.in_reply_to ?? null;
        const firstBundleRef = items.find((i) => i.bundle_ref)?.bundle_ref ?? null;
        if (mergedContextRefs.length > 0) {
          mergedMeta.context_refs = mergedContextRefs;
        }
        if (mergedMentions.length > 0) {
          mergedMeta.mentions = mergedMentions;
        }
        if (isFriendTarget) {
          const stickerMeta = mergedMeta.sticker as { id: string; label: string; data_url: string } | undefined;
          const voiceMeta = mergedMeta.voice as { duration_ms?: number; mime_type?: string } | undefined;
          const res = await social.socialClient.sendFriendMessage({
            entity_id: entityId,
            body: mergedBody,
            file_ids: mergedFileIds,
            in_reply_to: firstReply,
            sticker: stickerMeta ?? null,
            voice: voiceMeta ?? null,
            dedupe_key: generateOutboxDedupeKey("catlink_dm"),
          });
          const optimisticMsg: CleanMessageView = normalizeIncomingCleanMessage(
            res.message
              ? {
                  ...res.message,
                  in_reply_to: res.message.in_reply_to || firstReply || null,
                }
              : {
                  msg_id: res.msg_id,
                  target_entity: entityId,
                  from_peer: social.selfUid || "self",
                  from_machine: detectPlatform(),
                  origin_kind: "human_owner",
                  is_self: true,
                  sender_uid: social.selfUid || undefined,
                  social_receipt: "sent",
                  created_at_ms: Date.now(),
                  op: "dm_msg",
                  recipients: [],
                  in_reply_to: firstReply,
                  body: mergedBody,
                  meta: mergedMeta,
                  sender_display: {
                    title: personalizationRef.current.owner_display_name || "我",
                    host: "social",
                    machine_id: "",
                  },
                  states: [],
                }
          );
          markMsgIdsObserved(entityId, [optimisticMsg.msg_id]);
          {
            const curSnap = messagesByEntityRef.current[entityId] || [];
            const snapRes = upsertCleanMessageInList(curSnap, optimisticMsg);
            if (snapRes.changed) {
              messagesByEntityRef.current = {
                ...messagesByEntityRef.current,
                [entityId]: snapRes.list,
              };
            }
          }
          setMessagesByEntity((prev) => {
            const list = prev[entityId] || [];
            const upRes = upsertCleanMessageInList(list, optimisticMsg);
            if (!upRes.changed) return prev;
            return { ...prev, [entityId]: upRes.list };
          });
          setEntities((prev) =>
            prev.map((e) =>
              e.entity_id === entityId
                ? {
                    ...e,
                    last_preview: deriveLastMessagePreview(optimisticMsg, mergedBody) || "[附件]",
                    last_message_at_ms: optimisticMsg.created_at_ms,
                    last_activity_ms: optimisticMsg.created_at_ms,
                  }
                : e
            )
          );
          return "sent";
        }
        if (!client) return "skipped";
        if (entityId === TRANSFER_ENTITY_ID) {
          mergedMeta.logical_entity = TRANSFER_ENTITY_ID;
          mergedMeta.conversation_entity = TRANSFER_ENTITY_ID;
        }
        if (items.length > 1) {
          mergedMeta.burst_merged_count = items.length;
        }
        const activePresence = presenceRef.current[entityId];
        if (
          activePresence &&
          (activePresence.phase === "thinking" || activePresence.phase === "typing")
        ) {
          mergedMeta.interrupted_mid_turn = true;
        }

        if (boardMatch) {
          // Expand @all / @全体成员 on the frontend into all active non-owner member keys so Bridge/Core never fails
          let resolvedBoardMentions = [...mergedMentions];
          const hasMentionAll = resolvedBoardMentions.some((m) => {
            const clean = m.trim().replace(/^@+/, "").toLowerCase();
            return clean === "all" || clean === "全体成员" || clean === "全体" || clean === "所有人";
          });
          if (hasMentionAll) {
            let roster =
              boardMembersCacheByEntity[entityId] ||
              entitiesRef.current.find((e) => e.entity_id === entityId)?.members ||
              [];
            if (roster.length === 0) {
              try {
                roster = await client.fetchBoardMembers(boardMatch[1], boardMatch[2]);
              } catch {
                roster = [];
              }
            }
            const expanded: string[] = [];
            const seen = new Set<string>();
            for (const m of resolvedBoardMentions) {
              const clean = m.trim().replace(/^@+/, "").toLowerCase();
              if (clean === "all" || clean === "全体成员" || clean === "全体" || clean === "所有人") {
                for (const mem of roster) {
                  const key = mem.member_key?.trim() || mem.entity_id?.trim() || "";
                  if (!key) continue;
                  if (/owner-catlink|P_owner/i.test(key)) continue;
                  if (mem.subscription_state && /unsubscribed|left|removed|inactive/i.test(mem.subscription_state)) {
                    continue;
                  }
                  if (!seen.has(key)) {
                    seen.add(key);
                    expanded.push(key);
                  }
                }
              } else if (m.trim() && !seen.has(m.trim())) {
                seen.add(m.trim());
                expanded.push(m.trim());
              }
            }
            resolvedBoardMentions = expanded;
          }

          const fallbackBoardBody =
            mergedBody ||
            (mergedMentions.length > 0 && mergedFileIds.length === 0 && mergedContextRefs.length === 0
              ? mergedMentions
                  .map((m) => (m.trim().toLowerCase() === "all" ? "@全体成员" : `@${m}`))
                  .join(" ")
              : mergedContextRefs.length > 0 && mergedFileIds.length === 0
                ? "（上下文引用）"
                : "（附件消息）");
          await client.postBoardMessage(
            boardMatch[1],
            boardMatch[2],
            {
              body: fallbackBoardBody,
              mentions: resolvedBoardMentions.length > 0 ? resolvedBoardMentions : undefined,
              file_ids: mergedFileIds,
              context_refs: mergedContextRefs.length > 0 ? mergedContextRefs : undefined,
              client_post_id: stableDedupeKey,
              meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
            },
            { targetMachine: batchTargetMachine, signal }
          );
          // Mark board joined immediately when owner posts from spectator mode and refresh roster/directory
          setEntities((prev) =>
            prev.map((e) =>
              e.entity_id === entityId
                ? {
                    ...e,
                    subscribed: true,
                    joined: true,
                    owner_subscribed: true,
                    is_member: true,
                    subscription_state: "active",
                    latest_floor: (e.latest_floor ?? 0) + 1,
                  }
                : e
            )
          );
          void loadMessagesForEntity(entityId);
          void client.fetchBoardMembers(boardMatch[1], boardMatch[2]).then((fetched) => {
            if (fetched.length > 0) {
              setBoardMembersCacheByEntity((prev) => ({ ...prev, [entityId]: fetched }));
            }
          });
          void refreshDirectoryAndStatus(client, false);
          return "sent";
        }

        const explicitDeliveryMode = [...items]
          .reverse()
          .find((i) => i.delivery_mode === "interrupt" || i.delivery_mode === "queue")?.delivery_mode;

        const res = await client.sendMessage(
          {
            target_entity: entityId === "owner:inbox" ? "P_owner" : entityId,
            body: mergedBody,
            in_reply_to: firstReply,
            file_ids: mergedFileIds,
            context_refs: mergedContextRefs.length > 0 ? mergedContextRefs : undefined,
            bundle_ref: firstBundleRef,
            delivery_mode: explicitDeliveryMode,
            meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
            dedupe_key: stableDedupeKey,
          },
          { targetMachine: batchTargetMachine, signal }
        );
        if (entityId === TRANSFER_ENTITY_ID) {
          void client.fetchStorageStats().then((st) => {
            if (st) setBackendStorage(st);
          });
        }
        if (res.message) {
          const finalMsg: CleanMessageView = normalizeIncomingCleanMessage({
            ...res.message,
            in_reply_to: res.message.in_reply_to || firstReply || null,
            meta: mergeCleanMessageMeta(mergedMeta, res.message.meta),
          });
          markMsgIdsObserved(entityId, [finalMsg.msg_id]);
          {
            const curSnap = messagesByEntityRef.current[entityId] || [];
            const snapRes = upsertCleanMessageInList(curSnap, finalMsg);
            if (snapRes.changed) {
              messagesByEntityRef.current = {
                ...messagesByEntityRef.current,
                [entityId]: snapRes.list,
              };
            }
          }
          setMessagesByEntity((prev) => {
            const list = prev[entityId] || [];
            const upRes = upsertCleanMessageInList(list, finalMsg);
            if (!upRes.changed) return prev;
            return { ...prev, [entityId]: upRes.list };
          });
          setEntities((prev) =>
            prev.map((e) =>
              e.entity_id === entityId
                ? {
                    ...e,
                    last_preview: deriveLastMessagePreview(finalMsg) || "[附件]",
                    last_message_at_ms: Math.max(e.last_message_at_ms ?? 0, finalMsg.created_at_ms),
                    last_activity_ms: Math.max(e.last_activity_ms ?? 0, finalMsg.created_at_ms),
                  }
                : e
            )
          );
          if (entityId.startsWith("conv:")) {
            setPresenceByEntity((prev) => {
              const cur = prev[entityId];
              if (
                cur &&
                cur.last_msg_id === finalMsg.msg_id &&
                (cur.phase === "thinking" || cur.phase === "typing" || cur.phase === "done_no_reply")
              ) {
                return prev;
              }
              return {
                ...prev,
                [entityId]: {
                  phase: "queued",
                  text: mergedMeta.interrupted_mid_turn
                    ? "已中途插队投递，模型将在当前步骤边界看到..."
                    : "已送达交流核心，等待对方查收...",
                  updated_at_ms: Date.now(),
                  last_msg_id: finalMsg.msg_id,
                },
              };
            });
          }
          if (
            entityId.startsWith("conv:") &&
            !personalizationRef.current.removed_contact_ids.includes(entityId) &&
            !personalizationRef.current.my_contact_ids.includes(entityId)
          ) {
            updatePersonalization(
              { my_contact_ids: [...personalizationRef.current.my_contact_ids, entityId] },
              { skipCloudSync: true }
            );
          }
        }
        return "sent";
      } catch (err) {
        const classified = classifyOutboxError(err);
        const allMergedFileIds = items.flatMap((i) => i.file_ids).filter(Boolean);
        const isEvictedUploadedFile =
          classified.kind === "uploaded_file_not_found" &&
          mergedPendingUploads.length >= allMergedFileIds.length &&
          mergedPendingUploads.length > 0 &&
          mergedPendingUploads.every((u) => Boolean(u.localFile || u.localVaultId));
        const canFallbackToOutbox =
          !isFriendTarget &&
          allowOutbox &&
          Boolean(outboxRef.current) &&
          !isAbortError(err) &&
          (classified.kind === "target_machine_offline" ||
            classified.kind === "no_online_bridge" ||
            classified.kind === "transient_network_or_5xx" ||
            isEvictedUploadedFile);
        const hasMissingLocalFiles =
          allMergedFileIds.length > 0 &&
          mergedPendingUploads.length < allMergedFileIds.length;
        const alreadyInMessageStreamWithNoLocalUpload =
          !mergedPendingUploads.some((u) => Boolean(u.localFile || u.localVaultId)) &&
          ((messagesByEntityRef.current[entityId] || []).some((m) => {
            if (m.dedupe_key === stableDedupeKey) return true;
            const mm = m.meta && typeof m.meta === "object" ? m.meta : null;
            return Boolean(
              mm &&
                (mm.dedupe_key === stableDedupeKey ||
                  mm.client_msg_id === stableDedupeKey ||
                  mm.origin_client_post_id === stableDedupeKey)
            );
          }) ||
            Boolean(outboxRef.current?.suppressedDedupeKeys.has(stableDedupeKey)));
        if (
          canFallbackToOutbox &&
          !hasMissingLocalFiles &&
          !alreadyInMessageStreamWithNoLocalUpload &&
          outboxRef.current
        ) {
          const isExplicitOffline =
            classified.kind === "target_machine_offline" ||
            classified.kind === "no_online_bridge" ||
            isEvictedUploadedFile;
          const fallbackUploads = isEvictedUploadedFile
            ? mergedPendingUploads.map((u) => ({ ...u, file_id: "", uploadedByMachine: undefined }))
            : mergedPendingUploads;
          const ent = effectiveEntities.find((e) => e.entity_id === entityId);
          await outboxRef.current.enqueueMessage({
            targetEntityId: entityId,
            targetKind: resolveOutboxTargetKind(entityId),
            targetTitleSnapshot: ent ? getFriendlyDisplayTitle(ent, personalizationRef.current) : undefined,
            scope: entityId === TRANSFER_ENTITY_ID ? "transfer" : "uploads",
            body: mergedBody,
            inReplyTo: items.find((i) => i.in_reply_to)?.in_reply_to ?? null,
            mentions: Array.from(new Set(items.flatMap((i) => i.mentions || []))),
            contextRefs: stripContextRefPreviewItems(
              items.flatMap((i) => i.context_refs || []) as unknown as Array<Record<string, unknown>>
            ) as ContextReference[] | undefined,
            deliveryMode: [...items].reverse().find((i) => i.delivery_mode)?.delivery_mode,
            bundleRef: items.find((i) => i.bundle_ref)?.bundle_ref ?? null,
            meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
            attachments: buildOutboxAttachmentsFromPendingUploads(fallbackUploads, mergedMeta),
            dedupeKey: stableDedupeKey,
            initialStatus: isExplicitOffline ? "queued" : "uncertain",
            initialError: isExplicitOffline ? undefined : classified.message,
            lastAttemptMachine: isEvictedUploadedFile ? null : (batchTargetMachine ?? null),
          });
          showSocialToast(
            isEvictedUploadedFile
              ? "附件缓存已切机，已自动放入待发箱重新发送"
              : isExplicitOffline
                ? "已暂存待发，电脑上线后自动发送"
                : "网络波动，已放入待发箱，恢复后将自动确认"
          );
          return "queued_outbox";
        }
        if (canFallbackToOutbox && alreadyInMessageStreamWithNoLocalUpload) {
          showSocialToast("连接本机交流核心异常，可点击消息下方「重试」重新发送或入待发列");
          return "failed_in_stream";
        }
        const msg = err instanceof Error ? err.message : "消息发送失败，请检查网络连接";
        if (!suppressEntityError) {
          setSendErrorByEntity((prev) => ({ ...prev, [entityId]: `发送失败：${msg}` }));
        }
        if (recoverOnError) {
          restoreBurstItemsToDraft(entityId, items);
        }
        if (!recoverOnError) {
          throw err;
        }
        return "skipped";
      } finally {
        setSendingCountByEntity((prev) => ({
          ...prev,
          [entityId]: Math.max(0, (prev[entityId] || 1) - 1),
        }));
      }
    },
    [
      buildOutboxAttachmentsFromPendingUploads,
      effectiveEntities,
      loadMessagesForEntity,
      mergeOutgoingBatchMetaAndBody,
      resolveOutboxTargetKind,
      restoreBurstItemsToDraft,
      showSocialToast,
      updatePersonalization,
    ]
  );

  const enqueueNonFriendBurstItemsToOutbox = useCallback(
    async (
      eid: string,
      batchItems: QueuedBurstItem[],
      options?: {
        targetEntityObj?: DirectoryEntity | null;
        availability?: ReturnType<typeof evaluateTargetAvailability>;
      }
    ): Promise<boolean> => {
      if (!outboxRef.current || batchItems.length === 0) return false;
      if (isFriendEntityId(eid) || isRoomEntityId(eid)) return false;
      const targetEntityObj =
        options?.targetEntityObj !== undefined
          ? options.targetEntityObj
          : effectiveEntities.find((e) => e.entity_id === eid) || null;
      const availability =
        options?.availability ??
        evaluateTargetAvailability({
          entityId: eid,
          entity: targetEntityObj,
          connected: transportConnectedRef.current,
          socialConnected: social.socialConnected,
          isAndroidNativeSocial: detectPlatform() === "android",
          presence: machinePresenceRef.current,
          machineNames: machineDisplayNames,
        });
      const { mergedMeta: mergedMetaOffline, mergedBody: mergedBodyOffline } =
        mergeOutgoingBatchMetaAndBody(eid, batchItems);
      const allPendingUploads = batchItems.flatMap((i) => i.pending_uploads || []);
      const coveredUploadIds = new Set(
        allPendingUploads.map((u) => u.file_id).filter(Boolean)
      );
      const voiceMetaForFallback =
        mergedMetaOffline.voice && typeof mergedMetaOffline.voice === "object"
          ? (mergedMetaOffline.voice as { duration_ms?: number; mime_type?: string; name?: string })
          : null;
      const extraRemoteAttachments: EnqueueOutboxAttachmentInput[] = [];
      for (const item of batchItems) {
        for (const fid of item.file_ids || []) {
          if (fid && !coveredUploadIds.has(fid)) {
            coveredUploadIds.add(fid);
            const isSoloVoiceFallback =
              Boolean(voiceMetaForFallback) &&
              allPendingUploads.length === 0 &&
              extraRemoteAttachments.length === 0 &&
              (item.file_ids?.length ?? 0) === 1;
            extraRemoteAttachments.push({
              role: isSoloVoiceFallback ? "voice" : "attachment",
              name:
                (isSoloVoiceFallback && voiceMetaForFallback?.name) || "attachment.bin",
              mimeType:
                (isSoloVoiceFallback && voiceMetaForFallback?.mime_type) ||
                "application/octet-stream",
              sizeBytes: 0,
              uploadedFileId: fid,
              ...(isSoloVoiceFallback && voiceMetaForFallback
                ? {
                    voiceMeta: {
                      duration_ms: Number(voiceMetaForFallback.duration_ms || 1000),
                      mime_type: voiceMetaForFallback.mime_type || "audio/mp4",
                      name: voiceMetaForFallback.name || "voice.m4a",
                    },
                  }
                : {}),
            });
          }
        }
      }
      const combinedAttachments = [
        ...buildOutboxAttachmentsFromPendingUploads(allPendingUploads, mergedMetaOffline),
        ...extraRemoteAttachments,
      ];
      const activePresenceNow = presenceRef.current[eid];
      if (
        activePresenceNow &&
        (activePresenceNow.phase === "thinking" || activePresenceNow.phase === "typing")
      ) {
        mergedMetaOffline.interrupted_mid_turn = true;
      }
      await outboxRef.current.enqueueMessage({
        targetEntityId: eid,
        targetKind: resolveOutboxTargetKind(eid),
        targetTitleSnapshot: targetEntityObj
          ? getFriendlyDisplayTitle(targetEntityObj, personalizationRef.current)
          : undefined,
        scope: eid === TRANSFER_ENTITY_ID ? "transfer" : "uploads",
        body: mergedBodyOffline,
        inReplyTo: batchItems.find((i) => i.in_reply_to)?.in_reply_to ?? null,
        mentions: Array.from(new Set(batchItems.flatMap((i) => i.mentions || []))),
        contextRefs: stripContextRefPreviewItems(
          batchItems.flatMap((i) => i.context_refs || []) as unknown as Array<Record<string, unknown>>
        ) as ContextReference[] | undefined,
        deliveryMode: [...batchItems].reverse().find((i) => i.delivery_mode)?.delivery_mode,
        bundleRef: batchItems.find((i) => i.bundle_ref)?.bundle_ref ?? null,
        meta: Object.keys(mergedMetaOffline).length > 0 ? mergedMetaOffline : undefined,
        attachments: combinedAttachments,
        ...(!availability.canSendOnline && availability.kind === "network_offline"
          ? {
              statusReason:
                eid === TRANSFER_ENTITY_ID ? "等待网络恢复自动同步" : "等待网络恢复自动发送",
            }
          : {}),
      });
      return true;
    },
    [
      buildOutboxAttachmentsFromPendingUploads,
      effectiveEntities,
      machineDisplayNames,
      mergeOutgoingBatchMetaAndBody,
      resolveOutboxTargetKind,
      social.socialConnected,
    ]
  );

  const drainBurstQueueItems = useCallback((eid: string): QueuedBurstItem[] => {
    const curQ = burstQueuesRef.current.get(eid);
    if (!curQ || curQ.items.length === 0) return [];
    if (curQ.timer !== null) window.clearTimeout(curQ.timer);
    const items = [...curQ.items];
    burstQueuesRef.current.delete(eid);
    setQueuedBurstCountByEntity((prev) => ({ ...prev, [eid]: 0 }));
    setQueuedBurstDeadlineByEntity((prev) => {
      if (!(eid in prev)) return prev;
      const copy = { ...prev };
      delete copy[eid];
      return copy;
    });
    setQueuedBurstPreviewByEntity((prev) => {
      if (!(eid in prev)) return prev;
      const copy = { ...prev };
      delete copy[eid];
      return copy;
    });
    return items;
  }, []);

  const handleFlushBurstQueue = useCallback(
    (eid: string) => {
      const drained = drainBurstQueueItems(eid);
      if (drained.length === 0) return;
      if (!isFriendEntityId(eid) && !isRoomEntityId(eid) && outboxRef.current) {
        void enqueueNonFriendBurstItemsToOutbox(eid, drained).catch(() => {
          restoreBurstItemsToDraft(eid, drained);
        });
        return;
      }
      void dispatchSendBatch(eid, drained, true);
    },
    [dispatchSendBatch, drainBurstQueueItems, enqueueNonFriendBurstItemsToOutbox, restoreBurstItemsToDraft]
  );

  const handleCancelBurstQueue = useCallback(
    (eid: string) => {
      const curQ = burstQueuesRef.current.get(eid);
      if (!curQ || curQ.items.length === 0) return;
      if (curQ.timer !== null) window.clearTimeout(curQ.timer);
      burstQueuesRef.current.delete(eid);
      setQueuedBurstCountByEntity((prev) => ({ ...prev, [eid]: 0 }));
      setQueuedBurstDeadlineByEntity((prev) => {
        if (!(eid in prev)) return prev;
        const copy = { ...prev };
        delete copy[eid];
        return copy;
      });
      setQueuedBurstPreviewByEntity((prev) => {
        if (!(eid in prev)) return prev;
        const copy = { ...prev };
        delete copy[eid];
        return copy;
      });
      restoreBurstItemsToDraft(eid, curQ.items);
    },
    [restoreBurstItemsToDraft]
  );

  const handleDisableBurstAndFlush = useCallback(
    (eid: string) => {
      handleFlushBurstQueue(eid);
      updatePersonalization({ burst_merge_ms: 0 });
    },
    [handleFlushBurstQueue, updatePersonalization]
  );

  const handleSendMessage = useCallback(
    async (
      payload: QueuedBurstItem,
      options?: {
        immediate?: boolean;
        skipBurstFlush?: boolean;
        suppressEntityError?: boolean;
        allowOutbox?: boolean;
        signal?: AbortSignal;
      }
    ) => {
      const eid = payload.target_entity_id || selectedEntityRef.current;
      if (!eid) return;
      const allowOutbox = options?.allowOutbox !== false;
      const isFriend = isFriendEntityId(eid) || isRoomEntityId(eid);
      const targetEntityObj = effectiveEntities.find((e) => e.entity_id === eid) || null;
      const availability = evaluateTargetAvailability({
        entityId: eid,
        entity: targetEntityObj,
        connected: transportConnectedRef.current,
        socialConnected: social.socialConnected,
        isAndroidNativeSocial: detectPlatform() === "android",
        presence: machinePresenceRef.current,
        machineNames: machineDisplayNames,
      });
      const hasUnuploadedLocalAttachment = Boolean(
        payload.pending_uploads?.some(
          (u) =>
            !u.file_id &&
            (u.deferredLocalFile || u.localFile || u.localVaultId || u.remoteForwardSource)
        )
      );

      // External friend E2EE chats: route through pure in-memory non-blocking social queue (zero disk plaintext)
      if (isFriend && socialPendingQueueRef.current) {
        const stickerMeta = payload.meta?.sticker as
          | { id: string; label: string; data_url: string }
          | undefined;
        const voiceMeta = payload.meta?.voice as
          | { duration_ms?: number; mime_type?: string; name?: string }
          | undefined;
        const pendingUploads = payload.pending_uploads || [];
        const socialAttachments: SocialPendingAttachmentInput[] = [];
        const coveredFileIds = new Set<string>();
        for (const u of pendingUploads) {
          if (u.file_id) coveredFileIds.add(u.file_id);
          const localBlob = u.deferredLocalFile ?? u.localFile;
          socialAttachments.push({
            id: u.id,
            name: u.name,
            mimeType: u.mime_type || localBlob?.type || "application/octet-stream",
            sizeBytes: u.bytes || localBlob?.size || 0,
            role: voiceMeta && pendingUploads.length === 1 ? "voice" : "attachment",
            ...(localBlob ? { localFile: localBlob } : {}),
            ...(u.remoteForwardSource ? { remoteSource: u.remoteForwardSource } : {}),
            ...(u.file_id ? { uploadedFileId: u.file_id } : {}),
            // Never reuse composer's blob: previewUrl because ChatView revokes it on consume;
            // let SocialPendingQueue mint and own its own ObjectURL from localFile.
            ...(u.previewUrl && !u.previewUrl.startsWith("blob:")
              ? { previewUrl: u.previewUrl }
              : {}),
          });
        }
        for (const fid of payload.file_ids || []) {
          if (fid && !coveredFileIds.has(fid)) {
            socialAttachments.push({
              id: `fid_${fid}`,
              name: "attachment",
              mimeType: "application/octet-stream",
              sizeBytes: 0,
              uploadedFileId: fid,
            });
          }
        }
        socialPendingQueueRef.current.enqueue({
          entityId: eid,
          body: payload.body,
          inReplyTo: payload.in_reply_to ?? null,
          sticker: stickerMeta ?? null,
          voice: voiceMeta ?? null,
          attachments: socialAttachments,
          selfUid: social.selfUid,
          senderDisplayTitle: personalizationRef.current.owner_display_name || "我",
          platformName: detectPlatform(),
        });
        return "queued_social" as const;
      }

      const mergeMs = personalizationRef.current.burst_merge_ms;
      const hasStandaloneReplyOrQuote = Boolean(
        payload.in_reply_to ||
          payload.meta?.reply_preview ||
          (Array.isArray(payload.meta?.quote_excerpts) &&
            (payload.meta.quote_excerpts as unknown[]).length > 0)
      );
      const hasStandaloneStickerOrVoice = Boolean(
        payload.meta?.sticker || payload.meta?.voice
      );
      const hasImmediateMedia =
        Boolean(options?.immediate) ||
        hasStandaloneReplyOrQuote ||
        hasStandaloneStickerOrVoice ||
        Boolean(payload.delivery_mode) ||
        payload.file_ids.length > 0 ||
        Boolean(payload.pending_uploads && payload.pending_uploads.length > 0) ||
        Boolean(payload.context_refs && payload.context_refs.length > 0) ||
        Boolean(payload.mentions && payload.mentions.length > 0) ||
        eid === TRANSFER_ENTITY_ID ||
        eid.startsWith("board:");

      const shouldDirectOutbox =
        !isFriend &&
        allowOutbox &&
        Boolean(outboxRef.current) &&
        (!clientRef.current ||
          !availability.canSendOnline ||
          hasUnuploadedLocalAttachment ||
          Boolean(options?.skipBurstFlush) ||
          mergeMs <= 0 ||
          hasImmediateMedia);

      if (shouldDirectOutbox && outboxRef.current) {
        // Only drain/merge in-memory burst queue when not explicitly skipping burst flush
        // (e.g. retrying an older failed message must never absorb an unrelated newly-typed burst).
        const queuedPrefix = !options?.skipBurstFlush ? drainBurstQueueItems(eid) : [];
        const queueHasReplyOrQuote = queuedPrefix.some(
          (q) =>
            Boolean(q.in_reply_to) ||
            Boolean(q.meta?.reply_preview) ||
            Boolean(q.meta?.sticker) ||
            Boolean(q.meta?.voice) ||
            (Array.isArray(q.meta?.quote_excerpts) &&
              (q.meta.quote_excerpts as unknown[]).length > 0)
        );
        try {
          if (
            queuedPrefix.length > 0 &&
            (hasStandaloneReplyOrQuote || hasStandaloneStickerOrVoice || queueHasReplyOrQuote)
          ) {
            await enqueueNonFriendBurstItemsToOutbox(eid, queuedPrefix, {
              targetEntityObj,
              availability,
            });
            await enqueueNonFriendBurstItemsToOutbox(eid, [payload], {
              targetEntityObj,
              availability,
            });
          } else {
            await enqueueNonFriendBurstItemsToOutbox(eid, [...queuedPrefix, payload], {
              targetEntityObj,
              availability,
            });
          }
        } catch (enqueueErr) {
          if (queuedPrefix.length > 0) {
            restoreBurstItemsToDraft(eid, queuedPrefix);
          }
          throw enqueueErr;
        }
        return "queued_outbox" as const;
      }

      if (!isFriend && !clientRef.current) return "skipped" as const;
      if (options?.skipBurstFlush) {
        return await dispatchSendBatch(
          eid,
          [payload],
          false,
          Boolean(options.suppressEntityError),
          allowOutbox,
          options?.signal
        );
      }

      if (mergeMs <= 0 || hasImmediateMedia) {
        const existingQueue = burstQueuesRef.current.get(eid);
        if (existingQueue && existingQueue.items.length > 0) {
          if (existingQueue.timer !== null) window.clearTimeout(existingQueue.timer);
          const queuedPrefix = [...existingQueue.items];
          burstQueuesRef.current.delete(eid);
          setQueuedBurstCountByEntity((prev) => ({ ...prev, [eid]: 0 }));
          setQueuedBurstDeadlineByEntity((prev) => {
            if (!(eid in prev)) return prev;
            const copy = { ...prev };
            delete copy[eid];
            return copy;
          });
          setQueuedBurstPreviewByEntity((prev) => {
            if (!(eid in prev)) return prev;
            const copy = { ...prev };
            delete copy[eid];
            return copy;
          });
          const queueHasReplyOrQuote = queuedPrefix.some(
            (q) =>
              Boolean(q.in_reply_to) ||
              Boolean(q.meta?.reply_preview) ||
              (Array.isArray(q.meta?.quote_excerpts) &&
                (q.meta.quote_excerpts as unknown[]).length > 0)
          );
          // Never coalesce a reply/quote message with unrelated prior burst items (prevents
          // mismatched `in_reply_to` vs `reply_preview` and swallowed reply reference cards).
          if (hasStandaloneReplyOrQuote || queueHasReplyOrQuote) {
            await dispatchSendBatch(eid, queuedPrefix, true, false, allowOutbox, options?.signal);
            return await dispatchSendBatch(eid, [payload], false, false, allowOutbox, options?.signal);
          }
          const flushed = [...queuedPrefix, payload];
          try {
            return await dispatchSendBatch(eid, flushed, false, false, allowOutbox, options?.signal);
          } catch (err) {
            restoreBurstItemsToDraft(eid, queuedPrefix);
            throw err;
          }
        } else {
          return await dispatchSendBatch(eid, [payload], false, false, allowOutbox, options?.signal);
        }
      }

      const deadlineMs = Date.now() + mergeMs;
      const q = burstQueuesRef.current.get(eid) || { items: [], timer: null, deadlineMs };
      q.items.push(payload);
      q.deadlineMs = deadlineMs;
      if (q.timer !== null) window.clearTimeout(q.timer);
      const batchCount = q.items.length;
      const batchPreview = q.items
        .map((it) => it.body.trim())
        .filter(Boolean)
        .join(" / ")
        .replace(/\s+/g, " ");
      setQueuedBurstCountByEntity((prev) => ({ ...prev, [eid]: batchCount }));
      setQueuedBurstDeadlineByEntity((prev) => ({ ...prev, [eid]: deadlineMs }));
      setQueuedBurstPreviewByEntity((prev) => ({ ...prev, [eid]: batchPreview }));
      q.timer = window.setTimeout(() => {
        const drainedItems = drainBurstQueueItems(eid);
        if (drainedItems.length > 0) {
          if (!isFriendEntityId(eid) && !isRoomEntityId(eid) && outboxRef.current) {
            void enqueueNonFriendBurstItemsToOutbox(eid, drainedItems).catch(() => {
              restoreBurstItemsToDraft(eid, drainedItems);
            });
          } else {
            void dispatchSendBatch(eid, drainedItems, true, false, true);
          }
        }
      }, mergeMs);
      burstQueuesRef.current.set(eid, q);
    },
    [
      dispatchSendBatch,
      drainBurstQueueItems,
      effectiveEntities,
      enqueueNonFriendBurstItemsToOutbox,
      machineDisplayNames,
      restoreBurstItemsToDraft,
      social.selfUid,
      social.socialConnected,
    ]
  );

  const handleStopGeneration = useCallback(async (eid: string) => {
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) {
      throw new Error("当前尚未连接网关");
    }
    const turnId = runStateByEntityRef.current[eid]?.turn_id;
    const res = await client.stopConversation(eid, turnId);
    if (!res.supported) {
      throw new Error("当前连接的网关暂未声明停止生成接口");
    }
    if (!res.ok) {
      throw new Error(res.message || "停止生成失败");
    }
    setRunStateByEntity((prev) => ({
      ...prev,
      [eid]: {
        entity_id: eid,
        phase: "idle",
        detail: "已主动停止生成",
        can_stop: false,
        updated_at_ms: Date.now(),
      },
    }));
    setPresenceByEntity((prev) => {
      if (!prev[eid]) return prev;
      const copy = { ...prev };
      delete copy[eid];
      return copy;
    });
    markEntityNotRunning(eid);
  }, [markEntityNotRunning]);

  const handleSubmitInteractivePrompt = useCallback(
    async (payload: {
      prompt_id: string;
      selected_ids: string[];
      custom_text?: string;
      prompt: InteractivePromptSpec;
    }) => {
      const eid = payload.prompt.entity_id || selectedEntityRef.current;
      if (!eid) return;
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        throw new Error("当前尚未连接网关，请先确保连线正常后再提交选择");
      }
      if (submittingPromptIdsRef.current.has(payload.prompt_id)) {
        return;
      }
      submittingPromptIdsRef.current.add(payload.prompt_id);
      setSubmittingPromptId(payload.prompt_id);
      try {
        let usedDedicatedEndpoint = false;
        const res = await client.submitPromptResponse(eid, {
          prompt_id: payload.prompt_id,
          selected_ids: payload.selected_ids,
          custom_text: payload.custom_text,
        });
        if (res.supported) {
          if (!res.ok) {
            throw new Error(res.message || "提交选择失败");
          }
          usedDedicatedEndpoint = true;
        }
        if (!usedDedicatedEndpoint) {
          const fallbackBody = formatInteractivePromptFallbackAnswer(
            payload.prompt,
            payload.selected_ids,
            payload.custom_text
          );
          await handleSendMessage(
            {
              target_entity_id: eid,
              body: fallbackBody,
              in_reply_to: payload.prompt.msg_id || null,
              file_ids: [],
              bundle_ref: null,
              meta: {
                prompt_response: {
                  prompt_id: payload.prompt_id,
                  selected_ids: payload.selected_ids,
                  ...(payload.custom_text ? { custom_text: payload.custom_text } : {}),
                },
              },
            },
            { immediate: true, allowOutbox: false }
          );
        }

        // Optimistically lock card as answered so user cannot double-submit
        setMessagesByEntity((prev) => {
          const cur = prev[eid];
          if (!cur) return prev;
          let changed = false;
          const next = cur.map((m) => {
            const rawPrompt = m.meta?.interactive_prompt;
            const parsed = parseInteractivePrompt(rawPrompt, m.msg_id);
            if (!parsed || parsed.prompt_id !== payload.prompt_id) return m;
            changed = true;
            return {
              ...m,
              meta: {
                ...(m.meta || {}),
                interactive_prompt: {
                  ...parsed,
                  status: "answered" as const,
                  selected_ids: payload.selected_ids,
                  custom_text: payload.custom_text,
                },
              },
            };
          });
          return changed ? { ...prev, [eid]: next } : prev;
        });
      } finally {
        submittingPromptIdsRef.current.delete(payload.prompt_id);
        setSubmittingPromptId((prev) => (prev === payload.prompt_id ? null : prev));
      }
    },
    [handleSendMessage]
  );

  const handleSubmitApproval = useCallback(
    async (payload: {
      approval_id: string;
      decision_id: string;
      decision_label: string;
      block: AgentApprovalBlock;
    }) => {
      const eid = selectedEntityRef.current;
      if (!eid) return;
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        throw new Error("当前尚未连接网关，请先确保连线正常后再提交审批");
      }
      const lockKey = `approval:${payload.approval_id}`;
      if (submittingPromptIdsRef.current.has(lockKey)) {
        return;
      }
      submittingPromptIdsRef.current.add(lockKey);
      setSubmittingPromptId(payload.approval_id);
      try {
        let usedDedicatedEndpoint = false;
        const res = await client.submitPromptResponse(eid, {
          prompt_id: payload.approval_id,
          selected_ids: [payload.decision_id],
          kind: "approval",
        });
        if (res.supported) {
          if (!res.ok) {
            throw new Error(res.message || "提交审批失败");
          }
          usedDedicatedEndpoint = true;
        }
        if (!usedDedicatedEndpoint) {
          const fallbackBody = formatApprovalFallbackAnswer(
            payload.block,
            payload.decision_id,
            payload.decision_label
          );
          await handleSendMessage(
            {
              target_entity_id: eid,
              body: fallbackBody,
              in_reply_to: null,
              file_ids: [],
              bundle_ref: null,
              meta: {
                approval_response: {
                  approval_id: payload.approval_id,
                  decision_id: payload.decision_id,
                  decision_label: payload.decision_label,
                },
              },
            },
            { immediate: true, allowOutbox: false }
          );
        }

        const matchedOpt = payload.block.options.find((o) => o.id === payload.decision_id);
        const nextStatus: "approved" | "denied" =
          matchedOpt?.style === "deny" ||
          /^(?:deny|reject|decline|no|cancel)$/i.test(payload.decision_id)
            ? "denied"
            : "approved";

        const applyOptimisticApproval = (cur: CleanMessageView[]): CleanMessageView[] => {
          let changed = false;
          const next = cur.map((m) => {
            const meta = m.meta;
            if (!meta) return m;
            let msgChanged = false;
            let nextBlocks = meta.blocks;
            if (Array.isArray(meta.blocks)) {
              const updatedBlocks = meta.blocks.map((rawBlk) => {
                if (!rawBlk || typeof rawBlk !== "object" || Array.isArray(rawBlk)) return rawBlk;
                const rec = rawBlk as Record<string, unknown>;
                const recId = String(rec.approval_id ?? rec.id ?? "").trim();
                if (recId !== payload.approval_id) return rawBlk;
                msgChanged = true;
                return {
                  ...rec,
                  status: nextStatus,
                  decision_id: payload.decision_id,
                  decision_label: payload.decision_label,
                };
              });
              if (msgChanged) nextBlocks = updatedBlocks;
            }
            let nextApproval = meta.approval;
            if (
              meta.approval &&
              typeof meta.approval === "object" &&
              !Array.isArray(meta.approval)
            ) {
              const rec = meta.approval as Record<string, unknown>;
              const recId = String(rec.approval_id ?? rec.id ?? "").trim();
              if (recId === payload.approval_id || payload.approval_id === payload.block.id) {
                msgChanged = true;
                nextApproval = {
                  ...rec,
                  status: nextStatus,
                  decision_id: payload.decision_id,
                  decision_label: payload.decision_label,
                };
              }
            }
            if (!msgChanged) return m;
            changed = true;
            return {
              ...m,
              meta: {
                ...meta,
                ...(nextBlocks !== meta.blocks ? { blocks: nextBlocks } : {}),
                ...(nextApproval !== meta.approval ? { approval: nextApproval } : {}),
              },
            };
          });
          return changed ? next : cur;
        };

        const curRefList = messagesByEntityRef.current[eid];
        if (curRefList) {
          const nextRefList = applyOptimisticApproval(curRefList);
          if (nextRefList !== curRefList) {
            messagesByEntityRef.current = { ...messagesByEntityRef.current, [eid]: nextRefList };
          }
        }
        setMessagesByEntity((prev) => {
          const cur = prev[eid];
          if (!cur) return prev;
          const next = applyOptimisticApproval(cur);
          return next === cur ? prev : { ...prev, [eid]: next };
        });
      } finally {
        submittingPromptIdsRef.current.delete(lockKey);
        setSubmittingPromptId((prev) => (prev === payload.approval_id ? null : prev));
      }
    },
    [handleSendMessage]
  );

  const handleRefreshCapabilities = useCallback(async () => {
    if (isPageHiddenRef.current || isPageHidden()) {
      pendingResumeSyncRef.current = true;
      return;
    }
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    const [bootRes] = await Promise.all([
      client.fetchBootstrapCapabilities(true).catch(() => null),
      refreshRemoteDevicesNow(client, { silent: true }).catch(() => null),
    ]);
    if (bootRes) {
      client.setBootstrapCapabilities(bootRes);
      setGatewayBootstrap(bootRes);
      setGatewayCapabilities(bootRes.capabilities || {});
    }
  }, [refreshRemoteDevicesNow]);

  const feedbackEnv = useMemo<FeedbackEnvironmentSummary>(() => {
    let diagLogsText: string | undefined;
    if (feedbackModalOpen) {
      const parts: string[] = [];
      if (detectPlatform() === "android") {
        const nativeReport = getAndroidDiagnosticReport("offline_feedback");
        if (nativeReport?.logs && nativeReport.logs.trim()) {
          parts.push("=== ANDROID NATIVE LOGS ===\n" + nativeReport.logs.trim());
        }
      }
      const feLogs = formatFrontendDiagLogs();
      if (feLogs) {
        parts.push("=== FRONTEND LOGS ===\n" + feLogs);
      }
      diagLogsText = parts.join("\n\n") || undefined;
    }
    return {
      version: appRuntimeInfo.version || APP_FALLBACK_VERSION,
      webOtaVersion: appRuntimeInfo.webOtaVersion,
      platform: appRuntimeInfo.platform || detectPlatform(),
      os: appRuntimeInfo.os,
      arch: appRuntimeInfo.arch,
      model: appRuntimeInfo.model,
      sdk: appRuntimeInfo.sdk,
      connected,
      connectionDetail,
      endpointCount: connection.endpoints.length,
      bridgeName: gatewayBootstrap?.bridge_name,
      bridgeVersion: gatewayBootstrap?.bridge_version,
      protocolVersion: gatewayBootstrap?.protocol_version,
      listViewMode: personalization.list_view_mode || "timeline",
      capabilities: effectiveGlobalCapabilities,
      diagLogsText,
    };
  }, [
    appRuntimeInfo.arch,
    appRuntimeInfo.model,
    appRuntimeInfo.os,
    appRuntimeInfo.platform,
    appRuntimeInfo.sdk,
    appRuntimeInfo.version,
    appRuntimeInfo.webOtaVersion,
    connected,
    connection.endpoints.length,
    connectionDetail,
    effectiveGlobalCapabilities,
    feedbackModalOpen,
    gatewayBootstrap?.bridge_name,
    gatewayBootstrap?.bridge_version,
    gatewayBootstrap?.protocol_version,
    personalization.list_view_mode,
  ]);

  const customSlashCommandItems = useMemo<SlashCommandItem[]>(
    () =>
      (personalization.custom_slash_commands || [])
        .filter((c) => Boolean(c && typeof c.command === "string" && c.command.trim()))
        .map((c) => ({
          command: c.command.trim(),
          label: c.command.trim(),
          description: (c.description || "自定义指令").trim(),
          category: "custom" as const,
        })),
    [personalization.custom_slash_commands]
  );

  const buildFileUrl = useCallback(
    (fid: string, variant?: "original" | "thumb", sourceMachine?: string) => {
      if (isFriendEntityId(selectedEntityRef.current)) {
        return social.socialClient.resolveSocialMediaUrl(fid);
      }
      return clientRef.current ? clientRef.current.buildFileUrl(fid, variant, sourceMachine) : "";
    },
    [bridgeReadyNonce, social.socialClient]
  );

  socialSelfUidRef.current = social.selfUid;

  // Subscribe to Android native background prefetch outcomes so prefetchedFileStateRef stays accurate
  // (prevents 90s re-submission loops on 404/410/over-4MiB files and upgrades completed items to "ok").
  useEffect(() => {
    if (detectPlatform() !== "android") return;
    return subscribeAndroidAttachmentCached((ev) => {
      const rawKey = (ev.key || "").trim();
      const fid = rawKey.startsWith("f_") || rawKey.startsWith("v_") ? rawKey.slice(2) : rawKey;
      if (!fid) return;
      prefetchedFileStateRef.current.set(fid, {
        status: ev.status,
        atMs: Date.now(),
      });
    });
  }, []);

  // Compute stable recent media/file prefetch plan (avoids re-running effect on unrelated streaming deltas)
  const offlinePrefetchPlan = useMemo(
    () =>
      buildOfflinePrefetchPlan({
        messagesByEntity,
        selectedEntityId,
        transferEntityId: TRANSFER_ENTITY_ID,
        isFriendEntity: (eid) => isFriendEntityId(eid) || isRoomEntityId(eid),
        maxRecentExtraEntities: 3,
      }),
    [messagesByEntity, selectedEntityId]
  );
  offlinePrefetchPlanRef.current = offlinePrefetchPlan;
  onlineMachinesRef.current = machinePresence.onlineMachines;

  const prefetchCandidatesKey = useMemo(() => {
    const tKey = offlinePrefetchPlan.thumbs.map((c) => `${c.fid}@${c.sourceMachine || ""}`).join("|");
    const oKey = offlinePrefetchPlan.originalImages
      .map((c) => `${c.fid}:${c.bytes}@${c.sourceMachine || ""}`)
      .join("|");
    const fKey = offlinePrefetchPlan.files
      .map((c) => `${c.fid}:${c.bytes}@${c.sourceMachine || ""}`)
      .join("|");
    return `${tKey}##${oKey}##${fKey}`;
  }, [offlinePrefetchPlan]);
  const prefetchOnlineMachinesKey = machinePresence.onlineMachines.slice().sort().join(",");

  // Silent low-concurrency disk-only background prefetch (Wi-Fi + 5G):
  // - Stage 1: Thumbnails (<= 512 KiB, concurrency 2) -> catlink_thumb_disk_cache_v2
  // - Stage 2: Original images (<= 8 MiB, concurrency 1, streamed bounded) -> catlink_offline_media_cache_v1
  // - Stage 3: Lightweight docs/materials (<= 4 MiB): Android native persistent filesDir/attachment_cache,
  //   Desktop/Web -> catlink_offline_media_cache_v1
  // - Zero ObjectURL allocations (never evicts on-screen RAM LRU), aborts immediately when backgrounded
  useEffect(() => {
    const onlineMachines = onlineMachinesRef.current;
    const plan = offlinePrefetchPlanRef.current;
    const curSet = new Set(onlineMachines);
    let hasNewlyOnlineMachine = false;
    for (const m of curSet) {
      if (!prevPrefetchOnlineMachinesRef.current.has(m)) {
        hasNewlyOnlineMachine = true;
        break;
      }
    }
    prevPrefetchOnlineMachinesRef.current = curSet;
    if (hasNewlyOnlineMachine) {
      for (const stateMap of [
        prefetchedThumbStateRef.current,
        prefetchedOrigStateRef.current,
        prefetchedFileStateRef.current,
      ]) {
        for (const [fid, st] of stateMap.entries()) {
          if (st.status === "offline") {
            stateMap.delete(fid);
          }
        }
      }
    }

    if (!connected || !personalization.auto_download_media || isPageHiddenRef.current) return;
    if (machinePresence.known && onlineMachines.length === 0) return;
    const client = clientRef.current;
    const scope = getThumbCacheScope();
    if (!client || !client.hasCredentials() || !scope) return;

    const nowMs = Date.now();
    const shouldTry = (
      item: { fid: string; sourceMachine?: string },
      inFlight: Set<string>,
      stateMap: Map<string, { status: "ok" | "permanent_err" | "offline"; atMs: number }>
    ) => {
      if (inFlight.has(item.fid)) return false;
      if (machinePresence.known && item.sourceMachine && !curSet.has(item.sourceMachine)) {
        return false;
      }
      const st = stateMap.get(item.fid);
      if (!st) return true;
      if (st.status === "ok" || st.status === "permanent_err") return false;
      return nowMs - st.atMs > 90_000;
    };

    const thumbQueue = plan.thumbs.filter((item) =>
      shouldTry(item, prefetchInFlightRef.current, prefetchedThumbStateRef.current)
    );
    const origQueue = plan.originalImages.filter((item) =>
      shouldTry(item, prefetchOrigInFlightRef.current, prefetchedOrigStateRef.current)
    );
    const fileQueue = plan.files.filter((item) =>
      shouldTry(item, prefetchFileInFlightRef.current, prefetchedFileStateRef.current)
    );

    if (thumbQueue.length === 0 && origQueue.length === 0 && fileQueue.length === 0) return;

    let cancelled = false;
    const startDiskGen = getThumbDiskCacheGeneration();
    const startMediaGen = getOfflineMediaCacheGeneration();
    const controller = new AbortController();

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        cancelled = true;
        try {
          controller.abort();
        } catch {
          // ignore
        }
      } else if (typeof document !== "undefined" && document.visibilityState === "visible") {
        setPageVisibleNonce((n) => n + 1);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    const trimStateMap = (
      map: Map<string, { status: "ok" | "permanent_err" | "offline"; atMs: number }>
    ) => {
      if (map.size > 800) {
        const keys = Array.from(map.keys()).slice(0, 200);
        for (const k of keys) map.delete(k);
      }
    };

    const prefetchThumbOne = async (item: { fid: string; sourceMachine?: string }) => {
      const thumbUrl = client.buildFileUrl(item.fid, "thumb", item.sourceMachine);
      if (!thumbUrl) return;
      prefetchInFlightRef.current.add(item.fid);
      try {
        const alreadyOnDisk = await readThumbFromDiskCache(thumbUrl, scope);
        if (alreadyOnDisk && alreadyOnDisk.size > 0) {
          prefetchedThumbStateRef.current.set(item.fid, { status: "ok", atMs: Date.now() });
          return;
        }
        if (cancelled || isPageHiddenRef.current) return;
        const resp = await fetch(thumbUrl, { signal: controller.signal });
        if (resp.status === 503) {
          prefetchedThumbStateRef.current.set(item.fid, { status: "offline", atMs: Date.now() });
          return;
        }
        if (resp.status === 404 || resp.status === 410) {
          prefetchedThumbStateRef.current.set(item.fid, { status: "permanent_err", atMs: Date.now() });
          return;
        }
        if (!resp.ok) {
          prefetchedThumbStateRef.current.set(item.fid, { status: "offline", atMs: Date.now() });
          return;
        }
        const bounded = await readResponseBlobBounded(resp, AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES);
        if (cancelled || startDiskGen !== getThumbDiskCacheGeneration()) return;
        if (bounded.exceeded) {
          prefetchedThumbStateRef.current.set(item.fid, { status: "permanent_err", atMs: Date.now() });
          return;
        }
        const blob = bounded.blob;
        if (blob && blob.size > 0) {
          const toStore =
            blob.size <= 512 * 1024 ? blob : await createPersistentThumbBlob(blob);
          if (toStore && toStore.size > 0 && startDiskGen === getThumbDiskCacheGeneration()) {
            const saved = await writeThumbToDiskCache(thumbUrl, toStore, scope);
            if (saved && startDiskGen === getThumbDiskCacheGeneration()) {
              prefetchedThumbStateRef.current.set(item.fid, { status: "ok", atMs: Date.now() });
            }
          }
        }
      } catch {
        // Abort or transient network error: retry cleanly on next reconnect
      } finally {
        prefetchInFlightRef.current.delete(item.fid);
        trimStateMap(prefetchedThumbStateRef.current);
      }
    };

    const prefetchOrigOne = async (item: { fid: string; bytes: number; sourceMachine?: string }) => {
      const rawUrl = client.buildFileUrl(item.fid, "original", item.sourceMachine);
      if (!rawUrl) return;
      prefetchOrigInFlightRef.current.add(item.fid);
      try {
        const already = await hasOfflineMediaItem(rawUrl, "orig", scope);
        if (already) {
          prefetchedOrigStateRef.current.set(item.fid, { status: "ok", atMs: Date.now() });
          return;
        }
        if (cancelled || isPageHiddenRef.current) return;
        const resp = await fetch(rawUrl, { signal: controller.signal });
        if (resp.status === 503) {
          prefetchedOrigStateRef.current.set(item.fid, { status: "offline", atMs: Date.now() });
          return;
        }
        if (resp.status === 404 || resp.status === 410) {
          prefetchedOrigStateRef.current.set(item.fid, { status: "permanent_err", atMs: Date.now() });
          return;
        }
        if (!resp.ok) {
          prefetchedOrigStateRef.current.set(item.fid, { status: "offline", atMs: Date.now() });
          return;
        }
        const bounded = await readResponseBlobBounded(resp, AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES);
        if (cancelled || startMediaGen !== getOfflineMediaCacheGeneration()) return;
        if (bounded.exceeded) {
          prefetchedOrigStateRef.current.set(item.fid, { status: "permanent_err", atMs: Date.now() });
          return;
        }
        if (bounded.blob && bounded.blob.size > 0 && startMediaGen === getOfflineMediaCacheGeneration()) {
          const saved = await writeOfflineOriginalImage(rawUrl, bounded.blob, scope);
          if (saved && startMediaGen === getOfflineMediaCacheGeneration()) {
            prefetchedOrigStateRef.current.set(item.fid, { status: "ok", atMs: Date.now() });
          }
        }
      } catch {
        // Ignore abort / transient error
      } finally {
        prefetchOrigInFlightRef.current.delete(item.fid);
        trimStateMap(prefetchedOrigStateRef.current);
      }
    };

    const prefetchFileWebOne = async (item: { fid: string; bytes: number; sourceMachine?: string }) => {
      const rawUrl = client.buildFileUrl(item.fid, "original", item.sourceMachine);
      if (!rawUrl) return;
      prefetchFileInFlightRef.current.add(item.fid);
      try {
        const already = await hasOfflineMediaItem(rawUrl, "file", scope);
        if (already) {
          prefetchedFileStateRef.current.set(item.fid, { status: "ok", atMs: Date.now() });
          return;
        }
        if (cancelled || isPageHiddenRef.current) return;
        const resp = await fetch(rawUrl, { signal: controller.signal });
        if (resp.status === 503) {
          prefetchedFileStateRef.current.set(item.fid, { status: "offline", atMs: Date.now() });
          return;
        }
        if (resp.status === 404 || resp.status === 410) {
          prefetchedFileStateRef.current.set(item.fid, { status: "permanent_err", atMs: Date.now() });
          return;
        }
        if (!resp.ok) {
          prefetchedFileStateRef.current.set(item.fid, { status: "offline", atMs: Date.now() });
          return;
        }
        const bounded = await readResponseBlobBounded(resp, AUTO_PREFETCH_FILE_MAX_BYTES);
        if (cancelled || startMediaGen !== getOfflineMediaCacheGeneration()) return;
        if (bounded.exceeded) {
          prefetchedFileStateRef.current.set(item.fid, { status: "permanent_err", atMs: Date.now() });
          return;
        }
        if (bounded.blob && bounded.blob.size > 0 && startMediaGen === getOfflineMediaCacheGeneration()) {
          const saved = await writeOfflineFileBlob(rawUrl, bounded.blob, scope);
          if (saved && startMediaGen === getOfflineMediaCacheGeneration()) {
            prefetchedFileStateRef.current.set(item.fid, { status: "ok", atMs: Date.now() });
          }
        }
      } catch {
        // Ignore abort / transient error
      } finally {
        prefetchFileInFlightRef.current.delete(item.fid);
        trimStateMap(prefetchedFileStateRef.current);
      }
    };

    // Dispatch Android native low-priority single-threaded file prefetch (streams directly to filesDir/attachment_cache)
    const isAndroid = detectPlatform() === "android";
    if (isAndroid && fileQueue.length > 0) {
      const candidateBatch = fileQueue
        .map((f) => {
          const url = client.buildFileUrl(f.fid, "original", f.sourceMachine);
          return url
            ? {
                fid: f.fid,
                key: `f_${f.fid}`,
                url,
                name: f.name,
                mime: f.mime,
                bytes: f.bytes,
              }
            : null;
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x));

      const alreadyStatus = queryAndroidCachedAttachments(
        candidateBatch.map((x) => ({ key: x.key, url: x.url, name: x.name }))
      );
      const ts = Date.now();
      const uncachedBatch = candidateBatch.filter((x) => {
        if (alreadyStatus[x.key]) {
          prefetchedFileStateRef.current.set(x.fid, { status: "ok", atMs: ts });
          return false;
        }
        return true;
      });
      if (uncachedBatch.length > 0 && prefetchAndroidAttachments(uncachedBatch)) {
        for (const x of uncachedBatch) {
          // Short cooldown while native single-thread queue runs; native attachment_cached event upgrades to ok/permanent_err/offline
          prefetchedFileStateRef.current.set(x.fid, { status: "offline", atMs: ts });
        }
      }
    }

    const runPipeline = async () => {
      // 1. Prioritize thumbnails first (concurrency 2) so chat bubbles stay crisp immediately
      if (thumbQueue.length > 0) {
        let tCursor = 0;
        const runThumbWorker = async () => {
          while (!cancelled && !isPageHiddenRef.current && tCursor < thumbQueue.length) {
            const idx = tCursor++;
            await prefetchThumbOne(thumbQueue[idx]);
          }
        };
        const tConc = Math.min(2, thumbQueue.length);
        await Promise.all(Array.from({ length: tConc }, () => runThumbWorker()));
      }

      // 2. Silently cache recent original images (concurrency 1)
      for (const item of origQueue) {
        if (cancelled || isPageHiddenRef.current) break;
        await prefetchOrigOne(item);
      }

      // 3. On Desktop/Web, silently cache recent lightweight readable materials (concurrency 1)
      if (!isAndroid) {
        for (const item of fileQueue) {
          if (cancelled || isPageHiddenRef.current) break;
          await prefetchFileWebOne(item);
        }
      }
    };

    void runPipeline();

    return () => {
      cancelled = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      try {
        controller.abort();
      } catch {
        // ignore
      }
    };
  }, [
    bridgeReadyNonce,
    connected,
    getThumbCacheScope,
    machinePresence.known,
    pageVisibleNonce,
    personalization.auto_download_media,
    prefetchCandidatesKey,
    prefetchOnlineMachinesKey,
  ]);

  const buildEntryUrl = useCallback(
    (bid: string, name: string) =>
      clientRef.current ? clientRef.current.buildBundleEntryUrl(bid, name) : "",
    [bridgeReadyNonce]
  );

  const handleFetchTransferItems = useCallback(async (): Promise<TransferItem[]> => {
    const client = clientRef.current;
    if (client && client.hasCredentials()) {
      const res = await client.fetchTransferItemsResult(50);
      if (res.supported && !res.transientError) return res.items;
    }
    const localMsgs = messagesByEntityRef.current[TRANSFER_ENTITY_ID] || [];
    const derived: TransferItem[] = [];
    for (let i = localMsgs.length - 1; i >= 0; i--) {
      const m = localMsgs[i];
      const atts = Array.isArray((m.meta as { attachments?: SafeAttachmentMeta[] })?.attachments)
        ? (m.meta as { attachments: SafeAttachmentMeta[] }).attachments
        : [];
      for (const a of atts) {
        const mime = a.mime_type || "";
        const isImg = mime.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(a.name);
        const isAudio = mime.startsWith("audio/") || /\.(webm|ogg|wav|mp3|m4a|opus|aac)$/i.test(a.name);
        derived.push({
          item_id: a.file_id || `${m.msg_id}_${a.name}`,
          msg_id: m.msg_id,
          file_id: a.file_id,
          kind: isImg ? "image" : isAudio ? "voice" : "file",
          name: a.name,
          bytes: a.bytes,
          mime_type: a.mime_type,
          sha256: a.sha256,
          created_at_ms: m.created_at_ms,
          from_machine: m.from_machine,
          source_machine: m.from_machine,
        });
      }
      if (m.body.trim()) {
        derived.push({
          item_id: `${m.msg_id}_text`,
          msg_id: m.msg_id,
          kind: "text",
          name: m.body.trim().slice(0, 48),
          body_preview: m.body.trim().slice(0, 160),
          created_at_ms: m.created_at_ms,
          from_machine: m.from_machine,
          source_machine: m.from_machine,
        });
      }
    }
    return derived.slice(0, 50);
  }, []);

  const handleFetchBoardMembers = useCallback(
    async (machineId: string, boardId: string, forceRefresh = false): Promise<BoardMemberInfo[]> => {
      const entityId = `board:${machineId}:${boardId}`;
      if (!forceRefresh) {
        const cached = boardMembersCacheByEntity[entityId];
        if (cached && cached.length > 0) return cached;
        const existing = entitiesRef.current.find((e) => e.entity_id === entityId);
        if (existing?.members && existing.members.length > 0) {
          return existing.members;
        }
      }
      const client = clientRef.current;
      if (client && client.hasCredentials()) {
        setLoadingBoardMembersByEntity((prev) => ({ ...prev, [entityId]: true }));
        try {
          const fetched = await client.fetchBoardMembers(machineId, boardId);
          if (fetched.length > 0) {
            setBoardMembersCacheByEntity((prev) => ({ ...prev, [entityId]: fetched }));
            setEntities((prev) =>
              prev.map((e) =>
                e.entity_id === entityId
                  ? { ...e, members: fetched, member_count: fetched.length }
                  : e
              )
            );
            return fetched;
          }
        } finally {
          setLoadingBoardMembersByEntity((prev) => {
            if (!prev[entityId]) return prev;
            const next = { ...prev };
            delete next[entityId];
            return next;
          });
        }
      }
      return [];
    },
    [boardMembersCacheByEntity]
  );

  // Auto-load board member roster when viewing a board or opening its RightDrawer
  useEffect(() => {
    if (!selectedEntityId || !selectedEntityId.startsWith("board:") || !connected) return;
    const match = /^board:([^:]+):(.+)$/.exec(selectedEntityId);
    if (!match) return;
    const existing = entitiesRef.current.find((e) => e.entity_id === selectedEntityId);
    if ((existing?.members && existing.members.length > 0) || boardMembersCacheByEntity[selectedEntityId]?.length) {
      return;
    }
    void handleFetchBoardMembers(match[1], match[2], false);
  }, [selectedEntityId, connected, personalization.show_right_drawer, boardMembersCacheByEntity, handleFetchBoardMembers]);

  const handleSearchMessagesRemote = useCallback(
    async (params: {
      q: string;
      entity_id?: string;
      limit?: number;
      signal?: AbortSignal;
    }): Promise<MessageSearchResponse> => {
      const client = clientRef.current;
      const hasGw = Boolean(client && client.hasCredentials() && connectedRef.current);
      const androidConn = detectPlatform() === "android" ? getAndroidConnectionState() : null;
      const canRouteByMachine = Boolean(
        androidConn && (androidConn.mode === "cloud_5g" || Boolean(androidConn.cloud_5g_connected))
      );
      const boardMachineMatch =
        canRouteByMachine && params.entity_id ? /^board:([^:]+):/.exec(params.entity_id) : null;
      const [gwRes, socialHits] = await Promise.all([
        hasGw && (!params.entity_id || !isFriendEntityId(params.entity_id))
          ? client!
              .searchMessages({
                ...params,
                targetMachine: boardMachineMatch ? boardMachineMatch[1] : undefined,
              })
              .catch(() => ({
                supported: false,
                q: params.q,
                total_hits: 0,
                groups: [],
                hits: [],
              }))
          : Promise.resolve<MessageSearchResponse>({
              supported: false,
              q: params.q,
              total_hits: 0,
              groups: [],
              hits: [],
            }),
        social.socialSupported
          ? social.socialClient.searchFriendMessages(params.q, params.entity_id, params.limit ?? 40)
          : Promise.resolve([]),
      ]);
      if (socialHits.length === 0) {
        if (!gwRes.supported && social.socialSupported) {
          return { ...gwRes, supported: true };
        }
        return gwRes;
      }
      const seen = new Set(gwRes.hits.map((h) => `${h.entity_id}:${h.msg_id}`));
      const mergedHits = [...gwRes.hits];
      for (const hit of socialHits) {
        const key = `${hit.entity_id}:${hit.msg_id}`;
        if (!seen.has(key)) {
          seen.add(key);
          mergedHits.push(hit);
        }
      }
      const groupMap = new Map<string, MessageSearchResponse["groups"][number]>();
      for (const g of gwRes.groups) groupMap.set(g.entity_id, { ...g });
      for (const h of socialHits) {
        const existing = groupMap.get(h.entity_id);
        if (!existing) {
          groupMap.set(h.entity_id, {
            entity_id: h.entity_id,
            count: 1,
            latest_at_ms: h.created_at_ms,
            latest_msg_id: h.msg_id,
            latest_snippet: h.snippet || h.body,
          });
        } else {
          existing.count += 1;
          if (h.created_at_ms > existing.latest_at_ms) {
            existing.latest_at_ms = h.created_at_ms;
            existing.latest_msg_id = h.msg_id;
            existing.latest_snippet = h.snippet || h.body;
          }
        }
      }
      return {
        supported: true,
        q: params.q,
        total_hits: mergedHits.length,
        groups: Array.from(groupMap.values()),
        hits: mergedHits,
      };
    },
    [social.socialClient, social.socialSupported]
  );

  const handleSearchBoardsPostsRemote = useCallback(
    async (params: {
      q: string;
      machine_id?: string;
      limit?: number;
      signal?: AbortSignal;
    }): Promise<MessageSearchResponse> => {
      const client = clientRef.current;
      const trimmed = params.q.trim();
      if (!trimmed || !client || !client.hasCredentials() || !connectedRef.current) {
        return {
          supported: Boolean(client?.hasCredentials() && connectedRef.current),
          q: trimmed,
          total_hits: 0,
          groups: [],
          hits: [],
        };
      }
      const androidConn = detectPlatform() === "android" ? getAndroidConnectionState() : null;
      // On Android, PinnedTlsClient supports automatic 5G bypass for any non-LAN X-CatLink-Target-Machine
      // whenever cloud_5g_connected is true (even while LAN is active), enabling full per-machine board scans.
      const supportsPerMachineHeader = Boolean(
        androidConn && (androidConn.mode === "cloud_5g" || Boolean(androidConn.cloud_5g_connected))
      );
      const presenceSnap = machinePresenceRef.current;
      const presenceKnown =
        presenceSnap.onlineMachines.length > 0 ||
        Boolean(gatewayStatusRef.current && Array.isArray(gatewayStatusRef.current.online_machines));
      const plan = planCrossMachineBoardSearchTargets({
        entities: entitiesRef.current,
        onlineMachines: presenceSnap.onlineMachines,
        presenceKnown,
        primaryMachineId: gatewayStatusRef.current?.machine_id || null,
        machineFilter: params.machine_id || "all",
        supportsPerMachineTargetHeader: supportsPerMachineHeader,
        maxRemotePerBoardFallback: 12,
      });

      const batches: MessageSearchResponse["hits"][] = [];
      let anySupported = false;
      let anyTransientError = false;
      const perReqLimit = Math.max(80, Math.min(200, params.limit ?? 160));
      const supplementalTargets = new Map<string, { entityId: string; targetMachine?: string; latestAt: number }>();

      const collectGlobalScanResult = (res: MessageSearchResponse, targetMachine?: string) => {
        if (res.supported) anySupported = true;
        if (res.transientError) anyTransientError = true;
        const boardHits = (res.hits || []).filter((h) => isBoardEntityId(h.entity_id));
        batches.push(boardHits);
        const hitCountByBoard = new Map<string, number>();
        for (const h of boardHits) {
          hitCountByBoard.set(h.entity_id, (hitCountByBoard.get(h.entity_id) || 0) + 1);
        }
        // Defend against high-frequency terms where direct-chat hits crowd out board posts in the global slice(0, limit):
        // res.groups contains un-truncated board groups, so fetch missing/under-represented boards directly via entity_id.
        for (const g of res.groups || []) {
          if (!isBoardEntityId(g.entity_id)) continue;
          const got = hitCountByBoard.get(g.entity_id) || 0;
          if (got === 0 || (g.count > got && got < 3)) {
            const existing = supplementalTargets.get(g.entity_id);
            if (!existing || (g.latest_at_ms || 0) > existing.latestAt) {
              supplementalTargets.set(g.entity_id, {
                entityId: g.entity_id,
                targetMachine,
                latestAt: g.latest_at_ms || 0,
              });
            }
          }
        }
      };

      const phase1Tasks: Array<() => Promise<void>> = [];
      for (const m of plan.targetMachines) {
        phase1Tasks.push(async () => {
          const targetHeader = supportsPerMachineHeader ? m : undefined;
          const res = await client.searchMessages({
            q: trimmed,
            limit: perReqLimit,
            targetMachine: targetHeader,
            signal: params.signal,
          });
          collectGlobalScanResult(res, targetHeader);
        });
      }
      if (plan.includeDefaultGlobalScan && phase1Tasks.length === 0) {
        phase1Tasks.push(async () => {
          const res = await client.searchMessages({
            q: trimmed,
            limit: perReqLimit,
            signal: params.signal,
          });
          collectGlobalScanResult(res, undefined);
        });
      }
      for (const boardEntityId of plan.fallbackBoardEntityIds) {
        phase1Tasks.push(async () => {
          const res = await client.searchMessages({
            q: trimmed,
            entity_id: boardEntityId,
            limit: 60,
            signal: params.signal,
          });
          if (res.supported) anySupported = true;
          batches.push((res.hits || []).filter((h) => isBoardEntityId(h.entity_id)));
        });
      }

      const runBounded = async (jobs: Array<() => Promise<void>>) => {
        let cursor = 0;
        const workerCount = Math.min(4, jobs.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (cursor < jobs.length) {
              if (params.signal?.aborted) return;
              const myIdx = cursor++;
              try {
                await jobs[myIdx]();
              } catch (err) {
                if (isAbortError(err)) return;
              }
            }
          })
        );
      };

      await runBounded(phase1Tasks);

      // Phase 2: fetch any board posts crowded out of global slice(0, limit) by direct chats
      const fallbackSet = new Set(plan.fallbackBoardEntityIds);
      const supplementList = Array.from(supplementalTargets.values())
        .filter((item) => !fallbackSet.has(item.entityId))
        .sort((a, b) => b.latestAt - a.latestAt)
        .slice(0, 12);

      if (supplementList.length > 0 && !params.signal?.aborted) {
        await runBounded(
          supplementList.map((item) => async () => {
            const res = await client.searchMessages({
              q: trimmed,
              entity_id: item.entityId,
              limit: 60,
              targetMachine: item.targetMachine,
              signal: params.signal,
            });
            if (res.supported) anySupported = true;
            batches.push((res.hits || []).filter((h) => isBoardEntityId(h.entity_id)));
          })
        );
      }

      const groupedMap = groupBoardPostHitsByEntity(batches);
      const filterMachineNorm =
        params.machine_id && params.machine_id !== "all"
          ? params.machine_id.trim().toLowerCase()
          : "";
      const filteredGroupedEntries = Object.entries(groupedMap).filter(([eid]) => {
        if (!filterMachineNorm) return true;
        const ent = entitiesRef.current.find((e) => e.entity_id === eid);
        const mFromEnt = ent?.machine_id?.trim().toLowerCase() || "";
        const mFromId = /^board:([^:]+):/i.exec(eid)?.[1]?.trim().toLowerCase() || "";
        return (mFromEnt || mFromId) === filterMachineNorm;
      });
      const allHits = filteredGroupedEntries
        .flatMap(([, list]) => list)
        .sort(
          (a, b) =>
            (b.created_at_ms || 0) - (a.created_at_ms || 0) ||
            (b.floor_number ?? b.local_cursor_seq ?? 0) - (a.floor_number ?? a.local_cursor_seq ?? 0)
        );
      const groups: MessageSearchResponse["groups"] = filteredGroupedEntries.map(([eid, list]) => ({
        entity_id: eid,
        count: list.length,
        latest_at_ms: list[0]?.created_at_ms || 0,
        latest_msg_id: list[0]?.msg_id || "",
        latest_snippet: list[0]?.snippet || list[0]?.body || "",
      }));
      return {
        supported: anySupported,
        ...(anyTransientError ? { transientError: true } : {}),
        q: trimmed,
        total_hits: allHits.length,
        groups,
        hits: allHits,
      };
    },
    []
  );

  const handleJumpToMessage = useCallback(
    (entityId: string, msgId: string, cursorSeq?: number) => {
      if (!entityId) return;
      if (personalizationRef.current.hidden_from_messages.includes(entityId)) {
        updatePersonalization(
          {
            hidden_from_messages: personalizationRef.current.hidden_from_messages.filter(
              (id) => id !== entityId
            ),
          },
          { skipCloudSync: true }
        );
      }
      setScopedSearchEntityId(null);
      setInAssistantView(false);
      setInArchivedView(false);
      setSelectedEntityId(entityId);
      setActiveTab(resolveDefaultTabForEntity(entityId));
      setMobileInChat(true);
      setChatJumpTarget({
        entityId,
        msgId,
        cursorSeq,
        nonce: Date.now() + Math.floor(Math.random() * 1000),
      });
      const alreadyLoaded = (messagesByEntityRef.current[entityId] || []).some(
        (m) => m.msg_id === msgId
      );
      if (!alreadyLoaded) {
        // Prevent the selectedEntityId useEffect from concurrently firing a tail fetch that would create a gap hole
        skipAutoLoadEntityRef.current = { entityId, untilMs: Date.now() + 1_500 };
        if (isBoardEntityId(entityId) && typeof cursorSeq === "number" && cursorSeq > 0) {
          void loadMessagesForEntity(entityId, undefined, cursorSeq);
        } else {
          void loadMessagesForEntity(entityId);
        }
      }
    },
    [loadMessagesForEntity, updatePersonalization]
  );

  const handleCreateBoard = useCallback(
    async (payload: { title: string; machine_id: string; members: string[] }) => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        setBoardModalError("当前尚未连接猫猫连线网关，请先确保在线");
        return;
      }
      setBoardModalBusy(true);
      setBoardModalError(null);
      try {
        const safeMembers = payload.members.filter(
          (id) => !isFriendEntityId(id) && !isRoomEntityId(id)
        );
        const res = await client.createBoard({
          machine_id: payload.machine_id,
          title: payload.title,
          members: safeMembers,
        });
        const wasClosed = !boardModalOpenRef.current;
        setBoardModalState(null);
        await refreshDirectoryAndStatus(client, true);
        if (wasClosed) {
          showSocialToast(`交流板「${payload.title}」已创建`);
        }
        if (res.entity_id) {
          chatReturnOriginRef.current = null;
          setInAssistantView(false);
          setInArchivedView(false);
          setSelectedEntityId(res.entity_id);
          setActiveTab("boards");
          setMobileInChat(true);
          void handleFetchBoardMembers(res.machine_id || payload.machine_id, res.board_id, true);
          void loadMessagesForEntity(res.entity_id);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || "创建交流板失败");
        if (boardModalOpenRef.current) {
          setBoardModalError(msg);
        } else {
          showSocialToast(`创建交流板失败：${msg}`);
        }
      } finally {
        setBoardModalBusy(false);
      }
    },
    [handleFetchBoardMembers, loadMessagesForEntity, refreshDirectoryAndStatus, showSocialToast]
  );

  const handleInviteBoardMembers = useCallback(
    async (members: string[]) => {
      const client = clientRef.current;
      const targetEid = boardModalState?.boardEntityId || selectedEntityRef.current;
      if (!client || !client.hasCredentials() || !targetEid) {
        setBoardModalError("当前尚未连接猫猫连线网关");
        return;
      }
      const match = /^board:([^:]+):(.+)$/.exec(targetEid);
      if (!match) {
        setBoardModalError("无效的交流板标识");
        return;
      }
      setBoardModalBusy(true);
      setBoardModalError(null);
      try {
        const safeMembers = members.filter((id) => !isFriendEntityId(id) && !isRoomEntityId(id));
        await client.inviteBoardMembers(match[1], match[2], safeMembers);
        const wasClosed = !boardModalOpenRef.current;
        setBoardModalState(null);
        await handleFetchBoardMembers(match[1], match[2], true);
        await refreshDirectoryAndStatus(client, true);
        if (wasClosed) {
          showSocialToast(`已成功邀请 ${safeMembers.length} 位成员加入交流板`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || "邀请成员失败");
        if (boardModalOpenRef.current) {
          setBoardModalError(msg);
        } else {
          showSocialToast(`邀请成员失败：${msg}`);
        }
      } finally {
        setBoardModalBusy(false);
      }
    },
    [boardModalState?.boardEntityId, handleFetchBoardMembers, refreshDirectoryAndStatus, showSocialToast]
  );

  const handleSubscribeBoard = useCallback(
    async (boardEntityId?: string) => {
      const client = clientRef.current;
      const targetEid = boardEntityId || selectedEntityRef.current;
      if (!client || !client.hasCredentials() || !targetEid) return;
      const match = /^board:([^:]+):(.+)$/.exec(targetEid);
      if (!match) return;
      try {
        await client.subscribeBoard(match[1], match[2]);
        setEntities((prev) =>
          prev.map((e) =>
            e.entity_id === targetEid
              ? {
                  ...e,
                  subscribed: true,
                  joined: true,
                  owner_subscribed: true,
                  is_member: true,
                  subscription_state: "active",
                }
              : e
          )
        );
        await handleFetchBoardMembers(match[1], match[2], true);
        await refreshDirectoryAndStatus(client, true);
      } catch (err) {
        throw err instanceof Error ? err : new Error(String(err || "加入交流板失败"));
      }
    },
    [handleFetchBoardMembers, refreshDirectoryAndStatus]
  );

  const handleFetchConversationMessages = useCallback(
    async (targetEid: string): Promise<CleanMessageView[]> => {
      const cached = messagesByEntityRef.current[targetEid];
      if (cached && cached.length > 0) return cached;
      if (isFriendEntityId(targetEid)) {
        try {
          return await social.socialClient.fetchFriendMessages(targetEid, 20);
        } catch {
          return [];
        }
      }
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return [];
      const boardMatch = /^board:([^:]+):(.+)$/.exec(targetEid);
      if (boardMatch) {
        const res = await client.fetchBoardPosts(boardMatch[1], boardMatch[2], 0, 20);
        const rawPosts = res.posts || res.items || [];
        return convertBoardPostsToCleanMessages(targetEid, boardMatch[1], boardMatch[2], rawPosts);
      }
      const res = await client.fetchMessages({
        target_entity: targetEid === "owner:inbox" ? "P_owner" : targetEid,
        latest: true,
        limit: 20,
        order: "asc",
      });
      return res.messages || [];
    },
    [convertBoardPostsToCleanMessages]
  );

  const handleJumpToEntity = useCallback(
    (targetEid: string, fallbackRef?: ContextReference) => {
      if (!targetEid) return;
      if (personalizationRef.current.hidden_from_messages.includes(targetEid)) {
        updatePersonalization(
          {
            hidden_from_messages: personalizationRef.current.hidden_from_messages.filter(
              (id) => id !== targetEid
            ),
          },
          { skipCloudSync: true }
        );
      }
      chatReturnOriginRef.current = null;
      setInAssistantView(false);
      setInArchivedView(false);
      if (!entitiesRef.current.some((e) => e.entity_id === targetEid)) {
        const coords = parseEntityCoordinates({
          entity_id: targetEid,
          machine_id: fallbackRef?.machine_id,
          host: fallbackRef?.host,
          conversation_id: fallbackRef?.conversation_id,
        });
        const rawFallbackTitle = fallbackRef?.title?.trim() || "";
        const safeFallbackTitle =
          rawFallbackTitle && !isGenericOrRawTitle(rawFallbackTitle, coords.conversation_id)
            ? rawFallbackTitle
            : getFriendlyDisplayTitle(
                {
                  entity_id: targetEid,
                  title: rawFallbackTitle || targetEid,
                  conversation_id: coords.conversation_id,
                  machine_id: coords.machine_id,
                  host: coords.host,
                },
                personalizationRef.current
              );
        const fallbackEntity: DirectoryEntity = {
          entity_id: targetEid,
          title:
            targetEid === TRANSFER_ENTITY_ID
              ? "文件传输助手"
              : targetEid === "owner:inbox"
                ? "主人通知收件箱"
                : safeFallbackTitle,
          kind:
            targetEid === TRANSFER_ENTITY_ID
              ? "transfer"
              : targetEid === "owner:inbox"
                ? "inbox"
                : isFriendEntityId(targetEid)
                  ? "friend"
                  : isRoomEntityId(targetEid)
                    ? "room"
                    : targetEid.startsWith("board:") || targetEid.startsWith("L_board")
                      ? "board"
                      : "conversation",
          peer_uid: isFriendEntityId(targetEid)
            ? parseDmPeerUid(targetEid, social.selfUid) || undefined
            : undefined,
          machine_id: isFriendEntityId(targetEid) || isRoomEntityId(targetEid) ? undefined : coords.machine_id,
          host: isFriendEntityId(targetEid) || isRoomEntityId(targetEid) ? undefined : coords.host,
          conversation_id: isFriendEntityId(targetEid) || isRoomEntityId(targetEid) ? undefined : coords.conversation_id,
          board_id: coords.board_id,
          workspace: fallbackRef?.workspace,
          unread_count: 0,
        };
        persistAdoptedEntity(fallbackEntity, {
          addToMyContacts: fallbackEntity.kind === "conversation",
          unhideFromMessages: true,
        });
      }
      setActiveTab(resolveDefaultTabForEntity(targetEid));
      setSelectedEntityId(targetEid);
      setMobileInChat(true);
    },
    [persistAdoptedEntity, updatePersonalization]
  );

  const maxChunkedUploadBytes = useMemo(() => {
    const raw =
      gatewayBootstrap?.chunked_max_total_bytes ??
      gatewayBootstrap?.chunked_transfer?.max_total_bytes;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      return Math.floor(raw);
    }
    return MAX_CHUNK_TOTAL_BYTES;
  }, [gatewayBootstrap]);

  const handleUploadFile = useCallback(
    async (
      file: File | Blob,
      explicitName?: string,
      options?: {
        scope?: "uploads" | "transfer";
        targetEntityId?: string;
        targetMachine?: string;
        signal?: AbortSignal;
        onProgress?: (progress: UploadProgressSnapshot) => void;
        clientUploadId?: string;
      }
    ) => {
      const effectiveTarget = options?.targetEntityId || selectedEntityRef.current || "";
      const isSocialTarget = isFriendEntityId(effectiveTarget) || isRoomEntityId(effectiveTarget);
      if (isSocialTarget && file.size > FRIEND_MAX_UPLOAD_BYTES) {
        const displayName =
          explicitName || (file instanceof File ? file.name : "附件");
        throw new Error(
          `好友端到端加密单文件上限 32 MiB，文件「${displayName}」（${formatBytes(file.size)}）超出限额，请改发至文件传输助手或压缩后再试`
        );
      }
      if (
        isSocialTarget &&
        (social.socialClient.shouldPreferNative() || !clientRef.current || !clientRef.current.hasCredentials())
      ) {
        return social.socialClient.stageSocialUploadFile(file, explicitName);
      }
      if (!clientRef.current) throw new Error("网关未初始化");
      const resolvedTargetMachine =
        options?.targetMachine || extractEntityMachineId(effectiveTarget) || undefined;
      const uploaded = await clientRef.current.uploadFile(file, explicitName, {
        ...options,
        targetMachine: resolvedTargetMachine,
        ...(isSocialTarget ? { allowChunked: false } : {}),
      });
      const mime = (uploaded.mime_type || file.type || "").toLowerCase();
      const fname = explicitName || uploaded.name || "";
      const isRasterImg =
        (mime.startsWith("image/") && !mime.includes("svg")) ||
        /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(fname);
      if (isRasterImg && uploaded.file_id && clientRef.current) {
        const client = clientRef.current;
        const thumbTargetMachine = uploaded.handled_by_machine || resolvedTargetMachine;
        const activeScope = getThumbCacheScope();
        void createPersistentThumbBlob(file)
          .then((thumbBlob) => {
            if (!thumbBlob) return false;
            if (activeScope) {
              void writeThumbToDiskCache(`/api/v1/files/${uploaded.file_id}?variant=thumb`, thumbBlob, activeScope).catch(() => {});
            }
            return client.uploadFileThumbnail(uploaded.file_id, thumbBlob, {
              targetMachine: thumbTargetMachine,
            });
          })
          .catch(() => {
            // best-effort persistent thumbnail upload never blocks message send
          });
      }
      return uploaded;
    },
    [social.socialClient]
  );
  handleUploadFileRef.current = handleUploadFile;

  // Lifted composer attachment upload & ObjectURL lifecycle (survives tab switches / ChatView unmount)
  const handleQueueUploadFiles = useCallback(
    async (
      targetEntityId: string,
      files: File[],
      _options?: { scope?: "uploads" | "transfer" }
    ): Promise<void> => {
      if (!targetEntityId || files.length === 0) return;
      const isFriend = isFriendEntityId(targetEntityId) || isRoomEntityId(targetEntityId);
      const targetEntityObj = effectiveEntities.find((e) => e.entity_id === targetEntityId) || null;
      const availability = evaluateTargetAvailability({
        entityId: targetEntityId,
        entity: targetEntityObj,
        connected: transportConnectedRef.current,
        socialConnected: social.socialConnected,
        isAndroidNativeSocial: detectPlatform() === "android",
        presence: machinePresenceRef.current,
        machineNames: machineDisplayNames,
      });
      const makeLocalDraftUpload = (
        file: File,
        opts?: { deferredLarge?: boolean }
      ): PendingUpload => {
        const isPreviewableImage =
          (file.type.toLowerCase().startsWith("image/") &&
            !file.type.toLowerCase().includes("svg")) ||
          /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(file.name || "");
        const previewUrl = isPreviewableImage ? URL.createObjectURL(file) : undefined;
        return {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: file.name || "attachment.bin",
          bytes: file.size,
          file_id: "",
          mime_type: file.type || "application/octet-stream",
          previewUrl,
          localFile: file,
          ...(opts?.deferredLarge ? { deferredLocalFile: file } : {}),
        };
      };

      if (isFriend) {
        const oversized = files.find((f) => f.size > FRIEND_MAX_UPLOAD_BYTES);
        if (oversized) {
          throw new Error(
            `好友端到端加密单文件上限 32 MiB，文件「${oversized.name || "附件"}」（${formatBytes(oversized.size)}）超出限额，请改发至文件传输助手或压缩后再试`
          );
        }
        // Friend E2EE attachments stay strictly in memory until send, then encrypt+upload via SocialPendingQueue
        const friendDraftItems = files.map((file) => makeLocalDraftUpload(file));
        setPendingUploadsByEntity((prev) => ({
          ...prev,
          [targetEntityId]: [...(prev[targetEntityId] || []), ...friendDraftItems],
        }));
        setSendErrorByEntity((prev) => ({ ...prev, [targetEntityId]: null }));
        return;
      }

      // Non-friend files (both small & large): attach immediately as local chips without blocking
      // composer buttons or waiting on upload; sending enqueues directly into background Outbox.
      const largeDeferredFiles = files.filter((f) => f.size > CHUNKED_UPLOAD_THRESHOLD_BYTES);
      const localItems = files.map((file) =>
        makeLocalDraftUpload(file, {
          deferredLarge: largeDeferredFiles.includes(file),
        })
      );
      setPendingUploadsByEntity((prev) => ({
        ...prev,
        [targetEntityId]: [...(prev[targetEntityId] || []), ...localItems],
      }));
      setSendErrorByEntity((prev) => ({ ...prev, [targetEntityId]: null }));

      if (!clientRef.current?.hasCredentials() || !availability.canSendOnline) {
        const targetMachineLabel = availability.targetMachine
          ? formatMachineDisplayName(availability.targetMachine, machineDisplayNames)
          : null;
        const deferReason =
          availability.kind === "network_offline"
            ? "network_offline"
            : availability.kind === "target_machine_offline"
              ? "target_machine_offline"
              : "all_machines_offline";
        showSocialToast(
          formatDeferredAttachmentToast({
            reason: deferReason,
            machineLabel: targetMachineLabel,
          })
        );
      }
    },
    [effectiveEntities, machineDisplayNames, showSocialToast, social.socialConnected]
  );

  const handleEnqueueOfflineVoice = useCallback(
    async (params: {
      targetEntityId: string;
      isTransfer: boolean;
      replyTargetSnapshot: CleanMessageView | null;
      replyMsgId: string | null;
      boardReplyPrefix?: string;
      blob: Blob;
      fileName: string;
      mimeType: string;
      durationMs: number;
    }) => {
      if (isFriendEntityId(params.targetEntityId) || isRoomEntityId(params.targetEntityId)) {
        throw new Error("好友私聊不走桥接离线待发箱");
      }
      if (!outboxRef.current) {
        throw new Error("本地待发箱尚未就绪");
      }
      const ent = effectiveEntities.find((e) => e.entity_id === params.targetEntityId) || null;
      const voiceAvailability = evaluateTargetAvailability({
        entityId: params.targetEntityId,
        entity: ent,
        connected: transportConnectedRef.current,
        socialConnected: social.socialConnected,
        isAndroidNativeSocial: detectPlatform() === "android",
        presence: machinePresenceRef.current,
        machineNames: machineDisplayNames,
      });
      const meta: Record<string, unknown> = {
        voice: {
          duration_ms: params.durationMs,
          mime_type: params.mimeType,
          name: params.fileName,
        },
      };
      if (params.isTransfer) {
        meta.logical_entity = TRANSFER_ENTITY_ID;
        meta.conversation_entity = TRANSFER_ENTITY_ID;
      }
      if (params.replyTargetSnapshot && !params.targetEntityId.startsWith("board:")) {
        const isOwnerReply = isOwnerMessage(
          params.replyTargetSnapshot,
          connectionRef.current.owner_peer_id,
          social.selfUid
        );
        const senderLabel = isOwnerReply
          ? personalizationRef.current.owner_display_name || "主人"
          : (ent ? getFriendlyDisplayTitle(ent, personalizationRef.current) : "") ||
            params.replyTargetSnapshot.sender_display?.title ||
            "对方";
        const preview = buildClientReplyPreview(params.replyTargetSnapshot, {
          isOwnerTarget: isOwnerReply,
          senderLabel,
        });
        if (preview) {
          meta.reply_preview = preview;
        }
      }
      // Drain any pending 2s burst text for this entity first so recorded voice never jumps ahead of earlier text
      const priorBurst = drainBurstQueueItems(params.targetEntityId);
      if (priorBurst.length > 0) {
        await enqueueNonFriendBurstItemsToOutbox(params.targetEntityId, priorBurst, {
          targetEntityObj: ent,
          availability: voiceAvailability,
        });
      }
      await outboxRef.current.enqueueMessage({
        targetEntityId: params.targetEntityId,
        targetKind: resolveOutboxTargetKind(params.targetEntityId),
        targetTitleSnapshot: ent ? getFriendlyDisplayTitle(ent, personalizationRef.current) : undefined,
        scope: params.isTransfer ? "transfer" : "uploads",
        body: params.boardReplyPrefix ? `${params.boardReplyPrefix}\n\n[语音消息]` : "",
        inReplyTo: params.replyMsgId,
        meta,
        attachments: [
          {
            role: "voice",
            name: params.fileName,
            mimeType: params.mimeType,
            sizeBytes: params.blob.size,
            blob: params.blob,
            voiceMeta: {
              duration_ms: params.durationMs,
              mime_type: params.mimeType,
              name: params.fileName,
            },
          },
        ],
      });
      if (!voiceAvailability.canSendOnline) {
        showSocialToast(
          voiceAvailability.kind === "network_offline"
            ? "语音已暂存待发，网络恢复后自动发送"
            : "语音已暂存待发，电脑上线后自动发送"
        );
      }
    },
    [
      drainBurstQueueItems,
      effectiveEntities,
      enqueueNonFriendBurstItemsToOutbox,
      machineDisplayNames,
      resolveOutboxTargetKind,
      showSocialToast,
      social.selfUid,
      social.socialConnected,
    ]
  );

  const shareUploadedCacheRef = useRef<
    Map<
      string,
      {
        file_id: string;
        name: string;
        bytes: number;
        mime_type: string;
        previewUrl?: string;
        uploadedByMachine?: string;
        localFile?: File;
      }
    >
  >(new Map());

  const clearShareUploadedCacheForBatch = useCallback((batchId: string) => {
    const prefix = `${batchId}:`;
      for (const [key, val] of shareUploadedCacheRef.current.entries()) {
        if (key.startsWith(prefix)) {
          if (val.previewUrl && val.previewUrl.startsWith("blob:")) {
            try {
              URL.revokeObjectURL(val.previewUrl);
            } catch {
              // ignore
            }
          }
          shareUploadedCacheRef.current.delete(key);
        }
      }
  }, []);

  const handleOpenInAppForward = useCallback((payload: IncomingSharePayload) => {
    setPendingIncomingShare(payload);
  }, []);

  const resolveShareItemPreviewUrl = useCallback(
    (file: IncomingShareFileItem): string | null => {
      if (!file.is_image) return null;
      if (
        file.url.startsWith("/shared-inbox/") ||
        file.url.startsWith("https://appassets.androidplatform.net/shared-inbox/") ||
        file.url.startsWith("/social-media/") ||
        file.url.startsWith("https://appassets.androidplatform.net/social-media/") ||
        file.url.startsWith("http://catlink-social-media.localhost/") ||
        file.url.startsWith("data:image/")
      ) {
        return file.url;
      }
      if (file.source_scope === "social" && file.file_id) {
        return social.socialClient.resolveSocialMediaUrl(file.file_id);
      }
      const client = clientRef.current;
      if (!client) return null;
      if (file.file_id) {
        return client.buildFileUrl(file.file_id, "thumb");
      }
      const rel = file.source_url || file.url;
      if (rel.startsWith("/api/v1/")) {
        return client.buildAuthenticatedPathUrl(rel);
      }
      return null;
    },
    [social.socialClient]
  );

  const handleShareForwardFileExternal = useCallback(
    async (
      file: IncomingShareFileItem
    ): Promise<{ ok: boolean; message?: string; error?: string }> => {
      const client = clientRef.current;
      let resolvedUrl = "";
      const rel = stripThumbVariantFromUrl(file.source_url || file.url);
      if (
        rel.startsWith("https://appassets.androidplatform.net/social-media/") ||
        rel.startsWith("http://catlink-social-media.localhost/") ||
        rel.startsWith("/social-media/")
      ) {
        resolvedUrl = rel;
      } else if (file.source_scope === "social" && file.file_id) {
        resolvedUrl = social.socialClient.resolveSocialMediaUrl(file.file_id);
      } else if (file.file_id && client) {
        const sourceMachine =
          extractSourceMachineFromUrl(file.source_url || "") ||
          extractSourceMachineFromUrl(file.url) ||
          undefined;
        resolvedUrl = client.buildFileUrl(file.file_id, "original", sourceMachine);
      } else {
        if (rel.startsWith("/api/v1/") && client) {
          resolvedUrl = client.buildAuthenticatedPathUrl(rel) || "";
        } else if (rel.startsWith("http://") || rel.startsWith("https://") || rel.startsWith("data:")) {
          resolvedUrl = rel;
        }
      }
      if (!resolvedUrl) {
        return { ok: false, error: "当前未获取到有效的文件下载地址，请先确认网关连接" };
      }
      const res = await shareAttachmentToApps({
        url: resolvedUrl,
        fileName: file.name,
        mimeHint: file.mime_type,
      });
      return {
        ok: res.ok,
        message: res.message,
        error: res.error,
      };
    },
    []
  );

  const fetchShareItemAsBrowserFile = useCallback(
    async (
      item: IncomingShareFileItem,
      signal?: AbortSignal,
      options?: {
        maxBytes?: number;
        limitErrorMessage?: string;
      }
    ): Promise<File> => {
      if (signal?.aborted) {
        const abortErr = new Error("操作已取消");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const maxBytes =
        typeof options?.maxBytes === "number" &&
        Number.isFinite(options.maxBytes) &&
        options.maxBytes > 0
          ? Math.floor(options.maxBytes)
          : undefined;
      const makeLimitError = () => {
        const err = new Error(
          options?.limitErrorMessage || `文件「${item.name}」体积超出上传上限`
        ) as Error & { status?: number; code?: string };
        err.status = 413;
        err.code = "FILE_TOO_LARGE";
        return err;
      };
      const readRespToBlob = async (resp: Response): Promise<Blob> => {
        if (maxBytes !== undefined) {
          const bounded = await readResponseBlobBounded(resp, maxBytes);
          if (bounded.exceeded || !bounded.blob) {
            throw makeLimitError();
          }
          return bounded.blob;
        }
        return resp.blob();
      };
      if (
        item.url.startsWith("/shared-inbox/") ||
        item.url.startsWith("https://appassets.androidplatform.net/shared-inbox/") ||
        item.url.startsWith("/social-media/") ||
        item.url.startsWith("https://appassets.androidplatform.net/social-media/") ||
        item.url.startsWith("http://catlink-social-media.localhost/") ||
        item.url.startsWith("data:image/")
      ) {
        try {
          return await fetchSingleSharedFileAsBrowserFile(item, signal, options);
        } catch (localErr) {
          if (isAbortError(localErr)) throw localErr;
          if (
            localErr &&
            typeof localErr === "object" &&
            (localErr as { code?: unknown }).code === "FILE_TOO_LARGE"
          ) {
            throw localErr;
          }
          // If Android local viewer cache was cleared, fall through to gateway source_url if present
          if (!item.source_url && !item.file_id) {
            throw localErr;
          }
        }
      }
      if (item.source_scope === "social" && item.file_id) {
        const socialUrl = social.socialClient.resolveSocialMediaUrl(item.file_id);
        const resp = await fetch(socialUrl, { cache: "no-store", signal });
        if (!resp.ok) {
          throw new Error(`拉取好友附件「${item.name}」失败 (HTTP ${resp.status})`);
        }
        const blob = await readRespToBlob(resp);
        return new File([blob], item.name, {
          type: item.mime_type || blob.type || "application/octet-stream",
        });
      }
      const client = clientRef.current;
      if (!client) {
        throw new Error("网关尚未连接，无法读取待转发文件");
      }
      let fetchUrl: string | null = null;
      if (item.source_url && isSafeRemoteForwardUrl(item.source_url) && item.source_url.startsWith("/api/v1/")) {
        fetchUrl = client.buildAuthenticatedPathUrl(item.source_url);
      }
      if (!fetchUrl && item.file_id && !/[\\/\s]|\.\./.test(item.file_id)) {
        fetchUrl = client.buildFileUrl(item.file_id, "original");
      }
      if (!fetchUrl && isSafeRemoteForwardUrl(item.url) && item.url.startsWith("/api/v1/")) {
        fetchUrl = client.buildAuthenticatedPathUrl(item.url);
      }
      if (!fetchUrl) {
        throw new Error(`无法解析待转发文件「${item.name}」的下载地址`);
      }
      const resp = await fetch(fetchUrl, { cache: "no-store", signal });
      if (!resp.ok) {
        if (resp.status === 404 || resp.status === 410) {
          throw new Error(`文件「${item.name}」已被网关缓存清理，无法转发`);
        }
        throw new Error(`拉取文件「${item.name}」失败 (HTTP ${resp.status})`);
      }
      const blob = await readRespToBlob(resp);
      const mime = item.mime_type || blob.type || "application/octet-stream";
      return new File([blob], item.name, { type: mime, lastModified: Date.now() });
    },
    [social.socialClient]
  );
  fetchShareItemAsBrowserFileRef.current = fetchShareItemAsBrowserFile;

  const isLocalShareItemUrl = (rawUrl?: string | null): boolean => {
    if (typeof rawUrl !== "string") return false;
    return (
      rawUrl.startsWith("/shared-inbox/") ||
      rawUrl.startsWith("https://appassets.androidplatform.net/shared-inbox/") ||
      rawUrl.startsWith("blob:") ||
      rawUrl.startsWith("data:")
    );
  };

  const buildRemoteForwardSourceFromShareItem = (
    item: IncomingShareFileItem
  ): OutboxRemoteForwardSource | undefined => {
    const rawUrl = (item.url || "").trim();
    const rawSourceUrl = (item.source_url || "").trim();
    const cleanFileId = (item.file_id || "").trim();
    const sourceScope =
      item.source_scope === "uploads" ||
      item.source_scope === "transfer" ||
      item.source_scope === "social"
        ? item.source_scope
        : undefined;
    const fallbackUrl =
      cleanFileId && !/[\\/\s]|\.\./.test(cleanFileId)
        ? sourceScope === "social"
          ? `/social-media/${encodeURIComponent(cleanFileId)}`
          : `/api/v1/files/${encodeURIComponent(cleanFileId)}`
        : "";
    return sanitizeRemoteForwardSource({
      url: rawUrl || fallbackUrl,
      ...(rawSourceUrl ? { sourceUrl: rawSourceUrl } : {}),
      ...(cleanFileId ? { fileId: cleanFileId } : {}),
      ...(sourceScope ? { sourceScope } : {}),
      ...(item.is_image ? { isImage: true } : {}),
    });
  };

  const handleCloseIncomingShare = useCallback(
    (batchId: string) => {
      consumeAndroidPendingShare(batchId);
      clearShareUploadedCacheForBatch(batchId);
      setPendingIncomingShare((prev) => (prev?.batch_id === batchId ? null : prev));
    },
    [clearShareUploadedCacheForBatch]
  );

  const navigateToShareTarget = useCallback(
    (targetEntityId: string) => {
      handleJumpToEntity(targetEntityId);
      if (targetEntityId.startsWith("board:")) {
        setActiveTab("boards");
      }
    },
    [handleJumpToEntity]
  );

  const uploadIncomingShareItem = useCallback(
    async (params: {
      item: IncomingShareFileItem;
      scope: "uploads" | "transfer";
      targetEntityId: string;
      targetIsFriend: boolean;
      targetMachine?: string;
      fileIndex: number;
      fileCount: number;
      progressPrefix?: string;
      createImagePreview?: boolean;
      signal?: AbortSignal;
      onProgress?: (label: string) => void;
      onUploadProgress?: (progress: UploadProgressSnapshot | null) => void;
    }): Promise<{
      file_id: string;
      name: string;
      bytes: number;
      mime_type: string;
      handledBy?: string;
      localFile?: File;
      previewUrl?: string;
    }> => {
      const {
        item,
        scope,
        targetEntityId,
        targetIsFriend,
        targetMachine,
        fileIndex,
        fileCount,
        progressPrefix = "",
        createImagePreview = false,
        signal,
        onProgress,
        onUploadProgress,
      } = params;
      if (signal?.aborted) {
        const abortErr = new Error("操作已取消");
        abortErr.name = "AbortError";
        throw abortErr;
      }

      if (targetIsFriend && item.size_bytes > FRIEND_MAX_UPLOAD_BYTES) {
        throw new Error(
          `好友端到端加密单文件上限 32 MiB，文件「${item.name}」（${formatBytes(item.size_bytes)}）超出限额，请改发至文件传输助手或压缩后再试`
        );
      }

      // Android zero-WebView-memory native streaming path for non-friend /shared-inbox/ files
      const sharedInboxIds =
        !targetIsFriend && detectPlatform() === "android"
          ? parseAndroidSharedInboxIds(item.url)
          : null;

      if (sharedInboxIds) {
        const client = clientRef.current;
        const authToken = client?.getAuthToken() || connectionRef.current.auth_token.trim();
        if (!authToken) {
          throw new Error("尚未配置访问令牌，请先完成网关配对");
        }
        const clientUploadId = `sh_${sharedInboxIds.batchId}_${sharedInboxIds.fileId}_${scope}`.slice(
          0,
          120
        );
        const androidConn = getAndroidConnectionState();
        const initialTransport = androidConn?.lan_connected
          ? "lan"
          : androidConn?.cloud_5g_connected
            ? "5g"
            : "chunked";

        const forwardProgress = (snap: UploadProgressSnapshot) => {
          const enriched: UploadProgressSnapshot = {
            ...snap,
            fileIndex,
            fileCount,
          };
          onUploadProgress?.(enriched);
          if (snap.phase === "completing") {
            onProgress?.(`${progressPrefix}正在合并校验 (${fileIndex}/${fileCount})...`);
          } else if (snap.totalBytes > 0) {
            const pct = Math.min(100, Math.round((snap.uploadedBytes / snap.totalBytes) * 100));
            onProgress?.(`${progressPrefix}正在上传 (${fileIndex}/${fileCount}) ${pct}%`);
          }
        };

        const progressBinding = {
          fileIndex,
          fileCount,
          onShareProgress: forwardProgress,
        };
        uploadProgressTargetRef.current.set(clientUploadId, progressBinding);
        onProgress?.(`${progressPrefix}正在流式上传 (${fileIndex}/${fileCount})...`);
        if (item.size_bytes > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
          onUploadProgress?.({
            clientUploadId,
            fileName: item.name,
            uploadedBytes: 0,
            totalBytes: item.size_bytes,
            confirmedParts: 0,
            totalParts: 1,
            speedBps: 0,
            transport: initialTransport,
            phase: "init",
            fileIndex,
            fileCount,
          });
        } else {
          onUploadProgress?.(null);
        }

        let shouldFallbackToLegacyBrowserFetch = false;
        try {
          const uploaded = await uploadAndroidSharedInboxFile(
            sharedInboxIds.batchId,
            sharedInboxIds.fileId,
            {
              authToken,
              scope,
              targetMachine,
              includeThumb: item.is_image,
              clientUploadId,
              signal,
            }
          );
          const handledBy = uploaded.handled_by_machine || targetMachine;
          const previewUrl =
            createImagePreview && item.is_image
              ? client
                ? client.buildFileUrl(uploaded.file_id, "thumb", handledBy)
                : item.url
              : undefined;
          return {
            file_id: uploaded.file_id,
            name: uploaded.name || item.name,
            bytes: uploaded.bytes || item.size_bytes,
            mime_type: uploaded.mime_type || item.mime_type || "application/octet-stream",
            handledBy,
            previewUrl,
          };
        } catch (nativeErr) {
          if (isAbortError(nativeErr) || signal?.aborted) {
            throw nativeErr;
          }
          const nativeStatus =
            nativeErr && typeof nativeErr === "object"
              ? (nativeErr as { status?: unknown }).status
              : undefined;
          if (nativeStatus === 404 || nativeStatus === 405 || nativeStatus === 501) {
            if (item.size_bytes > LEGACY_SINGLE_UPLOAD_MAX_BYTES) {
              throw new Error("当前安卓客户端版本较旧，升级安卓端后即可零内存分片直传超大分享文件");
            }
            shouldFallbackToLegacyBrowserFetch = true;
          } else {
            throw nativeErr;
          }
        } finally {
          if (uploadProgressTargetRef.current.get(clientUploadId) === progressBinding) {
            uploadProgressTargetRef.current.delete(clientUploadId);
          }
        }

        if (!shouldFallbackToLegacyBrowserFetch) {
          throw new Error("原生分享直传未能完成");
        }
      }

      // Standard browser / desktop / friend-E2EE path (supports chunked streaming upload on non-friend files)
      onProgress?.(`${progressPrefix}正在读取并上传 (${fileIndex}/${fileCount})...`);
      const browserFile = await fetchShareItemAsBrowserFile(
        item,
        signal,
        targetIsFriend
          ? {
              maxBytes: FRIEND_MAX_UPLOAD_BYTES,
              limitErrorMessage: `好友端到端加密单文件上限 32 MiB，文件「${item.name}」超出限额，请改发至文件传输助手或压缩后再试`,
            }
          : undefined
      );
      if (targetIsFriend && browserFile.size > FRIEND_MAX_UPLOAD_BYTES) {
        throw new Error(
          `好友端到端加密单文件上限 32 MiB，文件「${browserFile.name}」（${formatBytes(browserFile.size)}）超出限额，请改发至文件传输助手或压缩后再试`
        );
      }
      const clientUploadId = generateClientUploadId("sh");
      const uploaded = await handleUploadFile(browserFile, browserFile.name, {
        scope,
        targetEntityId,
        targetMachine,
        signal,
        clientUploadId,
        onProgress: (snap) => {
          const enriched: UploadProgressSnapshot = {
            ...snap,
            fileIndex,
            fileCount,
          };
          onUploadProgress?.(enriched);
          if (snap.phase === "completing") {
            onProgress?.(`${progressPrefix}正在合并校验 (${fileIndex}/${fileCount})...`);
          } else if (snap.totalBytes > 0 && snap.phase === "uploading") {
            const pct = Math.min(100, Math.round((snap.uploadedBytes / snap.totalBytes) * 100));
            onProgress?.(`${progressPrefix}正在上传 (${fileIndex}/${fileCount}) ${pct}%`);
          }
        },
      });
      const handledBy =
        ("handled_by_machine" in uploaded && typeof uploaded.handled_by_machine === "string"
          ? uploaded.handled_by_machine
          : undefined) || targetMachine;
      const isPreviewableImage =
        createImagePreview &&
        ((browserFile.type.toLowerCase().startsWith("image/") &&
          !browserFile.type.toLowerCase().includes("svg")) ||
          /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(uploaded.name || browserFile.name || ""));
      const previewUrl = isPreviewableImage ? URL.createObjectURL(browserFile) : undefined;
      return {
        file_id: uploaded.file_id,
        name: uploaded.name || browserFile.name,
        bytes: uploaded.bytes || browserFile.size,
        mime_type: uploaded.mime_type || browserFile.type || "application/octet-stream",
        handledBy,
        localFile: browserFile,
        previewUrl,
      };
    },
    [fetchShareItemAsBrowserFile, handleUploadFile]
  );

  const handleSendIncomingShareDirect = useCallback(
    async (params: {
      batchId: string;
      targetEntityId: string;
      text: string;
      files: IncomingShareFileItem[];
      individualPayloads?: IncomingSharePayload[];
      onUnitSettled?: (unitBatchId: string) => void;
      onProgress?: (label: string) => void;
      onUploadProgress?: (progress: UploadProgressSnapshot | null) => void;
      signal?: AbortSignal;
      onStageChange?: (stage: "upload" | "dispatch") => void;
    }) => {
      const {
        batchId,
        targetEntityId,
        text,
        files,
        individualPayloads,
        onUnitSettled,
        onProgress,
        onUploadProgress,
        signal,
        onStageChange,
      } = params;
      const targetIsFriend = isFriendEntityId(targetEntityId) || isRoomEntityId(targetEntityId);
      if (
        !targetIsFriend &&
        outboxRef.current &&
        enqueueOfflineShareRef.current &&
        shouldUseBackgroundOutboxForShare({
          targetIsFriend,
          targetEntityId,
          files,
          individualPayloads,
        })
      ) {
        const activeMode = pendingIncomingShareRef.current?.batch_id === batchId
          ? pendingIncomingShareRef.current.mode
          : undefined;
        const shareTargetEntity =
          effectiveEntities.find((e) => e.entity_id === targetEntityId) || null;
        const shareTargetAvailability = evaluateTargetAvailability({
          entityId: targetEntityId,
          entity: shareTargetEntity,
          connected: transportConnectedRef.current,
          socialConnected: social.socialConnected,
          isAndroidNativeSocial: detectPlatform() === "android",
          presence: machinePresenceRef.current,
          machineNames: machineDisplayNames,
        });
        await enqueueOfflineShareRef.current({
          batchId,
          targetEntityId,
          text,
          files,
          isForward: activeMode === "forward",
          backgroundUpload: shareTargetAvailability.canSendOnline,
          individualPayloads,
          onUnitSettled,
          onProgress,
          signal,
        });
        return;
      }
      if (targetIsFriend && socialPendingQueueRef.current) {
        const enqueueFriendShareUnit = async (unit: {
          bodyText: string;
          unitFiles: IncomingShareFileItem[];
          voiceMeta?: IncomingSharePayload["voice_meta"];
        }) => {
          const isVoiceForward = Boolean(unit.voiceMeta && unit.unitFiles.length === 1);
          const attachments: SocialPendingAttachmentInput[] = [];
          for (const item of unit.unitFiles) {
            if (signal?.aborted) {
              const abortErr = new Error("操作已取消");
              abortErr.name = "AbortError";
              throw abortErr;
            }
            if (item.size_bytes > FRIEND_MAX_UPLOAD_BYTES) {
              throw new Error(
                `好友端到端加密单文件上限 32 MiB，「${item.name}」（${formatBytes(item.size_bytes)}）超出限额，请改发至文件传输助手`
              );
            }
            const isLocalOnly = isLocalShareItemUrl(item.url);
            if (isLocalOnly) {
              // Local shared-inbox / blob: / data: files must be read into memory before
              // consumeAndroidPendingShare deletes the temporary shared-inbox directory.
              const browserFile = await fetchShareItemAsBrowserFile(item, signal, {
                maxBytes: FRIEND_MAX_UPLOAD_BYTES,
                limitErrorMessage: `好友端到端加密单文件上限 32 MiB，「${item.name}」超出限额，请改发至文件传输助手`,
              });
              attachments.push({
                id: `sf_${item.id}`,
                name: browserFile.name || item.name,
                mimeType: browserFile.type || item.mime_type || "application/octet-stream",
                sizeBytes: browserFile.size || item.size_bytes,
                role: isVoiceForward ? "voice" : "attachment",
                localFile: browserFile,
              });
            } else {
              const remoteSource = buildRemoteForwardSourceFromShareItem(item);
              if (!remoteSource) {
                throw new Error(`无法解析待转发文件「${item.name}」的来源地址`);
              }
              attachments.push({
                id: `sf_${item.id}`,
                name: item.name,
                mimeType: item.mime_type || "application/octet-stream",
                sizeBytes: item.size_bytes,
                role: isVoiceForward ? "voice" : "attachment",
                remoteSource,
              });
            }
          }
          socialPendingQueueRef.current!.enqueue({
            entityId: targetEntityId,
            body: unit.bodyText,
            inReplyTo: null,
            voice: isVoiceForward && unit.voiceMeta ? { ...unit.voiceMeta } : null,
            attachments,
            selfUid: social.selfUid,
            senderDisplayTitle: personalizationRef.current.owner_display_name || "我",
            platformName: detectPlatform(),
          });
        };

        if (Array.isArray(individualPayloads) && individualPayloads.length > 0) {
          for (const sub of individualPayloads) {
            await enqueueFriendShareUnit({
              bodyText: sub.text.trim(),
              unitFiles: sub.files,
              voiceMeta: sub.voice_meta,
            });
            onUnitSettled?.(sub.batch_id);
          }
        } else {
          const activePayload = pendingIncomingShareRef.current;
          await enqueueFriendShareUnit({
            bodyText: text,
            unitFiles: files,
            voiceMeta: activePayload?.batch_id === batchId ? activePayload.voice_meta : undefined,
          });
        }

        const stillActiveBatch = pendingIncomingShareRef.current?.batch_id === batchId;
        consumeAndroidPendingShare(batchId);
        clearShareUploadedCacheForBatch(batchId);
        setPendingIncomingShare((prev) => (prev?.batch_id === batchId ? null : prev));
        showSocialToast("已开始后台加密发送，可随时切走");
        if (stillActiveBatch) {
          navigateToShareTarget(targetEntityId);
        }
        return;
      }

      if (!targetIsFriend && !clientRef.current) throw new Error("网关尚未连接，请稍后重试");
      const scope: "uploads" | "transfer" =
        targetEntityId === TRANSFER_ENTITY_ID ? "transfer" : "uploads";

      const sendSingleForwardUnit = async (unit: {
        unitKey: string;
        bodyText: string;
        unitFiles: IncomingShareFileItem[];
        voiceMeta?: IncomingSharePayload["voice_meta"];
        progressPrefix?: string;
      }) => {
        const fileIds: string[] = [];
        const reusedIndices: number[] = [];
        const pendingUploadsForSend: PendingUpload[] = [];
        let batchTargetMachine: string | undefined = extractEntityMachineId(targetEntityId) || undefined;
        const prefix = unit.progressPrefix ? `${unit.progressPrefix} ` : "";

        onStageChange?.("upload");
        for (let idx = 0; idx < unit.unitFiles.length; idx += 1) {
          if (signal?.aborted) {
            const abortErr = new Error("操作已取消");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          const item = unit.unitFiles[idx];
          const cacheKey = `${batchId}:${unit.unitKey}:${targetEntityId}:${scope}:${item.id}`;
          const cached = shareUploadedCacheRef.current.get(cacheKey);
          if (cached) {
            if (!batchTargetMachine && cached.uploadedByMachine) {
              batchTargetMachine = cached.uploadedByMachine;
            }
            fileIds.push(cached.file_id);
            reusedIndices.push(idx);
            pendingUploadsForSend.push({
              id: `share_${item.id}`,
              name: cached.name,
              bytes: cached.bytes,
              file_id: cached.file_id,
              mime_type: cached.mime_type,
              localFile: cached.localFile,
              uploadedByMachine: cached.uploadedByMachine,
            });
            continue;
          }
          // Never reuse file_id across transfer domain OR external social friend domain
          const canReuseFileId = Boolean(
            !targetIsFriend &&
              item.file_id &&
              scope !== "transfer" &&
              item.source_scope !== "transfer" &&
              item.source_scope !== "social"
          );
          if (canReuseFileId && item.file_id) {
            fileIds.push(item.file_id);
            reusedIndices.push(idx);
            continue;
          }
          const uploadedItem = await uploadIncomingShareItem({
            item,
            scope,
            targetEntityId,
            targetIsFriend,
            targetMachine: batchTargetMachine,
            fileIndex: idx + 1,
            fileCount: unit.unitFiles.length,
            progressPrefix: prefix,
            createImagePreview: false,
            signal,
            onProgress,
            onUploadProgress,
          });
          if (!batchTargetMachine && uploadedItem.handledBy) {
            batchTargetMachine = uploadedItem.handledBy;
          }
          const entry = {
            file_id: uploadedItem.file_id,
            name: uploadedItem.name,
            bytes: uploadedItem.bytes,
            mime_type: uploadedItem.mime_type,
            uploadedByMachine: uploadedItem.handledBy,
            localFile: uploadedItem.localFile,
          };
          shareUploadedCacheRef.current.set(cacheKey, entry);
          fileIds.push(entry.file_id);
          pendingUploadsForSend.push({
            id: `share_${item.id}`,
            name: entry.name,
            bytes: entry.bytes,
            file_id: entry.file_id,
            mime_type: entry.mime_type,
            localFile: entry.localFile,
            uploadedByMachine: entry.uploadedByMachine,
          });
        }

        if (signal?.aborted) {
          const abortErr = new Error("操作已取消");
          abortErr.name = "AbortError";
          throw abortErr;
        }

        const buildForwardMeta = (ids: string[]): Record<string, unknown> | undefined => {
          if (unit.voiceMeta && ids.length === 1) {
            return {
              voice: {
                ...unit.voiceMeta,
                file_id: ids[0],
              },
            };
          }
          return undefined;
        };

        onUploadProgress?.(null);
        onStageChange?.("dispatch");
        onProgress?.(`${prefix}正在发送...`);
        try {
          await handleSendMessage(
            {
              target_entity_id: targetEntityId,
              body: unit.bodyText,
              in_reply_to: null,
              file_ids: fileIds,
              pending_uploads: pendingUploadsForSend.length > 0 ? pendingUploadsForSend : undefined,
              bundle_ref: null,
              meta: buildForwardMeta(fileIds),
            },
            { immediate: true, skipBurstFlush: true, suppressEntityError: true, signal }
          );
        } catch (err) {
          const errText = err instanceof Error ? err.message : String(err || "");
          const isMissingUploadedFile =
            reusedIndices.length > 0 &&
            ((err instanceof GatewayHttpError && err.code === "UPLOADED_FILE_NOT_FOUND") ||
              /UPLOADED_FILE_NOT_FOUND|Unknown(?: or evicted)? file_id/i.test(errText));
          if (!isMissingUploadedFile) {
            throw err;
          }
          onStageChange?.("upload");
          const rebuiltIds = [...fileIds];
          const rebuiltPendingUploadsByIdx = new Map<number, PendingUpload>();
          for (let i = 0; i < unit.unitFiles.length; i += 1) {
            const existingPu = pendingUploadsForSend.find((u) => u.id === `share_${unit.unitFiles[i].id}`);
            if (existingPu) rebuiltPendingUploadsByIdx.set(i, existingPu);
          }
          for (let r = 0; r < reusedIndices.length; r += 1) {
            const idx = reusedIndices[r];
            const item = unit.unitFiles[idx];
            const cacheKey = `${batchId}:${unit.unitKey}:${targetEntityId}:${scope}:${item.id}`;
            shareUploadedCacheRef.current.delete(cacheKey);
            const rebuiltUploaded = await uploadIncomingShareItem({
              item,
              scope,
              targetEntityId,
              targetIsFriend,
              targetMachine: batchTargetMachine,
              fileIndex: r + 1,
              fileCount: reusedIndices.length,
              progressPrefix: `${prefix}重传 `,
              createImagePreview: false,
              signal,
              onProgress,
              onUploadProgress,
            });
            if (!batchTargetMachine && rebuiltUploaded.handledBy) {
              batchTargetMachine = rebuiltUploaded.handledBy;
            }
            const rebuiltEntry = {
              file_id: rebuiltUploaded.file_id,
              name: rebuiltUploaded.name,
              bytes: rebuiltUploaded.bytes,
              mime_type: rebuiltUploaded.mime_type,
              uploadedByMachine: rebuiltUploaded.handledBy,
              localFile: rebuiltUploaded.localFile,
            };
            shareUploadedCacheRef.current.set(cacheKey, rebuiltEntry);
            rebuiltIds[idx] = rebuiltEntry.file_id;
            rebuiltPendingUploadsByIdx.set(idx, {
              id: `share_${item.id}`,
              name: rebuiltEntry.name,
              bytes: rebuiltEntry.bytes,
              file_id: rebuiltEntry.file_id,
              mime_type: rebuiltEntry.mime_type,
              localFile: rebuiltEntry.localFile,
              uploadedByMachine: rebuiltEntry.uploadedByMachine,
            });
          }
          const rebuiltPendingUploads = Array.from(rebuiltPendingUploadsByIdx.entries())
            .sort((a, b) => a[0] - b[0])
            .map(([, v]) => v);
          onUploadProgress?.(null);
          onStageChange?.("dispatch");
          onProgress?.(`${prefix}正在发送...`);
          await handleSendMessage(
            {
              target_entity_id: targetEntityId,
              body: unit.bodyText,
              in_reply_to: null,
              file_ids: rebuiltIds,
              pending_uploads: rebuiltPendingUploads.length > 0 ? rebuiltPendingUploads : undefined,
              bundle_ref: null,
              meta: buildForwardMeta(rebuiltIds),
            },
            { immediate: true, skipBurstFlush: true, suppressEntityError: true, signal }
          );
        }
      };

      if (Array.isArray(individualPayloads) && individualPayloads.length > 0) {
        for (let i = 0; i < individualPayloads.length; i += 1) {
          if (signal?.aborted) {
            const abortErr = new Error("操作已取消");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          const sub = individualPayloads[i];
          await sendSingleForwardUnit({
            unitKey: sub.batch_id || `sub_${i}`,
            bodyText: sub.text.trim(),
            unitFiles: sub.files,
            voiceMeta: sub.voice_meta,
            progressPrefix: `第 ${i + 1}/${individualPayloads.length} 条`,
          });
          onUnitSettled?.(sub.batch_id);
        }
      } else {
        const activePayload = pendingIncomingShareRef.current;
        await sendSingleForwardUnit({
          unitKey: "single",
          bodyText: text,
          unitFiles: files,
          voiceMeta: activePayload?.batch_id === batchId ? activePayload.voice_meta : undefined,
        });
      }

      const stillActiveBatch = pendingIncomingShareRef.current?.batch_id === batchId;
      consumeAndroidPendingShare(batchId);
      clearShareUploadedCacheForBatch(batchId);
      setPendingIncomingShare((prev) => (prev?.batch_id === batchId ? null : prev));
      if (stillActiveBatch) {
        navigateToShareTarget(targetEntityId);
      }
    },
    [
      clearShareUploadedCacheForBatch,
      handleSendMessage,
      navigateToShareTarget,
      uploadIncomingShareItem,
    ]
  );

  const handleEnqueueOfflineShare = useCallback(
    async (params: {
      batchId: string;
      targetEntityId: string;
      text: string;
      files: IncomingShareFileItem[];
      isForward: boolean;
      backgroundUpload?: boolean;
      individualPayloads?: IncomingSharePayload[];
      onUnitSettled?: (unitBatchId: string) => void;
      onProgress?: (label: string) => void;
      signal?: AbortSignal;
    }) => {
      const {
        batchId,
        targetEntityId,
        text,
        files,
        isForward,
        backgroundUpload = false,
        individualPayloads,
        onUnitSettled,
        onProgress,
        signal,
      } = params;
      if (signal?.aborted) {
        const abortErr = new Error("操作已取消");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (isFriendEntityId(targetEntityId) || isRoomEntityId(targetEntityId)) {
        throw new Error("好友私聊不走桥接待发箱，请待社交直连在线后重试");
      }
      if (!outboxRef.current) {
        throw new Error("本地待发箱尚未就绪");
      }
      const scope: "uploads" | "transfer" =
        targetEntityId === TRANSFER_ENTITY_ID ? "transfer" : "uploads";
      const ent = effectiveEntities.find((e) => e.entity_id === targetEntityId) || null;
      const targetTitleSnapshot = ent ? getFriendlyDisplayTitle(ent, personalizationRef.current) : undefined;

      const enqueueSingleUnit = async (unit: {
        bodyText: string;
        unitFiles: IncomingShareFileItem[];
        voiceMeta?: IncomingSharePayload["voice_meta"];
        allowNativeVaultAdopt: boolean;
      }) => {
        const isVoiceForward = Boolean(unit.voiceMeta && unit.unitFiles.length === 1);
        const attachments: EnqueueOutboxAttachmentInput[] = [];
        const adoptedVaultIdsForUnit: string[] = [];
        const rollbackAdoptedUnitVaults = () => {
          for (const vid of adoptedVaultIdsForUnit) {
            deleteAndroidOutboxVaultFile(vid);
          }
          adoptedVaultIdsForUnit.length = 0;
        };
        try {
          if (unit.unitFiles.length > 0) {
            let adoptedAll = false;
            if (unit.allowNativeVaultAdopt && supportsAndroidNativeOutboxVault()) {
              const adoptRes = adoptAndroidShareToOutboxVault(
                batchId,
                unit.unitFiles.map((f) => f.id)
              );
              if (!adoptRes.ok) {
                if (adoptRes.error !== "UNSUPPORTED") {
                  throw new Error(
                    adoptRes.error || "本地离线保险箱暂存失败，请清理待发箱空间后重试"
                  );
                }
              } else {
                for (const vf of adoptRes.files) {
                  if (vf.vault_id) {
                    adoptedVaultIdsForUnit.push(vf.vault_id);
                  }
                }
                if (adoptRes.files.length !== unit.unitFiles.length) {
                  throw new Error("部分分享文件未能写入离线保险箱，请重新分享后再试");
                }
                adoptedAll = true;
                const bySourceId = new Map<string, (typeof adoptRes.files)[number]>();
                for (const vf of adoptRes.files) {
                  if (vf.source_file_id) {
                    bySourceId.set(vf.source_file_id, vf);
                  }
                }
                for (let i = 0; i < unit.unitFiles.length; i += 1) {
                  const orig = unit.unitFiles[i];
                  const vf = bySourceId.get(orig.id) ?? adoptRes.files[i];
                  if (!vf) {
                    throw new Error(`附件「${orig.name}」未能写入离线保险箱，请重试`);
                  }
                  attachments.push({
                    role: isVoiceForward ? "voice" : "attachment",
                    name: vf.name || orig.name,
                    mimeType: vf.mime_type || orig.mime_type || "application/octet-stream",
                    sizeBytes: vf.size_bytes || orig.size_bytes,
                    vaultId: vf.vault_id,
                    ...(isVoiceForward && unit.voiceMeta
                      ? {
                          voiceMeta: {
                            duration_ms: unit.voiceMeta.duration_ms ?? 0,
                            mime_type:
                              unit.voiceMeta.mime_type ||
                              vf.mime_type ||
                              orig.mime_type ||
                              "audio/mp4",
                            name: vf.name || orig.name,
                          },
                        }
                      : {}),
                  });
                }
              }
            }
            if (!adoptedAll) {
              for (const item of unit.unitFiles) {
                if (signal?.aborted) {
                  const abortErr = new Error("操作已取消");
                  abortErr.name = "AbortError";
                  throw abortErr;
                }
                const canReuseFileId = Boolean(
                  !isFriendEntityId(targetEntityId) &&
                    !isRoomEntityId(targetEntityId) &&
                    item.file_id &&
                    scope !== "transfer" &&
                    item.source_scope !== "transfer" &&
                    item.source_scope !== "social"
                );
                const remoteSource = buildRemoteForwardSourceFromShareItem(item);
                if (canReuseFileId && item.file_id) {
                  attachments.push({
                    role: isVoiceForward ? "voice" : "attachment",
                    name: item.name,
                    mimeType: item.mime_type || "application/octet-stream",
                    sizeBytes: item.size_bytes,
                    uploadedFileId: item.file_id,
                    ...(remoteSource ? { remoteSource } : {}),
                    uploadedMeta: {
                      name: item.name,
                      mime_type: item.mime_type,
                      bytes: item.size_bytes,
                    },
                    ...(isVoiceForward && unit.voiceMeta
                      ? {
                          voiceMeta: {
                            duration_ms: unit.voiceMeta.duration_ms ?? 0,
                            mime_type:
                              unit.voiceMeta.mime_type || item.mime_type || "audio/mp4",
                            name: item.name,
                          },
                        }
                      : {}),
                  });
                  continue;
                }
                if (!isLocalShareItemUrl(item.url) && remoteSource) {
                  // Cross-domain / bundle_ref / social->non-friend remote forward: never download inside
                  // the modal; enqueue immediately as remote_forward and let OutboxEngine fetch+upload in background.
                  attachments.push({
                    role: isVoiceForward ? "voice" : "attachment",
                    name: item.name,
                    mimeType: item.mime_type || "application/octet-stream",
                    sizeBytes: item.size_bytes,
                    remoteSource,
                    ...(isVoiceForward && unit.voiceMeta
                      ? {
                          voiceMeta: {
                            duration_ms: unit.voiceMeta.duration_ms ?? 0,
                            mime_type:
                              unit.voiceMeta.mime_type || item.mime_type || "audio/mp4",
                            name: item.name,
                          },
                        }
                      : {}),
                  });
                  continue;
                }
                const browserFile = await fetchShareItemAsBrowserFile(item, signal);
                attachments.push({
                  role: isVoiceForward ? "voice" : "attachment",
                  name: browserFile.name || item.name,
                  mimeType: browserFile.type || item.mime_type || "application/octet-stream",
                  sizeBytes: browserFile.size || item.size_bytes,
                  blob: browserFile,
                  ...(isVoiceForward && unit.voiceMeta
                    ? {
                        voiceMeta: {
                          duration_ms: unit.voiceMeta.duration_ms ?? 0,
                          mime_type:
                            unit.voiceMeta.mime_type ||
                            browserFile.type ||
                            item.mime_type ||
                            "audio/mp4",
                          name: browserFile.name || item.name,
                        },
                      }
                    : {}),
                });
              }
            }
          }
          const meta: Record<string, unknown> = {};
          if (targetEntityId === TRANSFER_ENTITY_ID) {
            meta.logical_entity = TRANSFER_ENTITY_ID;
            meta.conversation_entity = TRANSFER_ENTITY_ID;
          }
          if (isVoiceForward && unit.voiceMeta) {
            meta.voice = { ...unit.voiceMeta };
          }
          if (signal?.aborted) {
            const abortErr = new Error("操作已取消");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          await outboxRef.current!.enqueueMessage({
            targetEntityId,
            targetKind: resolveOutboxTargetKind(targetEntityId),
            targetTitleSnapshot,
            scope,
            body: unit.bodyText,
            meta: Object.keys(meta).length > 0 ? meta : undefined,
            attachments,
          });
        } catch (unitErr) {
          rollbackAdoptedUnitVaults();
          throw unitErr;
        }
      };

      if (Array.isArray(individualPayloads) && individualPayloads.length > 0) {
        for (let i = 0; i < individualPayloads.length; i += 1) {
          if (signal?.aborted) {
            const abortErr = new Error("操作已取消");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          const sub = individualPayloads[i];
          onProgress?.(`正在逐条暂存 (${i + 1}/${individualPayloads.length})...`);
          await enqueueSingleUnit({
            bodyText: sub.text.trim(),
            unitFiles: sub.files,
            voiceMeta: sub.voice_meta,
            allowNativeVaultAdopt: false,
          });
          onUnitSettled?.(sub.batch_id);
        }
      } else {
        const activePayload = pendingIncomingShareRef.current;
        await enqueueSingleUnit({
          bodyText: text,
          unitFiles: files,
          voiceMeta: activePayload?.batch_id === batchId ? activePayload.voice_meta : undefined,
          allowNativeVaultAdopt: !isForward,
        });
      }

      const stillActiveBatch = pendingIncomingShareRef.current?.batch_id === batchId;
      consumeAndroidPendingShare(batchId);
      clearShareUploadedCacheForBatch(batchId);
      setPendingIncomingShare((prev) => (prev?.batch_id === batchId ? null : prev));
      const hasAnyFiles =
        files.length > 0 ||
        Boolean(
          Array.isArray(individualPayloads) &&
            individualPayloads.some((p) => Array.isArray(p.files) && p.files.length > 0)
        );
      showSocialToast(
        backgroundUpload
          ? isForward
            ? "已开始后台转发，可放心切走看其他消息"
            : hasAnyFiles
              ? "已开始后台上传，可放心切走看消息或放后台"
              : "已加入后台发送队列"
          : Array.isArray(individualPayloads) && individualPayloads.length > 1
            ? `已将 ${individualPayloads.length} 条消息暂存待发，电脑上线后自动按序发送`
            : "已暂存待发，电脑上线后自动发送"
      );
      if (stillActiveBatch) {
        navigateToShareTarget(targetEntityId);
      }
    },
    [
      clearShareUploadedCacheForBatch,
      effectiveEntities,
      fetchShareItemAsBrowserFile,
      navigateToShareTarget,
      resolveOutboxTargetKind,
      showSocialToast,
    ]
  );
  enqueueOfflineShareRef.current = handleEnqueueOfflineShare;

  const handleFillIncomingShareToComposer = useCallback(
    async (params: {
      batchId: string;
      targetEntityId: string;
      text: string;
      files: IncomingShareFileItem[];
      onProgress?: (label: string) => void;
      onUploadProgress?: (progress: UploadProgressSnapshot | null) => void;
      signal?: AbortSignal;
    }) => {
      const { batchId, targetEntityId, text, files, onProgress, onUploadProgress: _onUploadProgress, signal } = params;
      const targetIsFriend = isFriendEntityId(targetEntityId) || isRoomEntityId(targetEntityId);
      const scope: "uploads" | "transfer" =
        targetEntityId === TRANSFER_ENTITY_ID ? "transfer" : "uploads";
      const targetEntityObj = effectiveEntities.find((e) => e.entity_id === targetEntityId) || null;
      const availability = evaluateTargetAvailability({
        entityId: targetEntityId,
        entity: targetEntityObj,
        connected: transportConnectedRef.current,
        socialConnected: social.socialConnected,
        isAndroidNativeSocial: detectPlatform() === "android",
        presence: machinePresenceRef.current,
        machineNames: machineDisplayNames,
      });
      const preferOfflineDraft =
        !targetIsFriend && (!clientRef.current?.hasCredentials() || !availability.canSendOnline);
      const uploadedItems: Array<{
        file_id: string;
        name: string;
        bytes: number;
        mime_type: string;
        previewUrl?: string;
        localFile?: File;
        localVaultId?: string;
        remoteForwardSource?: OutboxRemoteForwardSource;
        uploadedByMachine?: string;
      }> = [];

      if (files.length > 0) {
        if (signal?.aborted) {
          const abortErr = new Error("操作已取消");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        const client = clientRef.current;

        let adoptedBySharedKey = new Map<
          string,
          {
            source_file_id?: string;
            vault_id: string;
            name: string;
            mime_type: string;
            size_bytes: number;
            sha256: string;
          }
        >();
        let adoptedVaultIds: string[] = [];
        const createdBlobPreviewUrls: string[] = [];

        // On Android, adopt /shared-inbox/ files into NativeOutboxFileVault immediately for non-friend
        // targets (online AND offline) so "填入输入框" is 0ms non-blocking with zero network wait.
        if (!targetIsFriend && detectPlatform() === "android" && supportsAndroidNativeOutboxVault()) {
          const hasSharedInbox = files.some((f) => Boolean(parseAndroidSharedInboxIds(f.url)));
          if (hasSharedInbox) {
            onProgress?.("正在暂存本地附件...");
            const adopted = batchAdoptAndroidSharedInboxItems(files, {
              adoptBatch: adoptAndroidShareToOutboxVault,
              deleteVaultFile: deleteAndroidOutboxVaultFile,
            });
            adoptedBySharedKey = adopted.adoptedBySharedKey;
            adoptedVaultIds = adopted.adoptedVaultIds;
          }
        }

        try {
          for (let idx = 0; idx < files.length; idx += 1) {
            if (signal?.aborted) {
              const abortErr = new Error("操作已取消");
              abortErr.name = "AbortError";
              throw abortErr;
            }
            const item = files[idx];
            const remoteSource = buildRemoteForwardSourceFromShareItem(item);

            if (!targetIsFriend) {
              const sharedIds =
                detectPlatform() === "android" && supportsAndroidNativeOutboxVault()
                  ? parseAndroidSharedInboxIds(item.url)
                  : null;
              if (sharedIds) {
                const vf = adoptedBySharedKey.get(`${sharedIds.batchId}:${sharedIds.fileId}`);
                if (vf) {
                  uploadedItems.push({
                    file_id: "",
                    name: vf.name || item.name,
                    bytes: vf.size_bytes || item.size_bytes,
                    mime_type: vf.mime_type || item.mime_type,
                    previewUrl: item.is_image
                      ? buildAndroidOutboxVaultPreviewUrl(vf.vault_id)
                      : undefined,
                    localVaultId: vf.vault_id,
                  });
                  continue;
                }
              }

              const canReuseFileId = Boolean(
                item.source_scope !== "social" &&
                  item.file_id &&
                  scope !== "transfer" &&
                  item.source_scope !== "transfer" &&
                  !preferOfflineDraft
              );
              if (canReuseFileId && item.file_id) {
                const previewUrl =
                  item.is_image && client ? client.buildFileUrl(item.file_id, "thumb") : undefined;
                uploadedItems.push({
                  file_id: item.file_id,
                  name: item.name,
                  bytes: item.size_bytes,
                  mime_type: item.mime_type,
                  previewUrl,
                  ...(remoteSource ? { remoteForwardSource: remoteSource } : {}),
                });
                continue;
              }

              if (!isLocalShareItemUrl(item.url) && remoteSource) {
                const previewUrl =
                  item.is_image && item.file_id && item.source_scope !== "social" && client
                    ? client.buildFileUrl(item.file_id, "thumb")
                    : undefined;
                uploadedItems.push({
                  file_id: "",
                  name: item.name,
                  bytes: item.size_bytes,
                  mime_type: item.mime_type,
                  previewUrl,
                  remoteForwardSource: remoteSource,
                });
                continue;
              }
            } else {
              if (item.size_bytes > FRIEND_MAX_UPLOAD_BYTES) {
                throw new Error(
                  `好友端到端加密单文件上限 32 MiB，「${item.name}」（${formatBytes(item.size_bytes)}）超出限额，请改发至文件传输助手`
                );
              }
              if (!isLocalShareItemUrl(item.url) && remoteSource) {
                uploadedItems.push({
                  file_id: "",
                  name: item.name,
                  bytes: item.size_bytes,
                  mime_type: item.mime_type,
                  remoteForwardSource: remoteSource,
                });
                continue;
              }
            }

            // Local blob: / data: / fallback shared-inbox file -> fast local read into memory chip (0 network wait)
            const browserFile = await fetchShareItemAsBrowserFile(
              item,
              signal,
              targetIsFriend
                ? {
                    maxBytes: FRIEND_MAX_UPLOAD_BYTES,
                    limitErrorMessage: `好友端到端加密单文件上限 32 MiB，「${item.name}」超出限额，请改发至文件传输助手`,
                  }
                : undefined
            );
            const isPreviewableImage =
              (browserFile.type.toLowerCase().startsWith("image/") &&
                !browserFile.type.toLowerCase().includes("svg")) ||
              /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(browserFile.name || item.name || "");
            const previewUrl = isPreviewableImage ? URL.createObjectURL(browserFile) : undefined;
            if (previewUrl) createdBlobPreviewUrls.push(previewUrl);
            uploadedItems.push({
              file_id: "",
              name: browserFile.name || item.name,
              bytes: browserFile.size || item.size_bytes,
              mime_type: browserFile.type || item.mime_type,
              previewUrl,
              localFile: browserFile,
            });
          }
        } catch (fillErr) {
          for (const vid of adoptedVaultIds) {
            deleteAndroidOutboxVaultFile(vid);
          }
          for (const url of createdBlobPreviewUrls) {
            try {
              URL.revokeObjectURL(url);
            } catch {
              // ignore revoke errors
            }
          }
          throw fillErr;
        }
      }

      // Commit pending uploads + draft atomically without blocking on network upload
      if (uploadedItems.length > 0) {
        setPendingUploadsByEntity((prev) => {
          const existing = prev[targetEntityId] || [];
          const existingIds = new Set(existing.map((u) => u.file_id).filter(Boolean));
          const toAppend: PendingUpload[] = [];
          for (const entry of uploadedItems) {
            if (entry.file_id && existingIds.has(entry.file_id)) {
              if (entry.previewUrl && entry.previewUrl.startsWith("blob:")) {
                try {
                  URL.revokeObjectURL(entry.previewUrl);
                } catch {
                  // ignore
                }
              }
              continue;
            }
            if (entry.file_id) existingIds.add(entry.file_id);
            toAppend.push({
              id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              name: entry.name,
              bytes: entry.bytes,
              file_id: entry.file_id,
              mime_type: entry.mime_type,
              previewUrl: entry.previewUrl,
              localFile: entry.localFile,
              ...(entry.localFile && !targetIsFriend && entry.localFile.size > CHUNKED_UPLOAD_THRESHOLD_BYTES
                ? { deferredLocalFile: entry.localFile }
                : {}),
              ...(entry.localVaultId ? { localVaultId: entry.localVaultId } : {}),
              ...(entry.remoteForwardSource ? { remoteForwardSource: entry.remoteForwardSource } : {}),
              uploadedByMachine: entry.uploadedByMachine,
            });
          }
          if (toAppend.length === 0) return prev;
          return {
            ...prev,
            [targetEntityId]: [...existing, ...toAppend],
          };
        });
        const prefix = `${batchId}:`;
        for (const [key] of shareUploadedCacheRef.current.entries()) {
          if (key.startsWith(prefix)) {
            shareUploadedCacheRef.current.delete(key);
          }
        }
      }

      if (text) {
        handleUpdateDraft(targetEntityId, (prev) => {
          const cleanPrev = prev.trim();
          if (!cleanPrev) return text;
          return `${cleanPrev}\n${text}`;
        });
      }

      const stillActiveBatch = pendingIncomingShareRef.current?.batch_id === batchId;
      consumeAndroidPendingShare(batchId);
      setPendingIncomingShare((prev) => (prev?.batch_id === batchId ? null : prev));
      if (stillActiveBatch) {
        navigateToShareTarget(targetEntityId);
      }
    },
    [
      effectiveEntities,
      fetchShareItemAsBrowserFile,
      handleUpdateDraft,
      machineDisplayNames,
      navigateToShareTarget,
      social.socialConnected,
      uploadIncomingShareItem,
    ]
  );

  const handleRemovePendingUpload = useCallback((targetEntityId: string, uploadId: string) => {
    const target = (pendingUploadsByEntityRef.current[targetEntityId] || []).find(
      (u) => u.id === uploadId
    );
    if (target?.previewUrl && target.previewUrl.startsWith("blob:")) {
      URL.revokeObjectURL(target.previewUrl);
    }
    if (target?.localVaultId) {
      deleteAndroidOutboxVaultFile(target.localVaultId);
    }
    setPendingUploadsByEntity((prev) => {
      const list = prev[targetEntityId] || [];
      const remaining = list.filter((u) => u.id !== uploadId);
      if (remaining.length === 0) {
        if (!(targetEntityId in prev)) return prev;
        const copy = { ...prev };
        delete copy[targetEntityId];
        return copy;
      }
      return { ...prev, [targetEntityId]: remaining };
    });
  }, []);

  const handleConsumePendingUploads = useCallback((targetEntityId: string, uploadIds: string[]) => {
    if (!targetEntityId || uploadIds.length === 0) return;
    const idSet = new Set(uploadIds);
    const currentList = pendingUploadsByEntityRef.current[targetEntityId] || [];
    for (const item of currentList) {
      if (idSet.has(item.id) && item.previewUrl && item.previewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(item.previewUrl);
      }
    }
    setPendingUploadsByEntity((prev) => {
      const list = prev[targetEntityId] || [];
      const remaining = list.filter((u) => !idSet.has(u.id));
      if (remaining.length === list.length) return prev;
      if (remaining.length === 0) {
        const copy = { ...prev };
        delete copy[targetEntityId];
        return copy;
      }
      return { ...prev, [targetEntityId]: remaining };
    });
  }, []);

  const handleUpdateMentions = useCallback(
    (targetEntityId: string, updater: (prev: SelectedMention[]) => SelectedMention[]) => {
      if (!targetEntityId) return;
      setMentionsByEntity((prev) => {
        const cur = prev[targetEntityId] || [];
        const nextList = updater(cur);
        if (nextList === cur) return prev;
        if (nextList.length === 0) {
          if (!(targetEntityId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetEntityId];
          return copy;
        }
        return { ...prev, [targetEntityId]: nextList };
      });
    },
    []
  );

  const handleUpdateContextRefs = useCallback(
    (targetEntityId: string, updater: (prev: ContextReference[]) => ContextReference[]) => {
      if (!targetEntityId) return;
      setContextRefsByEntity((prev) => {
        const cur = prev[targetEntityId] || [];
        const nextList = updater(cur);
        if (nextList === cur) return prev;
        if (nextList.length === 0) {
          if (!(targetEntityId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetEntityId];
          return copy;
        }
        return { ...prev, [targetEntityId]: nextList };
      });
    },
    []
  );

  const handleClearSendError = useCallback((targetEid?: string) => {
    const eid = targetEid || selectedEntityRef.current;
    if (eid) {
      setSendErrorByEntity((prev) => ({ ...prev, [eid]: null }));
    }
  }, []);

  const safeGlobalWallpaper = sanitizeRasterImageDataUrl(personalization.custom_wallpaper_data_url);
  const safePageWallpapers = personalization.page_wallpapers || {};
  const activeRouteBackdropWallpaper = useMemo(() => {
    if (activeTab === "contacts") {
      const wp = sanitizeRasterImageDataUrl(safePageWallpapers.contacts);
      if (wp) return wp;
    } else if (activeTab === "settings" || activeTab === "appearance" || activeTab === "devices") {
      const wp = sanitizeRasterImageDataUrl(safePageWallpapers.settings);
      if (wp) return wp;
    } else if (activeTab === "messages" || activeTab === "boards") {
      // Only use messages-list wallpaper as full-window backdrop on narrow mobile list view;
      // on wide desktop 2-pane mode, ConversationList renders its own list wallpaper so clicking a chat never flashes the backdrop.
      const isNarrowViewport = typeof window !== "undefined" && window.innerWidth < 768;
      if (isNarrowViewport && !mobileInChat) {
        const wp = sanitizeRasterImageDataUrl(
          safePageWallpapers.messages || personalization.list_wallpaper_data_url
        );
        if (wp) return wp;
      }
    }
    return personalization.wallpaper_preset === "custom" ? safeGlobalWallpaper : null;
  }, [
    activeTab,
    mobileInChat,
    personalization.list_wallpaper_data_url,
    personalization.wallpaper_preset,
    safeGlobalWallpaper,
    safePageWallpapers.contacts,
    safePageWallpapers.messages,
    safePageWallpapers.settings,
  ]);

  const wallpaperClass = activeRouteBackdropWallpaper
    ? ""
    : `catlink-wp-${personalization.wallpaper_preset === "custom" ? "sky-mist" : personalization.wallpaper_preset}`;

  const isChatMode = activeTab === "messages" || activeTab === "boards";

  const selectedDisplayTitle = selectedEntity
    ? getFriendlyDisplayTitle(selectedEntity, personalization)
    : "";

  const isSelectedSending = selectedEntityId
    ? (sendingCountByEntity[selectedEntityId] || 0) > 0
    : false;

  const resolvedChatWallpaper = useMemo(() => {
    if (selectedEntityId) {
      const perSession = sanitizeRasterImageDataUrl(personalization.entity_wallpapers[selectedEntityId]);
      if (perSession) return perSession;
    }
    const pageChat = sanitizeRasterImageDataUrl(safePageWallpapers.chat);
    if (pageChat) return pageChat;
    return null;
  }, [personalization.entity_wallpapers, safePageWallpapers.chat, selectedEntityId]);

  // Lock root window scroll at (0,0) so mobile upward swipes on fixed chrome never reveal dark WebView backdrop
  useEffect(() => {
    const resetRootScroll = () => {
      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
      if (document.documentElement.scrollTop !== 0) {
        document.documentElement.scrollTop = 0;
      }
      if (document.body.scrollTop !== 0) {
        document.body.scrollTop = 0;
      }
    };
    window.addEventListener("scroll", resetRootScroll, { passive: true });
    return () => window.removeEventListener("scroll", resetRootScroll);
  }, []);

  return (
    <div className={`relative w-full h-full flex flex-col overflow-hidden overscroll-none ${wallpaperClass}`}>
      {/* Full-Bleed Edge-to-Edge Custom / Per-Page Wallpaper Layer */}
      {activeRouteBackdropWallpaper && (
        <div
          className="absolute inset-0 bg-cover bg-center pointer-events-none"
          style={{ backgroundImage: `url("${activeRouteBackdropWallpaper}")` }}
        />
      )}

      {/* Adjustable gentle anti-glare readability veil */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{ background: `rgba(var(--dim-color), var(--wallpaper-dim))` }}
      />

      {/* Foreground App Shell */}
      <div className="relative z-10 w-full h-full flex flex-col overflow-hidden">
        <TitleBar
          connected={connected}
          status={gatewayStatus}
          machinePresence={machinePresence}
          resolvedTheme={resolvedTheme}
          isDnd={personalization.global_notify_mode === "dnd"}
          onToggleDnd={() =>
            updatePersonalization({
              global_notify_mode: personalization.global_notify_mode === "dnd" ? "normal" : "dnd",
            })
          }
          onToggleCloudDrawer={() => {
            if (!isChatMode) {
              setActiveTab("messages");
            }
            if (personalization.show_right_drawer && rightDrawerMode === "cloud") {
              updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true });
            } else {
              setRightDrawerMode("cloud");
              updatePersonalization({ show_right_drawer: true }, { skipCloudSync: true });
            }
          }}
          onOpenAppearancePage={() => {
            handleSelectMainTab("appearance");
          }}
        />

        {androidAdbState.status === "active" && androidAdbState.active_session && (
          <div
            className="shrink-0 px-3 pb-1 z-30"
            style={{
              paddingTop:
                detectPlatform() === "android"
                  ? "calc(6px + var(--safe-top, 0px))"
                  : "6px",
            }}
          >
            <AdbActiveBanner
              session={androidAdbState.active_session}
              revoking={adbActionBusy}
              upgrading={adbUpgradingBusy}
              onUpgradeToPair={(sid) => {
                setAdbUpgradingBusy(true);
                const res = upgradeAndroidWirelessAdbToPair(sid);
                if (!res.ok) {
                  setAdbUpgradingBusy(false);
                  const errMsg = res.error || "切换无线配对失败";
                  setAndroidAdbState((prev) => ({
                    ...prev,
                    last_error: errMsg,
                  }));
                  setAdbToastError(errMsg);
                }
              }}
              onRevoke={(sid) => {
                setAdbActionBusy(true);
                const res = revokeAndroidWirelessAdb(sid);
                if (!res.ok) {
                  setAdbActionBusy(false);
                  const errMsg = res.error || "断开无线调试失败";
                  setAndroidAdbState((prev) => ({
                    ...prev,
                    last_error: errMsg,
                  }));
                  setAdbToastError(errMsg);
                }
              }}
            />
          </div>
        )}

        {adbToastError && androidAdbState.status !== "pending_approval" && androidAdbState.status !== "connecting" && (
          <div
            className="shrink-0 px-3 pb-1 z-30"
            style={{
              paddingTop:
                detectPlatform() === "android" && androidAdbState.status !== "active"
                  ? "calc(6px + var(--safe-top, 0px))"
                  : "4px",
            }}
          >
            <div
              role="alert"
              className="glass-panel rounded-2xl px-3 py-2 flex items-center justify-between gap-2 text-[12px] shadow-sm"
              style={{
                background: "rgba(229, 72, 77, 0.14)",
                border: "1px solid rgba(229, 72, 77, 0.42)",
                color: "var(--danger)",
              }}
            >
              <span className="min-w-0 flex-1 break-words">{adbToastError}</span>
              <button
                type="button"
                onClick={() => setAdbToastError(null)}
                className="shrink-0 px-2 py-0.5 rounded-full text-[11px] font-medium cursor-pointer"
                style={{ background: "rgba(229, 72, 77, 0.18)" }}
              >
                关闭
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 flex min-h-0 overflow-hidden">
          <NavRail
            activeTab={activeTab}
            unreadMessages={unreadMessages}
            unreadBoards={unreadBoards}
            hasUpdateAvailable={updateCheckResult?.status === "available"}
            pureSocialMode={pureSocialMode}
            hideMobileBar={
              (isChatMode && mobileInChat) ||
              imeVisible ||
              (activeTab === "devices" && Boolean(activeTerminalDevice))
            }
            onSelect={(tab) => {
              handleSelectMainTab(tab);
            }}
          />

          {isChatMode && (
            <>
              <div className={`${mobileInChat ? "hidden md:flex" : "flex"} w-full md:w-auto h-full min-h-0 overflow-hidden`}>
                <ConversationList
                  entities={effectiveEntities}
                  selectedEntityId={selectedEntityId}
                  mutedSet={mutedSet}
                  personalization={personalization}
                  chattedEntityIds={chattedEntityIds}
                  presenceByEntity={presenceByEntity}
                  messagesByEntity={messagesByEntity}
                  ownerPeerId={connection.owner_peer_id}
                  draftByEntity={draftByEntity}
                  pendingUploadsByEntity={pendingUploadsByEntity}
                  replyTargetByEntity={replyTargetByEntity}
                  mentionsByEntity={mentionsByEntity}
                  contextRefsByEntity={contextRefsByEntity}
                  defaultFilter={activeTab === "boards" ? "board" : "all"}
                  connected={connected}
                  machinePresence={machinePresence}
                  outboxCountsByEntity={outbox.countsByEntity}
                  uploadProgressByEntity={uploadProgressByEntity}
                  inAssistantView={inAssistantView}
                  onChangeAssistantView={setInAssistantView}
                  inArchivedView={inArchivedView}
                  onChangeArchivedView={setInArchivedView}
                  isListVisible={!isNarrowViewport || !mobileInChat}
                  scopedSearchEntityId={scopedSearchEntityId}
                  onCloseScopedSearch={handleCloseScopedSearch}
                  onSearchMessagesRemote={handleSearchMessagesRemote}
                  onSearchBoardsRemote={handleSearchBoardsPostsRemote}
                  onJumpToMessage={(eid, msgId, cursorSeq) => {
                    chatReturnOriginRef.current = {
                      tab: activeTab,
                      inAssistantView,
                      inArchivedView,
                    };
                    handleJumpToMessage(eid, msgId, cursorSeq);
                  }}
                  onCreateBoard={() => {
                    setBoardModalError(null);
                    setBoardModalState({ open: true, mode: "create" });
                  }}
                  onSelectEntity={(eid) => {
                    chatReturnOriginRef.current = {
                      tab: activeTab,
                      inAssistantView,
                      inArchivedView,
                    };
                    setSelectedEntityId(eid);
                    setMobileInChat(true);
                  }}
                  onOpenContacts={() => {
                    handleSelectMainTab("contacts");
                  }}
                  onOpenSettings={() => {
                    setSettingsSection("connection");
                    setSectionNavNonce((n) => n + 1);
                    handleSelectMainTab("settings");
                  }}
                  onTogglePin={handleTogglePin}
                  onChangeNotifyMode={(eid, mode) => void handleChangeNotifyMode(eid, mode)}
                  onRenameAlias={handleRenameAlias}
                  onHideFromMessages={handleHideFromMessages}
                  onUpdatePersonalization={(patch, opts) => {
                    if (
                      (patch.entity_avatars || patch.entity_wallpapers) &&
                      selectedEntity &&
                      isAdoptableDirectoryEntity(selectedEntity)
                    ) {
                      setAdoptedEntities((prev) => {
                        const next = upsertAdoptedEntity(prev, selectedEntity);
                        adoptedEntitiesRef.current = next;
                        return next;
                      });
                    }
                    updatePersonalization(patch, opts);
                  }}
                  onOpenFeedback={() => setFeedbackModalOpen(true)}
                  socialConnected={social.socialConnected}
                  pureSocialMode={pureSocialMode}
                  onOpenAddFriend={() => social.openAddFriend()}
                  onOpenMyFriendCard={social.openFriendCard}
                  onOpenOnboarding={() => {
                    setSettingsSection("connection");
                    setSectionNavNonce((n) => n + 1);
                    handleSelectMainTab("settings");
                  }}
                />
              </div>

              <div className={`${mobileInChat ? "flex" : "hidden md:flex"} flex-1 min-w-0 min-h-0`}>
                <ChatView
                  entity={selectedEntity}
                  displayTitle={selectedDisplayTitle}
                  messages={currentMessages}
                  ownerPeerId={connection.owner_peer_id}
                  ownerDisplayName={personalization.owner_display_name || "主人"}
                  compactBubbles={personalization.compact_bubbles}
                  autoDownloadMedia={personalization.auto_download_media}
                  voiceToTextEnabled={personalization.voice_to_text_enabled}
                  notifyMode={
                    selectedEntityId
                      ? getEffectiveNotifyMode(selectedEntityId, personalization, mutedSet)
                      : "notify"
                  }
                  sendOnEnter={personalization.send_on_enter}
                  burstMergeMs={personalization.burst_merge_ms}
                  queuedBurstCount={
                    selectedEntityId ? queuedBurstCountByEntity[selectedEntityId] || 0 : 0
                  }
                  queuedBurstDeadlineMs={
                    selectedEntityId ? queuedBurstDeadlineByEntity[selectedEntityId] ?? null : null
                  }
                  queuedBurstPreview={
                    selectedEntityId ? queuedBurstPreviewByEntity[selectedEntityId] || "" : ""
                  }
                  onFlushBurstQueue={() => {
                    if (selectedEntityId) handleFlushBurstQueue(selectedEntityId);
                  }}
                  onCancelBurstQueue={() => {
                    if (selectedEntityId) handleCancelBurstQueue(selectedEntityId);
                  }}
                  onDisableBurstAndFlush={() => {
                    if (selectedEntityId) handleDisableBurstAndFlush(selectedEntityId);
                  }}
                  mobileVisibleKey={`${activeTab}:${mobileInChat ? 1 : 0}:${selectedEntityId || ""}`}
                  isActiveChatVisible={isChatMode && (!isNarrowViewport || mobileInChat)}
                  imeNonce={imeNonce}
                  appResumeNonce={appResumeNonce}
                  uploadsByEntity={pendingUploadsByEntity}
                  uploadingCountByEntity={uploadingCountByEntity}
                  uploadProgressByEntity={uploadProgressByEntity}
                  uploadProgressByItemId={uploadProgressByItemId}
                  maxChunkedUploadBytes={maxChunkedUploadBytes}
                  replyTargetByEntity={replyTargetByEntity}
                  mentionsByEntity={mentionsByEntity}
                  contextRefsByEntity={contextRefsByEntity}
                  quoteExcerptsByEntity={quoteExcerptsByEntity}
                  onQueueUploadFiles={handleQueueUploadFiles}
                  onRemovePendingUpload={handleRemovePendingUpload}
                  onConsumePendingUploads={handleConsumePendingUploads}
                  onSetReplyTarget={handleSetReplyTarget}
                  onUpdateMentions={handleUpdateMentions}
                  onUpdateContextRefs={handleUpdateContextRefs}
                  onUpdateQuoteExcerpts={handleUpdateQuoteExcerpts}
                  presence={selectedEntityId ? presenceByEntity[selectedEntityId] || null : null}
                  customStickers={personalization.custom_stickers || []}
                  loadingMore={loadingMore}
                  hasMoreHistory={selectedEntityId ? Boolean(hasMoreByEntity[selectedEntityId]) : false}
                  sending={isSelectedSending}
                  sendError={selectedEntityId ? sendErrorByEntity[selectedEntityId] || null : null}
                  draftByEntity={draftByEntity}
                  onUpdateDraft={handleUpdateDraft}
                  collapsedDoneBanners={collapsedDoneBanners}
                  onToggleDoneBannerCollapse={handleToggleDoneBannerCollapse}
                  onClearSendError={handleClearSendError}
                  entityWallpaperDataUrl={resolvedChatWallpaper}
                  entityAvatarDataUrl={
                    selectedEntityId
                      ? sanitizeRasterImageDataUrl(personalization.entity_avatars?.[selectedEntityId])
                      : null
                  }
                  ownerAvatarDataUrl={sanitizeRasterImageDataUrl(personalization.owner_avatar_data_url)}
                  buildFileUrl={buildFileUrl}
                  buildEntryUrl={buildEntryUrl}
                  resolveSocialMediaUrl={(fid) => social.socialClient.resolveSocialMediaUrl(fid)}
                  cacheEpoch={cacheEpoch}
                  cacheScope={getThumbCacheScope()}
                  loadCachedImageUrl={loadCachedImageUrl}
                  loadOriginalImageUrl={loadOriginalImageUrl}
                  allEntities={effectiveEntities}
                  personalization={personalization}
                  jumpTarget={chatJumpTarget}
                  onClearJumpTarget={() => setChatJumpTarget(null)}
                  onSubscribeBoard={
                    selectedEntity?.kind === "board"
                      ? () => handleSubscribeBoard(selectedEntity.entity_id)
                      : undefined
                  }
                  onToggleMyContact={handleToggleMyContact}
                  onRenameAlias={handleRenameAlias}
                  myContactEntityIds={myContactEntityIds}
                  onFetchTransferItems={handleFetchTransferItems}
                  transferSyncVersion={transferSyncVersion}
                  onFetchBoardMembers={handleFetchBoardMembers}
                  onFetchConversationMessages={handleFetchConversationMessages}
                  onJumpToEntity={handleJumpToEntity}
                  onOpenInAppForward={handleOpenInAppForward}
                  onUpdateEntityAvatar={(eid, dataUrl) => {
                    const currentEnt = entitiesRef.current.find((e) => e.entity_id === eid);
                    if (currentEnt && isAdoptableDirectoryEntity(currentEnt)) {
                      setAdoptedEntities((prev) => {
                        const next = upsertAdoptedEntity(prev, currentEnt);
                        adoptedEntitiesRef.current = next;
                        return next;
                      });
                    }
                    const nextMap = { ...(personalization.entity_avatars || {}) };
                    const safe = sanitizeRasterImageDataUrl(dataUrl);
                    if (safe) nextMap[eid] = safe;
                    else delete nextMap[eid];
                    updatePersonalization({ entity_avatars: nextMap });
                  }}
                  onChangeNotifyMode={(eid, mode) => void handleChangeNotifyMode(eid, mode)}
                  onAddCustomSticker={(sticker: CustomSticker) => {
                    const safe = sanitizeRasterImageDataUrl(sticker.data_url);
                    if (!safe) return;
                    const current = personalizationRef.current.custom_stickers || [];
                    const cleanLabel = sticker.label.trim().slice(0, 32) || "表情";
                    const existingIdx = current.findIndex((s) => s.data_url === safe);
                    if (existingIdx >= 0) {
                      const updated = current.map((s, idx) =>
                        idx === existingIdx ? { ...s, label: cleanLabel } : s
                      );
                      updatePersonalization({ custom_stickers: updated });
                      return;
                    }
                    if (current.length >= MAX_CUSTOM_STICKERS) return;
                    updatePersonalization({
                      custom_stickers: [
                        { ...sticker, label: cleanLabel, data_url: safe },
                        ...current,
                      ].slice(0, MAX_CUSTOM_STICKERS),
                    });
                  }}
                  onRenameCustomSticker={(stickerId: string, newLabel: string) => {
                    const trimmed = newLabel.trim().slice(0, 32);
                    if (!trimmed) return;
                    const current = personalizationRef.current.custom_stickers || [];
                    updatePersonalization({
                      custom_stickers: current.map((s) =>
                        s.id === stickerId ? { ...s, label: trimmed } : s
                      ),
                    });
                  }}
                  onRemoveCustomSticker={(stickerId: string) => {
                    const current = personalizationRef.current.custom_stickers || [];
                    const remaining = current.filter((s) => s.id !== stickerId);
                    if (current.length > 0 && remaining.length === 0) {
                      pendingAllowedEmptyCategoriesRef.current.add("custom_stickers");
                    }
                    updatePersonalization({
                      custom_stickers: remaining,
                    });
                  }}
                  onBackMobile={handleExitMobileChat}
                  onToggleRightDrawer={() => {
                    setRightDrawerMode("session");
                    updatePersonalization(
                      { show_right_drawer: !personalization.show_right_drawer },
                      { skipCloudSync: true }
                    );
                  }}
                  onLoadMore={() => {
                    if (!selectedEntityId) return;
                    if (isFriendEntityId(selectedEntityId)) {
                      const oldestTs = currentMessages[0]?.created_at_ms ?? undefined;
                      if (oldestTs && oldestTs > 0) {
                        void loadMessagesForEntity(selectedEntityId, oldestTs);
                      }
                      return;
                    }
                    const oldest = currentMessages[0]?.local_cursor_seq ?? undefined;
                    if (oldest && oldest > 1) {
                      void loadMessagesForEntity(selectedEntityId, oldest);
                    }
                  }}
                  pureSocialMode={pureSocialMode}
                  onOpenAddFriend={() => social.openAddFriend()}
                  onOpenFriendCard={social.openFriendCard}
                  onUploadFile={handleUploadFile}
                  onSendMessage={handleSendMessage}
                  connected={connected}
                  socialConnected={social.socialConnected}
                  historyLoadState={
                    selectedEntityId ? historyLoadStateByEntity[selectedEntityId] ?? "idle" : "idle"
                  }
                  historyLoadError={
                    selectedEntityId ? historyLoadErrorByEntity[selectedEntityId] ?? null : null
                  }
                  onRetryLoadHistory={
                    selectedEntityId
                      ? () => {
                          if (!isFriendEntityId(selectedEntityId) && !transportConnectedRef.current) {
                            clientRef.current?.forceReconnect("manual_history_retry");
                          }
                          void loadMessagesForEntity(selectedEntityId);
                        }
                      : undefined
                  }
                  onSwitchCloudReconnect={
                    selectedEntityId && !isFriendEntityId(selectedEntityId)
                      ? () => {
                          clientRef.current?.forceReconnect("manual_history_retry");
                          showSocialToast("正在切换健康云节点并重新连接...");
                        }
                      : undefined
                  }
                  machinePresence={machinePresence}
                  machineNames={machineDisplayNames}
                  outboxItems={selectedEntityId ? outbox.itemsByEntity[selectedEntityId] : undefined}
                  suppressedOutboxDedupeKeys={outbox.suppressedDedupeKeys}
                  onRetryOutboxItem={(id, opts) => void outbox.retryItem(id, opts)}
                  onRetryOutboxByDedupeKey={outbox.retryMatchingDedupeKey}
                  onCancelOutboxItem={(id) => {
                    applyUploadProgressSnapshot(null, { outboxItemId: id });
                    void outbox.cancelItem(id);
                  }}
                  onDismissOutboxByDedupeKey={outbox.dismissStaleByDedupeKey}
                  getOutboxBlobForPreview={outbox.getBlobForPreview}
                  onRetryPendingSocialMessage={(msgId) =>
                    Boolean(socialPendingQueueRef.current?.retry(msgId))
                  }
                  onCancelPendingSocialMessage={(msgId) => {
                    socialPendingQueueRef.current?.cancel(msgId);
                  }}
                  onEnqueueOfflineVoice={handleEnqueueOfflineVoice}
                  capabilities={selectedEntityEffectiveCaps}
                  runState={selectedEntityId ? runStateByEntity[selectedEntityId] || null : null}
                  slashCommands={
                    selectedEntityId ? slashCommandsByEntity[selectedEntityId] : undefined
                  }
                  loadingSlashCommands={loadingSlashCommands}
                  customSlashCommands={customSlashCommandItems}
                  onStopGeneration={handleStopGeneration}
                  onSubmitInteractivePrompt={handleSubmitInteractivePrompt}
                  submittingPromptId={submittingPromptId}
                  onSubmitApproval={handleSubmitApproval}
                  submittingApprovalId={submittingPromptId}
                  selfUid={social.selfUid}
                  onOpenFriendSafetyInfo={() => {
                    setRightDrawerMode("session");
                    updatePersonalization({ show_right_drawer: true }, { skipCloudSync: true });
                  }}
                />
              </div>

              {personalization.show_right_drawer && (
                <RightDrawer
                  mode={rightDrawerMode}
                  entity={selectedEntity}
                  allEntities={effectiveEntities}
                  ownerPeerId={connection.owner_peer_id}
                  boardMembers={activeBoardMembersForSelected}
                  loadingBoardMembers={Boolean(
                    selectedEntityId && loadingBoardMembersByEntity[selectedEntityId]
                  )}
                  displayTitle={selectedDisplayTitle}
                  personalization={personalization}
                  notifyMode={
                    selectedEntityId
                      ? getEffectiveNotifyMode(selectedEntityId, personalization, mutedSet)
                      : "notify"
                  }
                  isPinned={
                    selectedEntityId
                      ? personalization.pinned_entities.includes(selectedEntityId) || Boolean(selectedEntity?.pinned)
                      : false
                  }
                  isInMyContacts={
                    selectedEntity
                      ? isEntityInMyContacts(selectedEntity, personalization, chattedEntityIds)
                      : false
                  }
                  messages={currentMessages}
                  status={gatewayStatus}
                  imageCacheBytes={imageCacheBytes}
                  backendStorage={backendStorage}
                  onChangeMode={setRightDrawerMode}
                  onUpdatePersonalization={(patch, opts) => {
                    if (
                      (patch.entity_avatars || patch.entity_wallpapers) &&
                      selectedEntity &&
                      isAdoptableDirectoryEntity(selectedEntity)
                    ) {
                      setAdoptedEntities((prev) => {
                        const next = upsertAdoptedEntity(prev, selectedEntity);
                        adoptedEntitiesRef.current = next;
                        return next;
                      });
                    }
                    updatePersonalization(patch, opts);
                  }}
                  onRenameAlias={handleRenameAlias}
                  onChangeNotifyMode={(eid, mode) => void handleChangeNotifyMode(eid, mode)}
                  onTogglePin={handleTogglePin}
                  onToggleMyContact={handleToggleMyContact}
                  onHideFromMessages={handleHideFromMessages}
                  onOpenGlobalAppearance={() => {
                    if (isDrawerOverlayViewportRef.current && personalizationRef.current.show_right_drawer) {
                      updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true });
                    }
                    handleSelectMainTab("appearance");
                  }}
                  onInviteBoardMembers={
                    selectedEntity?.kind === "board"
                      ? () => {
                          setBoardModalError(null);
                          setBoardModalState({
                            open: true,
                            mode: "invite",
                            boardEntityId: selectedEntity.entity_id,
                          });
                        }
                      : undefined
                  }
                  onSubscribeBoard={
                    selectedEntity?.kind === "board"
                      ? () => handleSubscribeBoard(selectedEntity.entity_id)
                      : undefined
                  }
                  onJumpToMemberDirect={(targetEid) => {
                    updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true });
                    handleJumpToEntity(targetEid);
                  }}
                  onSearchInConversation={(targetEid) => {
                    updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true });
                    chatReturnOriginRef.current = {
                      tab: activeTabRef.current,
                      restoreChatEntityId: targetEid,
                    };
                    setScopedSearchEntityId(targetEid);
                    setActiveTab(resolveDefaultTabForEntity(targetEid));
                    setMobileInChat(false);
                  }}
                  onTriggerSync={async () => {
                    if (clientRef.current) {
                      await clientRef.current.triggerSync();
                      await refreshDirectoryAndStatus(clientRef.current, true);
                    }
                  }}
                  onDrainNode={async (nodeId) => {
                    if (clientRef.current) {
                      await clientRef.current.drainNode(nodeId);
                      await refreshDirectoryAndStatus(clientRef.current, true);
                    }
                  }}
                  onClearMemoryCache={clearAllCaches}
                  onClose={() => updatePersonalization({ show_right_drawer: false }, { skipCloudSync: true })}
                  pureSocialMode={pureSocialMode}
                  socialConnected={social.socialConnected}
                  selfUid={social.selfUid}
                  onUpdateFriendAlias={social.handleUpdateFriendAlias}
                  onToggleBlockFriend={social.handleToggleBlockFriend}
                  onRemoveFriend={social.handleRemoveFriend}
                />
              )}
            </>
          )}

          {activeTab === "contacts" && (
            <ContactsView
              entities={effectiveEntities}
              personalization={personalization}
              chattedEntityIds={chattedEntityIds}
              mutedSet={mutedSet}
              onOpenConversation={(eid, tempEntity) => {
                const alreadyInDirectory = entitiesRef.current.some((e) => e.entity_id === eid);
                if (tempEntity) {
                  persistAdoptedEntity(tempEntity, {
                    addToMyContacts: !alreadyInDirectory && tempEntity.kind === "conversation",
                    unhideFromMessages: true,
                  });
                } else if (personalizationRef.current.hidden_from_messages.includes(eid)) {
                  updatePersonalization({
                    hidden_from_messages: personalizationRef.current.hidden_from_messages.filter(
                      (id) => id !== eid
                    ),
                  });
                }
                chatReturnOriginRef.current = { tab: "contacts" };
                setInAssistantView(false);
                setInArchivedView(false);
                setSelectedEntityId(eid);
                setActiveTab(resolveDefaultTabForEntity(eid));
                setMobileInChat(true);
              }}
              onAddToMyContacts={(eid, tempEntity) => handleToggleMyContact(eid, true, tempEntity)}
              onRemoveFromMyContacts={(eid) => handleToggleMyContact(eid, false)}
              onRenameAlias={handleRenameAlias}
              onCreateBoard={() => {
                setBoardModalError(null);
                setBoardModalState({ open: true, mode: "create" });
              }}
              onSearchRemote={async (params) => {
                if (!clientRef.current?.hasCredentials()) return { supported: false, hits: [] };
                return clientRef.current.searchConversations(params);
              }}
              onSearchBoardPostsRemote={handleSearchBoardsPostsRemote}
              onJumpToMessage={(eid, msgId, cursorSeq) => {
                chatReturnOriginRef.current = { tab: "contacts" };
                handleJumpToMessage(eid, msgId, cursorSeq);
              }}
              isActiveTab={activeTab === "contacts"}
              initialPersistedState={contactsPersistedStateRef.current}
              onPersistStateChange={(st) => {
                contactsPersistedStateRef.current = st;
              }}
              onRefreshDirectory={async () => {
                if (clientRef.current) {
                  await refreshDirectoryAndStatus(clientRef.current, true);
                }
                await social.refreshSocialState();
              }}
              pureSocialMode={pureSocialMode}
              onOpenAddFriend={() => social.openAddFriend()}
              onOpenMyFriendCard={social.openFriendCard}
            />
          )}

          {activeTab === "devices" &&
            (activeTerminalDevice ? (
              <Suspense
                fallback={
                  <main className="flex-1 flex items-center justify-center p-6">
                    <div className="glass-panel rounded-[22px] px-5 py-4 text-[13px] font-medium">
                      正在按需加载零显存远程终端…
                    </div>
                  </main>
                }
              >
                <LazyRemoteTerminalView
                  client={clientRef.current}
                  device={activeTerminalDevice}
                  availableDevices={effectiveRemoteDevices}
                  resolvedTheme={resolvedTheme}
                  platform={detectPlatform()}
                  onBack={() => setActiveTerminalDeviceId(null)}
                  onSelectDevice={(nextId) => {
                    setActiveTerminalDeviceId(nextId);
                    if (selectedRemoteDeviceId && selectedRemoteDeviceId !== nextId) {
                      setSelectedRemoteDeviceId(null);
                    }
                  }}
                  onSwitchToDesktop={
                    canSwitchTerminalToDesktop
                      ? (dev) => {
                          setActiveTerminalDeviceId(null);
                          setSelectedRemoteDeviceId(dev.device_id);
                        }
                      : undefined
                  }
                />
              </Suspense>
            ) : (
              <DevicesPage
                connected={connected}
                platform={detectPlatform()}
                status={gatewayStatus}
                onlineMachines={
                  connected && machinePresence.known ? machinePresence.onlineMachines : []
                }
                remoteDevices={remoteDevices}
                prelogonRescueInstalled={
                  typeof gatewayBootstrap?.prelogon_rescue_installed === "boolean"
                    ? gatewayBootstrap.prelogon_rescue_installed
                    : null
                }
                remoteDevicesLoading={remoteDevicesLoading}
                remoteDevicesSupported={remoteDevicesSupported}
                remoteDevicesError={remoteDevicesError}
                onRetryFetchDevices={async () => {
                  const c = clientRef.current;
                  if (!c || !c.hasCredentials()) {
                    setRemoteDevicesError("尚未连接网关，请检查连接配置");
                    return;
                  }
                  setRemoteDevicesError(null);
                  await refreshRemoteDevicesNow(c, { forceRefresh: true, showLoading: true });
                }}
                remoteBusy={remoteBusy}
                remoteLaunchElapsedSec={remoteLaunchElapsedSec}
                remoteWarmupState={remoteWarmupState}
                desktopRemoteEvent={desktopRemoteEvent}
                desktopRemoteRunning={desktopRemoteRunning}
                desktopRemoteActiveDeviceId={desktopRemoteActiveSession?.deviceId ?? null}
                remoteReleasingByDevice={remoteReleasingByDevice}
                remoteReleaseNoticeByDevice={remoteReleaseNoticeByDevice}
                remotePrivacyTogglingByDevice={remotePrivacyTogglingByDevice}
                remotePrivacyAlertByDevice={remotePrivacyAlertByDevice}
                remoteError={remoteError}
                selectedDeviceId={selectedRemoteDeviceId}
                remotePrefs={remotePrefs}
                onChangeRemotePrefs={handleUpdateRemotePrefs}
                onToggleRemotePrivacy={handleToggleRemotePrivacy}
                onDismissRemotePrivacyAlert={handleDismissRemotePrivacyAlert}
                onSelectDevice={(nextId) => {
                  setSelectedRemoteDeviceId(nextId);
                  setRemoteError(null);
                }}
                onOpenRemoteTerminal={(dev) => {
                  setRemoteError(null);
                  setActiveTerminalDeviceId(dev.device_id);
                }}
                resolveWallpaperUrl={(dev) => {
                  if (detectPlatform() === "android" && !getAndroidConnectionState()?.lan_connected) {
                    return null;
                  }
                  return clientRef.current?.buildRemoteWallpaperUrl(dev) || null;
                }}
                onLaunchRemoteDesktop={handleLaunchRemoteDesktop}
                onCancelRemoteLaunch={handleCancelRemoteLaunch}
                onStopRemoteSession={handleStopRemoteSession}
                onOpenTransferAssistant={() => {
                  chatReturnOriginRef.current = {
                    tab: "devices",
                    selectedRemoteDeviceId,
                  };
                  setSelectedEntityId(TRANSFER_ENTITY_ID);
                  setActiveTab("messages");
                  setMobileInChat(true);
                }}
                onSyncNow={async () => {
                  const c = clientRef.current;
                  if (!c || !c.hasCredentials()) {
                    setRemoteDevicesError("尚未连接网关，请检查连接配置");
                    return;
                  }
                  setRemoteDevicesError(null);
                  const syncEpoch = remoteDevicesLoadingEpochRef.current;
                  remoteDevicesLoadingCountRef.current += 1;
                  setRemoteDevicesLoading(true);
                  try {
                    // Fast-path first when list is empty (~17-29ms) so remote peers appear immediately
                    // before slower cross-WAN refresh/sync completes.
                    if (remoteDevicesRef.current.length === 0) {
                      await refreshRemoteDevicesNow(c, { forceRefresh: false, showLoading: false });
                    }
                    await Promise.allSettled([
                      c.triggerSync(),
                      refreshDirectoryAndStatus(c, true),
                      refreshRemoteDevicesNow(c, { forceRefresh: true, showLoading: false }),
                    ]);
                  } finally {
                    if (syncEpoch === remoteDevicesLoadingEpochRef.current) {
                      remoteDevicesLoadingCountRef.current = Math.max(
                        0,
                        remoteDevicesLoadingCountRef.current - 1
                      );
                      if (appMountedRef.current && remoteDevicesLoadingCountRef.current === 0) {
                        setRemoteDevicesLoading(false);
                      }
                    }
                  }
                }}
              />
            ))}

          {activeTab === "appearance" && (
            <AppearancePage
              personalization={personalization}
              resolvedTheme={resolvedTheme}
              nowMs={clockTick}
              entities={effectiveEntities}
              imageCacheBytes={imageCacheBytes}
              backendStorage={backendStorage}
              onUpdate={updatePersonalization}
              onClearMemoryCache={clearAllCaches}
              onRefreshSolarLocation={() => refreshSolarLocation({ force: true })}
            />
          )}

          {activeTab === "settings" && (
            <SettingsPage
              connection={connection}
              personalization={personalization}
              resolvedTheme={resolvedTheme}
              connected={connected}
              connectionDetail={`${connectionDetail}${detectPlatform() === "tauri" ? " · 桌面版" : ""}`}
              imageCacheBytes={imageCacheBytes}
              backendStorage={backendStorage}
              outboxBytes={outbox.totalBytes}
              outboxItemCount={outbox.items.length}
              localOfflineCache={localOfflineCacheStats}
              profileSyncStatus={profileSyncStatus}
              profileSyncError={profileSyncError}
              lastProfileSyncedAtMs={lastProfileSyncedAtMs}
              appRuntimeInfo={appRuntimeInfo}
              updateCheckResult={updateCheckResult}
              checkingUpdate={checkingUpdate}
              updateProgress={updateProgress}
              initialSection={settingsSection}
              sectionNavNonce={sectionNavNonce}
              onSaveConnection={handleSaveConnection}
              onForceReconnect={handleForceReconnect}
              onSyncDiagnosticLogs={handleSyncDiagnosticLogs}
              androidAdbState={androidAdbState}
              onRefreshAndroidAdb={() => {
                refreshAndroidWirelessAdbDiscovery();
              }}
              onOpenWirelessDebugging={() => {
                openAndroidWirelessDebuggingSettings();
              }}
              onRunLocalPhoneProbe={() => runAndroidPhoneDiagnosticProbeAsync()}
              onRequestRemotePhoneProbe={async () => {
                const client = clientRef.current;
                if (!client || !client.hasCredentials()) {
                  return { ok: false, message: "网关尚未连接" };
                }
                const res = await client.requestPhoneDiagnostics({ wait_timeout_ms: 8_000 });
                if (!res.ok) {
                  return { ok: false, message: res.error || "拉取手机诊断失败" };
                }
                const firstReport =
                  res.reports && res.reports.length > 0
                    ? (res.reports[0] as unknown as PhoneDiagProbeReport)
                    : null;
                if (firstReport?.probe) {
                  return { ok: true, message: "已收到手机最新只读网络诊断摘要", report: firstReport };
                }
                if (res.request_id) {
                  const latestRes = await client.fetchLatestPhoneDiagnostics({
                    request_id: res.request_id,
                    limit: 1,
                  });
                  if (latestRes.latest) {
                    return {
                      ok: true,
                      message: "已收到手机最新只读网络诊断摘要",
                      report: latestRes.latest as unknown as PhoneDiagProbeReport,
                    };
                  }
                }
                return {
                  ok: false,
                  message: res.timed_out
                    ? "已向手机发出诊断请求，等待回传超时（手机可能处于离线状态）"
                    : "已发出诊断请求，请稍后点击「查看最近记录」",
                };
              }}
              onFetchLatestPhoneProbe={async () => {
                const client = clientRef.current;
                if (!client || !client.hasCredentials()) return null;
                const res = await client.fetchLatestPhoneDiagnostics({ limit: 1 });
                return res.latest ? (res.latest as unknown as PhoneDiagProbeReport) : null;
              }}
              onUpdatePersonalization={updatePersonalization}
              onTriggerProfileSync={async () =>
                pushProfileSyncNow(personalizationRef.current, { notifyOnFailure: true })
              }
              onClearMemoryCache={clearAllCaches}
              onClearAllLocalMessages={() => {
                socialPendingQueueRef.current?.clearAll();
                setMessagesByEntity({});
                messagesByEntityRef.current = {};
                clearCachedMessagesHistory();
                lastPersistedHistorySigRef.current = {};
                historyLoadStateRef.current = {};
                setHistoryLoadStateByEntity({});
                setHistoryLoadErrorByEntity({});
              }}
              onFetchPairingQr={async () => {
                if (!clientRef.current || !clientRef.current.hasCredentials()) return null;
                try {
                  return await clientRef.current.fetchPairingQr();
                } catch {
                  return null;
                }
              }}
              onCheckForUpdates={handleCheckForUpdates}
              onStartSelfUpdate={handleStartSelfUpdate}
              onResumeAndroidInstall={handleResumeAndroidInstall}
              onDismissUpdateProgress={() => setUpdateProgress(null)}
              feedbackEnv={feedbackEnv}
              capabilitiesLoaded={gatewayBootstrap !== null}
              onOpenFeedbackModal={() => setFeedbackModalOpen(true)}
              onRefreshCapabilities={handleRefreshCapabilities}
              socialClient={social.socialClient}
              arrayClient={social.arrayClient}
              socialIdentity={social.socialIdentity}
              socialFriends={social.socialFriends}
              socialQuota={social.socialQuota}
              socialLoading={social.socialLoading}
              supportsLogicalArrayV3={supportsLogicalArrayV3}
              arrayRefreshNonce={arrayRefreshNonce}
              onRefreshSocial={social.refreshSocialState}
              onOpenFriendCard={social.openFriendCard}
              onOpenAddFriend={social.openAddFriend}
              onOpenJoinArrayPass={social.openJoinArrayPass}
              onAfterLeaveArray={() => invalidateLocalMediaCaches(true)}
              onHandleScannedCatLinkUri={social.handleRouteCatLinkUri}
              prelogonRescueInstalled={
                typeof gatewayBootstrap?.prelogon_rescue_installed === "boolean"
                  ? gatewayBootstrap.prelogon_rescue_installed
                  : remoteDevices.find(
                      (d) =>
                        gatewayStatus?.machine_id &&
                        d.machine_id?.toLowerCase() === gatewayStatus.machine_id.toLowerCase()
                    )?.prelogon_rescue_installed ?? null
              }
            />
          )}
        </div>
      </div>

      {/* Mobile status-bar anti-bleed shield so scrolled cards never collide with OS clock/icons */}
      <div
        aria-hidden="true"
        className="md:hidden fixed top-0 left-0 right-0 z-40 pointer-events-none"
        style={{
          height: "var(--safe-top, 0px)",
          background:
            "linear-gradient(180deg, rgba(var(--surface-rgb), 0.78) 0%, rgba(var(--surface-rgb), 0.35) 75%, rgba(var(--surface-rgb), 0) 100%)",
          backdropFilter: "blur(10px)",
          WebkitBackdropFilter: "blur(10px)",
        }}
      />

      {/* QQ-Style Create Board / Invite Board Members Modal */}
      <CreateBoardModal
        open={Boolean(boardModalState?.open)}
        mode={boardModalState?.mode || "create"}
        boardTitle={
          boardModalTargetEntity
            ? getFriendlyDisplayTitle(boardModalTargetEntity, personalization)
            : undefined
        }
        boardMachineId={boardModalTargetEntity?.machine_id || gatewayStatus?.machine_id || "development"}
        existingMemberEntityIds={boardModalExistingMemberIds}
        entities={effectiveEntities}
        personalization={personalization}
        busy={boardModalBusy}
        error={boardModalError}
        onClose={() => {
          setBoardModalState(null);
          setBoardModalError(null);
        }}
        onSubmitCreate={handleCreateBoard}
        onSubmitInvite={handleInviteBoardMembers}
      />

      {/* Wireless ADB Foreground Authorization Modal (Never silent-allow) */}
      <AdbAuthModal
        state={androidAdbState}
        busy={adbActionBusy}
        onApprove={(sid, opts) => {
          setAdbActionBusy(true);
          const res = approveAndroidWirelessAdb(sid, opts);
          if (!res.ok) {
            setAdbActionBusy(false);
            setAndroidAdbState((prev) => ({
              ...prev,
              last_error: res.error || "批准无线调试失败",
            }));
          }
        }}
        onStartPairAssist={(sid) => {
          const res = startAndroidWirelessAdbPairAssist(sid);
          if (!res.ok) {
            setAndroidAdbState((prev) => ({
              ...prev,
              last_error: res.error || "启动免切屏配对监听失败",
            }));
          }
        }}
        onDeny={(sid) => {
          setAdbActionBusy(true);
          const res = denyAndroidWirelessAdb(sid);
          if (!res.ok) {
            setAdbActionBusy(false);
            setAndroidAdbState((prev) => ({
              ...prev,
              last_error: res.error || "拒绝无线调试失败",
            }));
          }
        }}
        onRefreshDiscovery={() => {
          refreshAndroidWirelessAdbDiscovery();
        }}
        onOpenWirelessSettings={() => {
          openAndroidWirelessDebuggingSettings();
        }}
      />

      {/* Android System Share / In-App Forward Target Picker Modal */}
      {pendingIncomingShare && (
        <ShareTargetModal
          payload={pendingIncomingShare}
          entities={effectiveEntities}
          customAliases={personalization.entity_aliases}
          resolvedTitles={personalization.resolved_titles}
          pinnedEntities={personalization.pinned_entities}
          defaultTargetEntityId={selectedEntityId}
          connected={connected}
          socialConnected={social.socialConnected}
          pureSocialMode={pureSocialMode}
          machinePresence={machinePresence}
          machineNames={machineDisplayNames}
          maxChunkedUploadBytes={maxChunkedUploadBytes}
          resolvePreviewUrl={resolveShareItemPreviewUrl}
          onShareFileExternal={handleShareForwardFileExternal}
          onEnqueueOfflineShare={handleEnqueueOfflineShare}
          onToast={showSocialToast}
          onClose={handleCloseIncomingShare}
          onSendDirect={handleSendIncomingShareDirect}
          onFillToComposer={handleFillIncomingShareToComposer}
        />
      )}

      {/* Offline-First Sanitized Feedback & Suggestion Modal */}
      <FeedbackModal
        open={feedbackModalOpen}
        env={feedbackEnv}
        onClose={() => setFeedbackModalOpen(false)}
      />

      {/* Automatic Centered In-App Update Modal (Instant 1-Click Update / Lightweight Web OTA) */}
      <UpdateModal
        open={updateModalOpen}
        appRuntimeInfo={appRuntimeInfo}
        updateCheckResult={updateCheckResult}
        updateProgress={updateProgress}
        onStartSelfUpdate={() => handleStartSelfUpdate()}
        onResumeAndroidInstall={handleResumeAndroidInstall}
        onRemindLater={() => setUpdateModalOpen(false)}
        onSkipVersion={(ver) => {
          try {
            localStorage.setItem("catlink.skipped_update_version.v1", ver);
          } catch {
            // ignore storage errors
          }
          setUpdateModalOpen(false);
        }}
        onDismissError={() => setUpdateProgress(null)}
      />

      {/* Social Friend Card QR Modal */}
      <FriendCardModal
        open={social.friendCardModalOpen}
        identity={social.socialIdentity}
        socialClient={social.socialClient}
        onClose={() => social.setFriendCardModalOpen(false)}
        onIdentityUpdated={(prof) => social.setSocialIdentity(prof)}
      />

      {/* Add Friend by QR / Paste Modal */}
      <AddFriendModal
        open={social.addFriendModalOpen}
        initialUri={social.addFriendInitialUri}
        socialClient={social.socialClient}
        onClose={() => {
          social.setAddFriendModalOpen(false);
          social.setAddFriendInitialUri("");
        }}
        onOpenScanner={() => {
          social.setAddFriendModalOpen(false);
          social.setUnifiedScannerOpen(true);
        }}
        onFriendAdded={social.handleFriendAdded}
      />

      {/* Join Logical Array by Pass (catlink://a1#) Modal */}
      <ArrayPassJoinModal
        open={social.arrayPassModalOpen}
        initialUri={social.arrayPassInitialUri}
        arrayClient={social.arrayClient}
        onClose={() => {
          social.setArrayPassModalOpen(false);
          social.setArrayPassInitialUri("");
        }}
        onOpenScanner={() => {
          social.setArrayPassModalOpen(false);
          social.setUnifiedScannerOpen(true);
        }}
        onJoined={(summary) => {
          showSocialToast(`已安全接入逻辑阵列「${summary.display_name || summary.domain_id}」`);
          bumpArrayRefresh();
          void social.refreshSocialState();
          void handleRefreshCapabilities();
        }}
      />

      {/* Global Unified QR Scanner (Friend Card f1# / Array Pass a1# / Device Migration d1# / Computer Pairing p2#) */}
      {social.unifiedScannerOpen && (
        <QrScannerModal
          title="扫一扫"
          hint="支持扫描好友名片码、逻辑阵列通行证、电脑配对码或新设备迁移码"
          onScanned={(text) => {
            social.setUnifiedScannerOpen(false);
            if (!social.handleRouteCatLinkUri(text)) {
              social.openAddFriend(text);
            }
          }}
          onClose={() => social.setUnifiedScannerOpen(false)}
        />
      )}

      {/* Lightweight Social Toast (positioned safely below top status bar so it never blocks multi-line composer) */}
      {socialToast && (
        <div
          role="status"
          data-testid="social-toast"
          className="fixed left-1/2 -translate-x-1/2 z-[120] px-4 py-2 rounded-2xl max-w-[min(90vw,360px)] text-center leading-snug text-[12.5px] font-medium shadow-lg pointer-events-none"
          style={{
            top: "calc(var(--safe-top, 0px) + 4.25rem)",
            background: "rgba(var(--surface-rgb), 0.94)",
            border: "1px solid var(--border-color)",
            color: "var(--text-primary)",
            backdropFilter: "blur(14px)",
          }}
        >
          {socialToast}
        </div>
      )}
    </div>
  );
}
