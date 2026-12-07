import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CatLinkGatewayClient, looksLikeRawConversationId, type GatewayRealtimeEvent } from "./api/client";
import {
  detectPlatform,
  fetchNativeHttpsText,
  getAndroidConnectionState,
  getAndroidDiagnosticReport,
  getAppRuntimeInfo,
  launchAndroidRemoteSession,
  listenDesktopTrayActions,
  listenDesktopUpdateProgress,
  loadStoredState,
  markAndroidCrashReportUploaded,
  markAndroidWebOtaHealthy,
  notifyActiveEntityToNative,
  playSoftNotificationChime,
  pushDesktopNotification,
  readLocalGatewayBootstrap,
  registerCatLinkBackHandler,
  resumePendingAndroidInstall,
  saveStoredState,
  startNativeSelfUpdate,
  syncAndroidNotificationSound,
  syncSystemStatusBar,
  syncTrayStatus,
  type AppRuntimeInfo,
} from "./api/platform";
import {
  appendDiagLog,
  formatFrontendDiagLogs,
  installGlobalFrontendErrorHooks,
} from "./utils/diagLog";
import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type BackendStorageStats,
  type BoardMemberInfo,
  type BundleRef,
  type CleanMessageView,
  type ConnectionProfile,
  type ContextReference,
  type CustomSticker,
  type DirectoryEntity,
  type EntityPresenceState,
  type GatewayStatusSnapshot,
  type NotifyMode,
  type OwnerProfileSyncPayload,
  type SafeAttachmentMeta,
  type StateTrackEntry,
  type ThemeMode,
  type TransferItem,
  type UiPersonalization,
} from "./api/types";
import type { RemoteDeviceCard, RemoteSessionPrefs } from "./api/remoteTypes";
import { resolveEffectiveBitrateKbps } from "./utils/remotePrefs";
import { AppearancePage } from "./components/AppearancePage";
import { ChatView } from "./components/ChatView";
import { ContactsView } from "./components/ContactsView";
import { ConversationList } from "./components/ConversationList";
import { DevicesPage } from "./components/DevicesPage";
import { ORIGINAL_EVICTED_SENTINEL } from "./components/ImageLightboxModal";
import { NavRail, type MainNavTab } from "./components/NavRail";
import { RightDrawer } from "./components/RightDrawer";
import { SettingsPage, type SettingsSectionId } from "./components/SettingsPage";
import { TitleBar } from "./components/TitleBar";
import { UpdateModal } from "./components/UpdateModal";
import {
  TRANSFER_ENTITY_ID,
  getDisplayTitle,
  getEffectiveNotifyMode,
  isEntityInMyContacts,
  parseEntityCoordinates,
} from "./utils/entityHelpers";
import {
  loadCollapsedDoneBanners,
  loadPersistedDrafts,
  loadPersistedMsgNotes,
  persistMsgNote,
  saveCollapsedDoneBanner,
  savePersistedDrafts,
  updateDraftMapEntry,
} from "./utils/drafts";
import { mergePairingIntoConnection, parseCatLinkPairingInput } from "./utils/pairing";
import {
  DONE_BANNER_IDLE_GUARD_MS,
  isConversationActivelyViewed,
  isMeaningfulStateNote,
  mergeMessageWithCachedNote,
  reducePresenceFromPresenceUpdate,
  reducePresenceFromStateUpdate,
} from "./utils/presence";
import {
  BoundedObjectUrlCache,
  createBubbleThumbnailBlob,
  createPersistentThumbBlob,
  sanitizeRasterImageDataUrl,
} from "./utils/storageBudget";
import { mergeMessageStateUpdate, resolveThemeBySchedule } from "./utils/themeSchedule";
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
  file_ids: string[];
  bundle_ref: BundleRef | null;
  context_refs?: ContextReference[];
  mentions?: string[];
  meta?: Record<string, unknown>;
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
    wallpaper_preset: p.wallpaper_preset,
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
    sound_preset: p.sound_preset,
    send_on_enter: p.send_on_enter,
    burst_merge_ms: p.burst_merge_ms,
  };
}

