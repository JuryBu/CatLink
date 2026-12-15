import {
  Archive,
  ArrowLeftRight,
  BellOff,
  BookUser,
  ChevronDown,
  ChevronRight,
  Clock,
  Edit3,
  Folder,
  FolderOpen,
  Hash,
  History,
  MessageCircle,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  VolumeX,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type {
  ConversationSearchHit,
  DirectoryEntity,
  UiPersonalization,
} from "../api/types";
import {
  INBOX_ENTITY_ID,
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  formatRelativeTimeShort,
  getEffectiveNotifyMode,
  getFriendlyDisplayTitle,
  hostFilterToApiValue,
  isEntityInMyContacts,
  isFriendEntity,
  isSocialEntityId,
  normalizeMachineIdKey,
} from "../utils/entityHelpers";
import { isOwnerSubscribedToBoard } from "../utils/boardHelpers";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";

export interface ContactsViewProps {
  entities: DirectoryEntity[];
  personalization: UiPersonalization;
  chattedEntityIds: Set<string>;
  mutedSet: Set<string>;
  onOpenConversation: (entityId: string, tempEntity?: DirectoryEntity) => void;
  onAddToMyContacts: (entityId: string) => void;
  onRemoveFromMyContacts: (entityId: string) => void;
  onRenameAlias: (entityId: string, alias: string) => void;
  onCreateBoard?: () => void;
  onOpenAddFriend?: () => void;
  onOpenMyFriendCard?: () => void;
  pureSocialMode?: boolean;
  onSearchRemote: (params: {
    q: string;
    machine_id?: string;
    host?: string;
    workspace?: string;
  }) => Promise<{ supported: boolean; hits: ConversationSearchHit[] }>;
  onRefreshDirectory: () => Promise<void>;
}

type ContactsSectionTab = "friends" | "my" | "boards" | "shared" | "recent" | "history";

const HOST_OPTIONS = ["all", "AG", "Codex", "WSF", "CC", "DSH"] as const;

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

function getReadableContactTitle(
  entity: DirectoryEntity,
  personalization: UiPersonalization
): string {
  return getFriendlyDisplayTitle(entity, personalization);
}

export function ContactsView({
  entities,
  personalization,
  chattedEntityIds,
  mutedSet,
  onOpenConversation,
  onAddToMyContacts,
  onRemoveFromMyContacts,
  onRenameAlias,
  onCreateBoard,
  onOpenAddFriend,
  onOpenMyFriendCard,
  pureSocialMode = false,
  onSearchRemote,
  onRefreshDirectory,
}: ContactsViewProps) {
  const [activeSection, setActiveSection] = useState<ContactsSectionTab>(
    pureSocialMode ? "friends" : "my"
  );
  const [query, setQuery] = useState("");
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [workspaceFilter, setWorkspaceFilter] = useState<string>("all");

  const [refreshing, setRefreshing] = useState(false);
  const [searchingRemote, setSearchingRemote] = useState(false);
  const [remoteSearchedQuery, setRemoteSearchedQuery] = useState<string | null>(null);
  const [remoteSupported, setRemoteSupported] = useState<boolean | null>(null);
  const [remoteHits, setRemoteHits] = useState<ConversationSearchHit[]>([]);

  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [renameTarget, setRenameTarget] = useState<DirectoryEntity | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const entityAvatars = personalization.entity_avatars || {};

  const transferEntity = useMemo(
    () =>
      entities.find((e) => e.kind === "transfer" || e.entity_id === TRANSFER_ENTITY_ID) || null,
    [entities]
  );

  const allFriendEntities = useMemo(
    () => entities.filter((e) => isFriendEntity(e)),
    [entities]
  );

  const friendEntities = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = allFriendEntities.filter((e) => {
      if (!q) return true;
      const readable = getReadableContactTitle(e, personalization).toLowerCase();
      return (
        readable.includes(q) ||
        e.title.toLowerCase().includes(q) ||
        (e.alias || "").toLowerCase().includes(q) ||
        (personalization.entity_aliases?.[e.entity_id] || "").toLowerCase().includes(q) ||
        (e.peer_uid || "").toLowerCase().includes(q) ||
        (e.safety_code || "").toLowerCase().includes(q) ||
        (e.note || "").toLowerCase().includes(q) ||
        (e.last_preview || "").toLowerCase().includes(q) ||
        e.entity_id.toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      const blockedDiff = Number(Boolean(a.blocked)) - Number(Boolean(b.blocked));
      if (blockedDiff !== 0) return blockedDiff;
      const onlineDiff = Number(Boolean(b.online)) - Number(Boolean(a.online));
      if (onlineDiff !== 0) return onlineDiff;
      const aTs = Math.max(a.last_message_at_ms || 0, a.last_activity_ms || 0);
      const bTs = Math.max(b.last_message_at_ms || 0, b.last_activity_ms || 0);
      if (bTs !== aTs) return bTs - aTs;
      return getReadableContactTitle(a, personalization).localeCompare(
        getReadableContactTitle(b, personalization),
        "zh-CN"
      );
    });
  }, [allFriendEntities, query, personalization]);

  useEffect(() => {
    if (pureSocialMode && activeSection !== "friends") {
      setActiveSection("friends");
    }
  }, [pureSocialMode, activeSection]);

  const chatableEntities = useMemo(
    () =>
      entities.filter(
        (e) =>
          e.kind !== "inbox" &&
          e.kind !== "board" &&
          e.kind !== "transfer" &&
          e.kind !== "friend" &&
          e.kind !== "room" &&
          !isSocialEntityId(e.entity_id) &&
          e.entity_id !== TRANSFER_ENTITY_ID &&
          e.entity_id !== INBOX_ENTITY_ID
      ),
    [entities]
  );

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

  const workspaceOptions = useMemo(() => {
    const set = new Set<string>();
    for (const e of chatableEntities) {
      const ws = (e.workspace || e.group || "").trim();
      if (ws) set.add(ws);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [chatableEntities]);

  const effectiveMachineFilter = machineOptions.includes(machineFilter) ? machineFilter : "all";
  const effectiveWorkspaceFilter =
    workspaceFilter === "all" ||
    workspaceFilter === "未分组工作区" ||
    workspaceOptions.includes(workspaceFilter)
      ? workspaceFilter
      : "all";

  useEffect(() => {
    if (machineFilter !== "all" && !machineOptions.includes(machineFilter)) {
      setMachineFilter("all");
    }
  }, [machineFilter, machineOptions]);

  useEffect(() => {
    if (
      workspaceFilter !== "all" &&
      workspaceFilter !== "未分组工作区" &&
      !workspaceOptions.includes(workspaceFilter)
    ) {
      setWorkspaceFilter("all");
    }
  }, [workspaceFilter, workspaceOptions]);

  const boardEntities = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = entities.filter((e) => {
      if (e.kind !== "board") return false;
      if (
        effectiveMachineFilter !== "all" &&
        normalizeMachineIdKey(e.machine_id) !== effectiveMachineFilter
      ) {
        return false;
      }
      if (!q) return true;
      const readable = getReadableContactTitle(e, personalization).toLowerCase();
      const memberHit = (e.members || []).some((m) =>
        [m.alias, m.display_name, m.title, m.workspace, m.machine_id]
          .filter(Boolean)
          .some((s) => String(s).toLowerCase().includes(q))
      );
      return (
        readable.includes(q) ||
        e.title.toLowerCase().includes(q) ||
        e.entity_id.toLowerCase().includes(q) ||
        (e.board_id || "").toLowerCase().includes(q) ||
        (e.machine_id || "").toLowerCase().includes(q) ||
        formatMachineName(e.machine_id).toLowerCase().includes(q) ||
        (e.last_preview || "").toLowerCase().includes(q) ||
        memberHit
      );
    });
    return [...list].sort((a, b) => {
      const tDiff = (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
      if (tDiff !== 0) return tDiff;
      return getReadableContactTitle(a, personalization).localeCompare(
        getReadableContactTitle(b, personalization),
        "zh-CN"
      );
    });
  }, [entities, query, effectiveMachineFilter, personalization]);

  const visibleRemoteHits = useMemo(
    () =>
      remoteHits.filter(
        (hit) =>
          hit.entity_id !== TRANSFER_ENTITY_ID &&
          hit.entity_id !== INBOX_ENTITY_ID &&
          !isSocialEntityId(hit.entity_id)
      ),
    [remoteHits]
  );

  const handleOpenTransferAssistant = () => {
    if (transferEntity) {
      onOpenConversation(transferEntity.entity_id, transferEntity);
      return;
    }
    const fallbackEntity: DirectoryEntity = {
      entity_id: TRANSFER_ENTITY_ID,
      title: "文件传输助手",
      kind: "transfer",
      source_kind: "transfer",
      last_preview: "手机↔电脑双向互传文件、图片与备忘",
      online: true,
      pinned: true,
    };
    onOpenConversation(TRANSFER_ENTITY_ID, fallbackEntity);
  };

  const matchesFilters = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (e: DirectoryEntity) => {
      if (
        effectiveMachineFilter !== "all" &&
        normalizeMachineIdKey(e.machine_id) !== effectiveMachineFilter
      ) {
        return false;
      }
      if (hostFilter !== "all" && formatHostName(e.host) !== hostFilter) {
        return false;
      }
      if (effectiveWorkspaceFilter !== "all") {
        const ws = (e.workspace || e.group || "").trim() || "未分组工作区";
        if (ws !== effectiveWorkspaceFilter) return false;
      }
      if (!q) return true;
      const readable = getReadableContactTitle(e, personalization).toLowerCase();
      return (
        readable.includes(q) ||
        e.title.toLowerCase().includes(q) ||
        e.entity_id.toLowerCase().includes(q) ||
        (e.workspace || "").toLowerCase().includes(q) ||
        (e.group || "").toLowerCase().includes(q) ||
        (e.note || "").toLowerCase().includes(q) ||
        (e.last_preview || "").toLowerCase().includes(q) ||
        formatMachineName(e.machine_id).toLowerCase().includes(q) ||
        formatHostName(e.host).toLowerCase().includes(q)
      );
    };
  }, [query, effectiveMachineFilter, hostFilter, effectiveWorkspaceFilter, personalization]);

  const sortByRecent = (list: DirectoryEntity[]) =>
    [...list].sort((a, b) => {
      const onlineDiff = Number(Boolean(b.online || b.running)) - Number(Boolean(a.online || a.running));
      if (onlineDiff !== 0) return onlineDiff;
      const tDiff = (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
      if (tDiff !== 0) return tDiff;
      return getReadableContactTitle(a, personalization).localeCompare(
        getReadableContactTitle(b, personalization),
        "zh-CN"
      );
    });

  const myContacts = useMemo(
    () =>
      sortByRecent(
        chatableEntities.filter(
          (e) => isEntityInMyContacts(e, personalization, chattedEntityIds) && matchesFilters(e)
        )
      ),
    [chatableEntities, personalization, chattedEntityIds, matchesFilters]
  );

  const sharedContactsGrouped = useMemo(() => {
    const list = sortByRecent(
      chatableEntities.filter((e) => e.source_kind === "shared_contact" && matchesFilters(e))
    );
    const groups = new Map<string, DirectoryEntity[]>();
    for (const item of list) {
      const key = (item.group || "跨机共有维护分组").trim();
      const arr = groups.get(key) || [];
      arr.push(item);
      groups.set(key, arr);
    }
    return {
      total: list.length,
      groups: Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0], "zh-CN")),
    };
  }, [chatableEntities, matchesFilters, personalization]);

  const recentLiveTree = useMemo(() => {
    const candidates = chatableEntities.filter((e) => {
      if (!matchesFilters(e)) return false;
      return (
        e.source_kind === "recent_live" ||
        Boolean(e.running) ||
        Boolean(e.online) ||
        Boolean(e.workspace || e.group) ||
        Boolean(e.last_activity_ms)
      );
    });
    const sorted = sortByRecent(candidates);

    const byMachine = new Map<string, Map<string, DirectoryEntity[]>>();
    for (const item of sorted) {
      const mKey = normalizeMachineIdKey(item.machine_id) || "other";
      const wsKey = (item.workspace || item.group || "").trim() || "未分组工作区";
      let wsMap = byMachine.get(mKey);
      if (!wsMap) {
        wsMap = new Map<string, DirectoryEntity[]>();
        byMachine.set(mKey, wsMap);
      }
      const arr = wsMap.get(wsKey) || [];
      arr.push(item);
      wsMap.set(wsKey, arr);
    }

    const machineOrder = (m: string) =>
      m === "development" ? 0 : m === "training" ? 1 : 2;

    const tree = Array.from(byMachine.entries())
      .sort((a, b) => machineOrder(a[0]) - machineOrder(b[0]) || a[0].localeCompare(b[0]))
      .map(([machineId, wsMap]) => ({
        machineId,
        machineLabel: machineId === "other" ? "其它来源" : formatMachineName(machineId),
        workspaces: Array.from(wsMap.entries()).sort((a, b) => {
          if (a[0] === "未分组工作区") return 1;
          if (b[0] === "未分组工作区") return -1;
          const aLatest = a[1][0]?.last_activity_ms || 0;
          const bLatest = b[1][0]?.last_activity_ms || 0;
          return bLatest - aLatest;
        }),
        count: Array.from(wsMap.values()).reduce((sum, items) => sum + items.length, 0),
      }));

    return { total: sorted.length, tree };
  }, [chatableEntities, matchesFilters, personalization]);

  const historyBindings = useMemo(() => {
    const q = query.trim();
    const list = chatableEntities.filter((e) => {
      if (!matchesFilters(e)) return false;
      if (q) return true;
      return e.source_kind === "binding" || !e.source_kind;
    });
    return sortByRecent(list);
  }, [chatableEntities, matchesFilters, query, personalization]);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefreshDirectory();
    } finally {
      setRefreshing(false);
    }
  };

  const handleTriggerRemoteSearch = async () => {
    const trimmed = query.trim();
    setSearchingRemote(true);
    setActiveSection("history");
    try {
      const res = await onSearchRemote({
        q: trimmed,
        machine_id: effectiveMachineFilter !== "all" ? effectiveMachineFilter : undefined,
        host: hostFilterToApiValue(hostFilter),
        workspace:
          effectiveWorkspaceFilter !== "all" && effectiveWorkspaceFilter !== "未分组工作区"
            ? effectiveWorkspaceFilter
            : undefined,
      });
      setRemoteSearchedQuery(trimmed || "(全机条件筛选)");
      setRemoteSupported(res.supported);
      setRemoteHits(res.hits || []);
    } finally {
      setSearchingRemote(false);
    }
  };

  const handleOpenHit = (hit: ConversationSearchHit) => {
    const existing = entities.find((e) => e.entity_id === hit.entity_id);
    if (existing) {
      onOpenConversation(existing.entity_id, existing);
      return;
    }
    const tempEntity: DirectoryEntity = {
      entity_id: hit.entity_id,
      conversation_id: hit.conversation_id,
      title: hit.title || hit.conversation_id,
      kind: "conversation",
      machine_id: hit.machine_id,
      host: hit.host,
      workspace: hit.workspace,
      last_preview: hit.snippet,
      last_activity_ms: hit.last_activity_ms,
      source_kind: hit.source_kind || "recent_live",
      online: undefined,
    };
    onOpenConversation(hit.entity_id, tempEntity);
  };

  const toggleCollapse = (key: string) => {
    setCollapsedNodes((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const openRename = (entity: DirectoryEntity) => {
    setRenameTarget(entity);
    setRenameDraft(personalization.entity_aliases?.[entity.entity_id] || "");
  };

  const submitRename = () => {
    if (!renameTarget) return;
    onRenameAlias(renameTarget.entity_id, renameDraft.trim());
    setRenameTarget(null);
  };

  const hasActiveFilter =
    query.trim().length > 0 ||
    effectiveMachineFilter !== "all" ||
    hostFilter !== "all" ||
    effectiveWorkspaceFilter !== "all" ||
    remoteSearchedQuery !== null;

  const renderEntityCard = (
    entity: DirectoryEntity,
    options?: { compact?: boolean; showGroupBadge?: boolean }
  ) => {
    const title = getReadableContactTitle(entity, personalization);
    const inMy = isEntityInMyContacts(entity, personalization, chattedEntityIds);
    const notifyMode = getEffectiveNotifyMode(entity.entity_id, personalization, mutedSet);
    const customAvatar = sanitizeRasterImageDataUrl(entityAvatars[entity.entity_id]);
    const mTag = entity.machine_id ? formatMachineName(entity.machine_id) : null;
    const hTag = formatHostName(entity.host);

    return (
      <div
        key={entity.entity_id}
        className={`rounded-2xl transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 ${
          options?.compact ? "p-2.5" : "p-3"
        }`}
        style={{
          background: "rgba(var(--surface-rgb), 0.44)",
          border: "1px solid var(--border-subtle)",
        }}
      >
        <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
          {/* Avatar */}
          <div
            className="relative w-10 h-10 rounded-full shrink-0 flex items-center justify-center font-semibold text-[14px]"
            style={{
              background: customAvatar ? "transparent" : "var(--accent-soft)",
              color: "var(--accent-strong)",
            }}
          >
            {customAvatar ? (
              <img
                src={customAvatar}
                alt={title}
                className="w-10 h-10 rounded-full object-cover"
              />
            ) : (
              title.slice(0, 1).toUpperCase()
            )}
            {(entity.online || entity.running) && (
              <span
                className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2"
                style={{
                  background: "var(--ok)",
                  borderColor: "rgba(var(--surface-rgb), 0.92)",
                }}
              />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-semibold text-[13px] truncate max-w-full">{title}</span>
              {notifyMode === "quiet" && (
                <span title="免打扰" className="opacity-60">
                  <BellOff className="w-3 h-3" />
                </span>
              )}
              {notifyMode === "assistant" && (
                <span title="收录消息助手" className="opacity-65">
                  <Archive className="w-3 h-3" />
                </span>
              )}
              {notifyMode === "mute" && (
                <span title="已静音" className="opacity-65">
                  <VolumeX className="w-3 h-3" />
                </span>
              )}
              {entity.last_activity_ms ? (
                <span className="text-[10.5px] opacity-60 tabular-nums flex items-center gap-0.5">
                  <Clock className="w-2.5 h-2.5" />
                  {formatRelativeTimeShort(entity.last_activity_ms)}
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1 mt-1 flex-wrap">
              {mTag && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  {mTag}
                </span>
              )}
              {hTag && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium opacity-85"
                  style={{ background: "rgba(var(--surface-rgb), 0.56)" }}
                >
                  {hTag}
                </span>
              )}
              {entity.workspace && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] opacity-80 max-w-[160px] truncate"
                  style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                  title={entity.workspace}
                >
                  {entity.workspace}
                </span>
              )}
              {options?.showGroupBadge && entity.group && (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{ background: "rgba(18, 184, 134, 0.14)", color: "var(--ok)" }}
                >
                  {entity.group}
                </span>
              )}
            </div>

            {(entity.note || entity.last_preview) && (
              <p
                className="text-[11.5px] truncate mt-1"
                style={{ color: "var(--text-secondary)" }}
              >
                {entity.note || entity.last_preview}
              </p>
            )}
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
          <button
            type="button"
            onClick={() => openRename(entity)}
            title="修改备注名"
            className="spring-btn p-1.5 rounded-xl cursor-pointer opacity-75 hover:opacity-100"
            style={{
              background: "rgba(var(--surface-rgb), 0.5)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Edit3 className="w-3.5 h-3.5" />
          </button>

          {inMy ? (
            <button
              type="button"
              onClick={() => onRemoveFromMyContacts(entity.entity_id)}
              title="移出我的通讯录"
              className="spring-btn px-2 py-1.5 rounded-xl text-[11px] font-medium flex items-center gap-1 cursor-pointer opacity-80 hover:opacity-100"
              style={{
                background: "rgba(var(--surface-rgb), 0.5)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
            >
              <UserMinus className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">移出</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onAddToMyContacts(entity.entity_id)}
              title="加入我的通讯录"
              className="spring-btn px-2 py-1.5 rounded-xl text-[11px] font-medium flex items-center gap-1 cursor-pointer"
              style={{
                background: "rgba(18, 184, 134, 0.16)",
                color: "var(--ok)",
              }}
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>加通讯录</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenConversation(entity.entity_id, entity)}
            className="spring-btn px-3 py-1.5 rounded-xl text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <MessageCircle className="w-3.5 h-3.5" />
            <span>发消息</span>
          </button>
        </div>
      </div>
    );
  };

  const renderFriendCard = (friend: DirectoryEntity) => {
    const title = getReadableContactTitle(friend, personalization);
    const customRemark = personalization.entity_aliases?.[friend.entity_id]?.trim();
    const rawName = friend.title?.trim();
    const showOriginName = Boolean(customRemark && rawName && rawName !== customRemark);
    const notifyMode = getEffectiveNotifyMode(friend.entity_id, personalization, mutedSet);
    const resolvedAvatar =
      resolveSafeAvatarUrl(friend.avatar_url) ||
      sanitizeRasterImageDataUrl(entityAvatars[friend.entity_id]);
    const isBlocked = Boolean(friend.blocked);
    const isOnline = Boolean(friend.online) && !isBlocked;
    const latestTs = friend.last_message_at_ms || friend.last_activity_ms;

    return (
      <div
        key={friend.entity_id}
        className="rounded-2xl transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 p-3"
        style={{
          background: "rgba(var(--surface-rgb), 0.44)",
          border: isBlocked
            ? "1px solid var(--border-subtle)"
            : "1px solid rgba(16, 185, 129, 0.20)",
          opacity: isBlocked ? 0.78 : 1,
        }}
      >
        <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
          {/* Friend avatar */}
          <div
            className="relative w-10 h-10 rounded-full shrink-0 flex items-center justify-center font-semibold text-[14px]"
            style={{
              background: resolvedAvatar
                ? "transparent"
                : "linear-gradient(135deg, #34d399 0%, #059669 100%)",
              color: "#ffffff",
              boxShadow: resolvedAvatar ? undefined : "0 3px 10px rgba(16, 185, 129, 0.22)",
            }}
          >
            {resolvedAvatar ? (
              <img
                src={resolvedAvatar}
                alt={title}
                className="w-10 h-10 rounded-full object-cover"
              />
            ) : (
              (title.trim().slice(0, 1) || "友").toUpperCase()
            )}
            {isOnline && (
              <span
                className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2"
                style={{
                  background: "var(--ok)",
                  borderColor: "rgba(var(--surface-rgb), 0.92)",
                }}
              />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className="font-semibold text-[13px] truncate max-w-full">{title}</span>
              {showOriginName && (
                <span className="text-[11px] opacity-60 truncate max-w-[140px]">
                  ({rawName})
                </span>
              )}
              {isBlocked ? (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(148, 163, 184, 0.22)",
                    color: "var(--text-muted)",
                  }}
                >
                  已拉黑
                </span>
              ) : isOnline ? (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(16, 185, 129, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  在线
                </span>
              ) : (
                <span
                  className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.56)",
                    color: "var(--text-muted)",
                  }}
                >
                  离线
                </span>
              )}
              {notifyMode === "quiet" && (
                <span title="免打扰" className="opacity-60">
                  <BellOff className="w-3 h-3" />
                </span>
              )}
              {notifyMode === "assistant" && (
                <span title="收录消息助手" className="opacity-65">
                  <Archive className="w-3 h-3" />
                </span>
              )}
              {notifyMode === "mute" && (
                <span title="已静音" className="opacity-65">
                  <VolumeX className="w-3 h-3" />
                </span>
              )}
              {latestTs ? (
                <span className="text-[10.5px] opacity-60 tabular-nums flex items-center gap-0.5">
                  <Clock className="w-2.5 h-2.5" />
                  {formatRelativeTimeShort(latestTs)}
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5 mt-1 flex-wrap">
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                style={{
                  background: "rgba(16, 185, 129, 0.14)",
                  color: "var(--ok)",
                  border: "1px solid rgba(16, 185, 129, 0.22)",
                }}
              >
                <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                <span>真人好友</span>
              </span>
              {friend.safety_code && (
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded-md text-[10px] font-mono opacity-85"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.56)",
                    border: "1px solid var(--border-subtle)",
                  }}
                  title="端到端加密安全核验短码（可与好友当面比对防中间人）"
                >
                  <span>核验码 {friend.safety_code}</span>
                </span>
              )}
            </div>

            {(friend.note || friend.last_preview) && (
              <p
                className="text-[11.5px] truncate mt-1"
                style={{ color: "var(--text-secondary)" }}
              >
                {friend.note || friend.last_preview}
              </p>
            )}
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
          <button
            type="button"
            onClick={() => openRename(friend)}
            title="修改好友备注名"
            className="spring-btn p-1.5 rounded-xl cursor-pointer opacity-75 hover:opacity-100"
            style={{
              background: "rgba(var(--surface-rgb), 0.5)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Edit3 className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={() => onOpenConversation(friend.entity_id, friend)}
            className="spring-btn px-3 py-1.5 rounded-xl text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <MessageCircle className="w-3.5 h-3.5" />
            <span>发消息</span>
          </button>
        </div>
      </div>
    );
  };

  const SECTION_TABS: Array<{
    id: ContactsSectionTab;
    label: string;
    count: number;
    Icon: typeof BookUser;
  }> = pureSocialMode
    ? [{ id: "friends", label: "真人好友", count: friendEntities.length, Icon: UserCheck }]
    : [
        { id: "friends", label: "真人好友", count: friendEntities.length, Icon: UserCheck },
        { id: "my", label: "我的通讯录", count: myContacts.length, Icon: BookUser },
        { id: "boards", label: "协作交流板", count: boardEntities.length, Icon: Hash },
        { id: "shared", label: "跨机共有通讯录", count: sharedContactsGrouped.total, Icon: Users },
        { id: "recent", label: "各机器最近对话", count: recentLiveTree.total, Icon: Server },
        {
          id: "history",
          label: "历史通信与检索",
          count: visibleRemoteHits.length > 0 ? visibleRemoteHits.length : historyBindings.length,
          Icon: History,
        },
      ];

  return (
    <main
      className="catlink-mobile-page-fade flex-1 overflow-y-auto px-3 sm:px-5 md:px-6 pb-28 md:pb-6 min-w-0"
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <div className="max-w-5xl mx-auto space-y-4">
        {/* Top Banner */}
        <div className="glass-panel rounded-[24px] p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-[17px] font-bold flex items-center gap-2">
              {pureSocialMode ? (
                <UserCheck className="w-5 h-5 shrink-0" style={{ color: "var(--ok)" }} />
              ) : (
                <BookUser className="w-5 h-5 shrink-0" style={{ color: "var(--accent)" }} />
              )}
              <span className="truncate">
                {pureSocialMode ? "好友通讯录" : "通讯录与全机对话目录"}
              </span>
            </h1>
            <p className="text-[12px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
              {pureSocialMode
                ? "管理你的真人好友、核验端到端加密安全短码，随时扫一扫开启加密私聊。"
                : "真人好友、常用伙伴与全机对话一目了然；扫码加好友或按机器/工作区秒找任意新老对话。"}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <span
              className="text-[11px] font-medium px-2.5 py-1 rounded-full tabular-nums"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {pureSocialMode
                ? `已添加 ${allFriendEntities.length} 位好友`
                : allFriendEntities.length > 0
                  ? `${allFriendEntities.length} 位好友 · ${chatableEntities.length} 会话 · ${entities.filter((e) => e.kind === "board").length} 板`
                  : `已同步 ${chatableEntities.length} 会话 · ${entities.filter((e) => e.kind === "board").length} 板`}
            </span>
            {onOpenAddFriend && (
              <button
                type="button"
                onClick={onOpenAddFriend}
                className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1 cursor-pointer"
                style={{
                  background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                  color: "#ffffff",
                }}
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span>扫一扫加好友</span>
              </button>
            )}
            {onOpenMyFriendCard && (
              <button
                type="button"
                onClick={onOpenMyFriendCard}
                className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <QrCode className="w-3.5 h-3.5" style={{ color: "var(--ok)" }} />
                <span>我的名片</span>
              </button>
            )}
            {!pureSocialMode && onCreateBoard && (
              <button
                type="button"
                onClick={onCreateBoard}
                className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1 cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>创建交流板</span>
              </button>
            )}
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>刷新目录</span>
            </button>
          </div>
        </div>

        {/* Dedicated File Transfer Assistant Quick-Launch Banner */}
        {!pureSocialMode && (() => {
          const transferTitle = transferEntity
            ? getFriendlyDisplayTitle(transferEntity, personalization)
            : personalization.entity_aliases?.[TRANSFER_ENTITY_ID]?.trim() || "文件传输助手";
          const transferAvatar = sanitizeRasterImageDataUrl(entityAvatars[TRANSFER_ENTITY_ID]);
          return (
            <button
              type="button"
              onClick={handleOpenTransferAssistant}
              className="glass-panel spring-btn w-full text-left rounded-[22px] p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer"
              style={{
                background:
                  "linear-gradient(135deg, rgba(6, 182, 212, 0.14) 0%, rgba(16, 185, 129, 0.10) 52%, rgba(var(--surface-rgb), 0.48) 100%)",
                border: "1px solid rgba(20, 184, 166, 0.34)",
              }}
            >
              <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
                <div
                  className="relative w-11 h-11 rounded-[15px] shrink-0 flex items-center justify-center shadow-sm"
                  style={{
                    background: transferAvatar
                      ? "transparent"
                      : "linear-gradient(135deg, #06b6d4 0%, #10b981 100%)",
                    color: "#ffffff",
                    boxShadow: transferAvatar ? undefined : "0 6px 16px rgba(16, 185, 129, 0.28)",
                  }}
                >
                  {transferAvatar ? (
                    <img
                      src={transferAvatar}
                      alt={transferTitle}
                      className="w-11 h-11 rounded-[15px] object-cover"
                    />
                  ) : (
                    <ArrowLeftRight className="w-5 h-5" strokeWidth={2.2} />
                  )}
                </div>

                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="font-bold text-[14px] tracking-tight">{transferTitle}</span>
                    <span
                      className="px-2 py-[1px] rounded-full text-[10px] font-semibold"
                      style={{
                        background:
                          "linear-gradient(135deg, rgba(6, 182, 212, 0.20), rgba(16, 185, 129, 0.20))",
                        color: "var(--ok)",
                        border: "1px solid rgba(20, 184, 166, 0.28)",
                      }}
                    >
                      手机↔电脑
                    </span>
                    <span
                      className="px-2 py-[1px] rounded-full text-[10px] font-medium"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.56)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      512 MiB 独立空间
                    </span>
                  </div>
                  <p
                    className="text-[11.5px] leading-relaxed break-words"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    手机↔电脑双向互传文件、图片与备忘 · 随时在其他对话输入{" "}
                    <code
                      className="px-1 py-[0.5px] rounded font-mono text-[11px] font-semibold"
                      style={{
                        background: "rgba(20, 184, 166, 0.16)",
                        color: "var(--ok)",
                      }}
                    >
                      @
                    </code>{" "}
                    喂给 Agent 读取
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                <span
                  className="px-3.5 py-1.5 rounded-full text-[12px] font-semibold inline-flex items-center gap-1 shadow-sm"
                  style={{
                    background: "linear-gradient(135deg, #06b6d4 0%, #10b981 100%)",
                    color: "#ffffff",
                  }}
                >
                  <span>进入传输助手</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </span>
              </div>
            </button>
          );
        })()}

        {/* Multi-dimensional filter & remote fuzzy search console */}
        <section className="glass-panel rounded-[24px] p-3.5 sm:p-4 space-y-3">
          {/* Search Bar + Remote Search CTA */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <div className="glass-chrome flex-1 flex items-center gap-2 px-3.5 py-2 rounded-2xl min-w-0">
              <Search className="w-4 h-4 opacity-65 shrink-0" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (!pureSocialMode && activeSection === "history") {
                      void handleTriggerRemoteSearch();
                    }
                  }
                }}
                placeholder={
                  pureSocialMode || activeSection === "friends"
                    ? "输入好友昵称、备注名或安全核验短码..."
                    : "输入对话标题、备注名、工作区或记忆正文关键词..."
                }
                className="w-full min-w-0 bg-transparent outline-none text-[13px] selectable-text placeholder:opacity-55"
                style={{ color: "var(--text-primary)" }}
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setRemoteSearchedQuery(null);
                    setRemoteHits([]);
                    setRemoteSupported(null);
                  }}
                  aria-label="清空搜索"
                  className="opacity-60 hover:opacity-100 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            {!pureSocialMode && activeSection !== "friends" && (
              <button
                type="button"
                disabled={searchingRemote}
                onClick={() => void handleTriggerRemoteSearch()}
                className="spring-btn px-4 py-2 rounded-2xl text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                {searchingRemote ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" />
                )}
                <span>全机模糊搜新老对话</span>
              </button>
            )}
          </div>

          {/* 3-dimensional filters: Machine + Host + Workspace (AI sections only) */}
          {!pureSocialMode && activeSection !== "friends" && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5 items-center">
            {/* Machine */}
            <div className="lg:col-span-4 flex items-center gap-1.5 flex-wrap">
              <span className="text-[11px] font-medium opacity-65 shrink-0">机器</span>
              {machineOptions.map((m) => {
                const active = effectiveMachineFilter === m;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMachineFilter(m)}
                    className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                    style={{
                      background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.42)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                    }}
                  >
                    {m === "all" ? "全部机器" : formatMachineName(m)}
                  </button>
                );
              })}
            </div>

            {/* Host */}
            <div className="lg:col-span-5 flex items-center gap-1 flex-wrap">
              <span className="text-[11px] font-medium opacity-65 shrink-0 mr-0.5">宿主</span>
              {HOST_OPTIONS.map((h) => {
                const active = hostFilter === h;
                return (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setHostFilter(h)}
                    className="spring-btn px-2 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                    style={{
                      background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.42)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                    }}
                  >
                    {h === "all" ? "全部端" : h}
                  </button>
                );
              })}
            </div>

            {/* Workspace dropdown */}
            <div className="lg:col-span-3 flex items-center gap-1.5 min-w-0">
              <Folder className="w-3.5 h-3.5 opacity-65 shrink-0" />
              <select
                value={effectiveWorkspaceFilter}
                onChange={(e) => setWorkspaceFilter(e.target.value)}
                className="flex-1 min-w-0 px-2.5 py-1 rounded-xl text-[11.5px] outline-none cursor-pointer"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.78)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <option value="all">全部工作区（{workspaceOptions.length}）</option>
                {workspaceOptions.map((ws) => (
                  <option key={ws} value={ws}>
                    {ws}
                  </option>
                ))}
                <option value="未分组工作区">未分组工作区</option>
              </select>
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setMachineFilter("all");
                    setHostFilter("all");
                    setWorkspaceFilter("all");
                    setRemoteSearchedQuery(null);
                    setRemoteHits([]);
                    setRemoteSupported(null);
                  }}
                  title="重置所有筛选"
                  className="spring-btn px-2 py-1 rounded-xl text-[11px] opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                  style={{ background: "rgba(var(--surface-rgb), 0.42)" }}
                >
                  重置
                </button>
              )}
            </div>
          </div>
          )}
        </section>

        {/* Section Tabs */}
        {SECTION_TABS.length > 1 && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          {SECTION_TABS.map(({ id, label, count, Icon }) => {
            const active = activeSection === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveSection(id)}
                className="spring-btn shrink-0 flex items-center gap-1.5 px-3.5 py-2 rounded-full text-[12px] font-medium cursor-pointer"
                style={{
                  background: active ? "var(--accent)" : "rgba(var(--surface-elevated-rgb), 0.62)",
                  color: active ? "var(--accent-text)" : "var(--text-primary)",
                  border: active ? "1px solid transparent" : "1px solid var(--border-color)",
                }}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
                <span
                  className="px-1.5 py-[1px] rounded-full text-[10px] font-semibold tabular-nums"
                  style={{
                    background: active ? "rgba(255,255,255,0.22)" : "rgba(var(--surface-rgb), 0.65)",
                  }}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        )}

        {/* Section 0: Human Friends (E2EE Social Contacts) */}
        {activeSection === "friends" && (
          <section className="glass-panel rounded-[24px] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                  <UserCheck className="w-4 h-4" style={{ color: "var(--ok)" }} />
                  <span>真人好友</span>
                </div>
                <div className="text-[11px] opacity-70 mt-0.5">
                  端到端加密好友列表，支持安全核验短码比对、修改备注与一键私聊。
                </div>
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {onOpenMyFriendCard && (
                  <button
                    type="button"
                    onClick={onOpenMyFriendCard}
                    className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                  >
                    <QrCode className="w-3.5 h-3.5" style={{ color: "var(--ok)" }} />
                    <span>我的名片</span>
                  </button>
                )}
                {onOpenAddFriend && (
                  <button
                    type="button"
                    onClick={onOpenAddFriend}
                    className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
                    style={{
                      background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                      color: "#ffffff",
                    }}
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>扫一扫加好友</span>
                  </button>
                )}
              </div>
            </div>

            {allFriendEntities.length === 0 ? (
              <div
                className="rounded-2xl px-5 py-9 text-center space-y-3.5"
                style={{
                  background:
                    "linear-gradient(135deg, rgba(16, 185, 129, 0.08) 0%, rgba(var(--surface-rgb), 0.36) 100%)",
                  border: "1px dashed rgba(16, 185, 129, 0.32)",
                }}
              >
                <div
                  className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center"
                  style={{
                    background: "rgba(16, 185, 129, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  <UserPlus className="w-6 h-6" />
                </div>
                <div className="space-y-1 max-w-md mx-auto">
                  <div className="text-[14px] font-semibold">还没有好友？</div>
                  <p
                    className="text-[12px] leading-relaxed"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    出示你的好友名片让朋友扫一下，或扫朋友名片马上开聊
                  </p>
                </div>
                <div className="flex items-center justify-center gap-2.5 flex-wrap pt-1">
                  {onOpenMyFriendCard && (
                    <button
                      type="button"
                      onClick={onOpenMyFriendCard}
                      className="glass-chrome spring-btn px-4 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
                    >
                      <QrCode className="w-4 h-4" style={{ color: "var(--ok)" }} />
                      <span>出示我的好友名片</span>
                    </button>
                  )}
                  {onOpenAddFriend && (
                    <button
                      type="button"
                      onClick={onOpenAddFriend}
                      className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer"
                      style={{
                        background: "linear-gradient(135deg, #10b981 0%, #059669 100%)",
                        color: "#ffffff",
                      }}
                    >
                      <UserPlus className="w-4 h-4" />
                      <span>扫一扫加好友</span>
                    </button>
                  )}
                </div>
              </div>
            ) : friendEntities.length === 0 ? (
              <div className="py-10 text-center space-y-2.5 opacity-80">
                <Search className="w-6 h-6 mx-auto opacity-55" />
                <div className="text-[13px] font-medium">
                  没有找到匹配「{query.trim()}」的好友
                </div>
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.52)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  清空搜索词
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {friendEntities.map((friend) => renderFriendCard(friend))}
              </div>
            )}
          </section>
        )}

        {/* Section 1: My Contacts */}
        {!pureSocialMode && activeSection === "my" && (
          <section className="glass-panel rounded-[24px] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-[13.5px] font-semibold">我的通讯录</div>
                <div className="text-[11px] opacity-70">
                  自动收拢跨机共有维护对话、与你聊过天的伙伴以及手动添加的常用会话。
                </div>
              </div>
            </div>
            {myContacts.length === 0 ? (
              <div className="py-10 text-center space-y-2 opacity-75">
                <BookUser className="w-6 h-6 mx-auto opacity-60" />
                <div className="text-[13px] font-medium">暂无匹配的常用联系人</div>
                <p className="text-[11.5px]">
                  可切换至「跨机共有通讯录」或「各机器最近对话」挑选并加入。
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {myContacts.map((entity) => renderEntityCard(entity, { showGroupBadge: true }))}
              </div>
            )}
          </section>
        )}

        {/* Section 1.5: All Connected Machines Collaboration Boards */}
        {!pureSocialMode && activeSection === "boards" && (
          <section className="glass-panel rounded-[24px] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <div className="text-[13.5px] font-semibold">全机协作交流板</div>
                <div className="text-[11px] opacity-70">
                  浏览与查找全部已连接机器上的协作交流板（支持按板名、机器与成员名称检索），随时旁观、加入或发起新板。
                </div>
              </div>
              {onCreateBoard && (
                <button
                  type="button"
                  onClick={onCreateBoard}
                  className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold flex items-center gap-1 cursor-pointer"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>发起交流板</span>
                </button>
              )}
            </div>

            {boardEntities.length === 0 ? (
              <div className="py-10 text-center space-y-2.5 opacity-80">
                <Hash className="w-6 h-6 mx-auto opacity-60" />
                <div className="text-[13px] font-medium">
                  {query.trim() || effectiveMachineFilter !== "all"
                    ? "当前筛选条件下未找到协作交流板"
                    : "暂无已发现的协作交流板"}
                </div>
                <p className="text-[11.5px]">
                  可点击「刷新目录」同步最新交流板，或点右上角「创建交流板」拉群开启多端协作。
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {boardEntities.map((board) => {
                  const title = getReadableContactTitle(board, personalization);
                  const customAvatar = sanitizeRasterImageDataUrl(entityAvatars[board.entity_id]);
                  const memberCount =
                    board.member_count && board.member_count > 0
                      ? board.member_count
                      : board.members?.length || 0;
                  const notJoined = !isOwnerSubscribedToBoard(board);
                  return (
                    <div
                      key={board.entity_id}
                      className="rounded-2xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.44)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
                        <div
                          className="w-10 h-10 rounded-[14px] shrink-0 flex items-center justify-center font-semibold"
                          style={{
                            background: customAvatar ? "transparent" : "rgba(16, 185, 129, 0.18)",
                            color: "var(--ok)",
                          }}
                        >
                          {customAvatar ? (
                            <img
                              src={customAvatar}
                              alt={title}
                              className="w-10 h-10 rounded-[14px] object-cover"
                            />
                          ) : (
                            <Hash className="w-4 h-4" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold text-[13px] truncate max-w-full">
                              {title}
                            </span>
                            {notJoined ? (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                                style={{
                                  background: "rgba(229, 153, 24, 0.16)",
                                  color: "var(--warn)",
                                }}
                              >
                                未加入 · 可旁观
                              </span>
                            ) : (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                                style={{
                                  background: "rgba(18, 184, 134, 0.15)",
                                  color: "var(--ok)",
                                }}
                              >
                                已加入
                              </span>
                            )}
                            {board.last_activity_ms ? (
                              <span className="text-[10.5px] opacity-60 tabular-nums flex items-center gap-0.5">
                                <Clock className="w-2.5 h-2.5" />
                                {formatRelativeTimeShort(board.last_activity_ms)}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1 mt-1 flex-wrap">
                            {board.machine_id && (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                                style={{
                                  background: "var(--accent-soft)",
                                  color: "var(--accent-strong)",
                                }}
                              >
                                {formatMachineName(board.machine_id)}
                              </span>
                            )}
                            {memberCount > 0 && (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                                style={{ background: "rgba(var(--surface-rgb), 0.56)" }}
                              >
                                {memberCount} 位成员
                              </span>
                            )}
                            {board.latest_floor ? (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] opacity-80"
                                style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                              >
                                最新 #{board.latest_floor} 楼
                              </span>
                            ) : null}
                          </div>
                          {board.last_preview && (
                            <p
                              className="text-[11.5px] truncate mt-1"
                              style={{ color: "var(--text-secondary)" }}
                            >
                              {board.last_preview}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                        <button
                          type="button"
                          onClick={() => openRename(board)}
                          title="修改交流板备注名"
                          className="spring-btn p-1.5 rounded-xl cursor-pointer opacity-75 hover:opacity-100"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.5)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          <Edit3 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenConversation(board.entity_id, board)}
                          className="spring-btn px-3 py-1.5 rounded-xl text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>{notJoined ? "查看板子" : "进入交流板"}</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 2: Cross-Machine Shared Contacts */}
        {!pureSocialMode && activeSection === "shared" && (
          <section className="glass-panel rounded-[24px] p-4 space-y-3">
            <div>
              <div className="text-[13.5px] font-semibold">跨机共有通讯录</div>
              <div className="text-[11px] opacity-70">
                来自跨机共有维护目录的长期主线，按业务分组整理；曾移出的会话可随时一键加回「我的通讯录」。
              </div>
            </div>
            {sharedContactsGrouped.groups.length === 0 ? (
              <div className="py-10 text-center space-y-2 opacity-75">
                <Users className="w-6 h-6 mx-auto opacity-60" />
                <div className="text-[13px] font-medium">当前筛选下暂无跨机共有通讯录条目</div>
              </div>
            ) : (
              <div className="space-y-3">
                {sharedContactsGrouped.groups.map(([groupName, items]) => {
                  const key = `shared:${groupName}`;
                  const collapsed = Boolean(collapsedNodes[key]);
                  return (
                    <div
                      key={groupName}
                      className="rounded-2xl p-2.5 space-y-2"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.28)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => toggleCollapse(key)}
                        className="w-full flex items-center justify-between px-1 py-0.5 text-left cursor-pointer"
                      >
                        <span className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                          {collapsed ? (
                            <ChevronRight className="w-4 h-4 opacity-70" />
                          ) : (
                            <ChevronDown className="w-4 h-4 opacity-70" />
                          )}
                          <span>{groupName}</span>
                        </span>
                        <span className="text-[11px] opacity-65 tabular-nums">
                          {items.length} 个会话
                        </span>
                      </button>
                      {!collapsed && (
                        <div className="space-y-2">
                          {items.map((entity) => renderEntityCard(entity, { compact: true }))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 3: Recent Live Conversations by Machine -> Workspace Tree */}
        {!pureSocialMode && activeSection === "recent" && (
          <section className="glass-panel rounded-[24px] p-4 space-y-3">
            <div>
              <div className="text-[13.5px] font-semibold">各机器最近对话（按机器 → 工作区折叠）</div>
              <div className="text-[11px] opacity-70">
                对齐桌面端侧边栏项目树结构，快速定位开发机与训练机上最近活跃的任意对话。
              </div>
            </div>
            {recentLiveTree.tree.length === 0 ? (
              <div className="py-10 text-center space-y-2 opacity-75">
                <Server className="w-6 h-6 mx-auto opacity-60" />
                <div className="text-[13px] font-medium">暂无匹配的最近活跃对话</div>
                <p className="text-[11.5px]">
                  点击右上角「刷新目录」或使用上方「全机模糊搜新老对话」唤醒更多记录。
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {recentLiveTree.tree.map((machineNode) => {
                  const mKey = `machine:${machineNode.machineId}`;
                  const mCollapsed = Boolean(collapsedNodes[mKey]);
                  return (
                    <div
                      key={machineNode.machineId}
                      className="rounded-2xl p-3 space-y-2.5"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.3)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <button
                        type="button"
                        onClick={() => toggleCollapse(mKey)}
                        className="w-full flex items-center justify-between text-left cursor-pointer"
                      >
                        <div className="flex items-center gap-2">
                          {mCollapsed ? (
                            <ChevronRight className="w-4 h-4 opacity-70" />
                          ) : (
                            <ChevronDown className="w-4 h-4 opacity-70" />
                          )}
                          <Server
                            className="w-4 h-4"
                            style={{ color: "var(--accent-strong)" }}
                          />
                          <span className="font-semibold text-[13.5px]">
                            {machineNode.machineLabel}
                          </span>
                        </div>
                        <span className="text-[11px] opacity-70 tabular-nums">
                          {machineNode.workspaces.length} 个工作区 · {machineNode.count} 个对话
                        </span>
                      </button>

                      {!mCollapsed && (
                        <div className="space-y-2 pl-1 sm:pl-3">
                          {machineNode.workspaces.map(([wsName, items]) => {
                            const wsKey = `ws:${machineNode.machineId}:${wsName}`;
                            const wsCollapsed = Boolean(collapsedNodes[wsKey]);
                            return (
                              <div
                                key={wsKey}
                                className="rounded-2xl p-2 space-y-2"
                                style={{
                                  background: "rgba(var(--surface-elevated-rgb), 0.36)",
                                  border: "1px solid var(--border-subtle)",
                                }}
                              >
                                <button
                                  type="button"
                                  onClick={() => toggleCollapse(wsKey)}
                                  className="w-full flex items-center justify-between px-1 py-0.5 text-left cursor-pointer"
                                >
                                  <span className="flex items-center gap-1.5 text-[12px] font-medium min-w-0">
                                    {wsCollapsed ? (
                                      <Folder className="w-3.5 h-3.5 shrink-0 opacity-75" />
                                    ) : (
                                      <FolderOpen
                                        className="w-3.5 h-3.5 shrink-0"
                                        style={{ color: "var(--accent-strong)" }}
                                      />
                                    )}
                                    <span className="truncate">{wsName}</span>
                                  </span>
                                  <span className="text-[10.5px] opacity-65 shrink-0 tabular-nums">
                                    {items.length}
                                  </span>
                                </button>
                                {!wsCollapsed && (
                                  <div className="space-y-1.5">
                                    {items.map((entity) =>
                                      renderEntityCard(entity, { compact: true })
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Section 4: History Bindings & Remote Full-Machine Fuzzy Search Results */}
        {!pureSocialMode && activeSection === "history" && (
          <div className="space-y-3">
            {/* Remote Search Results Card */}
            {remoteSearchedQuery !== null && (
              <section className="glass-panel rounded-[24px] p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <Sparkles className="w-4 h-4" style={{ color: "var(--accent)" }} />
                    <span className="text-[13.5px] font-semibold">
                      跨机模糊检索结果 ·「{remoteSearchedQuery}」
                    </span>
                  </div>
                  {remoteSupported === true && (
                    <span
                      className="text-[11px] font-medium px-2.5 py-0.5 rounded-full tabular-nums"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      命中 {visibleRemoteHits.length} 条对话
                    </span>
                  )}
                </div>

                {remoteSupported === false ? (
                  <div
                    className="p-3 rounded-2xl text-[12px] leading-relaxed"
                    style={{
                      background: "rgba(229, 153, 24, 0.14)",
                      border: "1px solid rgba(229, 153, 24, 0.28)",
                      color: "var(--text-primary)",
                    }}
                  >
                    后端全文检索升级中，当前已为你精准筛选本机已同步对话（详见下方匹配列表）。
                  </div>
                ) : visibleRemoteHits.length === 0 ? (
                  <div className="py-6 text-center text-[12px] opacity-75">
                    未在全机历史索引中命中相关正文或标题，试试换个关键词或放宽机器/宿主筛选。
                  </div>
                ) : (
                  <div className="space-y-2">
                    {visibleRemoteHits.map((hit) => (
                      <div
                        key={`${hit.entity_id}:${hit.conversation_id}`}
                        className="p-3 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-2.5"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.46)",
                          border: "1px solid var(--border-color)",
                        }}
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold text-[13px] truncate">
                              {hit.title || hit.conversation_id}
                            </span>
                            {hit.last_activity_ms ? (
                              <span className="text-[10.5px] opacity-60 tabular-nums">
                                {formatRelativeTimeShort(hit.last_activity_ms)}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1 flex-wrap">
                            <span
                              className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                              style={{
                                background: "var(--accent-soft)",
                                color: "var(--accent-strong)",
                              }}
                            >
                              {formatMachineName(hit.machine_id)}
                            </span>
                            {hit.host && (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                                style={{ background: "rgba(var(--surface-rgb), 0.56)" }}
                              >
                                {formatHostName(hit.host)}
                              </span>
                            )}
                            {hit.workspace && (
                              <span
                                className="px-1.5 py-[1px] rounded-md text-[10px] opacity-80 truncate max-w-[180px]"
                                style={{ background: "rgba(var(--surface-rgb), 0.44)" }}
                              >
                                {hit.workspace}
                              </span>
                            )}
                          </div>
                          {hit.snippet && (
                            <p
                              className="text-[11.5px] leading-relaxed line-clamp-2 px-2.5 py-1.5 rounded-xl"
                              style={{
                                background: "rgba(var(--surface-elevated-rgb), 0.48)",
                                color: "var(--text-secondary)",
                              }}
                            >
                              {hit.snippet}
                            </p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleOpenHit(hit)}
                          className="spring-btn px-3.5 py-1.5 rounded-xl text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 self-end sm:self-center"
                          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                        >
                          <MessageCircle className="w-3.5 h-3.5" />
                          <span>拉进聊天</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {/* Local History / Binding Directory */}
            <section className="glass-panel rounded-[24px] p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13.5px] font-semibold">
                    {query.trim()
                      ? `本机已同步匹配对话（${historyBindings.length} 条）`
                      : "历史通信与未归类绑定"}
                  </div>
                  <div className="text-[11px] opacity-70">
                    平时不打扰主消息页的历史绑定均静默收纳在此，可随时改备注名、加入通讯录或直接开聊。
                  </div>
                </div>
              </div>
              {historyBindings.length === 0 ? (
                <div className="py-8 text-center text-[12px] opacity-75">
                  当前筛选条件下暂无历史绑定记录。
                </div>
              ) : (
                <div className="space-y-2">
                  {historyBindings.map((entity) => renderEntityCard(entity, { compact: true }))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Inline remark rename modal */}
      {renameTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/35 backdrop-blur-[3px]"
          onClick={() => setRenameTarget(null)}
        >
          <div
            className="anim-pop glass-panel w-full max-w-[350px] rounded-[22px] p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="font-semibold text-[14px]">修改备注名</div>
              <button
                type="button"
                onClick={() => setRenameTarget(null)}
                className="p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-[11px] opacity-70 truncate">
              原始标题：{renameTarget.title || renameTarget.entity_id}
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
    </main>
  );
}
