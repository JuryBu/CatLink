import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUpDown,
  ArrowUpToLine,
  Bell,
  BellOff,
  BookUser,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Edit3,
  EyeOff,
  Filter,
  Folder,
  FolderInput,
  FolderOpen,
  GripVertical,
  Hash,
  Inbox,
  Layers,
  Loader2,
  MessageSquarePlus,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  QrCode,
  Radio,
  Search,
  Sparkles,
  Terminal,
  UserCheck,
  UserPlus,
  Users,
  VolumeX,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type {
  CleanMessageView,
  ContextReference,
  DirectoryEntity,
  EntityPresenceState,
  MessageSearchGroup,
  MessageSearchHit,
  MessageSearchResponse,
  NotifyMode,
  UiPersonalization,
  UploadProgressSnapshot,
} from "../api/types";
import { GlobalChatSearchPanel } from "./GlobalChatSearchPanel";
import {
  INBOX_ENTITY_ID,
  NOTIFY_MODE_META,
  TRANSFER_ENTITY_ID,
  compareConversationListByRecency,
  formatEntityHostBucket,
  formatHostName,
  formatMachineName,
  formatRelativeTimeShort,
  getConversationListDisplayTimestamp,
  getDisplayTitle,
  getEffectiveNotifyMode,
  getFriendlyDisplayTitle,
  isEntityArchived,
  isEntityCliSession,
  isFriendEntity,
  isGenericOrRawTitle,
  isRoomEntity,
  isSocialEntityId,
  normalizeMachineIdKey,
  parseEntityCoordinates,
  shouldShowInMainMessages,
} from "../utils/entityHelpers";
import { formatDraftPreview } from "../utils/drafts";
import { isOwnerSubscribedToBoard } from "../utils/boardHelpers";
import { isBoardDirectoryEntity, isBoardEntityId } from "../utils/boardSearch";
import { matchesAllTokens, tokenizeSearchQuery } from "../utils/messageSearch";
import { MOBILE_FLOATING_NAV_SAFE_PB_CLASS } from "../utils/navigationStack";
import {
  INITIAL_MACHINE_PRESENCE_STATE,
  formatTopBarPresenceLabel,
  isEntityMachineOffline,
  type MachinePresenceState,
} from "../utils/machinePresence";
import { resolveConversationListPresence } from "../utils/foregroundSync";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";
import {
  LIST_VIEW_MODE_META,
  buildDynamicHostTabs,
  buildScopedWorkspaceOptions,
  detectSurfaceVariety,
  groupConversationsIntoFolders,
  matchesWorkspaceScopeFilter,
  moveOrderedKeyToIndex,
  normalizeListViewMode,
  normalizeWorkspaceLabel,
  reorderOrderedKeys,
  type ConversationListViewMode,
} from "../utils/conversationFolders";

type ListSurfaceFilter = "all" | "desktop" | "cli";

type FolderDragState =
  | {
      kind: "folder";
      sourceKey: string;
      overKey: string | null;
      position: "before" | "after";
      pointerId: number;
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
      moved: boolean;
      label: string;
      count: number;
    }
  | {
      kind: "item";
      folderKey: string;
      groupIds: string[];
      isPinnedGroup: boolean;
      sourceKey: string;
      overKey: string | null;
      position: "before" | "after";
      pointerId: number;
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
      moved: boolean;
      label: string;
    };

export type ListFilterKind = "all" | "friends" | "board" | "inbox" | "direct";

export interface ConversationListProps {
  entities: DirectoryEntity[];
  selectedEntityId: string | null;
  mutedSet: Set<string>;
  personalization: UiPersonalization;
  chattedEntityIds: Set<string>;
  presenceByEntity: Record<string, EntityPresenceState>;
  messagesByEntity?: Record<string, CleanMessageView[]>;
  ownerPeerId?: string;
  draftByEntity?: Record<string, string>;
  pendingUploadsByEntity?: Record<string, Array<{ id: string; name?: string; mime_type?: string }>>;
  replyTargetByEntity?: Record<string, CleanMessageView>;
  mentionsByEntity?: Record<string, Array<{ alias: string; label: string }>>;
  contextRefsByEntity?: Record<string, ContextReference[]>;
  defaultFilter?: ListFilterKind;
  connected: boolean;
  socialConnected?: boolean;
  pureSocialMode?: boolean;
  machinePresence?: MachinePresenceState;
  outboxCountsByEntity?: Record<string, number>;
  uploadProgressByEntity?: Record<string, UploadProgressSnapshot>;
  onOpenAddFriend?: () => void;
  onOpenMyFriendCard?: () => void;
  onOpenOnboarding?: () => void;
  inAssistantView?: boolean;
  onChangeAssistantView?: (open: boolean) => void;
  inArchivedView?: boolean;
  onChangeArchivedView?: (open: boolean) => void;
  isListVisible?: boolean;
  scopedSearchEntityId?: string | null;
  onCloseScopedSearch?: () => void;
  onSearchMessagesRemote?: (params: {
    q: string;
    entity_id?: string;
    limit?: number;
    signal?: AbortSignal;
  }) => Promise<MessageSearchResponse>;
  onSearchBoardsRemote?: (params: {
    q: string;
    machine_id?: string;
    limit?: number;
    signal?: AbortSignal;
  }) => Promise<MessageSearchResponse>;
  onJumpToMessage?: (entityId: string, msgId: string, cursorSeq?: number) => void;
  onCreateBoard?: () => void;
  onSelectEntity: (entityId: string) => void;
  onOpenContacts: () => void;
  onOpenSettings: () => void;
  onTogglePin: (entityId: string) => void;
  onChangeNotifyMode: (entityId: string, mode: NotifyMode) => void;
  onRenameAlias: (entityId: string, alias: string) => void;
  onHideFromMessages: (entityId: string) => void;
  onUpdatePersonalization?: (
    patch: Partial<UiPersonalization>,
    opts?: { skipCloudSync?: boolean }
  ) => void;
  onOpenFeedback?: () => void;
}

const FILTER_TABS_BASE: Array<{ id: ListFilterKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "inbox", label: "提醒" },
  { id: "board", label: "交流板" },
  { id: "direct", label: "私聊" },
];

const FILTER_TABS_WITH_FRIENDS: Array<{ id: ListFilterKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "friends", label: "好友" },
  { id: "inbox", label: "提醒" },
  { id: "board", label: "交流板" },
  { id: "direct", label: "私聊" },
];

const FILTER_TABS_PURE_SOCIAL: Array<{ id: ListFilterKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "friends", label: "好友" },
];

const NOTIFY_MODE_ORDER: NotifyMode[] = ["notify", "quiet", "assistant", "mute"];

function resolveSafeAvatarUrl(url?: string | null): string | null {
  const dataUrl = sanitizeRasterImageDataUrl(url);
  if (dataUrl) return dataUrl;
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if ((trimmed.startsWith("/") && !trimmed.startsWith("//")) || trimmed.startsWith("blob:")) {
    return trimmed;
  }
  return null;
}

function isTransferEntity(entity: Pick<DirectoryEntity, "entity_id" | "kind">): boolean {
  return entity.kind === "transfer" || entity.entity_id === TRANSFER_ENTITY_ID;
}

function isInboxEntity(entity: Pick<DirectoryEntity, "entity_id" | "kind">): boolean {
  return entity.kind === "inbox" || entity.entity_id === INBOX_ENTITY_ID;
}

function getReadableEntityTitle(
  entity: DirectoryEntity,
  personalization: UiPersonalization
): { title: string; isFallbackShortId: boolean } {
  const convId = entity.conversation_id || parseEntityCoordinates(entity).conversation_id;
  // Strictly follow the single authoritative precedence from entityHelpers:
  // custom remark (entity_aliases) > backend shared alias (entity.alias) > backend title (entity.title) > cached resolved_titles > friendly fallback.
  // Prevents left list titles from jumping back and forth when resolved_titles updates from incoming messages.
  const unified = getFriendlyDisplayTitle(entity, personalization);
  const customAlias = personalization.entity_aliases?.[entity.entity_id]?.trim();
  const hasAuthoritative =
    Boolean(customAlias) ||
    Boolean(entity.alias?.trim() && !isGenericOrRawTitle(entity.alias.trim(), convId)) ||
    Boolean(entity.title?.trim() && !isGenericOrRawTitle(entity.title.trim(), convId)) ||
    Boolean(
      personalization.resolved_titles?.[entity.entity_id]?.trim() &&
        !isGenericOrRawTitle(personalization.resolved_titles[entity.entity_id].trim(), convId)
    );
  if (hasAuthoritative) {
    return { title: unified, isFallbackShortId: false };
  }
  const shortTail = (entity.conversation_id || entity.entity_id)
    .replace(/^(?:conv|board):[^:]+:(?:[^:]+:)?/, "")
    .slice(0, 8);
  if (entity.workspace) {
    return { title: `${entity.workspace} · ${shortTail}`, isFallbackShortId: true };
  }
  return {
    title: unified,
    isFallbackShortId: true,
  };
}

function renderNotifyModeIcon(mode: NotifyMode, className = "w-3.5 h-3.5") {
  switch (mode) {
    case "notify":
      return <Bell className={className} />;
    case "quiet":
      return <BellOff className={className} />;
    case "assistant":
      return <Archive className={className} />;
    case "mute":
      return <VolumeX className={className} />;
  }
}