function shouldFilterOutOfInbox(msg: CleanMessageView): boolean {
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
  for (const s of raw) {
    if (!s || typeof s.id !== "string" || typeof s.label !== "string") continue;
    const safe = sanitizeRasterImageDataUrl(s.data_url);
    if (safe) out.push({ ...s, data_url: safe });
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
  const [rightDrawerMode, setRightDrawerMode] = useState<"session" | "cloud">("session");
  const [connected, setConnected] = useState(false);
  const [connectionDetail, setConnectionDetail] = useState("初始化中...");
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusSnapshot | null>(null);
  const [entities, setEntities] = useState<DirectoryEntity[]>([]);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [mobileInChat, setMobileInChat] = useState(false);

  const [messagesByEntity, setMessagesByEntity] = useState<Record<string, CleanMessageView[]>>({});
  const [presenceByEntity, setPresenceByEntity] = useState<Record<string, EntityPresenceState>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMoreByEntity, setHasMoreByEntity] = useState<Record<string, boolean>>({});
  const [sendingCountByEntity, setSendingCountByEntity] = useState<Record<string, number>>({});
  const [sendErrorByEntity, setSendErrorByEntity] = useState<Record<string, string | null>>({});
  const [recoveredDraft, setRecoveredDraft] = useState<{
    entityId: string;
    text: string;
    seq: number;
  } | null>(null);
  const [draftByEntity, setDraftByEntity] = useState<Record<string, string>>(() =>
    loadPersistedDrafts()
  );
  const [collapsedDoneBanners, setCollapsedDoneBanners] = useState<Record<string, string>>(() =>
    loadCollapsedDoneBanners()
  );
  const [queuedBurstCountByEntity, setQueuedBurstCountByEntity] = useState<Record<string, number>>({});
  const [queuedBurstDeadlineByEntity, setQueuedBurstDeadlineByEntity] = useState<Record<string, number>>({});
  const [queuedBurstPreviewByEntity, setQueuedBurstPreviewByEntity] = useState<Record<string, string>>({});
  const [imeNonce, setImeNonce] = useState(0);
  const [appResumeNonce, setAppResumeNonce] = useState(0);
  const [imageCacheBytes, setImageCacheBytes] = useState(0);
  const [backendStorage, setBackendStorage] = useState<BackendStorageStats | null>(null);
  const [profileSyncStatus, setProfileSyncStatus] = useState<"synced" | "syncing" | "local_only" | "error">(
    "local_only"
  );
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
  const [remoteDevices, setRemoteDevices] = useState<RemoteDeviceCard[]>([]);
  const [selectedRemoteDeviceId, setSelectedRemoteDeviceId] = useState<string | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState<string | null>(null);

  const clientRef = useRef<CatLinkGatewayClient | null>(null);
  const imageCacheRef = useRef<BoundedObjectUrlCache>(new BoundedObjectUrlCache(64, 24 * 1024 * 1024));
  const origImageCacheRef = useRef<BoundedObjectUrlCache>(new BoundedObjectUrlCache(6, 48 * 1024 * 1024));
  const unscaledImageUrlsRef = useRef<Set<string>>(new Set());
  const imageAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const inFlightImagesRef = useRef<Map<string, Promise<string>>>(new Map());
  const inFlightOrigImagesRef = useRef<Map<string, Promise<string>>>(new Map());
  const saveUiTimerRef = useRef<number | null>(null);
  const profileSyncTimerRef = useRef<number | null>(null);
  const bootstrapRetriedRef = useRef(false);
  const selectedEntityRef = useRef<string | null>(null);
  const activeTabRef = useRef<MainNavTab>(activeTab);
  const mobileInChatRef = useRef<boolean>(mobileInChat);
  const msgNotesRef = useRef<Record<string, string>>(loadPersistedMsgNotes());
  const connectionRef = useRef<ConnectionProfile>(connection);
  const personalizationRef = useRef<UiPersonalization>(personalization);
  const presenceRef = useRef<Record<string, EntityPresenceState>>(presenceByEntity);
  const entitiesRef = useRef<DirectoryEntity[]>(entities);
  const messagesByEntityRef = useRef<Record<string, CleanMessageView[]>>(messagesByEntity);
  const lastProfileSyncedAtRef = useRef<number | null>(lastProfileSyncedAtMs);
  const updateCheckResultRef = useRef<UpdateCheckResult | null>(updateCheckResult);
  const updateProgressRef = useRef<UpdateProgressEvent | null>(updateProgress);
  const manualUpdateCheckedRef = useRef(false);
  const lastAutoUpdateCheckRef = useRef(0);
  const lastForegroundSyncRef = useRef(0);
  const lastRemoteDiagPushRef = useRef(0);
  const connectedRef = useRef(false);
  const connectionDetailRef = useRef(connectionDetail);
  const refreshInFlightRef = useRef<Promise<void> | null>(null);
  const autoCrashUploadedRef = useRef(false);
  const backfilledThumbIdsRef = useRef<Set<string>>(new Set());
  const burstQueuesRef = useRef<Map<string, { items: QueuedBurstItem[]; timer: number | null; deadlineMs: number }>>(
    new Map()
  );

  selectedEntityRef.current = selectedEntityId;
  activeTabRef.current = activeTab;
  mobileInChatRef.current = mobileInChat;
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
    installGlobalFrontendErrorHooks();
    markAndroidWebOtaHealthy();
    appendDiagLog("INFO", "BOOT", `platform=${detectPlatform()} version=${APP_FALLBACK_VERSION}`);
  }, []);

  const handleUpdateDraft = useCallback(
    (entityId: string, updater: string | ((prev: string) => string)) => {
      setDraftByEntity((prev) => {
        const next = updateDraftMapEntry(prev, entityId, updater);
        if (next !== prev) {
          savePersistedDrafts(next);
        }
        return next;
      });
    },
    []
  );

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

  const resolvedTheme = useMemo(
    () => resolveThemeBySchedule(personalization.theme_mode, personalization.theme_schedule, new Date(clockTick)),
    [personalization.theme_mode, personalization.theme_schedule, clockTick]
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
  }, [resolvedTheme, personalization]);

  // Sync Android native notification channel sound style whenever preset changes
  useEffect(() => {
    if (!booted) return;
    syncAndroidNotificationSound(personalization.sound_preset || "classic");
  }, [booted, personalization.sound_preset]);

  // 15s clock check & stale presence auto-idle guard (skips background ticks to save battery)
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      const now = Date.now();
      setClockTick(now);
      setPresenceByEntity((prev) => {
        let changed = false;
        const next: Record<string, EntityPresenceState> = {};
        for (const [eid, st] of Object.entries(prev)) {
          const age = now - st.updated_at_ms;
          if ((st.phase === "queued" || st.phase === "thinking" || st.phase === "typing") && age > 95_000) {
            changed = true;
            // Clear custom text on timeout so header shows clean machine/host/workspace metadata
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
        setConnection(conn);
        setPersonalization({
          ...stored.personalization,
          show_right_drawer: isNarrowInit ? false : stored.personalization.show_right_drawer,
        });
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

  const pushProfileSyncNow = useCallback(async (prefs: UiPersonalization) => {
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    setProfileSyncStatus("syncing");
    const res = await client.pushOwnerProfileSync(buildOwnerProfileSyncPayload(prefs));
    if (!res.supported) {
      setProfileSyncStatus("local_only");
    } else if (res.synced) {
      setProfileSyncStatus("synced");
      setLastProfileSyncedAtMs(Date.now());
    } else {
      setProfileSyncStatus("error");
    }
  }, []);

  const updatePersonalization = useCallback(
    (patch: Partial<UiPersonalization>, opts?: { skipCloudSync?: boolean }) => {
      setPersonalization((prev) => {
        const nextUpdatedAt =
          patch.profile_updated_at_ms !== undefined
            ? patch.profile_updated_at_ms
            : opts?.skipCloudSync
              ? prev.profile_updated_at_ms
              : Date.now();
        const next: UiPersonalization = {
          ...prev,
          ...patch,
          profile_updated_at_ms: nextUpdatedAt,
        };
        if (saveUiTimerRef.current !== null) {
          window.clearTimeout(saveUiTimerRef.current);
        }
        saveUiTimerRef.current = window.setTimeout(() => {
          saveUiTimerRef.current = null;
          void saveStoredState({ connection: connectionRef.current, personalization: next });
        }, 220);

        if (opts?.skipCloudSync) {
          if (patch.profile_updated_at_ms !== undefined && profileSyncTimerRef.current !== null) {
            window.clearTimeout(profileSyncTimerRef.current);
            profileSyncTimerRef.current = null;
          }
        } else {
          if (profileSyncTimerRef.current !== null) {
            window.clearTimeout(profileSyncTimerRef.current);
          }
          profileSyncTimerRef.current = window.setTimeout(() => {
            profileSyncTimerRef.current = null;
            void pushProfileSyncNow(next);
          }, 900);
        }
        return next;
      });
    },
    [pushProfileSyncNow]
  );

  useEffect(() => {
    return () => {
      if (saveUiTimerRef.current !== null) window.clearTimeout(saveUiTimerRef.current);
      if (profileSyncTimerRef.current !== null) window.clearTimeout(profileSyncTimerRef.current);
      for (const q of burstQueuesRef.current.values()) {
        if (q.timer !== null) window.clearTimeout(q.timer);
      }
    };
  }, []);

  const clearAllCaches = useCallback(async (options?: { clearUploads?: boolean }) => {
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
    if (clientRef.current?.hasCredentials()) {
      await clientRef.current.clearBackendCache(options);
      const nextStats = await clientRef.current.fetchStorageStats();
      if (nextStats) setBackendStorage(nextStats);
    }
  }, []);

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
        void clearAllCaches().then(() => {
          void pushDesktopNotification("猫猫连线", "已清理图片与临时附件缓存");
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
    const inflight = inFlightImagesRef.current.get(bubbleUrl);
    if (inflight) return inflight;

    const promise = (async () => {
      const controller = new AbortController();
      imageAbortControllersRef.current.add(controller);
      const timer = window.setTimeout(() => controller.abort(), 60_000);
      try {
        const isThumbReq = /[?&]variant=thumb(?:&|$)/i.test(bubbleUrl);
        let resp = await fetch(bubbleUrl, { signal: controller.signal });
        let usedFallbackOriginal = false;

        if (!resp.ok && isThumbReq && (resp.status === 404 || resp.status === 410)) {
          const fallbackUrl = bubbleUrl
            .replace(/([?&])variant=thumb(&?)/i, (_m, sep: string, tail: string) =>
              sep === "?" && tail ? "?" : tail ? sep : ""
            )
            .replace(/[?&]$/, "");
          if (fallbackUrl && fallbackUrl !== bubbleUrl) {
            resp = await fetch(fallbackUrl, { signal: controller.signal });
            usedFallbackOriginal = resp.ok;
          }
        }
        if (!resp.ok) return "";
        const fetchedBlob = await resp.blob();

        // If server already returned a compact persistent thumbnail, store directly to avoid double re-encoding
        const serverVariant = resp.headers.get("x-catlink-variant") || "";
        const alreadyCompactThumb =
          (isThumbReq && !usedFallbackOriginal && fetchedBlob.size <= 320 * 1024) ||
          serverVariant === "thumb";

        let objUrl: string;
        if (alreadyCompactThumb) {
          objUrl = imageCacheRef.current.put(bubbleUrl, fetchedBlob);
          unscaledImageUrlsRef.current.delete(bubbleUrl);
        } else {
          const { blob: thumbBlob, downscaled } = await createBubbleThumbnailBlob(fetchedBlob, 960, 0.88);
          objUrl = imageCacheRef.current.put(bubbleUrl, thumbBlob);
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
        inFlightImagesRef.current.delete(bubbleUrl);
      }
    })();
    inFlightImagesRef.current.set(bubbleUrl, promise);
    return promise;
  }, []);

  const loadOriginalImageUrl = useCallback(async (rawUrl: string): Promise<string> => {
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
    const inflight = inFlightOrigImagesRef.current.get(rawUrl);
    if (inflight) return inflight;

    const promise = (async () => {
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
          } catch {
            // ignore
          }
          return "";
        }
        const origBlob = await resp.blob();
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
        inFlightOrigImagesRef.current.delete(rawUrl);
      }
    })();
    inFlightOrigImagesRef.current.set(rawUrl, promise);
    return promise;
  }, []);

  const handleSaveConnection = useCallback(
    async (next: ConnectionProfile, options?: { forceReconnect?: boolean }) => {
      const prev = connectionRef.current;
      const transportChanged =
        prev.auth_token.trim() !== next.auth_token.trim() ||
        (prev.cluster_secret || "").trim() !== (next.cluster_secret || "").trim() ||
        JSON.stringify(prev.endpoints) !== JSON.stringify(next.endpoints);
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
    []
  );

  const applyRemoteProfile = useCallback(
    (remote: OwnerProfileSyncPayload) => {
      const cur = personalizationRef.current;
      const remoteTs = Number(remote.updated_at_ms || 0);
      const localTs = Number(cur.profile_updated_at_ms || 0);
      if (remoteTs <= localTs) return;

      const safeRemoteAvatars = sanitizeAvatarMap(remote.entity_avatars);
      const safeRemoteOwnerAvatar = sanitizeRasterImageDataUrl(remote.owner_avatar_data_url);
      const safeRemoteStickers = sanitizeStickers(remote.custom_stickers);

      // If migrating from unversioned v0.1 with existing local edits, union once and push back
      const hasLocalMigrationData =
        localTs === 0 &&
        (Object.keys(cur.entity_aliases).length > 0 ||
          Object.keys(cur.entity_avatars).length > 0 ||
          cur.my_contact_ids.length > 0 ||
          cur.custom_stickers.length > 0);

      if (hasLocalMigrationData) {
        updatePersonalization({
          owner_display_name: cur.owner_display_name || remote.owner_display_name,
          owner_avatar_data_url: sanitizeRasterImageDataUrl(cur.owner_avatar_data_url) ?? safeRemoteOwnerAvatar,
          entity_aliases: { ...(remote.entity_aliases || {}), ...cur.entity_aliases },
          entity_avatars: { ...safeRemoteAvatars, ...sanitizeAvatarMap(cur.entity_avatars) },
          entity_notify_modes: { ...(remote.entity_notify_modes || {}), ...cur.entity_notify_modes },
          pinned_entities: Array.from(new Set([...(remote.pinned_entities || []), ...cur.pinned_entities])),
          my_contact_ids: Array.from(new Set([...(remote.my_contact_ids || []), ...cur.my_contact_ids])),
          removed_contact_ids: Array.from(new Set([...(remote.removed_contact_ids || []), ...cur.removed_contact_ids])),
          hidden_from_messages: Array.from(new Set([...(remote.hidden_from_messages || []), ...cur.hidden_from_messages])),
          custom_stickers: [...sanitizeStickers(cur.custom_stickers), ...safeRemoteStickers].slice(0, 60),
        });
        return;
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
          pinned_entities: Array.isArray(remote.pinned_entities) ? remote.pinned_entities : [],
          my_contact_ids: Array.isArray(remote.my_contact_ids) ? remote.my_contact_ids : [],
          removed_contact_ids: Array.isArray(remote.removed_contact_ids) ? remote.removed_contact_ids : [],
          hidden_from_messages: Array.isArray(remote.hidden_from_messages) ? remote.hidden_from_messages : [],
          custom_stickers: safeRemoteStickers,
          theme_mode: remote.theme_mode ?? cur.theme_mode,
          theme_schedule: remote.theme_schedule ?? cur.theme_schedule,
          wallpaper_preset: remote.wallpaper_preset ?? cur.wallpaper_preset,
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
          sound_preset: remote.sound_preset ?? cur.sound_preset,
          send_on_enter: remote.send_on_enter ?? cur.send_on_enter,
          burst_merge_ms: remote.burst_merge_ms ?? cur.burst_merge_ms,
          profile_updated_at_ms: remoteTs,
        },
        { skipCloudSync: true }
      );
      setLastProfileSyncedAtMs(remoteTs);
    },
    [updatePersonalization]
  );

  const refreshDirectoryAndStatus = useCallback(
    async (client: CatLinkGatewayClient, forceDirRefresh = false) => {
      if (!client.hasCredentials()) return;
      if (!forceDirRefresh && refreshInFlightRef.current) {
        return refreshInFlightRef.current;
      }
      let task: Promise<void> | null = null;
      task = (async () => {
        try {
          const [st, dir, storage, syncRes] = await Promise.all([
            client.fetchStatus().catch(async (err) => {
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
              return null;
            }),
            client.fetchDirectory(forceDirRefresh).catch(() => []),
            client.fetchStorageStats().catch(() => null),
            client.fetchOwnerProfileSync().catch(() => ({ supported: false, profile: null })),
          ]);
          if (st) setGatewayStatus(st);
          if (storage) setBackendStorage(storage);
          if (syncRes.supported) {
            setProfileSyncStatus("synced");
            if (syncRes.profile) {
              applyRemoteProfile(syncRes.profile);
              if (!lastProfileSyncedAtRef.current && syncRes.profile.updated_at_ms) {
                setLastProfileSyncedAtMs(syncRes.profile.updated_at_ms);
              }
            }
          } else {
            setProfileSyncStatus("local_only");
          }
          if (dir.length > 0) {
            setEntities((prev) => {
              const prevUnread = new Map(prev.map((e) => [e.entity_id, e.unread_count ?? 0]));
              return dir.map((item) => ({
                ...item,
                unread_count:
                  item.entity_id === TRANSFER_ENTITY_ID
                    ? 0
                    : item.unread_count ?? prevUnread.get(item.entity_id) ?? 0,
              }));
            });
            if (!selectedEntityRef.current && dir[0]) {
              setSelectedEntityId(dir[0].entity_id);
            }
          }
        } catch {
          // ignore transient error
        } finally {
          if (refreshInFlightRef.current === task) {
            refreshInFlightRef.current = null;
          }
        }
      })();
      if (!forceDirRefresh) {
        refreshInFlightRef.current = task;
      }
      return task;
    },
    [applyRemoteProfile]
  );

  const cacheResolvedTitleFromMessage = useCallback(
    (eid: string, msg: CleanMessageView) => {
      if (!eid.startsWith("conv:")) return;
      const isSelf =
        msg.origin_kind === "human_owner" || msg.from_peer === connectionRef.current.owner_peer_id;
      if (isSelf) return;
      const candidate = msg.sender_display?.title?.trim();
      if (!candidate || candidate === "主人" || looksLikeRawConversationId(candidate)) return;
      const prev = personalizationRef.current.resolved_titles?.[eid];
      if (prev !== candidate) {
        updatePersonalization(
          { resolved_titles: { ...personalizationRef.current.resolved_titles, [eid]: candidate } },
          { skipCloudSync: true }
        );
      }
    },
    [updatePersonalization]
  );

  const loadMessagesForEntity = useCallback(
    async (entityId: string, beforeCursor?: number) => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      if (beforeCursor !== undefined) setLoadingMore(true);
      try {
        const boardMatch = /^board:([^:]+):(.+)$/.exec(entityId);
        if (boardMatch && beforeCursor === undefined) {
          try {
            const res = await client.fetchBoardPosts(boardMatch[1], boardMatch[2], 0, 50);
            const rawPosts = res.posts || res.items || [];
            if (rawPosts.length > 0) {
              const converted: CleanMessageView[] = rawPosts.map((p, idx) => {
                const rawPost = p as unknown as Record<string, unknown>;
                const rawMeta =
                  rawPost.meta && typeof rawPost.meta === "object"
                    ? (rawPost.meta as Record<string, unknown>)
                    : undefined;
                const ownerPeer = connectionRef.current.owner_peer_id;
                const ownerName = (personalizationRef.current.owner_display_name || "主人").trim();
                const authorRole = String(
                  rawPost.origin_kind || rawPost.author_role || rawPost.author_kind || ""
                ).toLowerCase();
                const authorPeer = String(
                  rawPost.author_peer || rawPost.from_peer || rawPost.author_id || ""
                );
                const isSelfPost =
                  authorRole === "human_owner" ||
                  authorRole === "owner" ||
                  (Boolean(ownerPeer) && authorPeer === ownerPeer) ||
                  p.author_title === "主人" ||
                  (Boolean(ownerName) && p.author_title === ownerName);
                const topMentions = Array.isArray(rawPost.mentions) ? rawPost.mentions : undefined;
                const topContextRefs = Array.isArray(rawPost.context_refs)
                  ? rawPost.context_refs
                  : undefined;
                return {
                  msg_id: p.post_id || `board_${boardMatch[2]}_${p.seq ?? p.floor ?? idx}`,
                  target_entity: entityId,
                  from_peer: isSelfPost ? ownerPeer || "P_owner" : p.author_title || "成员",
                  from_machine: p.author_machine || boardMatch[1],
                  origin_kind: isSelfPost ? "human_owner" : "agent_peer",
                  created_at_ms: p.created_at_ms || (p.created_at ? Date.parse(p.created_at) : Date.now()),
                  local_cursor_seq: p.seq ?? p.floor ?? idx + 1,
                  op: "board_post",
                  recipients: [entityId],
                  floor_number: p.floor ?? p.seq ?? idx + 1,
                  body: p.body || "",
                  meta: {
                    ...(rawMeta || {}),
                    ...(p.attachments ? { attachments: p.attachments } : {}),
                    ...(topMentions && !rawMeta?.mentions ? { mentions: topMentions } : {}),
                    ...(topContextRefs && !rawMeta?.context_refs
                      ? { context_refs: topContextRefs }
                      : {}),
                  },
                  sender_display: {
                    title: isSelfPost ? ownerName || "主人" : p.author_title || "协作板成员",
                    host: p.author_host || (isSelfPost ? "owner" : "board"),
                    machine_id: p.author_machine || boardMatch[1],
                  },
                  states: [],
                };
              });
              setMessagesByEntity((prev) => ({ ...prev, [entityId]: converted }));
              setHasMoreByEntity((prev) => ({ ...prev, [entityId]: false }));
              return;
            }
          } catch {
            // fall back to generic ring messages
          }
        }

        const res = await client.fetchMessages({
          target_entity: entityId === "owner:inbox" ? "P_owner" : entityId,
          before_cursor: beforeCursor,
          latest: beforeCursor === undefined,
          limit: 50,
          order: "asc",
        });
        const rawFetched = res.messages || [];
        const fetched =
          entityId === "owner:inbox"
            ? rawFetched.filter((m) => !shouldFilterOutOfInbox(m))
            : rawFetched;
        for (const m of fetched) {
          cacheResolvedTitleFromMessage(entityId, m);
          if (Array.isArray(m.states)) {
            for (const s of m.states) {
              if (isMeaningfulStateNote(s.note)) {
                msgNotesRef.current = persistMsgNote(msgNotesRef.current, m.msg_id, s.note!);
              }
            }
          }
        }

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
            const enriched = mergeMessageWithCachedNote(
              existingById.get(m.msg_id),
              m,
              msgNotesRef.current[m.msg_id]
            );
            mergedMap.set(m.msg_id, enriched);
          }
          const sorted = Array.from(mergedMap.values()).sort(
            (a, b) => a.created_at_ms - b.created_at_ms
          );
          return { ...prev, [entityId]: sorted };
        });
        const maxCursor = rawFetched.reduce(
          (acc, m) => Math.max(acc, m.local_cursor_seq ?? 0),
          res.newest_cursor || res.next_cursor || 0
        );
        if (maxCursor > 0 && isActivelyViewingEntity(entityId)) {
          void client.markRead(entityId, maxCursor);
        }
      } catch {
        // Ignore transient offline/timeout errors so reconnect bursts do not emit unhandled rejections
      } finally {
        if (beforeCursor !== undefined) setLoadingMore(false);
      }
    },
    [cacheResolvedTitleFromMessage, isActivelyViewingEntity]
  );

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

    const offConn = client.onConnectionChange((isOk, detail) => {
      setConnected(isOk);
      setConnectionDetail(detail);
      if (isOk) {
        void refreshDirectoryAndStatus(client);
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
        setGatewayStatus(ev.data as GatewayStatusSnapshot);
        void refreshDirectoryAndStatus(client);
      } else if ((ev.type === "message" || ev.type === "owner_notification") && ev.data) {
        const msg = ev.data as CleanMessageView;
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

        let duplicateMsg = false;
        setMessagesByEntity((prev) => {
          const list = prev[eid] || [];
          if (list.some((m) => m.msg_id === msg.msg_id)) {
            duplicateMsg = true;
            return prev;
          }
          return {
            ...prev,
            [eid]: [...list, msg].sort((a, b) => a.created_at_ms - b.created_at_ms),
          };
        });
        if (duplicateMsg) return;

        const isSelf =
          msg.origin_kind === "human_owner" || msg.from_peer === connectionRef.current.owner_peer_id;
        if (!isSelf) {
          setPresenceByEntity((prev) => {
            if (!prev[eid]) return prev;
            const copy = { ...prev };
            delete copy[eid];
            return copy;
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
        if (isViewing && !isSelf && (msg.local_cursor_seq ?? 0) > 0) {
          void client.markRead(eid, msg.local_cursor_seq!);
        }

        setEntities((prev) => {
          const exists = prev.some((e) => e.entity_id === eid);
          if (!exists) {
            const coords = parseEntityCoordinates({
              entity_id: eid,
              machine_id: msg.sender_display?.machine_id || msg.from_machine,
              host: msg.sender_display?.host,
            });
            return [
              {
                entity_id: eid,
                title:
                  eid === TRANSFER_ENTITY_ID
                    ? "文件传输助手"
                    : eid === "owner:inbox"
                      ? "主人通知收件箱"
                      : msg.sender_display?.title || eid,
                kind:
                  eid === TRANSFER_ENTITY_ID
                    ? "transfer"
                    : eid === "owner:inbox"
                      ? "inbox"
                      : eid.startsWith("L_board") || eid.startsWith("board:")
                        ? "board"
                        : "conversation",
                machine_id: coords.machine_id,
                host: coords.host,
                conversation_id: coords.conversation_id,
                board_id: coords.board_id,
                online: true,
                unread_count: shouldCountUnread ? 1 : 0,
                last_preview: msg.body || "[附件]",
                last_activity_ms: msg.created_at_ms,
              },
              ...prev,
            ];
          }
          return prev.map((e) =>
            e.entity_id === eid
              ? {
                  ...e,
                  last_preview: msg.body || "[附件]",
                  last_activity_ms: msg.created_at_ms,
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
          const title =
            personalizationRef.current.entity_aliases?.[eid] ||
            msg.sender_display?.title ||
            msg.from_peer;
          const bodyText = personalizationRef.current.show_notif_preview
            ? msg.body || "收到一条新附件消息"
            : "收到一条新消息";
          if (personalizationRef.current.sound_enabled) {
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
        if (st.msg_id && isMeaningfulStateNote(st.note)) {
          msgNotesRef.current = persistMsgNote(msgNotesRef.current, st.msg_id, st.note!);
        }
        const effectiveState: StateTrackEntry =
          st.msg_id && !isMeaningfulStateNote(st.note) && msgNotesRef.current[st.msg_id]
            ? { ...st, note: msgNotesRef.current[st.msg_id] }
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
            const nextState = reducePresenceFromStateUpdate(cur, st, now);
            if (!nextState || nextState === cur) return prev;
            return {
              ...prev,
              [targetEid]: nextState,
            };
          });
        }
      } else if (ev.type === "presence_update" && ev.data) {
        const d = ev.data as {
          entity_id?: string;
          phase?: EntityPresenceState["phase"];
          text?: string;
          updated_at_ms?: number;
        };
        if (d.entity_id && d.entity_id !== TRANSFER_ENTITY_ID && d.phase) {
          setPresenceByEntity((prev) => {
            const cur = prev[d.entity_id!];
            const nextState = reducePresenceFromPresenceUpdate(
              cur,
              {
                phase: d.phase!,
                text: d.text,
                updated_at_ms: d.updated_at_ms,
              },
              Date.now()
            );
            if (nextState === cur) return prev;
            return {
              ...prev,
              [d.entity_id!]: nextState,
            };
          });
        }
      } else if (ev.type === "profile_sync" && ev.data) {
        const raw = ev.data as { profile?: OwnerProfileSyncPayload } & Partial<OwnerProfileSyncPayload>;
        const payload = raw.profile || (raw as OwnerProfileSyncPayload);
        if (payload && typeof payload === "object") {
          applyRemoteProfile(payload);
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
            const cur = connectionRef.current;
            const nextMuted = d.muted
              ? Array.from(new Set([...cur.muted_entities, eid]))
              : cur.muted_entities.filter((id) => id !== eid);
            const nextConn = { ...cur, muted_entities: nextMuted };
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
        }
      } else if (
        ev.type === "directory_updated" ||
        ev.type === "topology_updated" ||
        ev.type === "drain_notice" ||
        ev.type === "peer_presence" ||
        ev.type === "bridge_ready"
      ) {
        void refreshDirectoryAndStatus(client);
      } else if (ev.type === "open_entity" && ev.data) {
        const d = ev.data as { entity_id?: string };
        if (d.entity_id) {
          setActiveTab("messages");
          setSelectedEntityId(d.entity_id === "P_owner" ? "owner:inbox" : d.entity_id);
          setMobileInChat(true);
        }
      } else if (ev.type === "open_pairing_uri" && ev.data) {
        const d = ev.data as { uri?: string };
        if (d.uri) {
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
      } else if (ev.type === "update_progress" && ev.data) {
        const normalized = normalizeUpdateProgress(ev.data);
        if (normalized) {
          setUpdateProgress(normalized);
        }
      } else if (ev.type === "ime_changed" && ev.data) {
        const d = ev.data as { visible?: boolean };
        if (d.visible) {
          setImeNonce((n) => n + 1);
        }
      } else if (ev.type === "app_resumed") {
        setAppResumeNonce((n) => n + 1);
        triggerSilentUpdateCheckIfDue(120_000);
        if (connectedRef.current) {
          const curEid = selectedEntityRef.current;
          if (curEid) {
            void loadMessagesForEntity(curEid);
          }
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
    } else {
      if (detectPlatform() === "android") {
        // Ensure Android native event bridge (update_progress / pairing URI) is mounted even before pairing
        client.connectRealtime();
      }
      setConnected(false);
      setConnectionDetail("待配对");
    }

    return () => {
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
    loadMessagesForEntity,
    cacheResolvedTitleFromMessage,
    applyRemoteProfile,
    updatePersonalization,
    handleSaveConnection,
    isActivelyViewingEntity,
    triggerSilentUpdateCheckIfDue,
    handleSyncDiagnosticLogs,
  ]);

  // Catch up active conversation & directory whenever app returns to foreground or network recovers
  useEffect(() => {
    if (!booted) return;
    let onlineFallbackTimer: number | null = null;
    const handleResumeSync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const now = Date.now();
      if (now - lastForegroundSyncRef.current < 2000) return;
      lastForegroundSyncRef.current = now;
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      if (!connectedRef.current) {
        appendDiagLog("INFO", "RESUME", "foreground resumed while disconnected -> forcing reconnect");
        client.forceReconnect("foreground_resume");
        triggerSilentUpdateCheckIfDue(120_000);
        return;
      }
      void refreshDirectoryAndStatus(client);
      const curEid = selectedEntityRef.current;
      if (curEid) {
        if (isActivelyViewingEntity(curEid)) {
          setEntities((prev) =>
            prev.map((e) => (e.entity_id === curEid ? { ...e, unread_count: 0 } : e))
          );
        }
        void loadMessagesForEntity(curEid);
      }
      // Also re-check for updates on foreground resume if >= 2 min since last check
      triggerSilentUpdateCheckIfDue(120_000);
    };
    const handleOnline = () => {
      appendDiagLog("INFO", "NET", "browser/system online event fired");
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      if (detectPlatform() === "android") {
        // On Android, native ConnectivityManager.NetworkCallback drives the primary instant transition;
        // only fall back to JS forceReconnect if still disconnected after 1.5s to avoid double-resetting 5G.
        if (onlineFallbackTimer !== null) window.clearTimeout(onlineFallbackTimer);
        onlineFallbackTimer = window.setTimeout(() => {
          onlineFallbackTimer = null;
          if (clientRef.current === client && !connectedRef.current) {
            client.forceReconnect("android_online_fallback");
          }
          if (clientRef.current === client) {
            void refreshDirectoryAndStatus(client);
            const curEid = selectedEntityRef.current;
            if (curEid) void loadMessagesForEntity(curEid);
          }
        }, 1500);
        return;
      }
      client.forceReconnect("system_online");
      window.setTimeout(() => {
        if (clientRef.current === client) {
          void refreshDirectoryAndStatus(client);
          const curEid = selectedEntityRef.current;
          if (curEid) void loadMessagesForEntity(curEid);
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
  }, [booted, loadMessagesForEntity, refreshDirectoryAndStatus, isActivelyViewingEntity, triggerSilentUpdateCheckIfDue]);

  // Load messages and mark read ONLY when the user genuinely enters/views the conversation
  useEffect(() => {
    if (!selectedEntityId) return;
    if (isActivelyViewingEntity(selectedEntityId)) {
      setEntities((prev) =>
        prev.map((e) => (e.entity_id === selectedEntityId ? { ...e, unread_count: 0 } : e))
      );
      void loadMessagesForEntity(selectedEntityId);
    } else if (!messagesByEntityRef.current[selectedEntityId]) {
      void loadMessagesForEntity(selectedEntityId);
    }
  }, [selectedEntityId, mobileInChat, activeTab, loadMessagesForEntity, isActivelyViewingEntity]);

  // Keep Android native active-entity suppression strictly aligned with whether the user is actively viewing that chat
  useEffect(() => {
    const viewingChat =
      (activeTab === "messages" || activeTab === "boards") &&
      Boolean(selectedEntityId) &&
      (detectPlatform() !== "android" || mobileInChat);
    notifyActiveEntityToNative(viewingChat && selectedEntityId ? selectedEntityId : "");
  }, [activeTab, mobileInChat, selectedEntityId]);

  // Refresh remote control device cards whenever entering the Devices tab
  useEffect(() => {
    if (activeTab !== "devices") return;
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    let alive = true;
    void client.fetchRemoteDevices().then((res) => {
      if (alive && res.supported && res.ok) {
        setRemoteDevices(res.devices);
      }
    });
    return () => {
      alive = false;
    };
  }, [activeTab, connected]);

  const handleLaunchRemoteDesktop = useCallback(
    async (
      device: RemoteDeviceCard,
      prefs: RemoteSessionPrefs,
      override?: { viewOnly?: boolean }
    ) => {
      if (detectPlatform() !== "android") {
        setRemoteError("当前电脑端仅支持作为被控主机与控制面板，请在安卓手机版 CatLink 内一键进入高刷远控桌面");
        return;
      }
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) {
        setRemoteError("当前尚未连接猫猫连线网关，请先确保在线");
        return;
      }
      setRemoteBusy(true);
      setRemoteError(null);
      try {
        const androidConn = getAndroidConnectionState();
        const preferRelay =
          androidConn?.mode === "cloud_5g" ||
          (!androidConn?.lan_connected &&
            Boolean(androidConn?.cloud_5g_connected || androidConn?.has_wifi === false));
        const effectiveTransport =
          prefs.transport_pref === "lan"
            ? "lan"
            : prefs.transport_pref === "relay_443" || prefs.transport_pref === "p2p"
              ? "relay_443"
              : preferRelay
                ? "relay_443"
                : "lan";
        const bitrateKbps = resolveEffectiveBitrateKbps(prefs, effectiveTransport);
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

        const prepared = await client.prepareRemoteSession({
          device_id: device.device_id,
          display_mode: prefs.display_mode,
          width: reqWidth,
          height: reqHeight,
          fps: prefs.fps,
          bitrate_kbps: bitrateKbps,
          transport: effectiveTransport,
        });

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

        const hostAddress =
          effectiveTransport === "relay_443"
            ? relayEp?.host || lanEp?.host || device.lan_hosts?.[0] || ""
            : lanEp?.host || device.lan_hosts?.[0] || relayEp?.host || "";

        if (!hostAddress) {
          setRemoteError("未获取到可用远控地址，请先点击「立即对账」并确认目标电脑在线");
          return;
        }
        if (effectiveTransport === "relay_443") {
          if (!relayEp?.host || !relayEp?.cert_sha256 || !prepared.ticket) {
            setRemoteError("当前 5G 中继节点信息不完整（缺少钉扎指纹或票据），请先点击「立即对账」重试");
            return;
          }
          if (prepared.relay_tunnel && !prepared.relay_tunnel.spawned) {
            setRemoteError(
              `主机 5G 中继隧道未就绪（${prepared.relay_tunnel.reason || "spawn_failed"}），请稍后重试`
            );
            return;
          }
        }

        const primaryW = primaryDisp?.width || 2560;
        const primaryH = primaryDisp?.height || 1600;

        const launchRes = launchAndroidRemoteSession({
          device_id: device.device_id,
          device_name: prepared.host_name || device.name,
          host_address: hostAddress,
          https_port: prepared.apollo_https_port || lanEp?.https_port || 47984,
          http_port: prepared.apollo_http_port || lanEp?.http_port || 47989,
          session_id: prepared.session_id,
          ticket: prepared.ticket,
          transport: effectiveTransport,
          display_mode: prepared.display_mode || prefs.display_mode,
          width: prepared.width || reqWidth,
          height: prepared.height || reqHeight,
          primary_width: primaryW,
          primary_height: primaryH,
          fps: prepared.fps || prefs.fps,
          bitrate_kbps: prepared.bitrate_kbps || bitrateKbps,
          prefer_hevc: prefs.prefer_hevc,
          audio_enabled: prefs.audio_enabled,
          view_only: override?.viewOnly ?? prefs.view_only,
          touch_mode: prefs.touch_mode,
          virtual_mouse_enabled: prefs.virtual_mouse_enabled,
          clipboard_auto_sync: prefs.clipboard_auto_sync,
          rail_dock: prefs.rail_dock,
          relay_host: relayEp?.host || "",
          relay_port: relayEp?.https_port || 443,
          relay_sni: relayEp?.sni || "catremote-v1.internal",
          relay_cert_sha256: relayEp?.cert_sha256 || "",
          relay_node_id: relayEp?.node_id || "",
        });
        if (!launchRes.ok && launchRes.error) {
          setRemoteError(launchRes.error);
        }
        const refreshed = await client.fetchRemoteDevices();
        if (refreshed.supported && refreshed.ok) setRemoteDevices(refreshed.devices);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err || "建立远控会话失败");
        setRemoteError(
          /404|NOT_FOUND/i.test(msg)
            ? "底座远控控制面正在上线中，待底座热切完成后即可一键进入高刷桌面"
            : msg
        );
      } finally {
        setRemoteBusy(false);
      }
    },
    []
  );

  const handleStopRemoteSession = useCallback(async (_device: RemoteDeviceCard) => {
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    setRemoteBusy(true);
    setRemoteError(null);
    try {
      // Omit session_id so Bridge clears all active/orphaned remote sessions and releases GPU immediately
      await client.stopRemoteSession({
        immediate: true,
        idle_shutdown_sec: 0,
      });
      const refreshed = await client.fetchRemoteDevices();
      if (refreshed.supported && refreshed.ok) setRemoteDevices(refreshed.devices);
    } finally {
      setRemoteBusy(false);
    }
  }, []);

  // Refresh live backend storage stats when opening Settings or Appearance so transfer/cache quotas are always up-to-date
  useEffect(() => {
    if (activeTab !== "settings" && activeTab !== "appearance") return;
    const client = clientRef.current;
    if (!client || !client.hasCredentials()) return;
    void client
      .fetchStorageStats()
      .then((st) => {
        if (st) setBackendStorage(st);
      })
      .catch(() => null);
  }, [activeTab]);

  // Android hardware/gesture back button handling (ordered stack: base priority 0 < modals/sheets)
  useEffect(() => {
    return registerCatLinkBackHandler(() => {
      if (activeTab === "devices" && selectedRemoteDeviceId) {
        setSelectedRemoteDeviceId(null);
        setRemoteError(null);
        return true;
      }
      if (mobileInChat) {
        setMobileInChat(false);
        return true;
      }
      if (inAssistantView) {
        setInAssistantView(false);
        return true;
      }
      if (activeTab !== "messages") {
        setActiveTab("messages");
        return true;
      }
      return false;
    }, 0);
  }, [mobileInChat, inAssistantView, activeTab, selectedRemoteDeviceId]);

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
    };
  }, []);

  const selectedEntity = useMemo(
    () => entities.find((e) => e.entity_id === selectedEntityId) || null,
    [entities, selectedEntityId]
  );
  const currentMessages = selectedEntityId ? messagesByEntity[selectedEntityId] || [] : [];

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
      await clientRef.current?.updateConversationPref(eid, { muted: willMute });
    },
    [handleSaveConnection, updatePersonalization]
  );

  const handleTogglePin = useCallback(
    (eid: string) => {
      const cur = personalizationRef.current.pinned_entities;
      const exists = cur.includes(eid);
      const next = exists ? cur.filter((id) => id !== eid) : [eid, ...cur];
      updatePersonalization({ pinned_entities: next });
      void clientRef.current?.updateConversationPref(eid, { pinned: !exists });
    },
    [updatePersonalization]
  );

  const handleRenameAlias = useCallback(
    (eid: string, alias: string) => {
      const trimmed = alias.trim();
      const nextMap = { ...personalizationRef.current.entity_aliases };
      if (trimmed) nextMap[eid] = trimmed;
      else delete nextMap[eid];
      updatePersonalization({ entity_aliases: nextMap });
    },
    [updatePersonalization]
  );

  const handleToggleMyContact = useCallback(
    (eid: string, add: boolean) => {
      const curMy = personalizationRef.current.my_contact_ids;
      const curRemoved = personalizationRef.current.removed_contact_ids;
      if (add) {
        updatePersonalization({
          my_contact_ids: Array.from(new Set([...curMy, eid])),
          removed_contact_ids: curRemoved.filter((id) => id !== eid),
        });
      } else {
        updatePersonalization({
          my_contact_ids: curMy.filter((id) => id !== eid),
          removed_contact_ids: Array.from(new Set([...curRemoved, eid])),
        });
      }
    },
    [updatePersonalization]
  );

  const handleHideFromMessages = useCallback(
    (eid: string) => {
      const nextHidden = Array.from(new Set([...personalizationRef.current.hidden_from_messages, eid]));
      updatePersonalization({ hidden_from_messages: nextHidden });
      if (selectedEntityRef.current === eid) {
        setMobileInChat(false);
        const fallback = entitiesRef.current.find(
          (e) => e.entity_id !== eid && !nextHidden.includes(e.entity_id)
        );
        setSelectedEntityId(fallback ? fallback.entity_id : null);
      }
    },
    [updatePersonalization]
  );

  const dispatchSendBatch = useCallback(
    async (entityId: string, items: QueuedBurstItem[], recoverOnError = false) => {
      const client = clientRef.current;
      if (!client || items.length === 0) return;
      const mergedBody = items
        .map((i) => i.body.trim())
        .filter(Boolean)
        .join("\n");
      setSendingCountByEntity((prev) => ({ ...prev, [entityId]: (prev[entityId] || 0) + 1 }));
      setSendErrorByEntity((prev) => ({ ...prev, [entityId]: null }));
      try {
        const boardMatch = /^board:([^:]+):(.+)$/.exec(entityId);
        const mergedFileIds = items.flatMap((i) => i.file_ids);
        const mergedContextRefs = items.flatMap((i) => i.context_refs || []);
        const mergedMentions = Array.from(new Set(items.flatMap((i) => i.mentions || [])));
        const firstReply = items.find((i) => i.in_reply_to)?.in_reply_to ?? null;
        const firstBundleRef = items.find((i) => i.bundle_ref)?.bundle_ref ?? null;
        const mergedMeta: Record<string, unknown> = {};
        for (const it of items) {
          if (it.meta) Object.assign(mergedMeta, it.meta);
        }
        if (mergedContextRefs.length > 0) {
          mergedMeta.context_refs = mergedContextRefs;
        }
        if (mergedMentions.length > 0) {
          mergedMeta.mentions = mergedMentions;
        }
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
          const fallbackBoardBody =
            mergedBody ||
            (mergedMentions.length > 0 && mergedFileIds.length === 0 && mergedContextRefs.length === 0
              ? mergedMentions.map((m) => `@${m}`).join(" ")
              : mergedContextRefs.length > 0 && mergedFileIds.length === 0
                ? "（上下文引用）"
                : "（附件消息）");
          await client.postBoardMessage(boardMatch[1], boardMatch[2], {
            body: fallbackBoardBody,
            mentions: mergedMentions.length > 0 ? mergedMentions : undefined,
            file_ids: mergedFileIds,
            context_refs: mergedContextRefs.length > 0 ? mergedContextRefs : undefined,
            client_post_id: `catlink_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
          });
          await loadMessagesForEntity(entityId);
          return;
        }

        const res = await client.sendMessage({
          target_entity: entityId === "owner:inbox" ? "P_owner" : entityId,
          body: mergedBody,
          in_reply_to: firstReply,
          file_ids: mergedFileIds,
          context_refs: mergedContextRefs.length > 0 ? mergedContextRefs : undefined,
          bundle_ref: firstBundleRef,
          meta: Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined,
          dedupe_key: `catlink_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        });
        if (entityId === TRANSFER_ENTITY_ID) {
          void client.fetchStorageStats().then((st) => {
            if (st) setBackendStorage(st);
          });
        }
        if (res.message) {
          const finalMsg: CleanMessageView = {
            ...res.message,
            meta: { ...(res.message.meta || {}), ...mergedMeta },
          };
          setMessagesByEntity((prev) => {
            const list = prev[entityId] || [];
            if (list.some((m) => m.msg_id === finalMsg.msg_id)) return prev;
            return { ...prev, [entityId]: [...list, finalMsg] };
          });
          setEntities((prev) =>
            prev.map((e) =>
              e.entity_id === entityId
                ? {
                    ...e,
                    last_preview: finalMsg.body || "[附件]",
                    last_activity_ms: finalMsg.created_at_ms,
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
      } catch (err) {
        const msg = err instanceof Error ? err.message : "消息发送失败，请检查网络连接";
        setSendErrorByEntity((prev) => ({ ...prev, [entityId]: `发送失败：${msg}` }));
        if (recoverOnError && mergedBody) {
          setRecoveredDraft({ entityId, text: mergedBody, seq: Date.now() });
        }
        if (!recoverOnError) {
          throw err;
        }
      } finally {
        setSendingCountByEntity((prev) => ({
          ...prev,
          [entityId]: Math.max(0, (prev[entityId] || 1) - 1),
        }));
      }
    },
    [loadMessagesForEntity, updatePersonalization]
  );

  const handleFlushBurstQueue = useCallback(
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
      void dispatchSendBatch(eid, curQ.items, true);
    },
    [dispatchSendBatch]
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
      const mergedText = curQ.items
        .map((it) => it.body.trim())
        .filter(Boolean)
        .join("\n");
      if (mergedText) {
        handleUpdateDraft(eid, (existing) =>
          existing.trim() ? `${mergedText}\n${existing}` : mergedText
        );
      }
    },
    [handleUpdateDraft]
  );

  const handleDisableBurstAndFlush = useCallback(
    (eid: string) => {
      handleFlushBurstQueue(eid);
      updatePersonalization({ burst_merge_ms: 0 });
    },
    [handleFlushBurstQueue, updatePersonalization]
  );

  const handleSendMessage = useCallback(
    async (payload: QueuedBurstItem) => {
      const eid = payload.target_entity_id || selectedEntityRef.current;
      if (!eid || !clientRef.current) return;
      const mergeMs = personalizationRef.current.burst_merge_ms;
      const hasImmediateMedia =
        payload.file_ids.length > 0 ||
        Boolean(payload.context_refs && payload.context_refs.length > 0) ||
        Boolean(payload.mentions && payload.mentions.length > 0) ||
        Boolean(payload.meta?.sticker) ||
        Boolean(payload.meta?.voice) ||
        eid === TRANSFER_ENTITY_ID ||
        eid.startsWith("board:");

      if (mergeMs <= 0 || hasImmediateMedia) {
        const existingQueue = burstQueuesRef.current.get(eid);
        if (existingQueue && existingQueue.items.length > 0) {
          if (existingQueue.timer !== null) window.clearTimeout(existingQueue.timer);
          const flushed = [...existingQueue.items, payload];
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
          await dispatchSendBatch(eid, flushed, false);
        } else {
          await dispatchSendBatch(eid, [payload], false);
        }
        return;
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
        const curQ = burstQueuesRef.current.get(eid);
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
        if (curQ && curQ.items.length > 0) {
          void dispatchSendBatch(eid, curQ.items, true);
        }
      }, mergeMs);
      burstQueuesRef.current.set(eid, q);
    },
    [dispatchSendBatch]
  );

  const buildFileUrl = useCallback(
    (fid: string, variant?: "original" | "thumb") =>
      clientRef.current ? clientRef.current.buildFileUrl(fid, variant) : "",
    []
  );

  const buildEntryUrl = useCallback(
    (bid: string, name: string) =>
      clientRef.current ? clientRef.current.buildBundleEntryUrl(bid, name) : "",
    []
  );

  const handleFetchTransferItems = useCallback(async (): Promise<TransferItem[]> => {
    const client = clientRef.current;
    if (client && client.hasCredentials()) {
      const res = await client.fetchTransferItemsResult(50);
      if (res.supported) return res.items;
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
        });
      }
    }
    return derived.slice(0, 50);
  }, []);

  const handleFetchBoardMembers = useCallback(
    async (machineId: string, boardId: string): Promise<BoardMemberInfo[]> => {
      const existing = entitiesRef.current.find(
        (e) => e.entity_id === `board:${machineId}:${boardId}`
      );
      if (existing?.members && existing.members.length > 0) {
        return existing.members;
      }
      const client = clientRef.current;
      if (client && client.hasCredentials()) {
        const fetched = await client.fetchBoardMembers(machineId, boardId);
        if (fetched.length > 0) return fetched;
      }
      return [];
    },
    []
  );

  const handleFetchConversationMessages = useCallback(
    async (targetEid: string): Promise<CleanMessageView[]> => {
      const cached = messagesByEntityRef.current[targetEid];
      if (cached && cached.length > 0) return cached;
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return [];
      const boardMatch = /^board:([^:]+):(.+)$/.exec(targetEid);
      if (boardMatch) {
        const res = await client.fetchBoardPosts(boardMatch[1], boardMatch[2], 0, 20);
        const rawPosts = res.posts || res.items || [];
        return rawPosts.map((p, idx) => ({
          msg_id: p.post_id || `board_${boardMatch[2]}_${p.seq ?? p.floor ?? idx}`,
          target_entity: targetEid,
          from_peer: p.author_title || "成员",
          from_machine: p.author_machine || boardMatch[1],
          origin_kind: p.author_title === "主人" ? "human_owner" : "agent_peer",
          created_at_ms: p.created_at_ms || (p.created_at ? Date.parse(p.created_at) : Date.now()),
          local_cursor_seq: p.seq ?? p.floor ?? idx + 1,
          op: "board_post",
          recipients: [targetEid],
          floor_number: p.floor ?? p.seq ?? idx + 1,
          body: p.body || "",
          meta: p.attachments ? { attachments: p.attachments } : {},
          sender_display: {
            title: p.author_title || "协作板成员",
            host: p.author_host || "board",
            machine_id: p.author_machine || boardMatch[1],
          },
          states: [],
        }));
      }
      const res = await client.fetchMessages({
        target_entity: targetEid === "owner:inbox" ? "P_owner" : targetEid,
        latest: true,
        limit: 20,
        order: "asc",
      });
      return res.messages || [];
    },
    []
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
      setInAssistantView(false);
      if (!entitiesRef.current.some((e) => e.entity_id === targetEid)) {
        const coords = parseEntityCoordinates({
          entity_id: targetEid,
          machine_id: fallbackRef?.machine_id,
          host: fallbackRef?.host,
          conversation_id: fallbackRef?.conversation_id,
        });
        const fallbackEntity: DirectoryEntity = {
          entity_id: targetEid,
          title:
            targetEid === TRANSFER_ENTITY_ID
              ? "文件传输助手"
              : targetEid === "owner:inbox"
                ? "主人通知收件箱"
                : fallbackRef?.title || targetEid,
          kind:
            targetEid === TRANSFER_ENTITY_ID
              ? "transfer"
              : targetEid === "owner:inbox"
                ? "inbox"
                : targetEid.startsWith("board:") || targetEid.startsWith("L_board")
                  ? "board"
                  : "conversation",
          machine_id: coords.machine_id,
          host: coords.host,
          conversation_id: coords.conversation_id,
          board_id: coords.board_id,
          workspace: fallbackRef?.workspace,
          unread_count: 0,
        };
        setEntities((prev) =>
          prev.some((e) => e.entity_id === targetEid) ? prev : [fallbackEntity, ...prev]
        );
      }
      setActiveTab("messages");
      setSelectedEntityId(targetEid);
      setMobileInChat(true);
    },
    [updatePersonalization]
  );

  const handleUploadFile = useCallback(
    async (
      file: File | Blob,
      explicitName?: string,
      options?: { scope?: "uploads" | "transfer" }
    ) => {
      if (!clientRef.current) throw new Error("网关未初始化");
      const uploaded = await clientRef.current.uploadFile(file, explicitName, options);
      const mime = (uploaded.mime_type || file.type || "").toLowerCase();
      const fname = explicitName || uploaded.name || "";
      const isRasterImg =
        (mime.startsWith("image/") && !mime.includes("svg")) ||
        /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(fname);
      if (isRasterImg && uploaded.file_id && clientRef.current) {
        const client = clientRef.current;
        void createPersistentThumbBlob(file)
          .then((thumbBlob) => (thumbBlob ? client.uploadFileThumbnail(uploaded.file_id, thumbBlob) : false))
          .catch(() => {
            // best-effort persistent thumbnail upload never blocks message send
          });
      }
      return uploaded;
    },
    []
  );

  const handleClearSendError = useCallback(() => {
    const eid = selectedEntityRef.current;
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
    ? getDisplayTitle(selectedEntity, personalization)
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

  return (
    <div className={`relative w-full h-full flex flex-col overflow-hidden ${wallpaperClass}`}>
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
            setActiveTab("appearance");
            setMobileInChat(false);
          }}
        />

        <div className="flex-1 flex min-h-0 overflow-hidden">
          <NavRail
            activeTab={activeTab}
            unreadMessages={unreadMessages}
            unreadBoards={unreadBoards}
            hasUpdateAvailable={updateCheckResult?.status === "available"}
            hideMobileBar={isChatMode && mobileInChat}
            onSelect={(tab) => {
              setActiveTab(tab);
              setMobileInChat(false);
            }}
          />

          {isChatMode && (
            <>
              <div className={`${mobileInChat ? "hidden md:flex" : "flex"} w-full md:w-auto min-h-0`}>
                <ConversationList
                  entities={entities}
                  selectedEntityId={selectedEntityId}
                  mutedSet={mutedSet}
                  personalization={personalization}
                  chattedEntityIds={chattedEntityIds}
                  presenceByEntity={presenceByEntity}
                  draftByEntity={draftByEntity}
                  defaultFilter={activeTab === "boards" ? "board" : "all"}
                  connected={connected}
                  inAssistantView={inAssistantView}
                  onChangeAssistantView={setInAssistantView}
                  onSelectEntity={(eid) => {
                    setSelectedEntityId(eid);
                    setMobileInChat(true);
                  }}
                  onOpenContacts={() => {
                    setActiveTab("contacts");
                    setMobileInChat(false);
                  }}
                  onOpenSettings={() => {
                    setSettingsSection("connection");
                    setSectionNavNonce((n) => n + 1);
                    setActiveTab("settings");
                    setMobileInChat(false);
                  }}
                  onTogglePin={handleTogglePin}
                  onChangeNotifyMode={(eid, mode) => void handleChangeNotifyMode(eid, mode)}
                  onRenameAlias={handleRenameAlias}
                  onHideFromMessages={handleHideFromMessages}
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
                  imeNonce={imeNonce}
                  appResumeNonce={appResumeNonce}
                  presence={selectedEntityId ? presenceByEntity[selectedEntityId] || null : null}
                  customStickers={personalization.custom_stickers || []}
                  loadingMore={loadingMore}
                  hasMoreHistory={selectedEntityId ? Boolean(hasMoreByEntity[selectedEntityId]) : false}
                  sending={isSelectedSending}
                  sendError={selectedEntityId ? sendErrorByEntity[selectedEntityId] || null : null}
                  recoveredDraft={recoveredDraft}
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
                  loadCachedImageUrl={loadCachedImageUrl}
                  loadOriginalImageUrl={loadOriginalImageUrl}
                  allEntities={entities}
                  personalization={personalization}
                  onFetchTransferItems={handleFetchTransferItems}
                  onFetchBoardMembers={handleFetchBoardMembers}
                  onFetchConversationMessages={handleFetchConversationMessages}
                  onJumpToEntity={handleJumpToEntity}
                  onUpdateEntityAvatar={(eid, dataUrl) => {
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
                    updatePersonalization({
                      custom_stickers: [
                        { ...sticker, data_url: safe },
                        ...(personalization.custom_stickers || []),
                      ].slice(0, 60),
                    });
                  }}
                  onRemoveCustomSticker={(stickerId: string) => {
                    updatePersonalization({
                      custom_stickers: (personalization.custom_stickers || []).filter(
                        (s) => s.id !== stickerId
                      ),
                    });
                  }}
                  onBackMobile={() => setMobileInChat(false)}
                  onToggleRightDrawer={() => {
                    setRightDrawerMode("session");
                    updatePersonalization(
                      { show_right_drawer: !personalization.show_right_drawer },
                      { skipCloudSync: true }
                    );
                  }}
                  onLoadMore={() => {
                    if (!selectedEntityId) return;
                    const oldest = currentMessages[0]?.local_cursor_seq ?? undefined;
                    if (oldest && oldest > 1) {
                      void loadMessagesForEntity(selectedEntityId, oldest);
                    }
                  }}
                  onUploadFile={handleUploadFile}
                  onSendMessage={handleSendMessage}
                />
              </div>

              {personalization.show_right_drawer && (
                <RightDrawer
                  mode={rightDrawerMode}
                  entity={selectedEntity}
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
                  onUpdatePersonalization={updatePersonalization}
                  onRenameAlias={handleRenameAlias}
                  onChangeNotifyMode={(eid, mode) => void handleChangeNotifyMode(eid, mode)}
                  onTogglePin={handleTogglePin}
                  onToggleMyContact={handleToggleMyContact}
                  onHideFromMessages={handleHideFromMessages}
                  onOpenGlobalAppearance={() => {
                    setActiveTab("appearance");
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
                />
              )}
            </>
          )}

          {activeTab === "contacts" && (
            <ContactsView
              entities={entities}
              personalization={personalization}
              chattedEntityIds={chattedEntityIds}
              mutedSet={mutedSet}
              onOpenConversation={(eid, tempEntity) => {
                if (tempEntity) {
                  setEntities((prev) =>
                    prev.some((e) => e.entity_id === eid) ? prev : [tempEntity, ...prev]
                  );
                }
                if (personalizationRef.current.hidden_from_messages.includes(eid)) {
                  updatePersonalization({
                    hidden_from_messages: personalizationRef.current.hidden_from_messages.filter(
                      (id) => id !== eid
                    ),
                  });
                }
                setInAssistantView(false);
                setSelectedEntityId(eid);
                setActiveTab("messages");
                setMobileInChat(true);
              }}
              onAddToMyContacts={(eid) => handleToggleMyContact(eid, true)}
              onRemoveFromMyContacts={(eid) => handleToggleMyContact(eid, false)}
              onRenameAlias={handleRenameAlias}
              onSearchRemote={async (params) => {
                if (!clientRef.current?.hasCredentials()) return { supported: false, hits: [] };
                return clientRef.current.searchConversations(params);
              }}
              onRefreshDirectory={async () => {
                if (clientRef.current) {
                  await refreshDirectoryAndStatus(clientRef.current, true);
                }
              }}
            />
          )}

          {activeTab === "devices" && (
            <DevicesPage
              connected={connected}
              status={gatewayStatus}
              remoteDevices={remoteDevices}
              remoteBusy={remoteBusy}
              remoteError={remoteError}
              selectedDeviceId={selectedRemoteDeviceId}
              onSelectDevice={(nextId) => {
                setSelectedRemoteDeviceId(nextId);
                setRemoteError(null);
              }}
              resolveWallpaperUrl={(dev) => clientRef.current?.buildRemoteWallpaperUrl(dev) || null}
              onLaunchRemoteDesktop={handleLaunchRemoteDesktop}
              onStopRemoteSession={handleStopRemoteSession}
              onOpenTransferAssistant={() => {
                setSelectedEntityId(TRANSFER_ENTITY_ID);
                setActiveTab("messages");
                setMobileInChat(true);
              }}
              onSyncNow={async () => {
                if (clientRef.current) {
                  await clientRef.current.triggerSync();
                  await refreshDirectoryAndStatus(clientRef.current, true);
                  const r = await clientRef.current.fetchRemoteDevices();
                  if (r.supported && r.ok) setRemoteDevices(r.devices);
                }
              }}
            />
          )}

          {activeTab === "appearance" && (
            <AppearancePage
              personalization={personalization}
              resolvedTheme={resolvedTheme}
              entities={entities}
              imageCacheBytes={imageCacheBytes}
              backendStorage={backendStorage}
              onUpdate={updatePersonalization}
              onClearMemoryCache={clearAllCaches}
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
              profileSyncStatus={profileSyncStatus}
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
              onUpdatePersonalization={updatePersonalization}
              onTriggerProfileSync={async () => {
                await pushProfileSyncNow(personalizationRef.current);
              }}
              onClearMemoryCache={clearAllCaches}
              onClearAllLocalMessages={() => {
                setMessagesByEntity({});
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
            />
          )}
        </div>
      </div>

      {/* Mobile status-bar anti-bleed shield so scrolled cards never collide with OS clock/icons */}
      <div
        aria-hidden="true"
        className="md:hidden fixed top-0 left-0 right-0 z-40 pointer-events-none"
        style={{
          height: "var(--catlink-safe-top, env(safe-area-inset-top, 0px))",
          background:
            "linear-gradient(180deg, rgba(var(--surface-rgb), 0.78) 0%, rgba(var(--surface-rgb), 0.35) 75%, rgba(var(--surface-rgb), 0) 100%)",
          backdropFilter: "blur(10px)",
          WebkitBackdropFilter: "blur(10px)",
        }}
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
    </div>
  );
}
