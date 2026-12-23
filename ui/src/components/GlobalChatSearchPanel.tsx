import {
  Archive,
  ArrowLeft,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Database,
  Hash,
  Inbox,
  Loader2,
  Lock,
  MessageSquare,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type {
  CleanMessageView,
  DirectoryEntity,
  MessageSearchGroup,
  MessageSearchHit,
  MessageSearchResponse,
  UiPersonalization,
} from "../api/types";
import {
  INBOX_ENTITY_ID,
  TRANSFER_ENTITY_ID,
  formatEntityHostBucket,
  formatHostName,
  formatMachineName,
  getFriendlyDisplayTitle,
  isEntityArchived,
  isEntityCliSession,
  isFriendEntity,
  isFriendEntityId,
  isGenericOrRawTitle,
  isRoomEntity,
  isRoomEntityId,
  parseEntityCoordinates,
} from "../utils/entityHelpers";
import {
  buildHighlightSegments,
  formatSearchHitTimestamp,
  matchesAllTokens,
  mergeAndGroupMessageSearchHits,
  searchLocalMessages,
  tokenizeSearchQuery,
  type AggregatedEntitySearchGroup,
  type UnifiedMessageHit,
} from "../utils/messageSearch";
import { isBoardDirectoryEntity } from "../utils/boardSearch";
import { MOBILE_FLOATING_NAV_SAFE_PB_CLASS } from "../utils/navigationStack";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";

export interface GlobalChatSearchPanelProps {
  /** Current search query (controlled when embedded in ConversationList; optional in scopedEntityId mode) */
  query?: string;
  /** Optional query change callback (used in scopedEntityId mode when parent controls the query) */
  onQueryChange?: (nextQuery: string) => void;
  /** When set, directly enters single-conversation chat history search mode for this entity */
  scopedEntityId?: string | null;
  /** Search scope mode: "all" (default) searches all conversations & boards; "boards" restricts strictly to collaboration boards */
  scopeMode?: "all" | "boards";
  /** Full entity directory used to resolve titles, avatars, machine/host tags and entity matches */
  entities: DirectoryEntity[];
  /** Optional pre-filtered matching entities for Section 1; automatically computed if omitted */
  matchedEntities?: DirectoryEntity[];
  /** In-memory messages keyed by entity_id for instant zero-latency local search */
  messagesByEntity: Record<string, CleanMessageView[]>;
  /** Remote message search hits returned by `/api/v1/messages/search` */
  remoteHits?: MessageSearchHit[];
  /** Remote per-entity summary groups returned by `/api/v1/messages/search` */
  remoteGroups?: MessageSearchGroup[];
  /** Whether a global remote message search request is currently running */
  remoteSearching?: boolean;
  /** Whether the connected gateway supports `/api/v1/messages/search` */
  remoteSearchSupported?: boolean;
  /** Whether the latest remote search attempt failed transiently (timeout/503/offline) */
  remoteSearchTransientError?: boolean;
  /** User personalization (remarks, entity avatars, owner avatar & name, resolved titles) */
  personalization: UiPersonalization;
  /** Owner peer ID for accurate sender attribution */
  ownerPeerId?: string;
  /** Optional permanent social self uid (`u_...`) for E2EE friend attribution */
  selfUid?: string;
  /** Pure social friend mode (no paired computer gateway) */
  pureSocialMode?: boolean;
  /** Opens the selected conversation directly (Section 1 click) */
  onSelectEntity: (entityId: string) => void;
  /** Opens the target conversation and scrolls/highlights the clicked message bubble */
  onJumpToMessage: (entityId: string, msgId: string, cursorSeq?: number) => void;
  /**
   * Optional secondary fetch callback triggered when drilling into an entity's hits or
   * searching in `scopedEntityId` mode. May either return hits/response directly or update parent props.
   */
  onFetchScopedEntityHits?: (
    entityId: string,
    query: string
  ) => Promise<MessageSearchHit[] | MessageSearchResponse | void> | void;
  /** Optional close callback (primarily for single-conversation modal/drawer search mode) */
  onClose?: () => void;
  /** Whether the parent container hosting this panel is currently visible (default true) */
  isVisible?: boolean;
  /** Optional extra container classes */
  className?: string;
}

const DEFAULT_ENTITY_PREVIEW_LIMIT = 4;
const SCOPED_FETCH_DEBOUNCE_MS = 220;

interface ScopedFetchCache {
  entityId: string;
  query: string;
  hits: MessageSearchHit[];
  groups: MessageSearchGroup[];
  supported?: boolean;
  transientError?: boolean;
}

function isTransferEntityId(entityId: string, kind?: DirectoryEntity["kind"]): boolean {
  return kind === "transfer" || entityId === TRANSFER_ENTITY_ID;
}

function isInboxEntityId(entityId: string, kind?: DirectoryEntity["kind"]): boolean {
  return kind === "inbox" || entityId === INBOX_ENTITY_ID;
}

function isBoardEntityId(entityId: string, kind?: DirectoryEntity["kind"]): boolean {
  return kind === "board" || entityId.startsWith("board:") || entityId.startsWith("L_board");
}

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

function resolveEntityReadableTitle(
  entity: DirectoryEntity | undefined,
  entityId: string,
  personalization: UiPersonalization
): string {
  if (entity) {
    return getFriendlyDisplayTitle(entity, personalization);
  }
  const customAlias = personalization.entity_aliases?.[entityId]?.trim();
  if (customAlias) return customAlias;
  const coords = parseEntityCoordinates({ entity_id: entityId });
  const resolved = personalization.resolved_titles?.[entityId]?.trim();
  if (resolved && !isGenericOrRawTitle(resolved, coords.conversation_id)) {
    return resolved;
  }
  return getFriendlyDisplayTitle(
    {
      entity_id: entityId,
      title: entityId,
      conversation_id: coords.conversation_id,
      machine_id: coords.machine_id,
      host: coords.host,
    },
    personalization
  );
}

function entityMatchesTokens(
  entity: DirectoryEntity,
  tokens: string[],
  personalization: UiPersonalization
): boolean {
  if (tokens.length === 0) return false;
  const displayTitle = getFriendlyDisplayTitle(entity, personalization);
  const friend = isFriendEntity(entity);
  const room = isRoomEntity(entity);
  const board = isBoardDirectoryEntity(entity);
  const transferKeywords = isTransferEntityId(entity.entity_id, entity.kind)
    ? "文件传输助手 手机 电脑 互传 备忘 transfer file"
    : "";
  const boardKeywords = board ? "交流板 board" : "";
  const boardMemberParts = board
    ? (entity.members || []).flatMap((m) => [
        m.alias || "",
        m.display_name || "",
        m.title || "",
        m.workspace || "",
        m.machine_id || "",
        m.machine_id ? formatMachineName(m.machine_id) : "",
      ])
    : [];
  const friendKeywords = friend ? "好友 真人 端到端加密 friend dm" : room ? "群聊 混合群聊 room" : "";
  const haystack = [
    displayTitle,
    personalization.entity_aliases?.[entity.entity_id] || "",
    entity.alias || "",
    entity.title || "",
    entity.note || "",
    ...(board ? [entity.board_id || "", ...boardMemberParts] : []),
    ...(friend || room
      ? [entity.peer_uid || "", entity.safety_code || "", friendKeywords]
      : [
          entity.workspace || "",
          entity.group || "",
          entity.machine_id || "",
          entity.machine_id ? formatMachineName(entity.machine_id) : "",
          entity.host || "",
          formatHostName(entity.host),
          formatEntityHostBucket(entity),
          isEntityCliSession(entity) ? "cli 命令行 终端 terminal" : "",
          isEntityArchived(entity, personalization) ? "归档 已归档 archived" : "",
        ]),
    entity.entity_id,
    transferKeywords,
    boardKeywords,
  ]
    .filter(Boolean)
    .join(" ");
  return matchesAllTokens(haystack, tokens);
}

function HighlightedText({
  text,
  query,
  maxLen = 88,
  className,
}: {
  text: string;
  query: string;
  maxLen?: number;
  className?: string;
}) {
  const segments = useMemo(
    () => buildHighlightSegments(text, query, maxLen),
    [text, query, maxLen]
  );

  if (segments.length === 0) return null;

  return (
    <span className={className}>
      {segments.map((seg, idx) =>
        seg.highlight ? (
          <span
            key={idx}
            className="font-semibold"
            style={{ color: "var(--accent-strong)" }}
          >
            {seg.text}
          </span>
        ) : (
          <span key={idx}>{seg.text}</span>
        )
      )}
    </span>
  );
}

function SearchEntityAvatar({
  entity,
  entityId,
  title,
  personalization,
  size = "md",
}: {
  entity?: DirectoryEntity;
  entityId: string;
  title: string;
  personalization: UiPersonalization;
  size?: "sm" | "md";
}) {
  const transfer = isTransferEntityId(entityId, entity?.kind);
  const inbox = isInboxEntityId(entityId, entity?.kind);
  const board = isBoardEntityId(entityId, entity?.kind);
  const friend = isFriendEntityId(entityId) || entity?.kind === "friend";
  const room = isRoomEntityId(entityId) || entity?.kind === "room";
  const roundedClass = board || inbox || transfer ? "rounded-[12px]" : "rounded-full";
  const boxSize = size === "sm" ? "w-7 h-7 text-[11.5px]" : "w-9 h-9 text-[13px]";
  const iconSize = size === "sm" ? "w-3.5 h-3.5" : "w-4 h-4";
  const customAvatar = friend
    ? resolveSafeAvatarUrl(entity?.avatar_url) ||
      sanitizeRasterImageDataUrl(personalization.entity_avatars?.[entityId])
    : sanitizeRasterImageDataUrl(personalization.entity_avatars?.[entityId]);

  return (
    <div
      className={`relative shrink-0 flex items-center justify-center font-semibold overflow-hidden ${boxSize} ${roundedClass}`}
      style={{
        background: customAvatar
          ? "transparent"
          : transfer
            ? "linear-gradient(135deg, #06b6d4 0%, #10b981 100%)"
            : friend
              ? "linear-gradient(135deg, #34d399 0%, #059669 100%)"
              : room
                ? "linear-gradient(135deg, #38bdf8 0%, #10b981 100%)"
                : board
                  ? "rgba(16, 185, 129, 0.18)"
                  : inbox
                    ? "rgba(245, 158, 11, 0.20)"
                    : "var(--accent-soft)",
        color:
          transfer || friend || room
            ? "#ffffff"
            : board
              ? "var(--ok)"
              : "var(--accent-strong)",
        boxShadow:
          !customAvatar && (transfer || friend)
            ? "0 3px 10px rgba(16, 185, 129, 0.24)"
            : undefined,
      }}
    >
      {customAvatar ? (
        <img
          src={customAvatar}
          alt={title}
          className={`w-full h-full object-cover ${roundedClass}`}
        />
      ) : transfer ? (
        <ArrowLeftRight className={iconSize} strokeWidth={2.2} />
      ) : board ? (
        <Hash className={iconSize} />
      ) : inbox ? (
        <Inbox className={iconSize} />
      ) : (
        (title.trim().slice(0, 1) || "聊").toUpperCase()
      )}
    </div>
  );
}

function SearchSenderAvatar({
  hit,
  entity,
  entityTitle,
  personalization,
}: {
  hit: UnifiedMessageHit;
  entity?: DirectoryEntity;
  entityTitle: string;
  personalization: UiPersonalization;
}) {
  if (hit.is_owner) {
    const ownerAvatar = sanitizeRasterImageDataUrl(personalization.owner_avatar_data_url);
    const ownerLabel = personalization.owner_display_name?.trim() || hit.sender_title || "主";
    return (
      <div
        className="w-9 h-9 rounded-full shrink-0 flex items-center justify-center font-semibold text-[13px] overflow-hidden"
        style={{
          background: ownerAvatar ? "transparent" : "var(--accent)",
          color: "var(--accent-text)",
        }}
      >
        {ownerAvatar ? (
          <img
            src={ownerAvatar}
            alt={ownerLabel}
            className="w-full h-full object-cover rounded-full"
          />
        ) : (
          ownerLabel.slice(0, 1).toUpperCase()
        )}
      </div>
    );
  }

  return (
    <SearchEntityAvatar
      entity={entity}
      entityId={hit.entity_id}
      title={entityTitle || hit.sender_title}
      personalization={personalization}
      size="md"
    />
  );
}

export function GlobalChatSearchPanel({
  query: controlledQuery,
  onQueryChange,
  scopedEntityId,
  scopeMode = "all",
  entities,
  matchedEntities: matchedEntitiesProp,
  messagesByEntity,
  remoteHits,
  remoteGroups,
  remoteSearching = false,
  remoteSearchSupported,
  remoteSearchTransientError = false,
  personalization,
  ownerPeerId,
  selfUid,
  pureSocialMode = false,
  onSelectEntity,
  onJumpToMessage,
  onFetchScopedEntityHits,
  onClose,
  isVisible = true,
  className = "",
}: GlobalChatSearchPanelProps) {
  const isScopedMode = Boolean(scopedEntityId && scopedEntityId.trim());
  const normalizedScopedEntityId = isScopedMode ? scopedEntityId!.trim() : null;
  const isBoardsScope = scopeMode === "boards" && !isScopedMode;

  const [internalQuery, setInternalQuery] = useState(controlledQuery ?? "");
  const isQueryControlled = controlledQuery !== undefined && (!isScopedMode || onQueryChange !== undefined);
  const effectiveQuery = isQueryControlled ? controlledQuery! : internalQuery;
  const trimmedQuery = effectiveQuery.trim();
  const tokens = useMemo(() => tokenizeSearchQuery(trimmedQuery), [trimmedQuery]);

  const handleUpdateQuery = useCallback(
    (next: string) => {
      if (!isQueryControlled) {
        setInternalQuery(next);
      }
      onQueryChange?.(next);
    },
    [isQueryControlled, onQueryChange]
  );

  // Sync internal query if parent supplies an initial query when entering scoped mode
  useEffect(() => {
    if (isScopedMode && controlledQuery !== undefined && !isQueryControlled) {
      setInternalQuery(controlledQuery);
    }
  }, [isScopedMode, normalizedScopedEntityId, controlledQuery, isQueryControlled]);

  // Global mode drill-down state ("该会话相关聊天记录")
  const [drillEntityId, setDrillEntityId] = useState<string | null>(null);
  const [showAllEntities, setShowAllEntities] = useState(false);

  // Scoped secondary fetch state (shared by global drill-down and single-conversation search mode)
  const [scopedFetchLoading, setScopedFetchLoading] = useState(false);
  const [scopedFetchCache, setScopedFetchCache] = useState<ScopedFetchCache | null>(null);
  const scopedRequestSeqRef = useRef(0);
  const lastGlobalQueryRef = useRef(trimmedQuery);
  const scopedInputRef = useRef<HTMLInputElement | null>(null);

  // Reset global drill-down and expansion whenever the global search query changes
  useEffect(() => {
    if (isScopedMode) return;
    if (lastGlobalQueryRef.current !== trimmedQuery) {
      lastGlobalQueryRef.current = trimmedQuery;
      setDrillEntityId(null);
      setShowAllEntities(false);
    }
  }, [isScopedMode, trimmedQuery]);

  // Reset scoped fetch cache when target entity changes
  useEffect(() => {
    setScopedFetchCache(null);
    setScopedFetchLoading(false);
    scopedRequestSeqRef.current += 1;
  }, [normalizedScopedEntityId]);

  const entityMap = useMemo(() => {
    const map = new Map<string, DirectoryEntity>();
    for (const ent of entities) {
      map.set(ent.entity_id, ent);
    }
    return map;
  }, [entities]);

  const resolveEntityTitle = useCallback(
    (entityId: string) =>
      resolveEntityReadableTitle(entityMap.get(entityId), entityId, personalization),
    [entityMap, personalization]
  );

  const activeDetailEntityId = normalizedScopedEntityId || drillEntityId;

  // Trigger secondary remote fetch for scoped mode or global drill-down
  const triggerScopedFetch = useCallback(
    (entityId: string, q: string) => {
      if (!onFetchScopedEntityHits || !entityId || !q) return;
      const reqId = ++scopedRequestSeqRef.current;
      setScopedFetchLoading(true);
      Promise.resolve(onFetchScopedEntityHits(entityId, q))
        .then((res) => {
          if (scopedRequestSeqRef.current !== reqId) return;
          if (Array.isArray(res)) {
            setScopedFetchCache({
              entityId,
              query: q,
              hits: res,
              groups: [],
              supported: true,
            });
          } else if (res && typeof res === "object") {
            setScopedFetchCache({
              entityId,
              query: q,
              hits: Array.isArray(res.hits) ? res.hits : [],
              groups: Array.isArray(res.groups) ? res.groups : [],
              supported: typeof res.supported === "boolean" ? res.supported : undefined,
              transientError: Boolean(res.transientError),
            });
          }
        })
        .catch(() => {
          if (scopedRequestSeqRef.current === reqId) {
            setScopedFetchCache({
              entityId,
              query: q,
              hits: [],
              groups: [],
              supported: true,
              transientError: true,
            });
          }
        })
        .finally(() => {
          if (scopedRequestSeqRef.current === reqId) {
            setScopedFetchLoading(false);
          }
        });
    },
    [onFetchScopedEntityHits]
  );

  // Debounced auto-fetch in single-conversation scoped mode
  useEffect(() => {
    if (!isScopedMode || !normalizedScopedEntityId) return;
    if (!trimmedQuery) {
      scopedRequestSeqRef.current += 1;
      setScopedFetchLoading(false);
      setScopedFetchCache(null);
      return;
    }
    if (!onFetchScopedEntityHits) return;
    const timer = window.setTimeout(() => {
      triggerScopedFetch(normalizedScopedEntityId, trimmedQuery);
    }, SCOPED_FETCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [isScopedMode, normalizedScopedEntityId, trimmedQuery, onFetchScopedEntityHits, triggerScopedFetch]);

  // Register Android/mobile back handler and Escape listener for smooth navigation out of drill-down or scoped modal
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;

  useEffect(() => {
    if (isScopedMode ? !onClose : !drillEntityId) return;
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (
        ev.defaultPrevented ||
        !isVisibleRef.current ||
        hasCatLinkBackHandlerAbove(isScopedMode ? 25 : 22)
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (isScopedMode) {
        onCloseRef.current?.();
      } else {
        setDrillEntityId(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isScopedMode, onClose, drillEntityId]);

  useEffect(() => {
    if (isScopedMode && onClose) {
      return registerCatLinkBackHandler(
        () => {
          if (!isVisibleRef.current) return false;
          onCloseRef.current?.();
          return true;
        },
        25,
        () => isVisibleRef.current
      );
    }
    if (!isScopedMode && drillEntityId) {
      return registerCatLinkBackHandler(
        () => {
          if (!isVisibleRef.current) return false;
          setDrillEntityId(null);
          return true;
        },
        22,
        () => isVisibleRef.current
      );
    }
    return undefined;
  }, [isScopedMode, onClose, drillEntityId]);

  // Section 1: matching conversations & boards (global mode only)
  const resolvedMatchedEntities = useMemo(() => {
    if (isScopedMode || tokens.length === 0) return [];
    if (matchedEntitiesProp) {
      return isBoardsScope
        ? matchedEntitiesProp.filter((e) => isBoardDirectoryEntity(e))
        : matchedEntitiesProp;
    }
    return entities
      .filter(
        (e) =>
          (!isBoardsScope || isBoardDirectoryEntity(e)) &&
          entityMatchesTokens(e, tokens, personalization)
      )
      .sort((a, b) => (b.last_activity_ms || 0) - (a.last_activity_ms || 0));
  }, [isScopedMode, isBoardsScope, tokens, matchedEntitiesProp, entities, personalization]);

  // Restrict local in-memory messages strictly to board:* entities when scopeMode === "boards"
  const effectiveMessagesByEntity = useMemo(() => {
    if (!isBoardsScope) return messagesByEntity;
    const filtered: Record<string, CleanMessageView[]> = {};
    for (const [eid, msgs] of Object.entries(messagesByEntity)) {
      if (eid.startsWith("board:") || isBoardEntityId(eid, entityMap.get(eid)?.kind)) {
        filtered[eid] = msgs;
      }
    }
    return filtered;
  }, [isBoardsScope, messagesByEntity, entityMap]);

  // Local in-memory message search (global or scoped)
  const localHits = useMemo(() => {
    if (tokens.length === 0) return [];
    return searchLocalMessages({
      query: trimmedQuery,
      messagesByEntity: effectiveMessagesByEntity,
      entityIdFilter: normalizedScopedEntityId ?? undefined,
      ownerPeerId,
      selfUid,
      ownerDisplayName: personalization.owner_display_name || "主人",
      resolveEntityTitle,
    });
  }, [
    tokens.length,
    trimmedQuery,
    effectiveMessagesByEntity,
    normalizedScopedEntityId,
    ownerPeerId,
    selfUid,
    personalization.owner_display_name,
    resolveEntityTitle,
  ]);

  // Combine parent remote hits with any scoped secondary fetch results for the active query
  const effectiveRemoteHits = useMemo(() => {
    const out: MessageSearchHit[] = [];
    if (Array.isArray(remoteHits)) {
      for (const h of remoteHits) {
        if (normalizedScopedEntityId && h.entity_id !== normalizedScopedEntityId) continue;
        if (isBoardsScope && !isBoardEntityId(h.entity_id, entityMap.get(h.entity_id)?.kind)) {
          continue;
        }
        out.push(h);
      }
    }
    if (
      scopedFetchCache &&
      scopedFetchCache.query === trimmedQuery &&
      (!normalizedScopedEntityId || scopedFetchCache.entityId === normalizedScopedEntityId)
    ) {
      for (const h of scopedFetchCache.hits) {
        if (isBoardsScope && !isBoardEntityId(h.entity_id, entityMap.get(h.entity_id)?.kind)) {
          continue;
        }
        out.push(h);
      }
    }
    return out;
  }, [remoteHits, scopedFetchCache, trimmedQuery, normalizedScopedEntityId, isBoardsScope, entityMap]);

  const effectiveRemoteGroups = useMemo(() => {
    const out: MessageSearchGroup[] = [];
    if (Array.isArray(remoteGroups)) {
      for (const g of remoteGroups) {
        if (normalizedScopedEntityId && g.entity_id !== normalizedScopedEntityId) continue;
        if (isBoardsScope && !isBoardEntityId(g.entity_id, entityMap.get(g.entity_id)?.kind)) {
          continue;
        }
        out.push(g);
      }
    }
    if (
      scopedFetchCache &&
      scopedFetchCache.query === trimmedQuery &&
      (!normalizedScopedEntityId || scopedFetchCache.entityId === normalizedScopedEntityId)
    ) {
      for (const g of scopedFetchCache.groups) {
        if (isBoardsScope && !isBoardEntityId(g.entity_id, entityMap.get(g.entity_id)?.kind)) {
          continue;
        }
        out.push(g);
      }
    }
    return out;
  }, [remoteGroups, scopedFetchCache, trimmedQuery, normalizedScopedEntityId, isBoardsScope, entityMap]);

  const mergedSearch = useMemo(() => {
    if (tokens.length === 0) {
      return { totalHits: 0, groups: [] as AggregatedEntitySearchGroup[] };
    }
    return mergeAndGroupMessageSearchHits({
      query: trimmedQuery,
      remoteHits: effectiveRemoteHits,
      remoteGroups: effectiveRemoteGroups,
      localHits,
      ownerPeerId,
      selfUid,
      ownerDisplayName: personalization.owner_display_name || "主人",
      resolveEntityTitle,
    });
  }, [
    tokens.length,
    trimmedQuery,
    effectiveRemoteHits,
    effectiveRemoteGroups,
    localHits,
    ownerPeerId,
    selfUid,
    personalization.owner_display_name,
    resolveEntityTitle,
  ]);

  const activeDetailGroup = useMemo(() => {
    if (!activeDetailEntityId) return null;
    return mergedSearch.groups.find((g) => g.entity_id === activeDetailEntityId) || null;
  }, [activeDetailEntityId, mergedSearch.groups]);

  const activeDetailEntity = activeDetailEntityId
    ? entityMap.get(activeDetailEntityId)
    : undefined;
  const activeDetailTitle = activeDetailEntityId
    ? resolveEntityTitle(activeDetailEntityId)
    : "";

  const effectiveRemoteSupported = useMemo(() => {
    if (
      scopedFetchCache &&
      scopedFetchCache.query === trimmedQuery &&
      typeof scopedFetchCache.supported === "boolean"
    ) {
      return scopedFetchCache.supported;
    }
    if (typeof remoteSearchSupported === "boolean") {
      return remoteSearchSupported;
    }
    if (effectiveRemoteHits.length > 0 || effectiveRemoteGroups.length > 0) {
      return true;
    }
    return undefined;
  }, [scopedFetchCache, trimmedQuery, remoteSearchSupported, effectiveRemoteHits.length, effectiveRemoteGroups.length]);

  const effectiveRemoteTransientError = useMemo(() => {
    if (scopedFetchCache && scopedFetchCache.query === trimmedQuery) {
      return Boolean(scopedFetchCache.transientError);
    }
    return Boolean(remoteSearchTransientError);
  }, [scopedFetchCache, trimmedQuery, remoteSearchTransientError]);

  const isAnyRemoteLoading = remoteSearching || scopedFetchLoading;
  const isScopedFriend = Boolean(
    normalizedScopedEntityId &&
      (isFriendEntityId(normalizedScopedEntityId) ||
        entityMap.get(normalizedScopedEntityId)?.kind === "friend")
  );
  const isDrillFriend = Boolean(
    drillEntityId &&
      (isFriendEntityId(drillEntityId) || entityMap.get(drillEntityId)?.kind === "friend")
  );
  const hasFriendHits =
    isScopedFriend ||
    isDrillFriend ||
    mergedSearch.groups.some(
      (g) => isFriendEntityId(g.entity_id) || entityMap.get(g.entity_id)?.kind === "friend"
    ) ||
    resolvedMatchedEntities.some((e) => isFriendEntity(e));
  const allGroupsAreFriends =
    mergedSearch.groups.length > 0 &&
    mergedSearch.groups.every(
      (g) => isFriendEntityId(g.entity_id) || entityMap.get(g.entity_id)?.kind === "friend"
    );

  const handleOpenEntityGroup = useCallback(
    (group: AggregatedEntitySearchGroup) => {
      // Single concrete hit jumps straight to the target message bubble; multi-hit drills into detail list
      if (group.count <= 1 && group.hits.length === 1 && group.hits[0].msg_id) {
        const hit = group.hits[0];
        onJumpToMessage(
          hit.entity_id,
          hit.msg_id,
          hit.local_cursor_seq ?? hit.floor_number ?? undefined
        );
        return;
      }
      setDrillEntityId(group.entity_id);
      const alreadyFetched =
        scopedFetchCache &&
        scopedFetchCache.entityId === group.entity_id &&
        scopedFetchCache.query === trimmedQuery;
      if (onFetchScopedEntityHits && !alreadyFetched) {
        triggerScopedFetch(group.entity_id, trimmedQuery);
      }
    },
    [onJumpToMessage, onFetchScopedEntityHits, scopedFetchCache, trimmedQuery, triggerScopedFetch]
  );

  const renderRemoteStatusBadge = () => {
    if (isAnyRemoteLoading) {
      return (
        <span
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-full"
          style={{
            background: "var(--accent-soft)",
            color: "var(--accent-strong)",
          }}
        >
          <Loader2 className="w-2.5 h-2.5 animate-spin shrink-0" />
          <span className="truncate">
            {pureSocialMode || isScopedFriend || isDrillFriend
              ? "检索本机加密记录中"
              : isBoardsScope
                ? "检索全机交流板中"
                : "检索全机中"}
          </span>
        </span>
      );
    }
    if (pureSocialMode || isScopedFriend || isDrillFriend || (hasFriendHits && allGroupsAreFriends)) {
      return (
        <span
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-full"
          style={{
            background: "rgba(16, 185, 129, 0.14)",
            color: "var(--ok)",
          }}
        >
          <Lock className="w-2.5 h-2.5 shrink-0" />
          <span className="truncate">已搜本机加密记录</span>
        </span>
      );
    }
    if (effectiveRemoteTransientError) {
      return (
        <span
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-full"
          style={{
            background: "rgba(229, 153, 24, 0.16)",
            color: "var(--warn)",
          }}
        >
          <Database className="w-2.5 h-2.5 shrink-0" />
          <span className="truncate">全机检索暂不可达 · 仅显示本地</span>
        </span>
      );
    }
    if (effectiveRemoteSupported === true) {
      return (
        <span
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-full"
          style={{
            background: "rgba(16, 185, 129, 0.14)",
            color: "var(--ok)",
          }}
        >
          {hasFriendHits ? (
            <Lock className="w-2.5 h-2.5 shrink-0" />
          ) : (
            <Database className="w-2.5 h-2.5 shrink-0" />
          )}
          <span className="truncate">
            {hasFriendHits
              ? "已搜本机加密记录"
              : isBoardsScope
                ? "已搜全机交流板"
                : "已搜全机历史"}
          </span>
        </span>
      );
    }
    if (hasFriendHits) {
      return (
        <span
          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-full"
          style={{
            background: "rgba(16, 185, 129, 0.14)",
            color: "var(--ok)",
          }}
        >
          <Lock className="w-2.5 h-2.5 shrink-0" />
          <span className="truncate">已搜本机加密记录</span>
        </span>
      );
    }
    return (
      <span
        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0 max-w-full opacity-80"
        style={{
          background: "rgba(var(--surface-rgb), 0.48)",
          color: "var(--text-secondary)",
          border: "1px solid var(--border-subtle)",
        }}
      >
        <span className="truncate">仅本机已载记录</span>
      </span>
    );
  };

  const renderEntityMetaBadges = (entity?: DirectoryEntity, entityId?: string) => {
    const resolvedId = entityId || entity?.entity_id || "";
    const friend = isFriendEntityId(resolvedId) || entity?.kind === "friend";
    const room = isRoomEntityId(resolvedId) || entity?.kind === "room";

    if (friend) {
      return (
        <div className="flex items-center gap-1 min-w-0 flex-wrap">
          <span
            className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0"
            style={{
              background: "rgba(16, 185, 129, 0.14)",
              color: "var(--ok)",
              border: "1px solid rgba(16, 185, 129, 0.22)",
            }}
          >
            <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
            <span>真人好友 · 端到端加密</span>
          </span>
          {entity?.blocked && (
            <span
              className="px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0"
              style={{
                background: "rgba(148, 163, 184, 0.20)",
                color: "var(--text-muted)",
              }}
            >
              已拉黑
            </span>
          )}
        </div>
      );
    }

    if (room) {
      return (
        <div className="flex items-center gap-1 min-w-0 flex-wrap">
          <span
            className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0"
            style={{
              background: "rgba(16, 185, 129, 0.14)",
              color: "var(--ok)",
            }}
          >
            <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
            <span>混合群聊 · 端到端加密</span>
          </span>
        </div>
      );
    }

    const coords = parseEntityCoordinates({
      entity_id: resolvedId,
      machine_id: entity?.machine_id,
      host: entity?.host,
    });
    const mTag = coords.machine_id ? formatMachineName(coords.machine_id) : "";
    const cliSession = entity ? isEntityCliSession(entity) : false;
    const archivedSession = entity ? isEntityArchived(entity, personalization) : false;
    const hTag = entity ? formatEntityHostBucket(entity) : formatHostName(coords.host);
    const board = resolvedId ? isBoardEntityId(resolvedId, entity?.kind) : false;
    const transfer = resolvedId ? isTransferEntityId(resolvedId, entity?.kind) : false;

    if (!mTag && !hTag && !board && !transfer && !archivedSession) return null;

    return (
      <div className="flex items-center gap-1 min-w-0 flex-wrap">
        {transfer && (
          <span
            className="px-1.5 py-[1px] rounded-md text-[9.5px] font-semibold shrink-0"
            style={{
              background:
                "linear-gradient(135deg, rgba(6, 182, 212, 0.16), rgba(16, 185, 129, 0.16))",
              color: "var(--ok)",
            }}
          >
            手机↔电脑
          </span>
        )}
        {board && (
          <span
            className="px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0"
            style={{ background: "rgba(16, 185, 129, 0.16)", color: "var(--ok)" }}
          >
            交流板
          </span>
        )}
        {mTag && (
          <span
            className="px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0 max-w-[72px] truncate"
            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
          >
            {mTag}
          </span>
        )}
        {hTag && (
          <span
            className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0 max-w-[82px] truncate"
            style={
              cliSession
                ? {
                    background: "rgba(245, 158, 11, 0.16)",
                    color: "var(--warn)",
                  }
                : { background: "rgba(var(--surface-rgb), 0.48)", opacity: 0.85 }
            }
          >
            {cliSession && <Terminal className="w-2.5 h-2.5 shrink-0" />}
            <span className="truncate">{hTag}</span>
          </span>
        )}
        {archivedSession && (
          <span
            className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0"
            style={{
              background: "rgba(148, 163, 184, 0.22)",
              color: "var(--text-secondary)",
            }}
          >
            <Archive className="w-2.5 h-2.5 shrink-0" />
            <span>已归档</span>
          </span>
        )}
      </div>
    );
  };

  // Shared detail hit list renderer (used by both global drill-down and scopedEntityId mode)
  const renderEntityHitDetailList = (
    targetEntityId: string,
    group: AggregatedEntitySearchGroup | null
  ) => {
    const targetEntity = entityMap.get(targetEntityId);
    const targetTitle = resolveEntityTitle(targetEntityId);
    const hits = group?.hits ?? [];
    const totalCount = group?.count ?? 0;

    if (!trimmedQuery) {
      return (
        <div className="px-4 py-10 text-center space-y-2 opacity-80">
          <Search className="w-6 h-6 mx-auto opacity-55" />
          <div className="text-[12.5px] font-medium">搜索本会话聊天记录</div>
          <p className="text-[11px] leading-relaxed opacity-75 break-words">
            支持搜正文、引用片段与附件文件名，多个关键词可用空格分隔。
          </p>
        </div>
      );
    }

    if (hits.length === 0) {
      if (isAnyRemoteLoading) {
        return (
          <div className="px-4 py-10 text-center space-y-2 opacity-80">
            <Loader2
              className="w-5 h-5 mx-auto animate-spin"
              style={{ color: "var(--accent-strong)" }}
            />
            <div className="text-[12px] font-medium">正在检索全机聊天记录…</div>
          </div>
        );
      }
      return (
        <div className="px-4 py-10 text-center space-y-2 opacity-80">
          <MessageSquare className="w-6 h-6 mx-auto opacity-50" />
          <div className="text-[12.5px] font-medium">未找到相关聊天记录</div>
          <p className="text-[11px] leading-relaxed opacity-75 break-words">
            当前会话中暂无匹配「{trimmedQuery}」的消息，试试缩短或更换关键词。
          </p>
        </div>
      );
    }

    return (
      <div className="space-y-1">
        {hits.map((hit) => {
          const timeLabel = formatSearchHitTimestamp(hit.created_at_ms, { compact: false });
          return (
            <button
              key={`${hit.entity_id}:${hit.msg_id}`}
              type="button"
              onClick={() =>
                onJumpToMessage(
                  hit.entity_id,
                  hit.msg_id,
                  hit.local_cursor_seq ?? hit.floor_number ?? undefined
                )
              }
              className="spring-btn w-full min-w-0 text-left px-2.5 py-2.5 rounded-[15px] flex items-start gap-2.5 cursor-pointer hover:bg-[rgba(128,148,178,0.12)]"
              style={{
                background: "rgba(var(--surface-rgb), 0.32)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <SearchSenderAvatar
                hit={hit}
                entity={targetEntity}
                entityTitle={targetTitle}
                personalization={personalization}
              />

              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <div className="flex items-center gap-1 min-w-0">
                    <span
                      className="text-[12px] font-semibold truncate"
                      style={{ color: "var(--text-primary)" }}
                    >
                      {hit.sender_title}
                    </span>
                    {typeof hit.floor_number === "number" && hit.floor_number > 0 && (
                      <span
                        className="px-1.5 py-[0.5px] rounded-md text-[9.5px] font-semibold shrink-0 tabular-nums"
                        style={{
                          background: "var(--accent-soft)",
                          color: "var(--accent-strong)",
                        }}
                      >
                        #{hit.floor_number}
                      </span>
                    )}
                  </div>
                  {timeLabel && (
                    <span className="text-[10px] opacity-60 shrink-0 whitespace-nowrap tabular-nums">
                      {timeLabel}
                    </span>
                  )}
                </div>

                <div
                  className="catlink-scaled-preview leading-snug line-clamp-3 break-words [overflow-wrap:anywhere]"
                  style={{ color: "var(--text-secondary)" }}
                >
                  <HighlightedText
                    text={hit.snippet || hit.body}
                    query={trimmedQuery}
                    maxLen={96}
                  />
                </div>
              </div>
            </button>
          );
        })}

        {totalCount > hits.length && (
          <div className="pt-1.5 pb-1 px-1 flex items-center justify-between gap-2 text-[10.5px] opacity-75">
            <span className="truncate">
              已展示最新 {hits.length} / {totalCount} 条相关记录
            </span>
            {onFetchScopedEntityHits && !scopedFetchLoading && (
              <button
                type="button"
                onClick={() => triggerScopedFetch(targetEntityId, trimmedQuery)}
                className="spring-btn shrink-0 px-2 py-0.5 rounded-full font-medium cursor-pointer"
                style={{
                  background: "var(--accent-soft)",
                  color: "var(--accent-strong)",
                }}
              >
                拉取更多
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  // =========================================================================
  // Mode 2: Single-conversation scoped chat history search panel
  // =========================================================================
  if (isScopedMode && normalizedScopedEntityId) {
    const scopedEntity = entityMap.get(normalizedScopedEntityId);
    const scopedTitle = resolveEntityTitle(normalizedScopedEntityId);
    const scopedCount = activeDetailGroup?.count ?? 0;

    return (
      <div
        className={`w-full min-w-0 max-w-full flex flex-col h-full overflow-hidden glass-panel ${className}`}
      >
        {/* Top frosted header + entity pill + search box */}
        <div className="px-3 pt-1 pb-2.5 shrink-0 space-y-2 border-b border-[var(--border-subtle)]">
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              {onClose && (
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="返回会话"
                  className="spring-btn p-1.5 rounded-full cursor-pointer shrink-0"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.48)",
                    color: "var(--text-primary)",
                  }}
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                </button>
              )}
              <span className="font-semibold text-[13.5px] truncate">查找聊天记录</span>
            </div>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭查找"
                className="spring-btn p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Active scoped conversation identity chip */}
          <div
            className="flex items-center gap-2 px-2.5 py-1.5 rounded-[14px] min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.38)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <SearchEntityAvatar
              entity={scopedEntity}
              entityId={normalizedScopedEntityId}
              title={scopedTitle}
              personalization={personalization}
              size="sm"
            />
            <div className="min-w-0 flex-1">
              <div className="text-[12px] font-semibold truncate">{scopedTitle}</div>
              {renderEntityMetaBadges(scopedEntity, normalizedScopedEntityId)}
            </div>
          </div>

          {/* Search input capsule */}
          <div className="glass-chrome flex items-center gap-2 px-3 py-1.5 rounded-full min-w-0">
            <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
            <input
              ref={scopedInputRef}
              type="text"
              autoFocus
              value={effectiveQuery}
              onChange={(e) => handleUpdateQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  if (
                    e.defaultPrevented ||
                    !isVisibleRef.current ||
                    hasCatLinkBackHandlerAbove(25)
                  ) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  if (effectiveQuery) {
                    handleUpdateQuery("");
                  } else {
                    onClose?.();
                  }
                } else if (e.key === "Enter" && trimmedQuery && onFetchScopedEntityHits) {
                  triggerScopedFetch(normalizedScopedEntityId, trimmedQuery);
                }
              }}
              placeholder="搜本会话正文、引用或文件名…"
              className="w-full min-w-0 bg-transparent outline-none text-[12.5px] placeholder:opacity-55"
              style={{ color: "var(--text-primary)" }}
            />
            {effectiveQuery && (
              <button
                type="button"
                onClick={() => {
                  handleUpdateQuery("");
                  scopedInputRef.current?.focus();
                }}
                aria-label="清空搜索词"
                className="opacity-60 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {trimmedQuery && (
            <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
              <span className="text-[11px] opacity-75 truncate">
                找到 <strong style={{ color: "var(--accent-strong)" }}>{scopedCount}</strong> 条相关记录
              </span>
              {renderRemoteStatusBadge()}
            </div>
          )}
        </div>

        {/* Scrollable hit detail list */}
        <div
          className={`catlink-mobile-list-fade flex-1 overflow-y-auto overflow-x-hidden px-2.5 py-2 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-3`}
        >
          {renderEntityHitDetailList(normalizedScopedEntityId, activeDetailGroup)}
        </div>
      </div>
    );
  }

  // =========================================================================
  // Mode 1B: Global search drill-down view ("该会话相关聊天记录")
  // =========================================================================
  if (drillEntityId) {
    const drillCount = activeDetailGroup?.count ?? 0;

    return (
      <div
        className={`anim-slide-in w-full min-w-0 max-w-full flex-1 flex flex-col overflow-hidden ${className}`}
      >
        <div className="px-2.5 pt-1 pb-2 shrink-0 space-y-1.5 border-b border-[var(--border-subtle)]">
          <div className="flex items-center gap-1.5 min-w-0">
            <button
              type="button"
              onClick={() => setDrillEntityId(null)}
              aria-label="返回全部搜索结果"
              className="spring-btn flex items-center gap-1 px-2 py-1 rounded-full text-[11.5px] font-medium cursor-pointer shrink-0"
              style={{
                background: "rgba(var(--surface-rgb), 0.5)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>返回</span>
            </button>

            <div className="flex items-center gap-1.5 min-w-0 flex-1">
              <SearchEntityAvatar
                entity={activeDetailEntity}
                entityId={drillEntityId}
                title={activeDetailTitle}
                personalization={personalization}
                size="sm"
              />
              <div className="min-w-0 flex-1">
                <div className="text-[12.5px] font-semibold truncate">{activeDetailTitle}</div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 px-0.5 flex-wrap">
            <span className="text-[11px] opacity-75 truncate">
              共 <strong style={{ color: "var(--accent-strong)" }}>{drillCount}</strong> 条相关
              {isBoardsScope ? "帖子记录" : "聊天记录"}
            </span>
            {renderRemoteStatusBadge()}
          </div>
        </div>

        <div
          className={`catlink-mobile-list-fade flex-1 overflow-y-auto overflow-x-hidden px-2 py-2 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-3`}
        >
          {renderEntityHitDetailList(drillEntityId, activeDetailGroup)}
        </div>
      </div>
    );
  }

  // =========================================================================
  // Mode 1A: Global search primary view (Section 1 Entities + Section 2 Chat Records)
  // =========================================================================
  const visibleEntities = showAllEntities
    ? resolvedMatchedEntities
    : resolvedMatchedEntities.slice(0, DEFAULT_ENTITY_PREVIEW_LIMIT);
  const hiddenEntitiesCount = Math.max(0, resolvedMatchedEntities.length - visibleEntities.length);
  const hasAnyResults =
    resolvedMatchedEntities.length > 0 || mergedSearch.groups.length > 0;

  if (!trimmedQuery) {
    return (
      <div
        className={`w-full min-w-0 max-w-full flex-1 flex flex-col items-center justify-center px-4 py-10 text-center opacity-75 ${className}`}
      >
        <Sparkles className="w-5 h-5 mb-2 opacity-60" />
        <div className="text-[12.5px] font-medium">
          {isBoardsScope
            ? "搜全机协作交流板与帖子"
            : pureSocialMode
              ? "搜索好友与加密聊天记录"
              : "全局搜会话与聊天记录"}
        </div>
        <p className="text-[11px] mt-1 leading-relaxed opacity-80">
          {isBoardsScope
            ? "输入关键词实时匹配交流板名称、成员与全机交流板帖子正文。"
            : pureSocialMode
              ? "输入关键词实时匹配好友昵称、备注名与本机加密聊天记录。"
              : "输入关键词实时匹配好友、会话标题、备注名与历史消息。"}
        </p>
      </div>
    );
  }

  return (
    <div
      className={`catlink-mobile-list-fade w-full min-w-0 max-w-full flex-1 overflow-y-auto overflow-x-hidden px-2 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-3 space-y-3 ${className}`}
    >
      {/* Section 1: Matching conversations & boards */}
      {resolvedMatchedEntities.length > 0 && (
        <div className="space-y-1 min-w-0">
          <div className="flex items-center justify-between gap-2 px-1.5 pt-1">
            <span className="text-[11px] font-semibold tracking-wide opacity-70 truncate">
              {isBoardsScope
                ? "匹配的协作交流板"
                : pureSocialMode
                  ? "真人好友"
                  : resolvedMatchedEntities.some((e) => isFriendEntity(e))
                    ? "好友与会话"
                    : "会话与交流板"}
            </span>
            <span
              className="px-1.5 py-[1px] rounded-full text-[10px] font-semibold tabular-nums shrink-0"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                color: "var(--text-secondary)",
              }}
            >
              {resolvedMatchedEntities.length}
            </span>
          </div>

          <div className="space-y-1">
            {visibleEntities.map((entity) => {
              const displayTitle = getFriendlyDisplayTitle(entity, personalization);
              const timeLabel = formatSearchHitTimestamp(entity.last_activity_ms, {
                compact: true,
              });
              return (
                <button
                  key={entity.entity_id}
                  type="button"
                  onClick={() => onSelectEntity(entity.entity_id)}
                  className="spring-btn w-full min-w-0 text-left px-2.5 py-2 rounded-[15px] flex items-center gap-2.5 cursor-pointer hover:bg-[rgba(128,148,178,0.12)]"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.28)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <SearchEntityAvatar
                    entity={entity}
                    entityId={entity.entity_id}
                    title={displayTitle}
                    personalization={personalization}
                    size="md"
                  />

                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <span className="font-semibold catlink-scaled-title truncate min-w-0">
                        <HighlightedText text={displayTitle} query={trimmedQuery} maxLen={44} />
                      </span>
                      {timeLabel && (
                        <span className="text-[10px] opacity-55 shrink-0 whitespace-nowrap tabular-nums">
                          {timeLabel}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 min-w-0 flex-wrap">
                      {renderEntityMetaBadges(entity, entity.entity_id)}
                      {!isFriendEntity(entity) && !isRoomEntity(entity) && entity.workspace && (
                        <span
                          className="px-1.5 py-[1px] rounded-md text-[9.5px] opacity-80 max-w-[96px] truncate"
                          style={{ background: "rgba(var(--surface-rgb), 0.38)" }}
                          title={entity.workspace}
                        >
                          <HighlightedText
                            text={entity.workspace}
                            query={trimmedQuery}
                            maxLen={28}
                          />
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {resolvedMatchedEntities.length > DEFAULT_ENTITY_PREVIEW_LIMIT && (
            <button
              type="button"
              onClick={() => setShowAllEntities((v) => !v)}
              className="spring-btn w-full px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center justify-center gap-1 cursor-pointer"
              style={{
                background: "rgba(var(--surface-rgb), 0.42)",
                color: "var(--accent-strong)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {showAllEntities ? (
                <>
                  <span>{isBoardsScope ? "收起部分交流板" : "收起部分会话"}</span>
                  <ChevronUp className="w-3.5 h-3.5 shrink-0" />
                </>
              ) : (
                <>
                  <span className="truncate">
                    展开全部 {resolvedMatchedEntities.length} 个{isBoardsScope ? "交流板" : "会话"}
                    {hiddenEntitiesCount > 0 ? `（还有 ${hiddenEntitiesCount} 个）` : ""}
                  </span>
                  <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* Section 2: Aggregated chat records */}
      <div className="space-y-1.5 min-w-0">
        <div className="flex items-center justify-between gap-1.5 px-1.5 pt-0.5 flex-wrap">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-[11px] font-semibold tracking-wide opacity-70 shrink-0">
              {isBoardsScope ? "全机交流板帖子记录" : "聊天记录"}
            </span>
            {mergedSearch.totalHits > 0 && (
              <span className="text-[10.5px] opacity-75 truncate">
                找到 <strong style={{ color: "var(--accent-strong)" }}>{mergedSearch.totalHits}</strong> 条相关
                {isBoardsScope ? "帖子" : "记录"}
              </span>
            )}
          </div>
          {renderRemoteStatusBadge()}
        </div>

        {mergedSearch.groups.length > 0 ? (
          <div className="space-y-1">
            {mergedSearch.groups.map((group) => {
              const entity = entityMap.get(group.entity_id);
              const displayTitle = resolveEntityTitle(group.entity_id);
              const isFriendGroup =
                isFriendEntityId(group.entity_id) || entity?.kind === "friend";
              const isRoomGroup = isRoomEntityId(group.entity_id) || entity?.kind === "room";
              const coords =
                isFriendGroup || isRoomGroup
                  ? {}
                  : parseEntityCoordinates({
                      entity_id: group.entity_id,
                      machine_id: entity?.machine_id,
                    });
              const mTag =
                !isFriendGroup && !isRoomGroup && coords.machine_id
                  ? formatMachineName(coords.machine_id)
                  : "";
              const timeLabel = formatSearchHitTimestamp(group.latest_at_ms, { compact: true });
              const isMultiHit = group.count >= 2;
              const previewText = group.latest_hit.snippet || group.latest_hit.body;

              return (
                <button
                  key={group.entity_id}
                  type="button"
                  onClick={() => handleOpenEntityGroup(group)}
                  className="spring-btn w-full min-w-0 text-left px-2.5 py-2.5 rounded-[15px] flex items-start gap-2.5 cursor-pointer hover:bg-[rgba(128,148,178,0.12)]"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.3)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <SearchEntityAvatar
                    entity={entity}
                    entityId={group.entity_id}
                    title={displayTitle}
                    personalization={personalization}
                    size="md"
                  />

                  <div className="min-w-0 flex-1 space-y-1">
                    {/* Top row: entity title + machine/friend tag + latest hit timestamp */}
                    <div className="flex items-center justify-between gap-1.5 min-w-0">
                      <div className="flex items-center gap-1 min-w-0 flex-1">
                        <span className="font-semibold catlink-scaled-title truncate min-w-0">
                          {displayTitle}
                        </span>
                        {isFriendGroup && (
                          <span
                            className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0 max-w-[126px] truncate"
                            style={{
                              background: "rgba(16, 185, 129, 0.14)",
                              color: "var(--ok)",
                              border: "1px solid rgba(16, 185, 129, 0.22)",
                            }}
                            title="真人好友 · 端到端加密"
                          >
                            <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                            <span className="truncate">真人好友 · 端到端加密</span>
                          </span>
                        )}
                        {mTag && (
                          <span
                            className="px-1.5 py-[1px] rounded-md text-[9.5px] font-medium shrink-0 max-w-[54px] truncate"
                            style={{
                              background: "var(--accent-soft)",
                              color: "var(--accent-strong)",
                            }}
                          >
                            {mTag}
                          </span>
                        )}
                      </div>
                      {timeLabel && (
                        <span className="text-[10px] opacity-55 shrink-0 whitespace-nowrap tabular-nums">
                          {timeLabel}
                        </span>
                      )}
                    </div>

                    {/* Subtitle: single hit shows highlighted snippet; >=2 hits shows count + chevron */}
                    {isMultiHit ? (
                      <div
                        className="flex items-center justify-between gap-1.5 catlink-scaled-preview min-w-0"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        <span className="truncate font-medium">
                          <span style={{ color: "var(--accent-strong)" }}>{group.count}</span>{" "}
                          {isBoardsScope ? "条相关帖子记录" : "条相关聊天记录"}
                        </span>
                        <ChevronRight className="w-3.5 h-3.5 opacity-60 shrink-0" />
                      </div>
                    ) : (
                      <div
                        className="catlink-scaled-preview leading-snug line-clamp-2 break-words [overflow-wrap:anywhere]"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {typeof group.latest_hit.floor_number === "number" &&
                          group.latest_hit.floor_number > 0 && (
                            <span
                              className="inline-block mr-1 px-1 py-[0.5px] rounded text-[9.5px] font-semibold align-middle"
                              style={{
                                background: "var(--accent-soft)",
                                color: "var(--accent-strong)",
                              }}
                            >
                              #{group.latest_hit.floor_number}
                            </span>
                          )}
                        <HighlightedText
                          text={previewText}
                          query={trimmedQuery}
                          maxLen={76}
                        />
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        ) : isAnyRemoteLoading ? (
          <div
            className="px-3 py-4 rounded-[15px] flex items-center justify-center gap-2 text-[11.5px] opacity-80"
            style={{
              background: "rgba(var(--surface-rgb), 0.28)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Loader2
              className="w-3.5 h-3.5 animate-spin shrink-0"
              style={{ color: "var(--accent-strong)" }}
            />
            <span className="truncate">
              {isBoardsScope ? "正在检索全机交流板帖子记录…" : "正在检索全机历史聊天记录…"}
            </span>
          </div>
        ) : hasAnyResults ? (
          <div className="px-2.5 py-2 text-[11px] opacity-65">
            {isBoardsScope
              ? `未找到包含「${trimmedQuery}」的交流板帖子记录`
              : `未找到包含「${trimmedQuery}」的聊天记录`}
          </div>
        ) : (
          <div className="px-4 py-8 text-center space-y-2 opacity-80">
            <Search className="w-6 h-6 mx-auto opacity-50" />
            <div className="text-[12.5px] font-medium">
              {isBoardsScope ? "未找到相关交流板或帖子记录" : "未找到相关会话或聊天记录"}
            </div>
            <p className="text-[11px] leading-relaxed opacity-75 break-words">
              {isBoardsScope
                ? "试试更换板名、成员名或帖子正文关键词，或用空格分隔多个词缩小范围。"
                : "试试更换关键词，或用空格分隔多个词缩小匹配范围。"}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