export function ConversationList({
  entities,
  selectedEntityId,
  mutedSet,
  personalization,
  chattedEntityIds,
  presenceByEntity,
  messagesByEntity = {},
  ownerPeerId,
  draftByEntity,
  pendingUploadsByEntity,
  replyTargetByEntity,
  mentionsByEntity,
  contextRefsByEntity,
  defaultFilter = "all",
  connected,
  socialConnected = false,
  pureSocialMode = false,
  machinePresence,
  outboxCountsByEntity,
  uploadProgressByEntity,
  onOpenAddFriend,
  onOpenMyFriendCard,
  onOpenOnboarding,
  inAssistantView: inAssistantViewProp,
  onChangeAssistantView,
  inArchivedView: inArchivedViewProp,
  onChangeArchivedView,
  isListVisible = true,
  scopedSearchEntityId = null,
  onCloseScopedSearch,
  onSearchMessagesRemote,
  onSearchBoardsRemote,
  onJumpToMessage,
  onCreateBoard,
  onSelectEntity,
  onOpenContacts,
  onOpenSettings,
  onTogglePin,
  onChangeNotifyMode,
  onRenameAlias,
  onHideFromMessages,
  onUpdatePersonalization,
  onOpenFeedback,
}: ConversationListProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ListFilterKind>(defaultFilter);
  const isBoardOnlyTab = defaultFilter === "board";
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("all");
  const [surfaceFilter, setSurfaceFilter] = useState<ListSurfaceFilter>("all");
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [localInAssistantView, setLocalInAssistantView] = useState(false);
  const [localInArchivedView, setLocalInArchivedView] = useState(false);
  const [folderReorderMode, setFolderReorderMode] = useState(false);
  const [dragState, setDragState] = useState<FolderDragState | null>(null);
  const dragStateRef = useRef<FolderDragState | null>(null);
  const justDraggedUntilRef = useRef<number>(0);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const [localListViewMode, setLocalListViewMode] = useState<ConversationListViewMode>(() =>
    normalizeListViewMode(personalization.list_view_mode)
  );
  const [localCollapsedFolders, setLocalCollapsedFolders] = useState<string[]>(
    () => personalization.collapsed_folders || []
  );
  const [localFolderSplitByHost, setLocalFolderSplitByHost] = useState<boolean>(
    () => personalization.folder_split_by_host !== false
  );

  const listViewMode: ConversationListViewMode = onUpdatePersonalization
    ? normalizeListViewMode(personalization.list_view_mode)
    : localListViewMode;
  const collapsedFolders: string[] = onUpdatePersonalization
    ? personalization.collapsed_folders || []
    : localCollapsedFolders;
  const folderSplitByHost: boolean = onUpdatePersonalization
    ? personalization.folder_split_by_host !== false
    : localFolderSplitByHost;
  const collapsedFolderSet = useMemo(() => new Set(collapsedFolders), [collapsedFolders]);

  const toggleFolderSplitByHost = useCallback(() => {
    const next = !folderSplitByHost;
    if (onUpdatePersonalization) {
      onUpdatePersonalization({ folder_split_by_host: next });
    } else {
      setLocalFolderSplitByHost(next);
    }
  }, [folderSplitByHost, onUpdatePersonalization]);

  const setListViewMode = useCallback(
    (nextMode: ConversationListViewMode) => {
      if (nextMode === "timeline") {
        setFolderReorderMode(false);
      }
      if (onUpdatePersonalization) {
        onUpdatePersonalization({ list_view_mode: nextMode }, { skipCloudSync: true });
      } else {
        setLocalListViewMode(nextMode);
      }
    },
    [onUpdatePersonalization]
  );

  const toggleFolderCollapsed = useCallback(
    (folderKey: string) => {
      const next = collapsedFolderSet.has(folderKey)
        ? collapsedFolders.filter((k) => k !== folderKey)
        : [...collapsedFolders, folderKey];
      if (onUpdatePersonalization) {
        onUpdatePersonalization({ collapsed_folders: next }, { skipCloudSync: true });
      } else {
        setLocalCollapsedFolders(next);
      }
    },
    [collapsedFolderSet, collapsedFolders, onUpdatePersonalization]
  );

  const isAssistantControlled = inAssistantViewProp !== undefined;
  const inAssistantView = isAssistantControlled
    ? Boolean(inAssistantViewProp)
    : localInAssistantView;

  const isArchivedControlled = inArchivedViewProp !== undefined;
  const inArchivedView = isArchivedControlled
    ? Boolean(inArchivedViewProp)
    : localInArchivedView;

  const setArchivedState = useCallback(
    (open: boolean) => {
      if (!isArchivedControlled) {
        setLocalInArchivedView(open);
      }
      onChangeArchivedView?.(open);
    },
    [isArchivedControlled, onChangeArchivedView]
  );

  const setInAssistantView = useCallback(
    (open: boolean) => {
      if (open) {
        setArchivedState(false);
        setFolderReorderMode(false);
      }
      if (!isAssistantControlled) {
        setLocalInAssistantView(open);
      }
      onChangeAssistantView?.(open);
    },
    [isAssistantControlled, onChangeAssistantView, setArchivedState]
  );

  const openArchivedView = useCallback(
    (open: boolean) => {
      if (open) {
        if (!isAssistantControlled) {
          setLocalInAssistantView(false);
        }
        onChangeAssistantView?.(false);
        setFolderReorderMode(false);
      }
      setArchivedState(open);
    },
    [isAssistantControlled, onChangeAssistantView, setArchivedState]
  );

  const resetDimFilters = useCallback(() => {
    setMachineFilter("all");
    setHostFilter("all");
    setWorkspaceFilter("all");
    setSurfaceFilter("all");
  }, []);

  const [menuState, setMenuState] = useState<{
    entityId: string;
    x: number;
    y: number;
  } | null>(null);

  const [renameTarget, setRenameTarget] = useState<DirectoryEntity | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [folderAssignTarget, setFolderAssignTarget] = useState<DirectoryEntity | null>(null);
  const [folderAssignDraft, setFolderAssignDraft] = useState("");
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [remoteSearchHits, setRemoteSearchHits] = useState<MessageSearchHit[]>([]);
  const [remoteSearchGroups, setRemoteSearchGroups] = useState<MessageSearchGroup[]>([]);
  const [remoteSearching, setRemoteSearching] = useState(false);
  const [remoteSearchSupported, setRemoteSearchSupported] = useState<boolean | undefined>(undefined);
  const [remoteSearchTransientError, setRemoteSearchTransientError] = useState(false);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const plusMenuRef = useRef<HTMLDivElement | null>(null);

  const prevDefaultFilterRef = useRef<ListFilterKind>(defaultFilter);
  useEffect(() => {
    setFilter(defaultFilter);
    if (prevDefaultFilterRef.current !== defaultFilter) {
      prevDefaultFilterRef.current = defaultFilter;
      if (!isArchivedControlled) {
        openArchivedView(false);
      }
      setQuery("");
      setPlusMenuOpen(false);
      setMenuState(null);
      setRenameTarget(null);
      setFolderAssignTarget(null);
      setFolderReorderMode(false);
      dragStateRef.current = null;
      setDragState(null);
      setFiltersExpanded(false);
      resetDimFilters();
    }
  }, [defaultFilter, isArchivedControlled, openArchivedView, resetDimFilters]);

  useEffect(() => {
    if (isListVisible) return;
    setMenuState(null);
    setPlusMenuOpen(false);
    dragStateRef.current = null;
    setDragState(null);
    setRenameTarget(null);
    setFolderAssignTarget(null);
  }, [isListVisible]);

  useEffect(() => {
    if (!renameTarget && !folderAssignTarget) return;
    const handleEsc = (ev: KeyboardEvent) => {
      if (
        ev.key !== "Escape" ||
        ev.defaultPrevented ||
        !backStateRef.current.isListVisible ||
        hasCatLinkBackHandlerAbove(50)
      ) {
        return;
      }
      if (renameTarget) {
        ev.preventDefault();
        ev.stopPropagation();
        setRenameTarget(null);
        return;
      }
      if (folderAssignTarget) {
        ev.preventDefault();
        ev.stopPropagation();
        setFolderAssignTarget(null);
      }
    };
    window.addEventListener("keydown", handleEsc);
    return () => window.removeEventListener("keydown", handleEsc);
  }, [renameTarget, folderAssignTarget]);

  const backStateRef = useRef({
    isListVisible,
    renameTarget,
    folderAssignTarget,
    menuState,
    plusMenuOpen,
    dragState,
    folderReorderMode,
    filtersExpanded,
    query,
    inArchivedView,
    inAssistantView,
    openArchivedView,
  });
  backStateRef.current = {
    isListVisible,
    renameTarget,
    folderAssignTarget,
    menuState,
    plusMenuOpen,
    dragState,
    folderReorderMode,
    filtersExpanded,
    query,
    inArchivedView,
    inAssistantView,
    openArchivedView,
  };

  useEffect(() => {
    const unregModals = registerCatLinkBackHandler(
      () => {
        const s = backStateRef.current;
        if (!s.isListVisible) return false;
        if (s.renameTarget) {
          setRenameTarget(null);
          return true;
        }
        if (s.folderAssignTarget) {
          setFolderAssignTarget(null);
          return true;
        }
        return false;
      },
      50,
      () =>
        Boolean(
          backStateRef.current.isListVisible &&
            (backStateRef.current.renameTarget || backStateRef.current.folderAssignTarget)
        )
    );

    const unregOverlays = registerCatLinkBackHandler(
      () => {
        const s = backStateRef.current;
        if (!s.isListVisible) return false;
        if (s.dragState) {
          dragStateRef.current = null;
          setDragState(null);
          return true;
        }
        if (s.menuState) {
          setMenuState(null);
          return true;
        }
        if (s.plusMenuOpen) {
          setPlusMenuOpen(false);
          return true;
        }
        return false;
      },
      40,
      () =>
        Boolean(
          backStateRef.current.isListVisible &&
            (backStateRef.current.dragState ||
              backStateRef.current.menuState ||
              backStateRef.current.plusMenuOpen)
        )
    );

    const unregSubModes = registerCatLinkBackHandler(
      () => {
        const s = backStateRef.current;
        if (!s.isListVisible) return false;
        if (s.folderReorderMode) {
          setFolderReorderMode(false);
          return true;
        }
        if (s.filtersExpanded) {
          setFiltersExpanded(false);
          return true;
        }
        return false;
      },
      18,
      () =>
        Boolean(
          backStateRef.current.isListVisible &&
            (backStateRef.current.folderReorderMode || backStateRef.current.filtersExpanded)
        )
    );

    const unregSearchOrArchive = registerCatLinkBackHandler(
      () => {
        const s = backStateRef.current;
        if (!s.isListVisible) return false;
        if (!s.inAssistantView && !s.inArchivedView && s.query.trim().length > 0) {
          setQuery("");
          return true;
        }
        if (s.inArchivedView) {
          s.openArchivedView(false);
          return true;
        }
        return false;
      },
      10,
      () => {
        const s = backStateRef.current;
        return Boolean(
          s.isListVisible &&
            ((!s.inAssistantView && !s.inArchivedView && s.query.trim().length > 0) ||
              s.inArchivedView)
        );
      }
    );

    return () => {
      unregModals();
      unregOverlays();
      unregSubModes();
      unregSearchOrArchive();
    };
  }, []);

  useEffect(() => {
    if (!plusMenuOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(ev.target as Node)) {
        setPlusMenuOpen(false);
      }
    };
    const handleEsc = (ev: KeyboardEvent) => {
      if (
        ev.key !== "Escape" ||
        ev.defaultPrevented ||
        !backStateRef.current.isListVisible ||
        hasCatLinkBackHandlerAbove(40)
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      setPlusMenuOpen(false);
    };
    window.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [plusMenuOpen]);

  useEffect(() => {
    if (!menuState) return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
        setMenuState(null);
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (
        ev.key !== "Escape" ||
        ev.defaultPrevented ||
        !backStateRef.current.isListVisible ||
        hasCatLinkBackHandlerAbove(40)
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      setMenuState(null);
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuState]);

  const hasSocialFeature = useMemo(
    () =>
      Boolean(
        socialConnected ||
          pureSocialMode ||
          onOpenAddFriend ||
          onOpenMyFriendCard ||
          filter === "friends" ||
          entities.some((e) => isFriendEntity(e) || isRoomEntity(e))
      ),
    [socialConnected, pureSocialMode, onOpenAddFriend, onOpenMyFriendCard, filter, entities]
  );

  const visibleFilterTabs = pureSocialMode
    ? FILTER_TABS_PURE_SOCIAL
    : hasSocialFeature
      ? FILTER_TABS_WITH_FRIENDS
      : FILTER_TABS_BASE;

  useEffect(() => {
    if (pureSocialMode && filter !== "all" && filter !== "friends") {
      setFilter("all");
    }
  }, [pureSocialMode, filter]);

  const machineOptions = useMemo(() => {
    const set = new Set<string>();
    for (const e of entities) {
      if (e.kind === "friend" || e.kind === "room" || isSocialEntityId(e.entity_id)) continue;
      const k = normalizeMachineIdKey(e.machine_id);
      if (k) set.add(k);
    }
    const machineOrder = (m: string) =>
      m === "development" ? 0 : m === "training" ? 1 : 2;
    const sorted = Array.from(set).sort(
      (a, b) => machineOrder(a) - machineOrder(b) || a.localeCompare(b, "zh-CN")
    );
    return ["all", ...sorted];
  }, [entities]);

  const effectiveMachineFilter = machineOptions.includes(machineFilter) ? machineFilter : "all";

  // Debounced full-history search when top search input has a keyword (board tab prefers cross-machine board search)
  useEffect(() => {
    const trimmed = query.trim();
    const useBoardsRemote = isBoardOnlyTab && Boolean(onSearchBoardsRemote);
    if (
      !trimmed ||
      scopedSearchEntityId ||
      (!useBoardsRemote && !onSearchMessagesRemote)
    ) {
      setRemoteSearchHits([]);
      setRemoteSearchGroups([]);
      setRemoteSearching(false);
      return;
    }
    const controller = new AbortController();
    setRemoteSearchHits([]);
    setRemoteSearchGroups([]);
    setRemoteSearchTransientError(false);
    setRemoteSearching(true);
    const timer = window.setTimeout(() => {
      const reqPromise = useBoardsRemote
        ? onSearchBoardsRemote!({
            q: trimmed,
            machine_id: effectiveMachineFilter !== "all" ? effectiveMachineFilter : undefined,
            limit: 80,
            signal: controller.signal,
          })
        : onSearchMessagesRemote!({ q: trimmed, limit: 80, signal: controller.signal });
      void reqPromise
        .then((res) => {
          if (controller.signal.aborted) return;
          setRemoteSearchSupported(res.supported);
          setRemoteSearchTransientError(Boolean(res.transientError));
          setRemoteSearchHits(res.hits || []);
          setRemoteSearchGroups(res.groups || []);
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setRemoteSearchTransientError(true);
            setRemoteSearchHits([]);
            setRemoteSearchGroups([]);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setRemoteSearching(false);
          }
        });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    isBoardOnlyTab,
    onSearchBoardsRemote,
    onSearchMessagesRemote,
    effectiveMachineFilter,
    query,
    scopedSearchEntityId,
  ]);

  // Scope host & workspace tabs to conversations actually eligible for the current list view
  // so hidden catalog entries (collapsed at the bottom) do not spawn empty host buttons like WSF.
  const hostTabScopeEntities = useMemo(() => {
    if (pureSocialMode || filter === "friends") return [];
    if (query.trim().length > 0) {
      return isBoardOnlyTab ? entities.filter(isBoardDirectoryEntity) : entities;
    }
    const isBoardTab = defaultFilter === "board";
    const isBoardOnlyMode = isBoardTab || filter === "board";
    const hiddenSet = new Set(personalization.hidden_from_messages || []);
    return entities.filter((e) => {
      const archived = isEntityArchived(e, personalization);
      if (inArchivedView) {
        return archived && !hiddenSet.has(e.entity_id) && (!isBoardTab || e.kind === "board");
      }
      if (archived) return false;
      const rawNotifyMode = getEffectiveNotifyMode(e.entity_id, personalization, mutedSet);
      const notifyMode: NotifyMode =
        isTransferEntity(e) && rawNotifyMode === "assistant" ? "notify" : rawNotifyMode;
      if (inAssistantView) {
        return notifyMode === "assistant" && (!isBoardTab || e.kind === "board");
      }
      if (notifyMode === "assistant") return false;
      if (isBoardOnlyMode) return e.kind === "board";
      const inMainByRule = shouldShowInMainMessages(
        e,
        personalization,
        chattedEntityIds,
        mutedSet
      );
      const isActiveSelected = e.entity_id === selectedEntityId && !hiddenSet.has(e.entity_id);
      if (!inMainByRule && !isActiveSelected) return false;
      if (filter === "inbox" && ((!isInboxEntity(e) && e.kind !== "event") || isTransferEntity(e))) {
        return false;
      }
      if (
        filter === "direct" &&
        e.kind !== "conversation" &&
        e.kind !== "peer" &&
        !isTransferEntity(e) &&
        !isFriendEntity(e)
      ) {
        return false;
      }
      return true;
    });
  }, [
    pureSocialMode,
    entities,
    query,
    defaultFilter,
    filter,
    inAssistantView,
    inArchivedView,
    personalization,
    mutedSet,
    chattedEntityIds,
    selectedEntityId,
  ]);

  const surfaceVariety = useMemo(
    () => detectSurfaceVariety(hostTabScopeEntities),
    [hostTabScopeEntities]
  );

  const effectiveSurfaceFilter: ListSurfaceFilter =
    surfaceVariety.hasCli && surfaceVariety.hasDesktop ? surfaceFilter : "all";

  useEffect(() => {
    if (surfaceFilter !== "all" && !(surfaceVariety.hasCli && surfaceVariety.hasDesktop)) {
      setSurfaceFilter("all");
    }
  }, [surfaceFilter, surfaceVariety.hasCli, surfaceVariety.hasDesktop]);

  const dynamicHostTabs = useMemo(
    () => buildDynamicHostTabs(hostTabScopeEntities, effectiveMachineFilter),
    [hostTabScopeEntities, effectiveMachineFilter]
  );

  const effectiveHostFilter =
    hostFilter === "all" || dynamicHostTabs.some((t) => t.id === hostFilter) ? hostFilter : "all";

  const scopedWorkspaceOptions = useMemo(
    () =>
      buildScopedWorkspaceOptions(
        hostTabScopeEntities,
        effectiveMachineFilter,
        effectiveHostFilter,
        folderSplitByHost,
        personalization.custom_entity_folders
      ),
    [
      hostTabScopeEntities,
      effectiveMachineFilter,
      effectiveHostFilter,
      folderSplitByHost,
      personalization.custom_entity_folders,
    ]
  );

  const knownFolderSuggestions = useMemo(() => {
    const names = new Set<string>();
    for (const e of hostTabScopeEntities) {
      if (
        e.kind === "board" ||
        isTransferEntity(e) ||
        isInboxEntity(e) ||
        isFriendEntity(e) ||
        isRoomEntity(e)
      ) {
        continue;
      }
      const ws = normalizeWorkspaceLabel(e, personalization.custom_entity_folders);
      if (ws) names.add(ws);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [hostTabScopeEntities, personalization.custom_entity_folders]);

  const effectiveWorkspaceFilter =
    workspaceFilter === "all" || scopedWorkspaceOptions.some((w) => w.key === workspaceFilter)
      ? workspaceFilter
      : "all";

  const activeWorkspaceOption = useMemo(
    () => scopedWorkspaceOptions.find((w) => w.key === effectiveWorkspaceFilter) || null,
    [scopedWorkspaceOptions, effectiveWorkspaceFilter]
  );

  useEffect(() => {
    if (machineFilter !== "all" && !machineOptions.includes(machineFilter)) {
      setMachineFilter("all");
    }
  }, [machineFilter, machineOptions]);

  useEffect(() => {
    if (hostFilter !== "all" && !dynamicHostTabs.some((t) => t.id === hostFilter)) {
      setHostFilter("all");
    }
  }, [hostFilter, dynamicHostTabs]);

  useEffect(() => {
    if (workspaceFilter !== "all" && !scopedWorkspaceOptions.some((w) => w.key === workspaceFilter)) {
      setWorkspaceFilter("all");
    }
  }, [workspaceFilter, scopedWorkspaceOptions]);

  const activeDimFilterCount =
    (effectiveMachineFilter !== "all" ? 1 : 0) +
    (effectiveHostFilter !== "all" ? 1 : 0) +
    (effectiveWorkspaceFilter !== "all" ? 1 : 0) +
    (effectiveSurfaceFilter !== "all" ? 1 : 0);

  const matchesSearchAndDims = useMemo(() => {
    const tokens = tokenizeSearchQuery(query);
    const applyAiDimFilters = !pureSocialMode && filter !== "friends";
    return (e: DirectoryEntity) => {
      const friend = isFriendEntity(e);
      const room = isRoomEntity(e);
      const board = isBoardDirectoryEntity(e);
      const cliSession = isEntityCliSession(e);
      const hostBucket = formatEntityHostBucket(e);
      if (applyAiDimFilters) {
        if (
          effectiveMachineFilter !== "all" &&
          normalizeMachineIdKey(e.machine_id) !== effectiveMachineFilter
        ) {
          return false;
        }
        if (effectiveHostFilter !== "all" && hostBucket !== effectiveHostFilter) {
          return false;
        }
        if (effectiveSurfaceFilter === "cli" && !cliSession) {
          return false;
        }
        if (effectiveSurfaceFilter === "desktop" && cliSession) {
          return false;
        }
        if (
          effectiveWorkspaceFilter !== "all" &&
          !matchesWorkspaceScopeFilter(
            e,
            effectiveWorkspaceFilter,
            personalization.custom_entity_folders
          )
        ) {
          return false;
        }
      }
      if (tokens.length === 0) return true;
      const readable = getReadableEntityTitle(e, personalization).title;
      const pendingUploads = pendingUploadsByEntity?.[e.entity_id] || [];
      const replyTarget = replyTargetByEntity?.[e.entity_id];
      const entityMentions = mentionsByEntity?.[e.entity_id] || [];
      const entityContextRefs = contextRefsByEntity?.[e.entity_id] || [];

      const haystackParts: string[] = [
        readable,
        personalization.entity_aliases?.[e.entity_id] || "",
        e.alias || "",
        e.title || "",
        e.note || "",
        e.entity_id,
        e.last_preview || "",
        formatDraftPreview(draftByEntity?.[e.entity_id]),
      ];

      if (isTransferEntity(e)) {
        haystackParts.push("文件传输助手 手机 电脑 互传 备忘 transfer file");
      }
      if (friend) {
        haystackParts.push(
          "好友 真人 端到端加密 friend dm",
          e.peer_uid || "",
          e.safety_code || ""
        );
      }
      if (cliSession) {
        haystackParts.push("cli 命令行 终端 terminal");
      }
      if (isEntityArchived(e, personalization)) {
        haystackParts.push("归档 已归档 archived");
      }
      if (!friend && !room) {
        haystackParts.push(
          e.workspace || "",
          e.group || "",
          e.machine_id || "",
          e.machine_id ? formatMachineName(e.machine_id) : "",
          formatHostName(e.host),
          hostBucket
        );
      }
      if (board) {
        haystackParts.push("交流板 board", e.board_id || "");
        for (const m of e.members || []) {
          haystackParts.push(
            m.alias || "",
            m.display_name || "",
            m.title || "",
            m.workspace || "",
            m.machine_id || "",
            m.machine_id ? formatMachineName(m.machine_id) : ""
          );
        }
      }
      if (pendingUploads.length > 0) {
        haystackParts.push("草稿 待发附件");
        for (const u of pendingUploads) {
          if (u.name) haystackParts.push(u.name);
        }
      }
      if (replyTarget) {
        haystackParts.push("草稿 回复引用", replyTarget.body || "");
      }
      if (entityMentions.length > 0) {
        haystackParts.push("草稿 提及 @");
        for (const m of entityMentions) {
          haystackParts.push(m.label || "", m.alias || "");
        }
      }
      if (entityContextRefs.length > 0) {
        haystackParts.push("草稿 上下文引用");
        for (const r of entityContextRefs) {
          haystackParts.push(r.label || "", r.title || "");
        }
      }

      return matchesAllTokens(haystackParts.filter(Boolean).join(" "), tokens);
    };
  }, [
    query,
    pureSocialMode,
    filter,
    effectiveMachineFilter,
    effectiveHostFilter,
    effectiveWorkspaceFilter,
    effectiveSurfaceFilter,
    personalization,
    draftByEntity,
    pendingUploadsByEntity,
    replyTargetByEntity,
    mentionsByEntity,
    contextRefsByEntity,
  ]);

  const sortEntities = useMemo(() => {
    const pinnedSet = new Set(personalization.pinned_entities || []);
    const getTier = (entity: DirectoryEntity): number => {
      const isPinned = pinnedSet.has(entity.entity_id);
      if (isTransferEntity(entity)) return isPinned ? 0 : 1;
      if (isInboxEntity(entity)) return isPinned ? 2 : 4;
      return isPinned ? 3 : 5;
    };
    return (list: DirectoryEntity[]) =>
      [...list].sort((a, b) => {
        const tierDiff = getTier(a) - getTier(b);
        if (tierDiff !== 0) return tierDiff;
        const tDiff = compareConversationListByRecency(a, b);
        if (tDiff !== 0) return tDiff;
        const aTitle = getDisplayTitle(a, personalization);
        const bTitle = getDisplayTitle(b, personalization);
        return aTitle.localeCompare(bTitle, "zh-CN");
      });
  }, [personalization]);

  const globalSearchMatchedEntities = useMemo(() => {
    if (!query.trim()) return [];
    const matched = entities.filter((e) => {
      if (isBoardOnlyTab && !isBoardDirectoryEntity(e)) return false;
      return (
        matchesSearchAndDims(e) &&
        (e.kind !== "peer" || e.entity_id === INBOX_ENTITY_ID || e.entity_id === TRANSFER_ENTITY_ID)
      );
    });
    return sortEntities(matched);
  }, [entities, isBoardOnlyTab, matchesSearchAndDims, query, sortEntities]);

  const searchPanelEntities = useMemo(
    () => (isBoardOnlyTab ? entities.filter(isBoardDirectoryEntity) : entities),
    [isBoardOnlyTab, entities]
  );

  const searchPanelMessagesByEntity = useMemo(() => {
    if (!isBoardOnlyTab || effectiveMachineFilter === "all") {
      return messagesByEntity;
    }
    const allowedEntityIds = new Set<string>();
    for (const e of entities) {
      if (
        isBoardDirectoryEntity(e) &&
        normalizeMachineIdKey(e.machine_id) === effectiveMachineFilter
      ) {
        allowedEntityIds.add(e.entity_id);
      }
    }
    const filtered: Record<string, CleanMessageView[]> = {};
    for (const [eid, msgs] of Object.entries(messagesByEntity)) {
      if (allowedEntityIds.has(eid)) {
        filtered[eid] = msgs;
        continue;
      }
      if (isBoardEntityId(eid)) {
        const coords = parseEntityCoordinates({ entity_id: eid });
        if (
          coords.machine_id &&
          normalizeMachineIdKey(coords.machine_id) === effectiveMachineFilter
        ) {
          filtered[eid] = msgs;
        }
      }
    }
    return filtered;
  }, [isBoardOnlyTab, effectiveMachineFilter, entities, messagesByEntity]);

  const searchPanelRemoteHits = useMemo(
    () =>
      isBoardOnlyTab
        ? remoteSearchHits.filter((h) => isBoardEntityId(h.entity_id))
        : remoteSearchHits,
    [isBoardOnlyTab, remoteSearchHits]
  );

  const searchPanelRemoteGroups = useMemo(
    () =>
      isBoardOnlyTab
        ? remoteSearchGroups.filter((g) => isBoardEntityId(g.entity_id))
        : remoteSearchGroups,
    [isBoardOnlyTab, remoteSearchGroups]
  );

  const { mainList, assistantList, assistantUnreadTotal, archivedList, archivedUnreadTotal, hiddenCatalogCount } = useMemo(() => {
    const isBoardTab = defaultFilter === "board";
    const isBoardOnlyMode = isBoardTab || filter === "board";
    const assistantItems: DirectoryEntity[] = [];
    const archivedItems: DirectoryEntity[] = [];
    const mainItems: DirectoryEntity[] = [];
    const hiddenSet = new Set(personalization.hidden_from_messages || []);
    let hiddenCount = 0;

    for (const e of entities) {
      const archived = isEntityArchived(e, personalization);
      const isHiddenFromMessages = hiddenSet.has(e.entity_id);
      const entityUpload = uploadProgressByEntity?.[e.entity_id];
      const hasActiveUpload = Boolean(
        entityUpload &&
          (entityUpload.phase === "init" ||
            entityUpload.phase === "uploading" ||
            entityUpload.phase === "completing")
      );
      const hasPendingOutbox = (outboxCountsByEntity?.[e.entity_id] ?? 0) > 0 || hasActiveUpload;
      const rawNotifyMode = getEffectiveNotifyMode(e.entity_id, personalization, mutedSet);
      // Built-in File Transfer Assistant is protected from being folded into Message Assistant
      const notifyMode: NotifyMode =
        isTransferEntity(e) && rawNotifyMode === "assistant" ? "notify" : rawNotifyMode;

      // Inside Archived Conversations view, show all non-hidden archived items cleanly without stacking main filters
      if (inArchivedView) {
        if (archived && !isHiddenFromMessages && (!isBoardTab || e.kind === "board")) {
          archivedItems.push(e);
        }
        continue;
      }

      // Inside Message Assistant folder, never silently stack hidden main-list search/dimension filters
      if (inAssistantView) {
        if (!archived && notifyMode === "assistant" && (!isBoardTab || e.kind === "board")) {
          assistantItems.push(e);
        }
        continue;
      }

      // Archived sessions stay cleanly separated from active main folders/list into their dedicated archive shelf,
      // except when an entity has pending outbox messages that must stay visible in the main list.
      if (archived && !hasPendingOutbox) {
        if (!isHiddenFromMessages) {
          if (isBoardOnlyMode) {
            if (e.kind === "board") {
              archivedItems.push(e);
            }
          } else if (filter === "friends") {
            if (isFriendEntity(e)) {
              archivedItems.push(e);
            }
          } else if (filter === "inbox") {
            if ((isInboxEntity(e) || e.kind === "event") && !isTransferEntity(e)) {
              archivedItems.push(e);
            }
          } else if (filter === "direct") {
            if (
              e.kind === "conversation" ||
              e.kind === "peer" ||
              isTransferEntity(e) ||
              isFriendEntity(e)
            ) {
              archivedItems.push(e);
            }
          } else {
            archivedItems.push(e);
          }
        }
        continue;
      }

      if (isBoardOnlyMode) {
        if (e.kind !== "board") continue;
        if (notifyMode === "assistant") {
          if (matchesSearchAndDims(e)) {
            assistantItems.push(e);
          }
          continue;
        }
        if (matchesSearchAndDims(e)) {
          mainItems.push(e);
        }
        continue;
      }

      if (notifyMode === "assistant" && !hasPendingOutbox) {
        if (matchesSearchAndDims(e)) {
          assistantItems.push(e);
        }
        continue;
      }

      const inMainByRule = shouldShowInMainMessages(
        e,
        personalization,
        chattedEntityIds,
        mutedSet
      );
      const isActiveSelected = e.entity_id === selectedEntityId && !isHiddenFromMessages;

      if (!inMainByRule && !isActiveSelected && !hasPendingOutbox) {
        if (e.kind === "conversation" || e.kind === "peer") {
          hiddenCount += 1;
        }
        continue;
      }

      if (filter === "friends" && !isFriendEntity(e)) {
        continue;
      }
      if (filter === "inbox" && (!isInboxEntity(e) && e.kind !== "event" || isTransferEntity(e))) {
        continue;
      }
      if (
        filter === "direct" &&
        e.kind !== "conversation" &&
        e.kind !== "peer" &&
        !isTransferEntity(e) &&
        !isFriendEntity(e)
      ) {
        continue;
      }

      if (matchesSearchAndDims(e)) {
        mainItems.push(e);
      }
    }

    const sortedAssistant = sortEntities(assistantItems);
    const unreadSum = sortedAssistant.reduce((acc, item) => acc + (item.unread_count ?? 0), 0);
    const sortedArchived = sortEntities(archivedItems);
    const archivedUnread = sortedArchived.reduce((acc, item) => acc + (item.unread_count ?? 0), 0);

    return {
      mainList: sortEntities(mainItems),
      assistantList: sortedAssistant,
      assistantUnreadTotal: unreadSum,
      archivedList: sortedArchived,
      archivedUnreadTotal: archivedUnread,
      hiddenCatalogCount: hiddenCount,
    };
  }, [
    entities,
    defaultFilter,
    filter,
    inAssistantView,
    inArchivedView,
    personalization,
    mutedSet,
    chattedEntityIds,
    selectedEntityId,
    outboxCountsByEntity,
    uploadProgressByEntity,
    matchesSearchAndDims,
    sortEntities,
  ]);

  // If all items leave assistant mode while viewing it, smoothly return to main list
  useEffect(() => {
    if (inAssistantView && entities.length > 0 && assistantList.length === 0) {
      setInAssistantView(false);
    }
  }, [inAssistantView, entities.length, assistantList.length, setInAssistantView]);

  // If all archived conversations are restored while viewing Archive, smoothly return to main list
  useEffect(() => {
    if (inArchivedView && entities.length > 0 && archivedList.length === 0) {
      openArchivedView(false);
    }
  }, [inArchivedView, entities.length, archivedList.length, openArchivedView]);

  const activeMenuEntity = useMemo(
    () => (menuState ? entities.find((e) => e.entity_id === menuState.entityId) || null : null),
    [menuState, entities]
  );

  const openMenuAt = (entityId: string, clientX: number, clientY: number) => {
    const menuWidth = 212;
    const menuHeight = 416;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
    const vh = typeof window !== "undefined" ? window.innerHeight : 800;
    const x = Math.max(10, Math.min(clientX, vw - menuWidth - 10));
    const y = Math.max(10, Math.min(clientY, vh - menuHeight - 10));
    setMenuState({ entityId, x, y });
  };

  const openRenameModal = (entity: DirectoryEntity) => {
    setMenuState(null);
    setRenameTarget(entity);
    setRenameDraft(personalization.entity_aliases?.[entity.entity_id] || entity.alias || "");
  };

  const submitRename = () => {
    if (!renameTarget) return;
    onRenameAlias(renameTarget.entity_id, renameDraft.trim());
    setRenameTarget(null);
  };

  const openFolderAssignModal = (entity: DirectoryEntity) => {
    setMenuState(null);
    setFolderAssignTarget(entity);
    setFolderAssignDraft(
      personalization.custom_entity_folders?.[entity.entity_id] ||
        normalizeWorkspaceLabel(entity) ||
        ""
    );
  };

  const submitFolderAssign = (overrideName?: string) => {
    if (!folderAssignTarget || !onUpdatePersonalization) return;
    const rawVal = overrideName !== undefined ? overrideName : folderAssignDraft;
    const cleaned = rawVal.trim().slice(0, 80);
    const nextMap = { ...(personalization.custom_entity_folders || {}) };
    if (cleaned) {
      nextMap[folderAssignTarget.entity_id] = cleaned;
    } else {
      delete nextMap[folderAssignTarget.entity_id];
    }
    onUpdatePersonalization({ custom_entity_folders: nextMap });
    setFolderAssignTarget(null);
  };

  const handleToggleArchiveEntity = useCallback(
    (entity: DirectoryEntity) => {
      if (!onUpdatePersonalization) return;
      const currentlyArchived = isEntityArchived(entity, personalization);
      const serverArchived = isEntityArchived(entity);
      const prevArchived = Array.isArray(personalization.archived_entities)
        ? personalization.archived_entities
        : [];
      const prevUnarchived = Array.isArray(personalization.unarchived_entities)
        ? personalization.unarchived_entities
        : [];
      let nextArchived = prevArchived.filter((id) => id !== entity.entity_id);
      let nextUnarchived = prevUnarchived.filter((id) => id !== entity.entity_id);
      if (currentlyArchived) {
        if (serverArchived) {
          nextUnarchived = [...nextUnarchived, entity.entity_id];
        }
      } else if (!serverArchived) {
        nextArchived = [...nextArchived, entity.entity_id];
      }
      onUpdatePersonalization({
        archived_entities: nextArchived,
        unarchived_entities: nextUnarchived,
      });
    },
    [onUpdatePersonalization, personalization]
  );

  const listWallpaperDataUrl = sanitizeRasterImageDataUrl(
    personalization.page_wallpapers?.messages || personalization.list_wallpaper_data_url
  );
  const entityAvatars = personalization.entity_avatars || {};
  const pinnedSet = useMemo(
    () => new Set(personalization.pinned_entities || []),
    [personalization.pinned_entities]
  );

  const visibleItems = inAssistantView ? assistantList : inArchivedView ? archivedList : mainList;
  const showAiHostFilterStrip =
    !pureSocialMode &&
    filter !== "friends" &&
    (dynamicHostTabs.length > 1 ||
      machineOptions.length > 1 ||
      scopedWorkspaceOptions.length > 0 ||
      (surfaceVariety.hasCli && surfaceVariety.hasDesktop) ||
      activeDimFilterCount > 0);
  const isFolderModeActive =
    !pureSocialMode && !inAssistantView && !isBoardOnlyTab && listViewMode !== "timeline";
  const folderPartition = useMemo(() => {
    if (!isFolderModeActive) return null;
    return groupConversationsIntoFolders(
      visibleItems,
      listViewMode === "folder_fixed" ? "folder_fixed" : "folder_recent",
      {
        ...personalization,
        folder_split_by_host: folderSplitByHost,
      },
      effectiveHostFilter,
      mutedSet
    );
  }, [
    isFolderModeActive,
    visibleItems,
    listViewMode,
    personalization,
    folderSplitByHost,
    effectiveHostFilter,
    mutedSet,
  ]);

  const handleResetFolderOrders = useCallback(() => {
    if (!onUpdatePersonalization) return;
    onUpdatePersonalization({ folder_order: [], folder_item_order: {} });
    setFolderReorderMode(false);
  }, [onUpdatePersonalization]);

  const handleReorderFolder = useCallback(
    (folderKey: string, direction: "up" | "down" | "top") => {
      if (!folderPartition || !onUpdatePersonalization) return;
      const displayedKeys = folderPartition.folders.map((f) => f.key);
      const nextOrder = reorderOrderedKeys(
        displayedKeys,
        personalization.folder_order,
        folderKey,
        direction
      );
      onUpdatePersonalization({ folder_order: nextOrder });
    },
    [folderPartition, onUpdatePersonalization, personalization.folder_order]
  );

  const handleReorderFolderItem = useCallback(
    (
      folderKey: string,
      itemIds: string[],
      targetEntityId: string,
      direction: "up" | "down" | "top"
    ) => {
      if (!onUpdatePersonalization) return;
      const curMap = personalization.folder_item_order || {};
      const nextIds = reorderOrderedKeys(itemIds, curMap[folderKey], targetEntityId, direction);
      onUpdatePersonalization({
        folder_item_order: {
          ...curMap,
          [folderKey]: nextIds,
        },
      });
    },
    [onUpdatePersonalization, personalization.folder_item_order]
  );

  const handleDragMoveFolder = useCallback(
    (sourceKey: string, targetKey: string, position: "before" | "after") => {
      if (!folderPartition || !onUpdatePersonalization) return;
      const displayedKeys = folderPartition.folders.map((f) => f.key);
      const nextOrder = moveOrderedKeyToIndex(
        displayedKeys,
        personalization.folder_order,
        sourceKey,
        targetKey,
        position
      );
      onUpdatePersonalization({ folder_order: nextOrder });
    },
    [folderPartition, onUpdatePersonalization, personalization.folder_order]
  );

  const handleDragMoveFolderItem = useCallback(
    (
      folderKey: string,
      groupIds: string[],
      sourceId: string,
      targetId: string,
      position: "before" | "after"
    ) => {
      if (!onUpdatePersonalization) return;
      const curMap = personalization.folder_item_order || {};
      const nextIds = moveOrderedKeyToIndex(
        groupIds,
        curMap[folderKey],
        sourceId,
        targetId,
        position
      );
      onUpdatePersonalization({
        folder_item_order: {
          ...curMap,
          [folderKey]: nextIds,
        },
      });
    },
    [onUpdatePersonalization, personalization.folder_item_order]
  );

  const computeDragDropTarget = useCallback(
    (
      cur: FolderDragState,
      clientY: number
    ): { overKey: string | null; position: "before" | "after" } => {
      const container = listScrollRef.current;
      if (!container) return { overKey: cur.overKey, position: cur.position };

      let candidates: Array<{ key: string; rect: DOMRect }> = [];
      if (cur.kind === "folder") {
        const els = container.querySelectorAll<HTMLElement>("[data-drag-folder-key]");
        els.forEach((el) => {
          const key = el.dataset.dragFolderKey;
          if (!key) return;
          candidates.push({ key, rect: el.getBoundingClientRect() });
        });
      } else {
        const els = container.querySelectorAll<HTMLElement>("[data-drag-item-id]");
        const wantPinned = cur.isPinnedGroup ? "1" : "0";
        els.forEach((el) => {
          const key = el.dataset.dragItemId;
          if (
            !key ||
            el.dataset.dragItemFolder !== cur.folderKey ||
            el.dataset.dragItemPinned !== wantPinned
          ) {
            return;
          }
          candidates.push({ key, rect: el.getBoundingClientRect() });
        });
      }

      if (candidates.length === 0) return { overKey: null, position: "after" };

      // Check top/bottom boundaries first for effortless drag-to-first / drag-to-last
      if (clientY <= candidates[0].rect.top) {
        return { overKey: candidates[0].key, position: "before" };
      }
      const last = candidates[candidates.length - 1];
      if (clientY >= last.rect.bottom) {
        return { overKey: last.key, position: "after" };
      }

      let best = candidates[0];
      let bestDist = Infinity;
      for (const c of candidates) {
        if (clientY >= c.rect.top && clientY <= c.rect.bottom) {
          const mid = c.rect.top + c.rect.height / 2;
          return { overKey: c.key, position: clientY < mid ? "before" : "after" };
        }
        const mid = c.rect.top + c.rect.height / 2;
        const dist = Math.abs(clientY - mid);
        if (dist < bestDist) {
          bestDist = dist;
          best = c;
        }
      }
      const bestMid = best.rect.top + best.rect.height / 2;
      return { overKey: best.key, position: clientY < bestMid ? "before" : "after" };
    },
    []
  );

  // Cancel any in-flight drag cleanly if reorder mode closes or view switches
  useEffect(() => {
    if (!folderReorderMode || !isFolderModeActive) {
      dragStateRef.current = null;
      setDragState(null);
    }
  }, [folderReorderMode, isFolderModeActive]);

  const isDraggingActive = dragState !== null;

  useEffect(() => {
    if (!isDraggingActive) return;

    const prevUserSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";

    let rafId: number | null = null;
    const stepAutoScroll = () => {
      const cur = dragStateRef.current;
      const container = listScrollRef.current;
      if (!cur || !container) return;
      const rect = container.getBoundingClientRect();
      const topZone = 56;
      const bottomZone = window.innerWidth < 768 ? 128 : 68;
      let delta = 0;
      if (cur.currentY < rect.top + topZone) {
        const ratio = Math.min(1, Math.max(0, (rect.top + topZone - cur.currentY) / topZone));
        delta = -Math.round(3 + ratio * 11);
      } else if (cur.currentY > rect.bottom - bottomZone) {
        const ratio = Math.min(1, Math.max(0, (cur.currentY - (rect.bottom - bottomZone)) / bottomZone));
        delta = Math.round(3 + ratio * 11);
      }
      if (delta !== 0) {
        const beforeTop = container.scrollTop;
        container.scrollTop += delta;
        if (container.scrollTop !== beforeTop) {
          const hit = computeDragDropTarget(cur, cur.currentY);
          if (hit.overKey !== cur.overKey || hit.position !== cur.position) {
            const updated: FolderDragState = {
              ...cur,
              overKey: hit.overKey,
              position: hit.position,
            };
            dragStateRef.current = updated;
            setDragState(updated);
          }
        }
      }
      rafId = window.requestAnimationFrame(stepAutoScroll);
    };
    rafId = window.requestAnimationFrame(stepAutoScroll);

    const handlePointerMove = (ev: PointerEvent) => {
      const cur = dragStateRef.current;
      if (!cur || ev.pointerId !== cur.pointerId) return;
      if (ev.cancelable) ev.preventDefault();
      const moved =
        cur.moved || Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) >= 4;
      const hit = computeDragDropTarget(cur, ev.clientY);
      const updated: FolderDragState = {
        ...cur,
        currentX: ev.clientX,
        currentY: ev.clientY,
        moved,
        overKey: hit.overKey,
        position: hit.position,
      };
      dragStateRef.current = updated;
      setDragState(updated);
    };

    const finishDrag = (ev: PointerEvent, commit: boolean) => {
      const cur = dragStateRef.current;
      if (!cur || ev.pointerId !== cur.pointerId) return;
      dragStateRef.current = null;
      setDragState(null);
      if (cur.moved) {
        justDraggedUntilRef.current = Date.now() + 180;
      }
      if (commit && cur.overKey && cur.overKey !== cur.sourceKey) {
        if (cur.kind === "folder") {
          handleDragMoveFolder(cur.sourceKey, cur.overKey, cur.position);
        } else {
          handleDragMoveFolderItem(
            cur.folderKey,
            cur.groupIds,
            cur.sourceKey,
            cur.overKey,
            cur.position
          );
        }
      }
    };

    const handlePointerUp = (ev: PointerEvent) => finishDrag(ev, true);
    const handlePointerCancel = (ev: PointerEvent) => finishDrag(ev, false);
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (
        ev.key !== "Escape" ||
        ev.defaultPrevented ||
        !backStateRef.current.isListVisible ||
        hasCatLinkBackHandlerAbove(40)
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      dragStateRef.current = null;
      setDragState(null);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      document.body.style.userSelect = prevUserSelect;
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [isDraggingActive, computeDragDropTarget, handleDragMoveFolder, handleDragMoveFolderItem]);

  const handleStartFolderDrag = (
    ev: React.PointerEvent<HTMLElement>,
    folderKey: string,
    label: string,
    count: number
  ) => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    const initial: FolderDragState = {
      kind: "folder",
      sourceKey: folderKey,
      overKey: folderKey,
      position: "before",
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      currentX: ev.clientX,
      currentY: ev.clientY,
      moved: false,
      label,
      count,
    };
    dragStateRef.current = initial;
    setDragState(initial);
  };

  const handleStartItemDrag = (
    ev: React.PointerEvent<HTMLElement>,
    folderKey: string,
    groupIds: string[],
    isPinnedGroup: boolean,
    entityId: string,
    label: string
  ) => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    const initial: FolderDragState = {
      kind: "item",
      folderKey,
      groupIds,
      isPinnedGroup,
      sourceKey: entityId,
      overKey: entityId,
      position: "before",
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      currentX: ev.clientX,
      currentY: ev.clientY,
      moved: false,
      label,
    };
    dragStateRef.current = initial;
    setDragState(initial);
  };

  const renderConversationRow = (
    item: DirectoryEntity,
    rowOpts?: {
      compactFolderRow?: boolean;
      showHostInRow?: boolean;
      showCliBadgeInCompact?: boolean;
      folderKey?: string;
      folderItemIds?: string[];
      itemIndex?: number;
      isPinnedGroup?: boolean;
    }
  ) => {
    const selected = item.entity_id === selectedEntityId;
    const transfer = isTransferEntity(item);
    const inbox = isInboxEntity(item);
    const friend = isFriendEntity(item);
    const room = isRoomEntity(item);
    const cliSession = isEntityCliSession(item);
    const archivedSession = isEntityArchived(item, personalization);
    const rawNotifyMode = getEffectiveNotifyMode(item.entity_id, personalization, mutedSet);
    const notifyMode: NotifyMode =
      transfer && rawNotifyMode === "assistant" ? "notify" : rawNotifyMode;
    const isPinned = pinnedSet.has(item.entity_id);
    const mTag = !friend && !room && item.machine_id ? formatMachineName(item.machine_id) : null;
    const hTag = !friend && !room ? formatEntityHostBucket(item) : "";
    const unread = item.unread_count ?? 0;
    const customAvatar = sanitizeRasterImageDataUrl(entityAvatars[item.entity_id]);
    const resolvedAvatar = friend
      ? resolveSafeAvatarUrl(item.avatar_url) || customAvatar
      : customAvatar;
    const { title: displayTitle } = getReadableEntityTitle(item, personalization);
    const entityMachineOffline = machinePresence
      ? isEntityMachineOffline(item.entity_id, item, machinePresence)
      : false;
    const outboxCount = outboxCountsByEntity?.[item.entity_id] ?? 0;
    const entityUploadProgress = uploadProgressByEntity?.[item.entity_id];
    const hasActiveEntityUpload = Boolean(
      entityUploadProgress &&
        (entityUploadProgress.phase === "init" ||
          entityUploadProgress.phase === "uploading" ||
          entityUploadProgress.phase === "completing")
    );
    const presenceInfo = resolveConversationListPresence({
      item,
      rawPresence: presenceByEntity[item.entity_id],
      cachedMessages: messagesByEntity[item.entity_id],
      ownerPeerId: ownerPeerId || "",
      isTransferOrFriend: transfer || friend,
    });
    const compactRow = Boolean(rowOpts?.compactFolderRow);
    const canReorderItem =
      compactRow &&
      folderReorderMode &&
      listViewMode === "folder_fixed" &&
      Boolean(onUpdatePersonalization) &&
      Boolean(rowOpts?.folderKey) &&
      Array.isArray(rowOpts?.folderItemIds) &&
      (rowOpts?.folderItemIds?.length || 0) > 1;
    const isItemDragSource =
      dragState?.kind === "item" &&
      dragState.folderKey === rowOpts?.folderKey &&
      dragState.sourceKey === item.entity_id;
    const isItemDropBefore =
      dragState?.kind === "item" &&
      dragState.folderKey === rowOpts?.folderKey &&
      dragState.overKey === item.entity_id &&
      dragState.sourceKey !== item.entity_id &&
      dragState.position === "before";
    const isItemDropAfter =
      dragState?.kind === "item" &&
      dragState.folderKey === rowOpts?.folderKey &&
      dragState.overKey === item.entity_id &&
      dragState.sourceKey !== item.entity_id &&
      dragState.position === "after";

    return (
      <div
        key={item.entity_id}
        data-drag-item-id={canReorderItem ? item.entity_id : undefined}
        data-drag-item-folder={canReorderItem ? rowOpts?.folderKey : undefined}
        data-drag-item-pinned={canReorderItem ? (rowOpts?.isPinnedGroup ? "1" : "0") : undefined}
        role="button"
        tabIndex={0}
        onClick={() => {
          if (Date.now() < justDraggedUntilRef.current) return;
          onSelectEntity(item.entity_id);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectEntity(item.entity_id);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenuAt(item.entity_id, e.clientX, e.clientY);
        }}
        className={`group spring-btn relative w-full text-left flex items-start cursor-pointer outline-none transition-opacity ${
          compactRow ? "px-2 py-1.5 rounded-[13px] gap-2" : "px-2.5 py-2.5 rounded-[16px] gap-2.5"
        }`}
        style={{
          opacity: isItemDragSource ? 0.38 : 1,
          background: isItemDragSource
            ? "var(--accent-soft)"
            : selected
              ? "rgba(var(--surface-rgb), calc(var(--bubble-alpha) * 0.92))"
              : transfer
                ? "linear-gradient(135deg, rgba(6, 182, 212, 0.11) 0%, rgba(16, 185, 129, 0.09) 100%)"
                : isPinned
                  ? "rgba(var(--surface-rgb), 0.24)"
                  : "transparent",
          border: isItemDragSource
            ? "1.5px dashed var(--accent)"
            : selected
              ? transfer
                ? "1px solid rgba(20, 184, 166, 0.52)"
                : "1px solid var(--border-color)"
              : transfer
                ? "1px solid rgba(20, 184, 166, 0.24)"
                : "1px solid transparent",
          boxShadow: selected
            ? transfer
              ? "0 4px 16px rgba(16, 185, 129, 0.14)"
              : "0 4px 14px rgba(10, 20, 40, 0.08)"
            : "none",
        }}
      >
        {isItemDropBefore && (
          <div
            className="pointer-events-none absolute -top-[3px] left-2 right-2 h-[3px] rounded-full z-20 flex items-center"
            style={{ background: "var(--accent)", boxShadow: "0 0 8px var(--accent)" }}
          >
            <span
              className="w-2 h-2 rounded-full -ml-1"
              style={{ background: "var(--accent)" }}
            />
          </div>
        )}
        {isItemDropAfter && (
          <div
            className="pointer-events-none absolute -bottom-[3px] left-2 right-2 h-[3px] rounded-full z-20 flex items-center"
            style={{ background: "var(--accent)", boxShadow: "0 0 8px var(--accent)" }}
          >
            <span
              className="w-2 h-2 rounded-full -ml-1"
              style={{ background: "var(--accent)" }}
            />
          </div>
        )}
        {/* Avatar circle */}
        <div
          className={`relative shrink-0 flex items-center justify-center font-semibold ${
            compactRow ? "w-7 h-7 text-[11.5px] mt-0.5" : "w-10 h-10 text-[14px]"
          } ${item.kind === "board" || inbox || transfer ? (compactRow ? "rounded-[10px]" : "rounded-[14px]") : "rounded-full"}`}
          style={{
            background: resolvedAvatar
              ? "transparent"
              : transfer
                ? "linear-gradient(135deg, #06b6d4 0%, #10b981 100%)"
                : friend
                  ? "linear-gradient(135deg, #34d399 0%, #059669 100%)"
                  : room
                    ? "linear-gradient(135deg, #38bdf8 0%, #10b981 100%)"
                    : item.kind === "board"
                      ? "rgba(16, 185, 129, 0.18)"
                      : inbox
                        ? "rgba(245, 158, 11, 0.20)"
                        : "var(--accent-soft)",
            color:
              transfer || friend || room
                ? "#ffffff"
                : item.kind === "board"
                  ? "var(--ok)"
                  : "var(--accent-strong)",
            boxShadow:
              !resolvedAvatar && (transfer || friend)
                ? "0 4px 12px rgba(16, 185, 129, 0.24)"
                : undefined,
          }}
        >
          {resolvedAvatar ? (
            <img
              src={resolvedAvatar}
              alt={displayTitle}
              className={`${compactRow ? "w-7 h-7" : "w-10 h-10"} object-cover ${
                item.kind === "board" || inbox || transfer ? (compactRow ? "rounded-[10px]" : "rounded-[14px]") : "rounded-full"
              }`}
            />
          ) : transfer ? (
            <ArrowLeftRight className={compactRow ? "w-3.5 h-3.5" : "w-[18px] h-[18px]"} strokeWidth={2.2} />
          ) : item.kind === "board" ? (
            <Hash className={compactRow ? "w-3.5 h-3.5" : "w-4 h-4"} />
          ) : inbox ? (
            <Inbox className={compactRow ? "w-3.5 h-3.5" : "w-4 h-4"} />
          ) : (
            displayTitle.slice(0, 1).toUpperCase()
          )}

          {(friend || connected) && !entityMachineOffline && presenceInfo?.active ? (
            <span
              className={`absolute -bottom-0.5 -right-0.5 rounded-full border-2 animate-pulse ${
                compactRow ? "w-2.5 h-2.5" : "w-3 h-3"
              }`}
              style={{
                background: "var(--ok)",
                borderColor: "rgba(var(--surface-rgb), 0.95)",
              }}
            />
          ) : (friend || connected) && !entityMachineOffline && item.online && !item.blocked ? (
            <span
              className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2"
              style={{
                background: "var(--ok)",
                borderColor: "rgba(var(--surface-rgb), 0.9)",
              }}
            />
          ) : null}
        </div>

        {/* Title, tags, preview & right actions */}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1">
            <div className="flex items-center gap-1 min-w-0">
              {isPinned && (
                <Pin
                  className="w-3 h-3 shrink-0 opacity-75"
                  style={{ color: "var(--accent-strong)" }}
                />
              )}
              <span
                className={`font-semibold truncate ${
                  compactRow ? "text-[12.5px] leading-snug" : "catlink-scaled-title"
                }`}
              >
                {displayTitle}
              </span>
              {hasActiveEntityUpload && entityUploadProgress ? (
                (() => {
                  const uploadPct =
                    entityUploadProgress.totalBytes > 0
                      ? Math.min(
                          100,
                          Math.max(
                            0,
                            Math.round(
                              (entityUploadProgress.uploadedBytes /
                                entityUploadProgress.totalBytes) *
                                100
                            )
                          )
                        )
                      : 0;
                  const uploadBadgeLabel =
                    entityUploadProgress.phase === "completing"
                      ? "校验中"
                      : entityUploadProgress.phase === "init"
                        ? "准备中"
                        : entityUploadProgress.totalBytes > 0
                          ? compactRow
                            ? `${uploadPct}%`
                            : `上传 ${uploadPct}%`
                          : compactRow
                            ? "上传"
                            : "上传中";
                  return (
                    <span
                      data-entity-upload-badge="1"
                      className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10px] font-semibold shrink-0 tabular-nums whitespace-nowrap"
                      style={{
                        background: "rgba(47, 155, 244, 0.16)",
                        color: "var(--accent-strong)",
                        border: "1px solid rgba(47, 155, 244, 0.34)",
                      }}
                      title={`${entityUploadProgress.fileName || "文件"} · ${uploadBadgeLabel}`}
                    >
                      <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
                      <span>{uploadBadgeLabel}</span>
                    </span>
                  );
                })()
              ) : outboxCount > 0 ? (
                <span
                  className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10px] font-semibold shrink-0 tabular-nums whitespace-nowrap"
                  style={{
                    background: "rgba(229, 153, 24, 0.18)",
                    color: "var(--warn)",
                    border: "1px solid rgba(229, 153, 24, 0.34)",
                  }}
                  title={`有 ${outboxCount} 条待发消息，电脑上线后自动发送`}
                >
                  <Clock className="w-2.5 h-2.5 shrink-0" />
                  <span>待发 {outboxCount}</span>
                </span>
              ) : null}
              {compactRow && cliSession && rowOpts?.showCliBadgeInCompact && (
                <span
                  className="inline-flex items-center gap-0.5 px-1 py-[0.5px] rounded text-[9px] font-semibold shrink-0"
                  style={{
                    background: "rgba(245, 158, 11, 0.16)",
                    color: "var(--warn)",
                  }}
                >
                  <Terminal className="w-2.5 h-2.5" />
                  <span>CLI</span>
                </span>
              )}
              {compactRow && archivedSession && !inArchivedView && (
                <span
                  className="px-1 py-[0.5px] rounded text-[9px] font-medium shrink-0"
                  style={{
                    background: "rgba(148, 163, 184, 0.22)",
                    color: "var(--text-secondary)",
                  }}
                >
                  已归档
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {canReorderItem && rowOpts?.folderKey && rowOpts?.folderItemIds ? (
                <>
                  <button
                    type="button"
                    disabled={(rowOpts.itemIndex ?? 0) === 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleReorderFolderItem(rowOpts.folderKey!, rowOpts.folderItemIds!, item.entity_id, "top");
                    }}
                    title="移到组内最前"
                    aria-label={`置顶会话 ${displayTitle}`}
                    className="w-7 h-7 rounded-lg flex items-center justify-center hover:bg-black/10 disabled:opacity-25 cursor-pointer"
                    style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                  >
                    <ArrowUpToLine className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    data-drag-handle="item"
                    data-item-id={item.entity_id}
                    onPointerDown={(e) =>
                      handleStartItemDrag(
                        e,
                        rowOpts.folderKey!,
                        rowOpts.folderItemIds!,
                        Boolean(rowOpts.isPinnedGroup),
                        item.entity_id,
                        displayTitle
                      )
                    }
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowUp") {
                        e.preventDefault();
                        e.stopPropagation();
                        handleReorderFolderItem(rowOpts.folderKey!, rowOpts.folderItemIds!, item.entity_id, "up");
                      } else if (e.key === "ArrowDown") {
                        e.preventDefault();
                        e.stopPropagation();
                        handleReorderFolderItem(rowOpts.folderKey!, rowOpts.folderItemIds!, item.entity_id, "down");
                      }
                    }}
                    title="按住上下拖动调整顺序（支持方向键微调）"
                    aria-label={`按住拖动会话 ${displayTitle}`}
                    className="w-8 h-7 rounded-lg flex items-center justify-center touch-none select-none cursor-grab active:cursor-grabbing hover:bg-black/10"
                    style={{
                      background: "var(--accent-soft)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    <GripVertical className="w-4 h-4" />
                  </button>
                </>
              ) : (
                <>
                  {(() => {
                    const displayTs = getConversationListDisplayTimestamp(item);
                    return displayTs ? (
                      <span className="text-[10.5px] opacity-60 tabular-nums">
                        {formatRelativeTimeShort(displayTs)}
                      </span>
                    ) : null;
                  })()}
                  <button
                    type="button"
                    aria-label="更多操作"
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openMenuAt(item.entity_id, rect.right - 196, rect.bottom + 6);
                    }}
                    className="p-0.5 rounded-lg opacity-55 md:opacity-0 md:group-hover:opacity-85 hover:!opacity-100 hover:bg-black/10 transition-opacity cursor-pointer"
                  >
                    <MoreHorizontal className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Micro badges (compact folder mode omits redundant workspace tag to keep dense IDE tree feel) */}
          {!compactRow && (
            <div className="flex items-center gap-1 mt-0.5 flex-wrap">
              {friend && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(16, 185, 129, 0.15)",
                    color: "var(--ok)",
                    border: "1px solid rgba(16, 185, 129, 0.22)",
                  }}
                >
                  好友
                </span>
              )}
              {friend && item.blocked && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(148, 163, 184, 0.20)",
                    color: "var(--text-muted)",
                  }}
                >
                  已拉黑
                </span>
              )}
              {room && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(16, 185, 129, 0.15)",
                    color: "var(--ok)",
                  }}
                >
                  群聊
                </span>
              )}
              {transfer && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-semibold"
                  style={{
                    background:
                      "linear-gradient(135deg, rgba(6, 182, 212, 0.18), rgba(16, 185, 129, 0.18))",
                    color: "var(--ok)",
                    border: "1px solid rgba(20, 184, 166, 0.24)",
                  }}
                >
                  手机↔电脑
                </span>
              )}
              {item.kind === "board" && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{ background: "rgba(16, 185, 129, 0.16)", color: "var(--ok)" }}
                >
                  交流板
                </span>
              )}
              {item.kind === "board" &&
                ((item.member_count && item.member_count > 0) || (item.members?.length || 0) > 0) && (
                  <span
                    className="px-1.5 py-[1px] rounded-md text-[10px] font-medium opacity-80"
                    style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                  >
                    {item.member_count && item.member_count > 0
                      ? item.member_count
                      : item.members?.length}
                    人
                  </span>
                )}
              {item.kind === "board" && !isOwnerSubscribedToBoard(item) && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{ background: "rgba(229, 153, 24, 0.16)", color: "var(--warn)" }}
                >
                  旁观
                </span>
              )}
              {item.kind === "board" && item.latest_floor ? (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium opacity-75"
                  style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                >
                  #{item.latest_floor}
                </span>
              ) : null}
              {mTag && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-md text-[10px] font-medium shrink-0"
                  style={
                    entityMachineOffline
                      ? {
                          background: "rgba(148, 163, 184, 0.16)",
                          color: "var(--text-muted)",
                          opacity: 0.85,
                        }
                      : { background: "var(--accent-soft)", color: "var(--accent-strong)" }
                  }
                  title={entityMachineOffline ? `${mTag}当前离线，发送将自动暂存待发` : undefined}
                >
                  {entityMachineOffline && (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ background: "var(--text-muted)", opacity: 0.7 }}
                    />
                  )}
                  <span>{entityMachineOffline ? `${mTag} · 离线` : mTag}</span>
                </span>
              )}
              {hTag && (
                <span
                  className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={
                    cliSession
                      ? {
                          background: "rgba(245, 158, 11, 0.16)",
                          color: "var(--warn)",
                          border: "1px solid rgba(245, 158, 11, 0.24)",
                        }
                      : { background: "rgba(var(--surface-rgb), 0.48)", opacity: 0.85 }
                  }
                >
                  {cliSession && <Terminal className="w-2.5 h-2.5 shrink-0" />}
                  <span>{hTag}</span>
                </span>
              )}
              {archivedSession && (
                <span
                  className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(148, 163, 184, 0.20)",
                    color: "var(--text-secondary)",
                  }}
                >
                  <Archive className="w-2.5 h-2.5 shrink-0" />
                  <span>已归档</span>
                </span>
              )}
              {!friend && !room && item.workspace && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] opacity-75 max-w-[92px] truncate"
                  style={{ background: "rgba(var(--surface-rgb), 0.38)" }}
                  title={item.workspace}
                >
                  {item.workspace}
                </span>
              )}
              {notifyMode === "quiet" && (
                <span title="提醒但免打扰" className="inline-flex items-center opacity-60 ml-0.5">
                  <BellOff className="w-3 h-3" />
                </span>
              )}
              {notifyMode === "mute" && (
                <span
                  title="已完全静音"
                  className="inline-flex items-center opacity-70 ml-0.5"
                  style={{ color: "var(--text-muted)" }}
                >
                  <VolumeX className="w-3 h-3" />
                </span>
              )}
            </div>
          )}

          {/* Draft, live presence indicator, or last message preview + unread badge */}
          <div className={`flex items-center justify-between gap-2 ${compactRow ? "mt-0.5" : "mt-1"}`}>
            {(() => {
              const draftPreview = formatDraftPreview(draftByEntity?.[item.entity_id]);
              const pendingUploadCount = pendingUploadsByEntity?.[item.entity_id]?.length || 0;
              const replyTarget = replyTargetByEntity?.[item.entity_id];
              const entityMentions = mentionsByEntity?.[item.entity_id] || [];
              const entityContextRefs = contextRefsByEntity?.[item.entity_id] || [];
              const hasDraftExtras =
                pendingUploadCount > 0 ||
                Boolean(replyTarget) ||
                entityMentions.length > 0 ||
                entityContextRefs.length > 0;
              if (draftPreview || hasDraftExtras) {
                const tags: string[] = [];
                if (replyTarget) tags.push("[回复引用]");
                if (entityMentions.length > 0) {
                  tags.push(
                    entityMentions.length > 1
                      ? `[@提及×${entityMentions.length}]`
                      : `[@${entityMentions[0].label || entityMentions[0].alias}]`
                  );
                }
                if (entityContextRefs.length > 0) {
                  tags.push(
                    entityContextRefs.length > 1
                      ? `[上下文引用×${entityContextRefs.length}]`
                      : "[上下文引用]"
                  );
                }
                if (pendingUploadCount > 0) {
                  tags.push(
                    pendingUploadCount > 1 ? `[待发附件×${pendingUploadCount}]` : "[待发附件]"
                  );
                }
                if (draftPreview) tags.push(draftPreview);
                const combinedPreview = tags.join(" ");
                return (
                  <div className="flex items-center gap-1 catlink-scaled-preview min-w-0">
                    <Pencil className="w-3 h-3 shrink-0" style={{ color: "#f97316" }} />
                    <span className="font-semibold shrink-0" style={{ color: "#f97316" }}>
                      [草稿]
                    </span>
                    <span className="truncate" style={{ color: "var(--text-secondary)" }}>
                      {combinedPreview}
                    </span>
                  </div>
                );
              }
              if ((friend || connected) && !entityMachineOffline && presenceInfo?.active) {
                return (
                  <div
                    className="flex items-center gap-1.5 catlink-scaled-preview font-medium truncate min-w-0"
                    style={{ color: "var(--ok)" }}
                  >
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0 animate-pulse"
                      style={{ background: "var(--ok)" }}
                    />
                    <span className="truncate">{presenceInfo.text}</span>
                  </div>
                );
              }
              return (
                <p
                  className={`${compactRow ? "text-[11px]" : "catlink-scaled-preview"} truncate`}
                  style={{ color: "var(--text-secondary)" }}
                >
                  {compactRow && rowOpts?.showHostInRow && hTag ? `${hTag} · ` : ""}
                  {compactRow && mTag && machineOptions.length > 2 ? `${mTag} · ` : ""}
                  {item.last_preview ||
                    (transfer
                      ? "手机↔电脑互传文件、图片与备忘"
                      : friend
                        ? item.blocked
                          ? "已拉黑此好友"
                          : "端到端加密好友私聊"
                        : "点击进入纯净聊天流")}
                </p>
              );
            })()}

            {unread > 0 && notifyMode === "notify" && (
              <span
                className="min-w-[18px] h-[18px] px-1.5 rounded-full text-[10.5px] font-semibold flex items-center justify-center shrink-0 tabular-nums"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                {unread > 99 ? "99+" : unread}
              </span>
            )}
            {unread > 0 && (notifyMode === "quiet" || notifyMode === "assistant") && (
              <span
                className="min-w-[18px] h-[18px] px-1.5 rounded-full text-[10px] font-semibold flex items-center justify-center shrink-0 tabular-nums"
                style={{
                  background: "rgba(128, 148, 178, 0.36)",
                  color: "var(--text-secondary)",
                }}
                title={notifyMode === "quiet" ? "免打扰未读提示" : "消息助手未读数"}
              >
                {unread > 99 ? "99+" : unread}
              </span>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <section
      className="relative flex flex-col w-full md:w-[244px] lg:w-[286px] xl:w-[310px] shrink-0 h-full md:h-auto md:mb-3 md:ml-2.5 md:rounded-[22px] overflow-hidden glass-sidebar"
      style={
        listWallpaperDataUrl
          ? {
              backgroundImage: `linear-gradient(rgba(var(--surface-rgb), var(--sidebar-alpha)), rgba(var(--surface-rgb), var(--sidebar-alpha))), url("${listWallpaperDataUrl}")`,
              backgroundSize: "cover",
              backgroundPosition: "center",
            }
          : undefined
      }
    >
      {/* Mobile floating top header */}
      <div
        className="md:hidden flex items-center justify-between px-4 pb-2 shrink-0 gap-2"
        style={{ paddingTop: "calc(12px + var(--safe-top))" }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-bold text-[17px] tracking-tight truncate">
            {isBoardOnlyTab ? "协作交流板" : "猫猫连线"}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onOpenContacts}
            title="去通讯录找对话"
            className="glass-chrome spring-btn p-1.5 rounded-full cursor-pointer"
            style={{ color: "var(--text-primary)" }}
          >
            <BookUser className="w-3.5 h-3.5" />
          </button>
          {(() => {
            const effectivePresence = machinePresence ?? INITIAL_MACHINE_PRESENCE_STATE;
            const allDesktopsOffline = Boolean(
              connected &&
                !pureSocialMode &&
                effectivePresence.known &&
                effectivePresence.onlineMachines.length === 0
            );
            const presenceShortLabel = formatTopBarPresenceLabel({
              connected,
              socialConnected,
              presence: effectivePresence,
              compact: true,
              pureSocialMode,
            });
            const hasCachedEntities = entities.some((e) => e.entity_id !== TRANSFER_ENTITY_ID);
            const capsuleLabel = allDesktopsOffline
              ? presenceShortLabel
              : connected && !pureSocialMode
                ? presenceShortLabel || "在线"
                : socialConnected
                  ? "社交在线"
                  : pureSocialMode || hasCachedEntities
                    ? "未连线"
                    : "待配对";
            const dotBackground = allDesktopsOffline
              ? "var(--warn)"
              : connected || socialConnected
                ? "var(--ok)"
                : "var(--danger)";
            const capsuleTitle = allDesktopsOffline
              ? "云链路已连通，当前没有在线电脑，发送将自动暂存待发"
              : undefined;
            return (
              <button
                type="button"
                onClick={connected || !onOpenOnboarding ? onOpenSettings : onOpenOnboarding}
                title={capsuleTitle}
                className="glass-chrome spring-btn flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer whitespace-nowrap shrink-0"
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ background: dotBackground }}
                />
                <Radio className="w-3 h-3 opacity-80 shrink-0" />
                <span>{capsuleLabel}</span>
              </button>
            );
          })()}
        </div>
      </div>

      {/* Assistant Folder Sub-Header when drilling into Message Assistant */}
      {scopedSearchEntityId ? (
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden px-2 pt-2.5 pb-2">
          <GlobalChatSearchPanel
            scopedEntityId={scopedSearchEntityId}
            isVisible={isListVisible}
            entities={entities}
            messagesByEntity={messagesByEntity}
            personalization={personalization}
            ownerPeerId={ownerPeerId}
            pureSocialMode={pureSocialMode}
            remoteSearchSupported={remoteSearchSupported}
            onFetchScopedEntityHits={
              onSearchMessagesRemote
                ? (eid, q) => onSearchMessagesRemote({ q, entity_id: eid, limit: 120 })
                : undefined
            }
            onSelectEntity={(eid) => {
              onCloseScopedSearch?.();
              onSelectEntity(eid);
            }}
            onJumpToMessage={(eid, msgId, cursorSeq) => {
              onCloseScopedSearch?.();
              if (onJumpToMessage) {
                onJumpToMessage(eid, msgId, cursorSeq);
              } else {
                onSelectEntity(eid);
              }
            }}
            onClose={() => onCloseScopedSearch?.()}
            className="flex-1 min-h-0"
          />
        </div>
      ) : inAssistantView ? (
        <div className="px-3 pt-3 pb-2 shrink-0 space-y-2 border-b border-[var(--border-subtle)]">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setInAssistantView(false)}
              className="spring-btn flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium cursor-pointer"
              style={{ background: "rgba(var(--surface-rgb), 0.45)", color: "var(--text-primary)" }}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{isBoardOnlyTab ? "返回交流板" : "返回消息"}</span>
            </button>
            <span className="text-[11px] font-medium opacity-75">
              {assistantList.length} 个收纳会话
            </span>
          </div>
          <div className="px-1">
            <div className="text-[13px] font-semibold flex items-center gap-1.5">
              <Archive className="w-3.5 h-3.5" style={{ color: "var(--accent-strong)" }} />
              <span>{isBoardOnlyTab ? "交流板消息助手" : "消息助手收纳盒"}</span>
            </div>
            <p className="text-[11px] opacity-70 mt-0.5">
              统一批阅低打扰会话（已自动忽略主列表筛选），右键或点三点可随时移回主列表。
            </p>
          </div>
        </div>
      ) : inArchivedView ? (
        <div className="px-3 pt-3 pb-2 shrink-0 space-y-2 border-b border-[var(--border-subtle)]">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => openArchivedView(false)}
              className="spring-btn flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium cursor-pointer"
              style={{ background: "rgba(var(--surface-rgb), 0.45)", color: "var(--text-primary)" }}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>{isBoardOnlyTab ? "返回交流板" : "返回消息"}</span>
            </button>
            <div className="flex items-center gap-1.5 shrink-0">
              {!isBoardOnlyTab && !pureSocialMode && (
                <button
                  type="button"
                  onClick={() =>
                    setListViewMode(listViewMode === "timeline" ? "folder_recent" : "timeline")
                  }
                  className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.42)",
                    color: "var(--text-secondary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  {listViewMode === "timeline" ? "按文件夹看" : "切时间流"}
                </button>
              )}
              <span className="text-[11px] font-medium opacity-75 tabular-nums">
                {archivedList.length} 个归档
              </span>
            </div>
          </div>
          <div className="px-1">
            <div className="text-[13px] font-semibold flex items-center gap-1.5">
              <Archive className="w-3.5 h-3.5" style={{ color: "var(--accent-strong)" }} />
              <span>已归档会话</span>
            </div>
            <p className="text-[11px] opacity-70 mt-0.5">
              已与活跃列表隔离；点开即可回看或续聊，右键或点三点可随时移出归档。
            </p>
          </div>
        </div>
      ) : (
        /* Search pill + QQ-style quick `+` action menu, primary category tabs & compact multi-dim filter strip */
        <div className="px-3 pt-3 pb-2 space-y-2 shrink-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="glass-chrome flex-1 min-w-0 flex items-center gap-2 px-3 py-1.5 rounded-full">
              <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={
                  isBoardOnlyTab
                    ? "搜交流板、成员或聊天内容..."
                    : pureSocialMode
                      ? "搜好友、备注或加密聊天记录..."
                      : "搜会话、备注或聊天记录..."
                }
                className="w-full min-w-0 bg-transparent outline-none text-[12.5px] placeholder:opacity-55"
                style={{ color: "var(--text-primary)" }}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label="清空搜索"
                  className="opacity-60 hover:opacity-100 cursor-pointer shrink-0"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div ref={plusMenuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setPlusMenuOpen((v) => !v)}
                aria-label={pureSocialMode ? "扫一扫加好友与快捷操作" : "加好友、发起交流板或快捷操作"}
                title={pureSocialMode ? "扫一扫加好友与名片入口" : "加好友、发起交流板与快捷入口"}
                className="glass-chrome spring-btn w-8 h-8 rounded-full flex items-center justify-center cursor-pointer"
                style={{
                  color: plusMenuOpen ? "var(--accent-strong)" : "var(--text-primary)",
                }}
              >
                <Plus className="w-4 h-4" />
              </button>

              {plusMenuOpen && (
                <div
                  className="anim-pop glass-panel absolute right-0 top-full mt-1.5 w-[186px] rounded-[18px] p-1.5 z-40 shadow-2xl space-y-0.5 text-[12px]"
                  style={{ background: "rgba(var(--surface-elevated-rgb), 0.96)" }}
                >
                  {onOpenAddFriend && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onOpenAddFriend();
                      }}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-2 rounded-xl hover:bg-black/8 text-left cursor-pointer font-medium"
                    >
                      <UserPlus className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                      <span>扫一扫加好友</span>
                    </button>
                  )}
                  {onOpenMyFriendCard && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onOpenMyFriendCard();
                      }}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-2 rounded-xl hover:bg-black/8 text-left cursor-pointer font-medium"
                    >
                      <QrCode className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                      <span>我的好友名片</span>
                    </button>
                  )}
                  {(onOpenAddFriend || onOpenMyFriendCard) &&
                    (!pureSocialMode || Boolean(onOpenFeedback)) && (
                      <div className="my-1 border-t border-[var(--border-subtle)]" />
                    )}
                  {!pureSocialMode && onCreateBoard && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onCreateBoard();
                      }}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-2 rounded-xl hover:bg-black/8 text-left cursor-pointer font-medium"
                    >
                      <Users className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                      <span>发起协作交流板</span>
                    </button>
                  )}
                  {!pureSocialMode && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onOpenContacts();
                      }}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-2 rounded-xl hover:bg-black/8 text-left cursor-pointer"
                    >
                      <BookUser className="w-3.5 h-3.5 shrink-0 opacity-80" />
                      <span>找全机对话与板子</span>
                    </button>
                  )}
                  {!pureSocialMode && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onSelectEntity(TRANSFER_ENTITY_ID);
                      }}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-2 rounded-xl hover:bg-black/8 text-left cursor-pointer"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                      <span>文件传输助手</span>
                    </button>
                  )}
                  {onOpenFeedback && (
                    <button
                      type="button"
                      onClick={() => {
                        setPlusMenuOpen(false);
                        onOpenFeedback();
                      }}
                      className="spring-btn w-full flex items-center gap-2 px-2.5 py-2 rounded-xl hover:bg-black/8 text-left cursor-pointer"
                    >
                      <MessageSquarePlus className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                      <span>提交建议 / 反馈</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {!isBoardOnlyTab && (
            <div className="flex items-center gap-1">
              {visibleFilterTabs.map((t) => {
                const active = filter === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setFilter(t.id)}
                    className="spring-btn flex-1 py-1 px-1 rounded-full text-[11px] font-medium cursor-pointer truncate"
                    style={{
                      background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.35)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                    }}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Compact quick strip: list view mode toggle (timeline / folder_recent / folder_fixed) + direct host tabs + filters */}
          {(!pureSocialMode || showAiHostFilterStrip) && (
          <div className="space-y-1.5">
            {!isBoardOnlyTab && !pureSocialMode && (
              <div className="flex items-center justify-between gap-1">
                <div
                  className="inline-flex items-center p-0.5 rounded-full min-w-0 flex-1"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.34)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  {(["timeline", "folder_recent", "folder_fixed"] as const).map((mode) => {
                    const active = listViewMode === mode;
                    const meta = LIST_VIEW_MODE_META[mode];
                    return (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setListViewMode(mode)}
                        title={meta.description}
                        className="spring-btn flex-1 min-w-0 flex items-center justify-center gap-0.5 px-1 py-0.5 rounded-full text-[10px] font-medium cursor-pointer whitespace-nowrap"
                        style={{
                          background: active ? "var(--accent)" : "transparent",
                          color: active ? "var(--accent-text)" : "var(--text-secondary)",
                        }}
                      >
                        {mode === "timeline" ? (
                          <Clock className="w-2.5 h-2.5 shrink-0 hidden sm:inline md:hidden lg:inline" />
                        ) : (
                          <Folder className="w-2.5 h-2.5 shrink-0 hidden sm:inline md:hidden lg:inline" />
                        )}
                        <span className="truncate">
                          {mode === "timeline" ? (
                            meta.shortLabel
                          ) : (
                            <>
                              <span className="md:hidden lg:inline">{meta.shortLabel}</span>
                              <span className="hidden md:inline lg:hidden">
                                {mode === "folder_recent" ? "组·最近" : "组·固定"}
                              </span>
                            </>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {isFolderModeActive && onUpdatePersonalization && (
                  <button
                    type="button"
                    onClick={() => setFolderReorderMode((v) => !v)}
                    title={folderReorderMode ? "完成排序调整" : "调整文件夹与会话固定顺序"}
                    className="spring-btn shrink-0 flex items-center gap-0.5 px-2 py-1 rounded-full text-[10px] font-medium cursor-pointer"
                    style={{
                      background: folderReorderMode
                        ? "var(--accent-soft)"
                        : "rgba(var(--surface-rgb), 0.36)",
                      color: folderReorderMode ? "var(--accent-strong)" : "var(--text-secondary)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <ArrowUpDown className="w-2.5 h-2.5" />
                    <span>{folderReorderMode ? "完成" : "调序"}</span>
                  </button>
                )}
              </div>
            )}

            {/* Direct one-tap host tabs ("one software per page") + expandable machine/workspace filter */}
            {showAiHostFilterStrip && (
            <>
            <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setFiltersExpanded((v) => !v)}
                className="spring-btn shrink-0 flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                style={{
                  background:
                    filtersExpanded || activeDimFilterCount > 0
                      ? "var(--accent-soft)"
                      : "rgba(var(--surface-rgb), 0.36)",
                  color:
                    filtersExpanded || activeDimFilterCount > 0
                      ? "var(--accent-strong)"
                      : "var(--text-secondary)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <Filter className="w-2.5 h-2.5" />
                <span>筛选</span>
                {activeDimFilterCount > 0 && (
                  <span
                    className="px-1 rounded-full text-[9.5px] font-bold"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    {activeDimFilterCount}
                  </span>
                )}
              </button>

              {dynamicHostTabs.length > 2 &&
                dynamicHostTabs.map((h) => {
                  const active = effectiveHostFilter === h.id;
                  const isCliTab = h.id === "CLI" || h.id.endsWith(" CLI");
                  return (
                    <button
                      key={`host_${h.id}`}
                      type="button"
                      onClick={() => setHostFilter(h.id)}
                      className="spring-btn shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                      style={{
                        background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.3)",
                        color: active ? "var(--accent-text)" : "var(--text-secondary)",
                      }}
                    >
                      {isCliTab && <Terminal className="w-2.5 h-2.5 shrink-0" />}
                      <span>{h.label}</span>
                    </button>
                  );
                })}

              {dynamicHostTabs.length <= 2 &&
                machineOptions.map((m) => {
                  const active = effectiveMachineFilter === m;
                  const label = m === "all" ? "全机" : formatMachineName(m);
                  return (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setMachineFilter(m)}
                      className="spring-btn shrink-0 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                      style={{
                        background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.3)",
                        color: active ? "var(--accent-text)" : "var(--text-secondary)",
                      }}
                    >
                      {label}
                    </button>
                  );
                })}

              {effectiveMachineFilter !== "all" && dynamicHostTabs.length > 2 && !filtersExpanded && (
                <button
                  type="button"
                  onClick={() => setMachineFilter("all")}
                  title="取消机器筛选"
                  className="spring-btn shrink-0 flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <span>{formatMachineName(effectiveMachineFilter)}</span>
                  <X className="w-2.5 h-2.5" />
                </button>
              )}

              {activeWorkspaceOption && !filtersExpanded && (
                <button
                  type="button"
                  onClick={() => setWorkspaceFilter("all")}
                  title={`取消工作区筛选：${activeWorkspaceOption.label}`}
                  className="spring-btn shrink-0 flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium max-w-[116px] cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <span className="truncate">{activeWorkspaceOption.label}</span>
                  <X className="w-2.5 h-2.5 shrink-0" />
                </button>
              )}

              {effectiveSurfaceFilter !== "all" && !filtersExpanded && (
                <button
                  type="button"
                  onClick={() => setSurfaceFilter("all")}
                  title="取消运行形态筛选"
                  className="spring-btn shrink-0 flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  {effectiveSurfaceFilter === "cli" && <Terminal className="w-2.5 h-2.5 shrink-0" />}
                  <span>{effectiveSurfaceFilter === "cli" ? "仅 CLI" : "仅桌面"}</span>
                  <X className="w-2.5 h-2.5 shrink-0" />
                </button>
              )}

              {isFolderModeActive && effectiveHostFilter === "all" && dynamicHostTabs.length > 2 && (
                <button
                  type="button"
                  onClick={toggleFolderSplitByHost}
                  title={
                    folderSplitByHost
                      ? "当前：同名文件夹按不同软件端分开显示（点击切换为合并显示）"
                      : "当前：同名文件夹跨软件端合并显示（点击恢复按端分开显示）"
                  }
                  className="spring-btn shrink-0 flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10px] font-medium cursor-pointer ml-auto"
                  style={{
                    background: folderSplitByHost
                      ? "var(--accent-soft)"
                      : "rgba(var(--surface-rgb), 0.36)",
                    color: folderSplitByHost ? "var(--accent-strong)" : "var(--text-secondary)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <Layers className="w-2.5 h-2.5 shrink-0" />
                  <span>{folderSplitByHost ? "按端分开" : "同名合并"}</span>
                </button>
              )}

              {activeDimFilterCount > 0 && (
                <button
                  type="button"
                  onClick={resetDimFilters}
                  title="清空维度筛选"
                  className="spring-btn shrink-0 px-1.5 py-0.5 rounded-full text-[10px] opacity-75 hover:opacity-100 cursor-pointer"
                  style={{ color: "var(--text-secondary)" }}
                >
                  重置
                </button>
              )}
            </div>

            {filtersExpanded && (
              <div
                className="anim-pop p-2 rounded-2xl space-y-2"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                {machineOptions.length > 2 && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-medium opacity-65 px-0.5">设备 / 机器</div>
                    <div className="flex items-center gap-1 flex-wrap">
                      {machineOptions.map((m) => {
                        const active = effectiveMachineFilter === m;
                        return (
                          <button
                            key={`exp_m_${m}`}
                            type="button"
                            onClick={() => setMachineFilter(m)}
                            className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                            style={{
                              background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                              color: active ? "var(--accent-text)" : "var(--text-secondary)",
                            }}
                          >
                            {m === "all" ? "全机" : formatMachineName(m)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-1">
                  <div className="text-[10px] font-medium opacity-65 px-0.5">宿主端（按软件隔离工作区）</div>
                  <div className="flex items-center gap-1 flex-wrap">
                    {dynamicHostTabs.map((h) => {
                      const active = effectiveHostFilter === h.id;
                      return (
                        <button
                          key={h.id}
                          type="button"
                          onClick={() => setHostFilter(h.id)}
                          className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                          style={{
                            background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                            color: active ? "var(--accent-text)" : "var(--text-secondary)",
                          }}
                        >
                          {h.label}
                          {h.id !== "all" ? ` (${h.count})` : ""}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {surfaceVariety.hasCli && surfaceVariety.hasDesktop && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-medium opacity-65 px-0.5">
                      运行形态（桌面 / CLI 终端分离）
                    </div>
                    <div className="flex items-center gap-1 flex-wrap">
                      {(
                        [
                          { id: "all" as const, label: "全部" },
                          { id: "desktop" as const, label: `仅桌面 (${surfaceVariety.desktopCount})` },
                          { id: "cli" as const, label: `仅 CLI (${surfaceVariety.cliCount})` },
                        ]
                      ).map((opt) => {
                        const active = effectiveSurfaceFilter === opt.id;
                        return (
                          <button
                            key={`surf_${opt.id}`}
                            type="button"
                            onClick={() => setSurfaceFilter(opt.id)}
                            className="spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                            style={{
                              background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                              color: active ? "var(--accent-text)" : "var(--text-secondary)",
                            }}
                          >
                            {opt.id === "cli" && <Terminal className="w-2.5 h-2.5 shrink-0" />}
                            <span>{opt.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {scopedWorkspaceOptions.length > 0 && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-1 px-0.5">
                      <div className="text-[10px] font-medium opacity-65 truncate">
                        {effectiveHostFilter === "all"
                          ? folderSplitByHost
                            ? "工作区 / 分组（同名按软件分开）"
                            : "工作区 / 分组（同名跨端合并）"
                          : `${effectiveHostFilter} 工作区 / 分组`}
                      </div>
                      {effectiveHostFilter === "all" && dynamicHostTabs.length > 2 && (
                        <button
                          type="button"
                          onClick={toggleFolderSplitByHost}
                          className="spring-btn shrink-0 px-1.5 py-[1px] rounded-full text-[9.5px] font-medium cursor-pointer"
                          style={{
                            background: folderSplitByHost
                              ? "var(--accent-soft)"
                              : "rgba(var(--surface-rgb), 0.55)",
                            color: folderSplitByHost
                              ? "var(--accent-strong)"
                              : "var(--text-secondary)",
                          }}
                        >
                          {folderSplitByHost ? "改合并同名" : "改按端分开"}
                        </button>
                      )}
                    </div>
                    <select
                      value={effectiveWorkspaceFilter}
                      onChange={(e) => setWorkspaceFilter(e.target.value)}
                      className="w-full px-2.5 py-1 rounded-xl text-[11px] outline-none cursor-pointer"
                      style={{
                        background: "rgba(var(--surface-elevated-rgb), 0.78)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <option value="all">
                        全部工作区（{scopedWorkspaceOptions.length}）
                      </option>
                      {scopedWorkspaceOptions.map((ws) => (
                        <option key={ws.key} value={ws.key}>
                          {ws.label}（{ws.count}）
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}
            </>
            )}
          </div>
          )}
        </div>
      )}

      {/* Scrollable conversation list or unified QQ-style global search results */}
      {!scopedSearchEntityId && !inAssistantView && !inArchivedView && query.trim().length > 0 ? (
        <div className="flex-1 min-h-0 overflow-hidden px-2 flex flex-col">
          <GlobalChatSearchPanel
            query={query}
            onQueryChange={setQuery}
            scopeMode={isBoardOnlyTab ? "boards" : "all"}
            isVisible={isListVisible}
            entities={searchPanelEntities}
            matchedEntities={globalSearchMatchedEntities}
            messagesByEntity={searchPanelMessagesByEntity}
            remoteHits={searchPanelRemoteHits}
            remoteGroups={searchPanelRemoteGroups}
            remoteSearching={remoteSearching}
            remoteSearchSupported={remoteSearchSupported}
            remoteSearchTransientError={remoteSearchTransientError}
            personalization={personalization}
            ownerPeerId={ownerPeerId}
            pureSocialMode={pureSocialMode}
            onFetchScopedEntityHits={
              onSearchMessagesRemote
                ? (eid, q) => onSearchMessagesRemote({ q, entity_id: eid, limit: 120 })
                : undefined
            }
            onSelectEntity={(eid) => {
              onSelectEntity(eid);
            }}
            onJumpToMessage={(eid, msgId, cursorSeq) => {
              if (onJumpToMessage) {
                onJumpToMessage(eid, msgId, cursorSeq);
              } else {
                onSelectEntity(eid);
              }
            }}
            className="flex-1 min-h-0"
          />
        </div>
      ) : !scopedSearchEntityId ? (
      <div
        ref={listScrollRef}
        className={`catlink-mobile-list-fade flex-1 overflow-y-auto overflow-x-hidden min-w-0 px-2 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-3 space-y-1`}
      >
        {/* Folded Message Assistant capsule card at top of main list (including Board tab) */}
        {!inAssistantView &&
          !inArchivedView &&
          (isBoardOnlyTab || filter === "all" || filter === "direct" || filter === "board") &&
          assistantList.length > 0 && (
          <button
            type="button"
            onClick={() => setInAssistantView(true)}
            className="spring-btn w-full text-left px-3 py-2.5 rounded-[16px] flex items-center gap-2.5 cursor-pointer mb-1"
            style={{
              background: "rgba(var(--surface-rgb), 0.48)",
              border: "1px solid var(--border-color)",
            }}
          >
            <div
              className="w-10 h-10 rounded-[14px] shrink-0 flex items-center justify-center"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <Archive className="w-[18px] h-[18px]" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-1.5">
                <span className="font-semibold catlink-scaled-title truncate">消息助手</span>
                <span className="text-[10.5px] opacity-65 shrink-0 flex items-center gap-0.5">
                  <span>{assistantList.length} 个会话</span>
                  <ChevronRight className="w-3 h-3" />
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 mt-0.5">
                <p
                  className="catlink-scaled-preview truncate"
                  style={{ color: "var(--text-secondary)" }}
                >
                  {assistantList[0]
                    ? `${getReadableEntityTitle(assistantList[0], personalization).title}：${
                        assistantList[0].last_preview || "点击展开统一查看"
                      }`
                    : "收纳低打扰对话"}
                </p>
                {assistantUnreadTotal > 0 && (
                  <span
                    className="min-w-[18px] h-[18px] px-1.5 rounded-full text-[10px] font-semibold flex items-center justify-center shrink-0 tabular-nums"
                    style={{
                      background: "rgba(128, 148, 178, 0.36)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {assistantUnreadTotal > 99 ? "99+" : assistantUnreadTotal}
                  </span>
                )}
              </div>
            </div>
          </button>
        )}

        {visibleItems.length === 0 ? (
          <div className="px-4 py-8 text-center space-y-2.5 opacity-85">
            <Sparkles className="w-6 h-6 mx-auto opacity-60" />
            <div className="text-[13px] font-medium">
              {inAssistantView
                ? "消息助手里暂无收纳会话"
                : inArchivedView
                  ? "暂无已归档会话"
                  : !connected && !socialConnected
                    ? "尚未连接网关或好友网络"
                    : query || activeDimFilterCount > 0
                      ? "没有符合当前筛选条件的会话"
                      : filter === "friends" || pureSocialMode
                        ? "还没有真人好友"
                        : isBoardOnlyTab
                          ? "暂无协作交流板"
                          : "主消息列表很清爽"}
            </div>
            <p className="text-[11.5px] leading-relaxed opacity-75">
              {inAssistantView
                ? "在主列表中将任意会话的提醒级别设为「收录到消息助手」即可在此统一批阅。"
                : inArchivedView
                  ? "在主列表中右键或点三点选择「归档会话」，或接入宿主已归档对话后将自动收纳于此。"
                  : !connected && !socialConnected
                    ? "可以扫码添加好友开启端到端加密聊天，或配对本地/云阵列网关接收全机消息。"
                    : query || activeDimFilterCount > 0
                      ? "试试放宽机器、宿主、形态或工作区筛选，或去通讯录做全机检索。"
                      : filter === "friends" || pureSocialMode
                        ? "扫一扫朋友的名片即可立即开聊，或出示你的好友名片让朋友扫一下。"
                        : "已自动过滤未聊过天的闲置绑定；有新消息或从通讯录发起聊天就会立刻出现。"}
            </p>
            <div className="flex items-center justify-center gap-2 pt-1 flex-wrap">
              {inAssistantView || inArchivedView ? (
                <button
                  type="button"
                  onClick={() => {
                    if (inAssistantView) setInAssistantView(false);
                    if (inArchivedView) openArchivedView(false);
                  }}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  {isBoardOnlyTab ? "返回交流板" : "返回消息列表"}
                </button>
              ) : !connected && !socialConnected ? (
                <>
                  <button
                    type="button"
                    onClick={onOpenOnboarding ?? onOpenSettings}
                    className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    去连接
                  </button>
                  {onOpenAddFriend && (
                    <button
                      type="button"
                      onClick={onOpenAddFriend}
                      className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer flex items-center gap-1"
                      style={{
                        background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                        color: "#ffffff",
                      }}
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>扫码加好友</span>
                    </button>
                  )}
                </>
              ) : filter === "friends" || pureSocialMode ? (
                <>
                  {onOpenAddFriend && (
                    <button
                      type="button"
                      onClick={onOpenAddFriend}
                      className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold cursor-pointer flex items-center gap-1"
                      style={{
                        background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                        color: "#ffffff",
                      }}
                    >
                      <UserPlus className="w-3.5 h-3.5" />
                      <span>扫码加好友</span>
                    </button>
                  )}
                  {onOpenMyFriendCard && (
                    <button
                      type="button"
                      onClick={onOpenMyFriendCard}
                      className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer flex items-center gap-1"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.55)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <QrCode className="w-3.5 h-3.5" style={{ color: "var(--ok)" }} />
                      <span>我的好友名片</span>
                    </button>
                  )}
                  {!onOpenAddFriend && !onOpenMyFriendCard && (
                    <button
                      type="button"
                      onClick={onOpenContacts}
                      className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer flex items-center gap-1"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      <BookUser className="w-3.5 h-3.5" />
                      <span>打开好友通讯录</span>
                    </button>
                  )}
                </>
              ) : (
                <>
                  {(query || activeDimFilterCount > 0) && (
                    <button
                      type="button"
                      onClick={() => {
                        setQuery("");
                        resetDimFilters();
                      }}
                      className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.5)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      清空筛选
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onOpenContacts}
                    className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer flex items-center gap-1"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    <BookUser className="w-3.5 h-3.5" />
                    <span>去通讯录找对话</span>
                  </button>
                </>
              )}
            </div>
          </div>
        ) : isFolderModeActive && folderPartition ? (
          <div className="space-y-1.5">
            {folderReorderMode && onUpdatePersonalization && (
              <div
                className="anim-pop flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-2xl text-[10.5px]"
                style={{
                  background: "var(--accent-soft)",
                  border: "1px solid var(--border-color)",
                  color: "var(--accent-strong)",
                }}
              >
                <span className="truncate font-medium">
                  {listViewMode === "folder_fixed"
                    ? "按住抓手拖动调序（文件夹与组内会话）"
                    : "按住抓手上下拖动调整文件夹顺序"}
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={handleResetFolderOrders}
                    title="恢复文件夹与会话默认排序"
                    className="spring-btn px-2 py-0.5 rounded-full text-[10px] font-medium cursor-pointer hover:bg-black/10"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    恢复默认
                  </button>
                  <button
                    type="button"
                    onClick={() => setFolderReorderMode(false)}
                    className="spring-btn px-2 py-0.5 rounded-full text-[10px] font-semibold cursor-pointer"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    完成
                  </button>
                </div>
              </div>
            )}

            {folderPartition.pinnedUtilities.map((utilItem) => renderConversationRow(utilItem))}

            {folderPartition.folders.map((folder, folderIdx) => {
              const isCollapsed = collapsedFolderSet.has(folder.key);
              const pinnedGroupIds = folder.items
                .filter((it) => pinnedSet.has(it.entity_id))
                .map((it) => it.entity_id);
              const unpinnedGroupIds = folder.items
                .filter((it) => !pinnedSet.has(it.entity_id))
                .map((it) => it.entity_id);
              const folderHostTags = folder.hostTags || [];
              const mergedHostLabel =
                !folderSplitByHost && folderHostTags.length > 1
                  ? folderHostTags.join(" · ")
                  : "";
              const showHostPill =
                folder.kind === "workspace" &&
                effectiveHostFilter === "all" &&
                (Boolean(mergedHostLabel) ||
                  (Boolean(folder.hostTag) &&
                    folder.hostTag !== "通用" &&
                    !folder.label.startsWith(`${folder.hostTag} ·`)));
              const hostPillText = mergedHostLabel || folder.hostTag;
              const isCliFolder =
                folder.hostTag === "CLI" ||
                folder.hostTag.endsWith(" CLI") ||
                hostPillText.includes("CLI");
              const canDragFolder =
                folderReorderMode &&
                Boolean(onUpdatePersonalization) &&
                folderPartition.folders.length > 1;
              const isFolderDragSource =
                dragState?.kind === "folder" && dragState.sourceKey === folder.key;
              const isFolderDropBefore =
                dragState?.kind === "folder" &&
                dragState.overKey === folder.key &&
                dragState.sourceKey !== folder.key &&
                dragState.position === "before";
              const isFolderDropAfter =
                dragState?.kind === "folder" &&
                dragState.overKey === folder.key &&
                dragState.sourceKey !== folder.key &&
                dragState.position === "after";

              return (
                <div
                  key={folder.key}
                  data-drag-folder-key={canDragFolder ? folder.key : undefined}
                  className="relative rounded-[16px] transition-opacity"
                  style={{
                    opacity: isFolderDragSource ? 0.42 : 1,
                    background: isFolderDragSource
                      ? "var(--accent-soft)"
                      : "rgba(var(--surface-rgb), 0.26)",
                    border: isFolderDragSource
                      ? "1.5px dashed var(--accent)"
                      : "1px solid var(--border-subtle)",
                  }}
                >
                  {isFolderDropBefore && (
                    <div
                      className="pointer-events-none absolute -top-[4px] left-2.5 right-2.5 h-[3px] rounded-full z-20 flex items-center"
                      style={{ background: "var(--accent)", boxShadow: "0 0 8px var(--accent)" }}
                    >
                      <span
                        className="w-2 h-2 rounded-full -ml-1"
                        style={{ background: "var(--accent)" }}
                      />
                    </div>
                  )}
                  {isFolderDropAfter && (
                    <div
                      className="pointer-events-none absolute -bottom-[4px] left-2.5 right-2.5 h-[3px] rounded-full z-20 flex items-center"
                      style={{ background: "var(--accent)", boxShadow: "0 0 8px var(--accent)" }}
                    >
                      <span
                        className="w-2 h-2 rounded-full -ml-1"
                        style={{ background: "var(--accent)" }}
                      />
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-1 px-2.5 py-1.5 select-none">
                    <button
                      type="button"
                      onClick={() => {
                        if (Date.now() < justDraggedUntilRef.current) return;
                        toggleFolderCollapsed(folder.key);
                      }}
                      className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-65" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-65" />
                      )}
                      {folder.kind === "friend" ? (
                        <UserCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                      ) : folder.kind === "room" ? (
                        <Users className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                      ) : folder.kind === "board" ? (
                        <Hash className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                      ) : isCliFolder ? (
                        <Terminal className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />
                      ) : isCollapsed ? (
                        <Folder className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                      ) : (
                        <FolderOpen className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                      )}
                      <span className="text-[12px] font-semibold truncate">{folder.label}</span>
                      {showHostPill && (
                        <span
                          className="inline-flex items-center gap-0.5 px-1.5 py-[0.5px] rounded-md text-[9.5px] font-medium shrink-0"
                          style={
                            isCliFolder
                              ? {
                                  background: "rgba(245, 158, 11, 0.16)",
                                  color: "var(--warn)",
                                }
                              : { background: "rgba(var(--surface-rgb), 0.5)", opacity: 0.78 }
                          }
                        >
                          {hostPillText}
                        </span>
                      )}
                      <span className="text-[10px] opacity-55 shrink-0 tabular-nums">
                        {folder.items.length}
                      </span>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      {canDragFolder && (
                        <>
                          <button
                            type="button"
                            disabled={folderIdx === 0}
                            onClick={() => handleReorderFolder(folder.key, "top")}
                            title="一键移到最顶部"
                            aria-label={`置顶文件夹 ${folder.label}`}
                            className="w-7 h-7 rounded-lg flex items-center justify-center hover:bg-black/10 disabled:opacity-25 cursor-pointer"
                            style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                          >
                            <ArrowUpToLine className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            data-drag-handle="folder"
                            data-folder-key={folder.key}
                            onPointerDown={(e) =>
                              handleStartFolderDrag(e, folder.key, folder.label, folder.items.length)
                            }
                            onKeyDown={(e) => {
                              if (e.key === "ArrowUp") {
                                e.preventDefault();
                                handleReorderFolder(folder.key, "up");
                              } else if (e.key === "ArrowDown") {
                                e.preventDefault();
                                handleReorderFolder(folder.key, "down");
                              }
                            }}
                            title="按住上下拖动调整文件夹顺序（支持方向键微调）"
                            aria-label={`按住拖动文件夹 ${folder.label}`}
                            className="w-8 h-7 rounded-lg flex items-center justify-center touch-none select-none cursor-grab active:cursor-grabbing hover:bg-black/10"
                            style={{
                              background: "var(--accent-soft)",
                              color: "var(--accent-strong)",
                            }}
                          >
                            <GripVertical className="w-4 h-4" />
                          </button>
                        </>
                      )}
                      {isCollapsed && folder.unreadNotifyTotal > 0 && (
                        <span
                          className="min-w-[16px] h-[16px] px-1 rounded-full text-[9.5px] font-semibold flex items-center justify-center tabular-nums"
                          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                        >
                          {folder.unreadNotifyTotal > 99 ? "99+" : folder.unreadNotifyTotal}
                        </span>
                      )}
                      {isCollapsed && folder.unreadNotifyTotal === 0 && folder.unreadQuietTotal > 0 && (
                        <span
                          className="min-w-[16px] h-[16px] px-1 rounded-full text-[9.5px] font-medium flex items-center justify-center tabular-nums"
                          style={{
                            background: "rgba(148, 163, 184, 0.28)",
                            color: "var(--text-secondary)",
                          }}
                          title="组内有免打扰未读消息"
                        >
                          {folder.unreadQuietTotal > 99 ? "99+" : folder.unreadQuietTotal}
                        </span>
                      )}
                    </div>
                  </div>

                  {!isCollapsed && (
                    <div className="px-1.5 pb-1.5 space-y-0.5 border-t border-[var(--border-subtle)] pt-1">
                      {folder.items.map((item) => {
                        const isItemPinned = pinnedSet.has(item.entity_id);
                        const groupIds = isItemPinned ? pinnedGroupIds : unpinnedGroupIds;
                        const groupIdx = groupIds.indexOf(item.entity_id);
                        return renderConversationRow(item, {
                          compactFolderRow: true,
                          showHostInRow: !folderSplitByHost && folderHostTags.length > 1,
                          showCliBadgeInCompact: !isCliFolder,
                          folderKey: folder.key,
                          folderItemIds: groupIds,
                          itemIndex: groupIdx,
                          isPinnedGroup: isItemPinned,
                        });
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          visibleItems.map((item) => renderConversationRow(item))
        )}

        {/* Dedicated Archived Conversations shelf (only rendered when archived sessions exist) */}
        {!inAssistantView && !inArchivedView && archivedList.length > 0 && (
          <div className="pt-1.5 px-0.5">
            <button
              type="button"
              data-testid="archived-shelf-btn"
              onClick={() => openArchivedView(true)}
              className="spring-btn w-full text-left px-3 py-2.5 rounded-[16px] flex items-center gap-2.5 cursor-pointer"
              style={{
                background: "rgba(var(--surface-rgb), 0.40)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div
                className="w-9 h-9 rounded-[13px] shrink-0 flex items-center justify-center"
                style={{
                  background: "rgba(148, 163, 184, 0.22)",
                  color: "var(--text-secondary)",
                }}
              >
                <Archive className="w-4 h-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-1.5">
                  <span className="font-semibold text-[12.5px] truncate">已归档会话</span>
                  <span className="text-[10.5px] opacity-65 shrink-0 flex items-center gap-0.5 tabular-nums">
                    <span>{archivedList.length} 个会话</span>
                    <ChevronRight className="w-3 h-3" />
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 mt-0.5">
                  <p
                    className="text-[11px] truncate"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {archivedList[0]
                      ? `${getReadableEntityTitle(archivedList[0], personalization).title}${
                          archivedList.length > 1 ? ` 等 ${archivedList.length} 个归档会话` : ""
                        }`
                      : "已与活跃列表分离"}
                  </p>
                  {archivedUnreadTotal > 0 && (
                    <span
                      className="min-w-[18px] h-[18px] px-1.5 rounded-full text-[10px] font-semibold flex items-center justify-center shrink-0 tabular-nums"
                      style={{
                        background: "rgba(128, 148, 178, 0.32)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {archivedUnreadTotal > 99 ? "99+" : archivedUnreadTotal}
                    </span>
                  )}
                </div>
              </div>
            </button>
          </div>
        )}

        {/* Elegant discovery footer CTA to ContactsView */}
        {!inAssistantView && !inArchivedView && !isBoardOnlyTab && visibleItems.length > 0 && (
          <div className="pt-2 px-1">
            {pureSocialMode ? (
              <button
                type="button"
                onClick={onOpenAddFriend ?? onOpenContacts}
                className="spring-btn w-full px-3 py-2.5 rounded-[16px] flex items-center justify-between gap-2 text-left cursor-pointer"
                style={{
                  background: "rgba(var(--surface-rgb), 0.34)",
                  border: "1px dashed rgba(16, 185, 129, 0.38)",
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <UserPlus
                    className="w-4 h-4 shrink-0"
                    style={{ color: "var(--ok)" }}
                  />
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium truncate">
                      {onOpenAddFriend ? "扫一扫添加新好友" : "去好友通讯录管理好友"}
                    </div>
                    <div className="text-[10.5px] opacity-65 truncate">
                      扫好友名片马上开启端到端加密聊天
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-3.5 h-3.5 opacity-60 shrink-0" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenContacts}
                className="spring-btn w-full px-3 py-2.5 rounded-[16px] flex items-center justify-between gap-2 text-left cursor-pointer"
                style={{
                  background: "rgba(var(--surface-rgb), 0.34)",
                  border: "1px dashed var(--border-color)",
                }}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <BookUser
                    className="w-4 h-4 shrink-0"
                    style={{ color: "var(--accent-strong)" }}
                  />
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium truncate">
                      去通讯录找更多对话 / 最近活跃对话
                    </div>
                    <div className="text-[10.5px] opacity-65 truncate">
                      {hiddenCatalogCount > 0
                        ? `已为你收起 ${hiddenCatalogCount} 个未聊过天的历史绑定`
                        : "按机器、宿主端、工作区浏览与跨机模糊搜"}
                    </div>
                  </div>
                </div>
                <ChevronRight className="w-3.5 h-3.5 opacity-60 shrink-0" />
              </button>
            )}
          </div>
        )}
        {!inAssistantView && !inArchivedView && isBoardOnlyTab && onCreateBoard && (
          <div className="pt-2 px-1">
            <button
              type="button"
              onClick={onCreateBoard}
              className="spring-btn w-full px-3 py-2 rounded-[16px] flex items-center justify-center gap-1.5 text-[12px] font-semibold cursor-pointer"
              style={{
                background: "var(--accent-soft)",
                color: "var(--accent-strong)",
                border: "1px dashed var(--border-color)",
              }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>发起新协作交流板</span>
            </button>
          </div>
        )}
      </div>
      ) : null}

      {/* Floating frosted ghost chip while dragging folder or conversation */}
      {dragState && dragState.moved && (
        <div
          className="pointer-events-none fixed z-50 flex items-center gap-1.5 px-3 py-1.5 rounded-full glass-panel shadow-xl max-w-[236px]"
          style={{
            left: `${Math.max(12, Math.min(dragState.currentX - 110, (typeof window !== "undefined" ? window.innerWidth : 800) - 248))}px`,
            top: `${Math.max(12, dragState.currentY - 22)}px`,
            border: "1.5px solid var(--accent)",
            background: "rgba(var(--surface-elevated-rgb), 0.94)",
          }}
        >
          <GripVertical className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[12px] font-semibold truncate">{dragState.label}</span>
          {dragState.kind === "folder" && (
            <span className="text-[10.5px] opacity-65 shrink-0 tabular-nums">{dragState.count}</span>
          )}
        </div>
      )}

      {/* Context / three-dot floating glass action menu */}
      {menuState && activeMenuEntity && (
        <div
          ref={menuRef}
          className="anim-pop fixed z-50 w-[208px] max-h-[calc(100vh-20px)] overflow-y-auto rounded-[18px] p-1.5 glass-panel text-[12px] space-y-0.5"
          style={{ left: `${menuState.x}px`, top: `${menuState.y}px` }}
        >
          <button
            type="button"
            onClick={() => openRenameModal(activeMenuEntity)}
            className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-black/8 text-left cursor-pointer"
          >
            <Edit3 className="w-3.5 h-3.5 opacity-80" />
            <span>修改备注名</span>
          </button>

          {onUpdatePersonalization &&
            activeMenuEntity.kind !== "board" &&
            !isTransferEntity(activeMenuEntity) &&
            !isInboxEntity(activeMenuEntity) &&
            !isFriendEntity(activeMenuEntity) &&
            !isRoomEntity(activeMenuEntity) && (
              <button
                type="button"
                onClick={() => openFolderAssignModal(activeMenuEntity)}
                className="spring-btn w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl hover:bg-black/8 text-left cursor-pointer"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <FolderInput className="w-3.5 h-3.5 opacity-80 shrink-0" />
                  <span className="truncate">归入文件夹…</span>
                </span>
                {personalization.custom_entity_folders?.[activeMenuEntity.entity_id] && (
                  <span
                    className="text-[9.5px] px-1.5 py-[1px] rounded-full shrink-0"
                    style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                  >
                    已指定
                  </span>
                )}
              </button>
            )}

          <button
            type="button"
            onClick={() => {
              onTogglePin(activeMenuEntity.entity_id);
              setMenuState(null);
            }}
            className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-black/8 text-left cursor-pointer"
          >
            {pinnedSet.has(activeMenuEntity.entity_id) ? (
              <>
                <PinOff className="w-3.5 h-3.5 opacity-80" />
                <span>取消置顶</span>
              </>
            ) : (
              <>
                <Pin className="w-3.5 h-3.5 opacity-80" />
                <span>置顶对话</span>
              </>
            )}
          </button>

          <div className="my-1 border-t border-[var(--border-subtle)]" />
          <div className="px-2.5 pt-0.5 pb-1 text-[10.5px] font-medium opacity-60">
            提醒级别（4 档）
          </div>

          {NOTIFY_MODE_ORDER.map((mode) => {
            const isTransferTarget = isTransferEntity(activeMenuEntity);
            const disabledForTransfer = isTransferTarget && mode === "assistant";
            const rawCurrentMode = getEffectiveNotifyMode(
              activeMenuEntity.entity_id,
              personalization,
              mutedSet
            );
            const effectiveCurrentMode: NotifyMode =
              isTransferTarget && rawCurrentMode === "assistant" ? "notify" : rawCurrentMode;
            const selectedMode = effectiveCurrentMode === mode && !disabledForTransfer;
            return (
              <button
                key={mode}
                type="button"
                disabled={disabledForTransfer}
                onClick={() => {
                  if (disabledForTransfer) return;
                  onChangeNotifyMode(activeMenuEntity.entity_id, mode);
                  setMenuState(null);
                }}
                title={
                  disabledForTransfer
                    ? "文件传输助手为内置常驻入口，不可折叠收纳"
                    : NOTIFY_MODE_META[mode].description
                }
                className={`spring-btn w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-left ${
                  disabledForTransfer ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
                }`}
                style={{
                  background: selectedMode ? "var(--accent-soft)" : "transparent",
                  color: selectedMode ? "var(--accent-strong)" : "var(--text-primary)",
                }}
              >
                <span className="flex items-center gap-2 min-w-0">
                  {renderNotifyModeIcon(mode, "w-3.5 h-3.5 shrink-0")}
                  <span className="truncate">{NOTIFY_MODE_META[mode].label}</span>
                </span>
                {disabledForTransfer ? (
                  <span className="text-[9.5px] opacity-75 shrink-0">不可收纳</span>
                ) : selectedMode ? (
                  <Check className="w-3.5 h-3.5 shrink-0" />
                ) : null}
              </button>
            );
          })}

          {!isInboxEntity(activeMenuEntity) && !isTransferEntity(activeMenuEntity) && (
            <>
              <div className="my-1 border-t border-[var(--border-subtle)]" />
              {onUpdatePersonalization && (
                <button
                  type="button"
                  onClick={() => {
                    handleToggleArchiveEntity(activeMenuEntity);
                    setMenuState(null);
                  }}
                  className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-black/8 text-left cursor-pointer"
                >
                  {isEntityArchived(activeMenuEntity, personalization) ? (
                    <>
                      <ArchiveRestore className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                      <span>移出归档（恢复列表）</span>
                    </>
                  ) : (
                    <>
                      <Archive className="w-3.5 h-3.5 shrink-0 opacity-80" />
                      <span>归档会话</span>
                    </>
                  )}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  onHideFromMessages(activeMenuEntity.entity_id);
                  setMenuState(null);
                }}
                className="spring-btn w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl hover:bg-black/8 text-left cursor-pointer"
                style={{ color: "var(--danger)" }}
              >
                <EyeOff className="w-3.5 h-3.5 shrink-0" />
                <span>移出消息列表</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Inline remark rename modal */}
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/35 backdrop-blur-[3px]"
          onClick={() => setRenameTarget(null)}
        >
          <div
            className="anim-pop glass-panel w-full max-w-[340px] rounded-[22px] p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="font-semibold text-[14px]">修改会话备注名</div>
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-[11px] opacity-70 truncate">
              原始标识：{renameTarget.title || renameTarget.entity_id}
            </div>
            <input
              type="text"
              autoFocus
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitRename();
                } else if (e.key === "Escape") {
                  if (
                    e.defaultPrevented ||
                    !backStateRef.current.isListVisible ||
                    hasCatLinkBackHandlerAbove(50)
                  ) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  setRenameTarget(null);
                }
              }}
              placeholder="输入顺手的备注名（留空恢复默认）"
              className="w-full px-3 py-2 rounded-xl text-[13px] outline-none selectable-text"
              style={{
                background: "rgba(var(--surface-rgb), 0.55)",
                border: "1px solid var(--border-color)",
                color: "var(--text-primary)",
              }}
            />
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="spring-btn px-3 py-1.5 rounded-full text-[12px] cursor-pointer"
                style={{
                  background: "rgba(var(--surface-rgb), 0.45)",
                  color: "var(--text-secondary)",
                }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={submitRename}
                className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                保存备注
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Custom folder assignment modal (handy for legacy/unassigned conversations) */}
      {folderAssignTarget && onUpdatePersonalization && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/35 backdrop-blur-[3px]"
          onClick={() => setFolderAssignTarget(null)}
        >
          <div
            className="anim-pop glass-panel w-full max-w-[360px] rounded-[22px] p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="font-semibold text-[14px]">归入文件夹</div>
              <button
                type="button"
                onClick={() => setFolderAssignTarget(null)}
                className="p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-[11px] opacity-70 truncate">
              对话：{getReadableEntityTitle(folderAssignTarget, personalization).title}
            </div>
            <input
              type="text"
              autoFocus
              maxLength={80}
              value={folderAssignDraft}
              onChange={(e) => setFolderAssignDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitFolderAssign();
                } else if (e.key === "Escape") {
                  if (
                    e.defaultPrevented ||
                    !backStateRef.current.isListVisible ||
                    hasCatLinkBackHandlerAbove(50)
                  ) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  setFolderAssignTarget(null);
                }
              }}
              placeholder="输入文件夹名或点选下方已有目录（留空恢复默认）"
              className="w-full px-3 py-2 rounded-xl text-[13px] outline-none selectable-text"
              style={{
                background: "rgba(var(--surface-rgb), 0.55)",
                border: "1px solid var(--border-color)",
                color: "var(--text-primary)",
              }}
            />
            {knownFolderSuggestions.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10.5px] opacity-65">点选已有文件夹</div>
                <div className="flex items-center gap-1 flex-wrap max-h-[120px] overflow-y-auto">
                  {knownFolderSuggestions.map((wsName) => {
                    const active = folderAssignDraft.trim() === wsName;
                    return (
                      <button
                        key={wsName}
                        type="button"
                        onClick={() => setFolderAssignDraft(wsName)}
                        className="spring-btn px-2 py-0.5 rounded-full text-[11px] cursor-pointer truncate max-w-[160px]"
                        style={{
                          background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.5)",
                          color: active ? "var(--accent-text)" : "var(--text-primary)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        {wsName}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="flex items-center justify-between gap-2 pt-0.5">
              {personalization.custom_entity_folders?.[folderAssignTarget.entity_id] ? (
                <button
                  type="button"
                  onClick={() => submitFolderAssign("")}
                  className="spring-btn px-2.5 py-1.5 rounded-full text-[11.5px] cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    color: "var(--text-secondary)",
                  }}
                >
                  恢复默认
                </button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setFolderAssignTarget(null)}
                  className="spring-btn px-3 py-1.5 rounded-full text-[12px] cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    color: "var(--text-secondary)",
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => submitFolderAssign()}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  保存归类
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
