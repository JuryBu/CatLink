import type { CleanMessageView, DirectoryEntity, EntityPresenceState } from "../api/types.ts";
import {
  TRANSFER_ENTITY_ID,
  isFriendEntityId,
  isGenericOrRawTitle,
  isRoomEntityId,
  parseEntityCoordinates,
} from "./entityHelpers.ts";
import {
  CUSTOM_NOTE_GUARD_MS,
  deriveTrailingDoneBanner,
  deriveTrailingProcessingNote,
  hasAgentReplyAfterMessage,
  isLatestMessageFromAgent,
} from "./presence.ts";

export interface ConnEmitSnapshot {
  connected: boolean;
  detail: string;
  atMs: number;
}

export interface AndroidOnlineFallbackNativeState {
  connected?: boolean;
  lan_connected?: boolean;
  cloud_5g_connected?: boolean;
  reconnecting?: boolean;
  last_net_transition_ms?: number;
}

export type DirectoryRefreshReason = "resume" | "reconnected" | "force" | "normal";

export interface StaleInFlightRefreshParams {
  hasInFlight: boolean;
  startedAtMs: number;
  nowMs: number;
  reason: DirectoryRefreshReason;
  staleThresholdMs?: number;
  startedWhileHidden?: boolean;
  crossedHidden?: boolean;
}

export const DEFAULT_CONN_DEDUPE_WINDOW_MS = 2000;
export const DEFAULT_ANDROID_ONLINE_GRACE_MS = 4500;
export const DEFAULT_STALE_REFRESH_THRESHOLD_MS = 1000;
export const TRANSIENT_DISCONNECT_GRACE_MS = 2800;

/**
 * Checks whether the page is currently hidden without hard-coupling to global `document`.
 */
export function isPageHidden(doc?: Pick<Document, "visibilityState"> | null): boolean {
  if (doc !== undefined) {
    return Boolean(doc && doc.visibilityState === "hidden");
  }
  if (typeof document === "undefined") {
    return false;
  }
  return document.visibilityState === "hidden";
}

/**
 * Suppresses duplicate `connected=true` status emissions carrying the exact same detail
 * within `dedupeWindowMs` (default 2000ms). State transitions (`false -> true` or
 * `true -> false`) and disconnected notifications are never suppressed.
 */
export function shouldSuppressDuplicateConnEmit(
  prev: ConnEmitSnapshot | null,
  next: ConnEmitSnapshot,
  dedupeWindowMs: number = DEFAULT_CONN_DEDUPE_WINDOW_MS
): boolean {
  if (!prev) return false;
  if (!next.connected || !prev.connected) return false;
  if (prev.detail !== next.detail) return false;
  const windowMs =
    typeof dedupeWindowMs === "number" && Number.isFinite(dedupeWindowMs) && dedupeWindowMs > 0
      ? dedupeWindowMs
      : DEFAULT_CONN_DEDUPE_WINDOW_MS;
  const elapsedMs = next.atMs - prev.atMs;
  return elapsedMs >= 0 && elapsedMs < windowMs;
}

/**
 * Decides whether the JS `online` fallback timer should call Android native `forceReconnect`.
 * Returns `false` whenever JS or native transport is already online, native is actively
 * reconnecting, or a native network transition occurred within `nativeGraceMs` (default 4500ms).
 */
export function shouldTriggerAndroidOnlineFallback(params: {
  connected: boolean;
  nativeState: AndroidOnlineFallbackNativeState | null;
  nowMs: number;
  nativeGraceMs?: number;
}): boolean {
  if (params.connected) return false;
  const native = params.nativeState;
  if (!native) return true;
  if (native.connected || native.lan_connected || native.cloud_5g_connected) {
    return false;
  }
  if (native.reconnecting === true) {
    return false;
  }
  const graceMs =
    typeof params.nativeGraceMs === "number" &&
    Number.isFinite(params.nativeGraceMs) &&
    params.nativeGraceMs > 0
      ? params.nativeGraceMs
      : DEFAULT_ANDROID_ONLINE_GRACE_MS;
  const lastTransitionMs = native.last_net_transition_ms;
  if (
    typeof lastTransitionMs === "number" &&
    Number.isFinite(lastTransitionMs) &&
    lastTransitionMs > 0
  ) {
    const elapsedMs = params.nowMs - lastTransitionMs;
    if (elapsedMs >= 0 && elapsedMs < graceMs) {
      return false;
    }
  }
  return true;
}

function toPositiveTs(val: number | undefined): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

/**
 * Merges incoming backend directory entities with existing in-memory entities while preserving
 * fresher realtime updates (e.g. 0ms native background-buffer replays where
 * `prev.last_message_at_ms > incoming.last_message_at_ms`) and retaining protected entities
 * (e.g. actively viewed or search-adopted historical conversations absent from the recent-20 window).
 */
export function mergeDirectoryEntitiesPreservingFresherRealtime(
  prev: DirectoryEntity[],
  incoming: DirectoryEntity[],
  options?: {
    activelyViewedEntityId?: string | null;
    preservedEntityIds?: ReadonlySet<string> | null;
  }
): DirectoryEntity[] {
  const prevById = new Map<string, DirectoryEntity>();
  for (const item of prev) {
    prevById.set(item.entity_id, item);
  }
  const activelyViewedEntityId = options?.activelyViewedEntityId ?? null;
  const preservedEntityIds = options?.preservedEntityIds ?? null;
  const incomingIds = new Set<string>();

  const merged: DirectoryEntity[] = incoming.map((item) => {
    incomingIds.add(item.entity_id);
    const prevItem = prevById.get(item.entity_id);
    const isTransfer = item.entity_id === TRANSFER_ENTITY_ID;
    const isActivelyViewed = Boolean(activelyViewedEntityId && item.entity_id === activelyViewedEntityId);

    const convId =
      item.conversation_id ||
      prevItem?.conversation_id ||
      parseEntityCoordinates(item).conversation_id;
    const itemTitle = (item.title || "").trim();
    const prevTitle = (prevItem?.title || "").trim();
    const itemHasGenericTitle = isGenericOrRawTitle(itemTitle, convId);
    const prevHasRealTitle = Boolean(prevTitle && !isGenericOrRawTitle(prevTitle, convId));
    const isDegradedOfflineStub = Boolean(
      prevItem &&
        !isTransfer &&
        !isFriendEntityId(item.entity_id) &&
        !isRoomEntityId(item.entity_id) &&
        item.kind === "conversation" &&
        item.source_kind === "binding" &&
        (itemHasGenericTitle || !item.workspace)
    );
    const preservedTitle = itemHasGenericTitle && prevHasRealTitle ? prevItem!.title : item.title;
    const preservedMetaFields: Partial<DirectoryEntity> = prevItem
      ? {
          title: preservedTitle,
          workspace: item.workspace || prevItem.workspace,
          surface: item.surface || prevItem.surface,
          origin_surface: item.origin_surface || prevItem.origin_surface,
          session_kind: item.session_kind || prevItem.session_kind,
          ...(isDegradedOfflineStub
            ? {
                alias: item.alias || prevItem.alias,
                group: item.group || prevItem.group,
                note: item.note || prevItem.note,
                source_kind:
                  prevItem.source_kind && prevItem.source_kind !== "binding"
                    ? prevItem.source_kind
                    : item.source_kind,
              }
            : {}),
        }
      : {};

    const prevLastMsgMs = toPositiveTs(prevItem?.last_message_at_ms);
    const incomingLastMsgMs = toPositiveTs(item.last_message_at_ms);
    const hasFresherRealtime = Boolean(prevItem && prevLastMsgMs > 0 && prevLastMsgMs > incomingLastMsgMs);

    if (hasFresherRealtime && prevItem) {
      const mergedActivityMs = Math.max(
        toPositiveTs(prevItem.last_activity_ms),
        toPositiveTs(item.last_activity_ms),
        prevLastMsgMs
      );
      const unreadCount =
        isTransfer || isActivelyViewed
          ? 0
          : Math.max(prevItem.unread_count ?? 0, item.unread_count ?? 0);
      return {
        ...item,
        ...preservedMetaFields,
        last_preview: prevItem.last_preview ?? item.last_preview,
        last_message_at_ms: prevLastMsgMs,
        last_activity_ms: mergedActivityMs > 0 ? mergedActivityMs : item.last_activity_ms,
        unread_count: unreadCount,
      };
    }

    const unreadCount =
      isTransfer || isActivelyViewed
        ? 0
        : item.unread_count !== undefined
          ? item.unread_count
          : prevItem?.unread_count ?? 0;

    // Preserve a richer client-derived preview (e.g. `[图片]` / `[3 张图片]`) when directory
    // refreshes return the same latest timestamp without a text body (media-only messages).
    const sameLatestTs =
      prevLastMsgMs > 0 &&
      (incomingLastMsgMs === 0 || prevLastMsgMs === incomingLastMsgMs);
    const preservedPreview =
      !item.last_preview && sameLatestTs && prevItem?.last_preview
        ? prevItem.last_preview
        : item.last_preview;

    return {
      ...item,
      ...preservedMetaFields,
      last_preview: preservedPreview,
      unread_count: unreadCount,
    };
  });

  if (prev.length > 0 && (activelyViewedEntityId || (preservedEntityIds && preservedEntityIds.size > 0))) {
    for (const prevItem of prev) {
      const eid = prevItem.entity_id;
      if (incomingIds.has(eid) || isFriendEntityId(eid) || isRoomEntityId(eid)) {
        continue;
      }
      const isActivelyViewed = Boolean(activelyViewedEntityId && eid === activelyViewedEntityId);
      const isPreserved = Boolean(preservedEntityIds?.has(eid));
      if (!isActivelyViewed && !isPreserved) {
        continue;
      }
      incomingIds.add(eid);
      merged.push(
        isActivelyViewed && (prevItem.unread_count ?? 0) !== 0
          ? { ...prevItem, unread_count: 0 }
          : prevItem
      );
    }
  }

  return merged;
}

/**
 * Returns the backoff delay in milliseconds for self-healing foreground directory retries:
 * attempt 0 -> 1200ms, attempt 1 -> 3000ms, >= 2 -> null (stop retrying).
 */
export function computeResumeRetryDelayMs(attempt: number): number | null {
  if (!Number.isFinite(attempt) || attempt < 0) return null;
  const idx = Math.floor(attempt);
  if (idx === 0) return 1200;
  if (idx === 1) return 3000;
  return null;
}

/**
 * Determines whether an in-flight directory refresh should be aborted so a high-priority
 * foreground refresh (`resume` / `reconnected` / `force`) can proceed immediately instead
 * of being blocked behind a background-frozen zombie request.
 */
export function shouldAbortStaleInFlightRefresh(params: StaleInFlightRefreshParams): boolean {
  if (!params.hasInFlight) return false;
  if (params.reason === "normal") return false;
  if (params.startedWhileHidden === true || params.crossedHidden === true) {
    return true;
  }
  const thresholdMs =
    typeof params.staleThresholdMs === "number" &&
    Number.isFinite(params.staleThresholdMs) &&
    params.staleThresholdMs >= 0
      ? params.staleThresholdMs
      : DEFAULT_STALE_REFRESH_THRESHOLD_MS;
  const elapsedMs = params.nowMs - params.startedAtMs;
  return elapsedMs >= thresholdMs;
}

const PERMANENT_DISCONNECT_DETAIL_RE = /待配对|后台服务已停止|not_configured|未配置|已停止/i;

/**
 * Decides whether a `connected: true -> false` transition should be smoothed behind a brief
 * UI grace window (`TRANSIENT_DISCONNECT_GRACE_MS`) instead of immediately flipping the header
 * yellow and destroying active presence bubbles.
 *
 * Mobile Wi-Fi <-> 4G/5G handovers typically re-establish the 5G relay socket within 300-500ms;
 * deferring UI teardown absorbs these handovers cleanly while still reflecting genuine outages
 * or explicit unconfigured/stopped states.
 */
export function shouldDeferTransientDisconnect(detail: string, wasConnected: boolean): boolean {
  if (!wasConnected) return false;
  const clean = (detail || "").trim();
  if (clean && PERMANENT_DISCONNECT_DETAIL_RE.test(clean)) {
    return false;
  }
  return true;
}

/**
 * Keeps persisted custom progress notes intact across genuine disconnects while clearing
 * ephemeral generic heartbeats so conversation-list green status indicators never vanish
 * permanently after a brief mobile network handover.
 */
export function retainCustomPresenceOnDisconnect(
  prev: Record<string, EntityPresenceState>
): Record<string, EntityPresenceState> {
  const keys = Object.keys(prev);
  if (keys.length === 0) return prev;
  const next: Record<string, EntityPresenceState> = {};
  let changed = false;
  for (const eid of keys) {
    const st = prev[eid];
    if (st && st.custom_note && st.text && (st.phase === "thinking" || st.phase === "typing" || st.phase === "queued")) {
      next[eid] = st;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

/**
 * Formats an honest user-facing toast when attachments are deferred to local outbox storage,
 * distinguishing phone-side network hiccups from an actually offline desktop machine.
 */
export function formatDeferredAttachmentToast(params: {
  reason: "network_offline" | "target_machine_offline" | "all_machines_offline" | "transient_network";
  machineLabel?: string | null;
}): string {
  if (params.reason === "network_offline" || params.reason === "transient_network") {
    return "手机网络波动重连中，附件已暂存本地，点击发送将在联网后自动发出";
  }
  const cleanMachine = (params.machineLabel || "").trim();
  if (params.reason === "target_machine_offline" && cleanMachine) {
    return `${cleanMachine}暂离线，附件已暂存本地，点击发送将在上线后自动发出`;
  }
  return "电脑暂离线，附件已暂存本地，点击发送将在上线后自动发出";
}

/**
 * Resolves the conversation-list live processing indicator while strictly honoring explicit
 * terminal presence states (`idle` / `done_no_reply` / `offline`) and cached trailing agent
 * replies, so stale directory `running: true` snapshots never stick a green status or mask
 * newly arrived replies.
 */
export function resolveConversationListPresence(params: {
  item: Pick<DirectoryEntity, "entity_id" | "running" | "last_message_at_ms" | "last_activity_ms">;
  rawPresence: EntityPresenceState | undefined;
  cachedMessages: CleanMessageView[] | undefined;
  ownerPeerId: string;
  isTransferOrFriend: boolean;
}): { active: boolean; text: string } | null {
  if (params.isTransferOrFriend) return null;
  const raw = params.rawPresence;
  if (raw) {
    if (raw.phase === "typing") {
      return { active: true, text: raw.text || "正在输入回复..." };
    }
    if (raw.phase === "thinking") {
      return { active: true, text: raw.text || "正在思考处理..." };
    }
    if (raw.phase === "queued") {
      return { active: true, text: raw.text || "已入队等待处理..." };
    }
    // Explicit terminal phase (`idle` / `done_no_reply` / `offline`) blocks fallback to stale directory flags
    return null;
  }
  const cachedMsgs = params.cachedMessages;
  if (cachedMsgs && cachedMsgs.length > 0) {
    const lastCached = cachedMsgs[cachedMsgs.length - 1];
    const dirActivityMs = Math.max(
      toPositiveTs(params.item.last_message_at_ms),
      toPositiveTs(params.item.last_activity_ms)
    );
    const cacheIsUpToDate =
      dirActivityMs <= 0 || toPositiveTs(lastCached?.created_at_ms) >= dirActivityMs;
    if (cacheIsUpToDate && isLatestMessageFromAgent(cachedMsgs, params.ownerPeerId || "")) {
      return null;
    }
    const trailing = deriveTrailingProcessingNote(cachedMsgs, params.ownerPeerId || "");
    if (trailing?.text) {
      return { active: true, text: trailing.text };
    }
  }
  if (params.item.running === true) {
    return { active: true, text: "正在思考处理中..." };
  }
  return null;
}

/**
 * Guards against clearing a newer live active presence (e.g. a fresh `state_update` processing
 * note during a brief mobile handover) when a fetched history snapshot is still lagging behind
 * and ends on an older agent reply (`lastAgentMsg.created_at_ms < curPresence.updated_at_ms`).
 */
export function shouldClearPresenceOnHistoryAgentTail(params: {
  messages: CleanMessageView[];
  ownerPeerId: string;
  curPresence: EntityPresenceState | undefined;
}): boolean {
  const { messages, ownerPeerId, curPresence } = params;
  if (!curPresence || curPresence.phase === "idle") return false;
  if (!messages || messages.length === 0) return false;
  if (!isLatestMessageFromAgent(messages, ownerPeerId)) return false;

  const isActive =
    curPresence.phase === "thinking" ||
    curPresence.phase === "typing" ||
    curPresence.phase === "queued";
  if (!isActive) return true;

  if (curPresence.last_msg_id) {
    const hasTrackedMsg = messages.some((m) => {
      if (m.msg_id === curPresence.last_msg_id) return true;
      const meta = m.meta as Record<string, unknown> | undefined;
      return Boolean(
        meta &&
          (meta.core_message_id === curPresence.last_msg_id ||
            meta.client_msg_id === curPresence.last_msg_id)
      );
    });
    if (hasTrackedMsg) {
      return hasAgentReplyAfterMessage(messages, curPresence.last_msg_id, ownerPeerId);
    }
  }
  const lastMsg = messages[messages.length - 1];
  const lastMsgTs = toPositiveTs(lastMsg?.created_at_ms);
  const presenceTs = toPositiveTs(curPresence.updated_at_ms);
  if (presenceTs > 0 && lastMsgTs > 0 && presenceTs > lastMsgTs + 1000) {
    return false;
  }
  return true;
}

/**
 * Clears retained active custom presence entries for non-viewed entities when a fresh backend
 * directory snapshot confirms the conversation is no longer running (`running === false`) and
 * newer activity or unread replies arrived after the retained presence timestamp.
 */
export function reconcilePresenceWithDirectory(
  prevPresence: Record<string, EntityPresenceState>,
  prevEntities: DirectoryEntity[],
  incomingEntities: DirectoryEntity[],
  activelyViewedEntityId?: string | null
): Record<string, EntityPresenceState> {
  const activeKeys = Object.keys(prevPresence);
  if (activeKeys.length === 0 || incomingEntities.length === 0) return prevPresence;
  const incomingById = new Map<string, DirectoryEntity>();
  for (const item of incomingEntities) {
    incomingById.set(item.entity_id, item);
  }
  const prevById = new Map<string, DirectoryEntity>();
  for (const item of prevEntities) {
    prevById.set(item.entity_id, item);
  }
  let changed = false;
  const next: Record<string, EntityPresenceState> = { ...prevPresence };
  for (const eid of activeKeys) {
    if (activelyViewedEntityId && eid === activelyViewedEntityId) continue;
    const st = prevPresence[eid];
    if (!st || (st.phase !== "thinking" && st.phase !== "typing" && st.phase !== "queued")) {
      continue;
    }
    const incoming = incomingById.get(eid);
    if (!incoming || incoming.running !== false) continue;
    const prevEntity = prevById.get(eid);
    const prevUnread = prevEntity?.unread_count ?? 0;
    const incomingUnread = incoming.unread_count ?? 0;
    const incomingLastMsgMs = toPositiveTs(incoming.last_message_at_ms);
    if (incomingLastMsgMs > st.updated_at_ms || incomingUnread > prevUnread) {
      delete next[eid];
      changed = true;
    }
  }
  return changed ? next : prevPresence;
}

/**
 * Checks whether a freshly fetched message history proves that a previously retained active
 * presence entry has already reached a terminal state (e.g. `done_no_reply` / `failed` / expired
 * during an offline window) so it never sticks indefinitely.
 */
export function shouldClearStaleActivePresenceFromHistory(params: {
  messages: CleanMessageView[];
  ownerPeerId: string;
  curPresence: EntityPresenceState | undefined;
  nowMs?: number;
}): boolean {
  const { messages, ownerPeerId, curPresence } = params;
  if (!curPresence) return false;
  if (
    curPresence.phase !== "thinking" &&
    curPresence.phase !== "typing" &&
    curPresence.phase !== "queued"
  ) {
    return false;
  }
  if (!messages || messages.length === 0) return false;
  const nowMs = params.nowMs ?? Date.now();
  if (isLatestMessageFromAgent(messages, ownerPeerId)) return true;
  if (deriveTrailingDoneBanner(messages, ownerPeerId, nowMs)) return true;

  const last = messages[messages.length - 1];
  const states = Array.isArray(last.states) ? last.states : [];
  let hasTerminalState = false;
  let hasActiveProcessing = false;
  for (const s of states) {
    if (s.stage >= 5 && (s.result === "done" || s.result === "failed")) {
      hasTerminalState = true;
    } else if (s.stage === 5 && s.result === "processing") {
      hasActiveProcessing = true;
    }
  }
  if (hasTerminalState && !hasActiveProcessing) return true;
  if (curPresence.updated_at_ms > 0 && nowMs - curPresence.updated_at_ms >= CUSTOM_NOTE_GUARD_MS) {
    return true;
  }
  return false;
}

/**
 * Guards against a transient partial-failure directory response from a gateway where a machine's
 * regular conversations are still present (proving the machine is live), yet its entire board
 * slice suddenly dropped from >= 1 boards to 0 boards due to a single-call `communication_board`
 * timeout. Preserves the prior board entries for that machine on a single transient glitch;
 * manual force refreshes or consecutive empty confirmations are always respected.
 */
export function preserveBoardsOnPartialDirectoryGlitch(
  prev: DirectoryEntity[],
  incoming: DirectoryEntity[],
  options?: { forceRefresh?: boolean; skipMachines?: ReadonlySet<string> }
): { entities: DirectoryEntity[]; preservedMachines: string[] } {
  if (options?.forceRefresh || prev.length === 0 || incoming.length === 0) {
    return { entities: incoming, preservedMachines: [] };
  }
  const prevBoardsByMachine = new Map<string, DirectoryEntity[]>();
  for (const item of prev) {
    if (item.kind !== "board" || !item.machine_id) continue;
    const m = item.machine_id.trim().toLowerCase();
    if (!m) continue;
    const list = prevBoardsByMachine.get(m);
    if (list) list.push(item);
    else prevBoardsByMachine.set(m, [item]);
  }
  if (prevBoardsByMachine.size === 0) {
    return { entities: incoming, preservedMachines: [] };
  }

  const incomingBoardMachines = new Set<string>();
  const incomingConvMachines = new Set<string>();
  const incomingIds = new Set<string>();
  for (const item of incoming) {
    incomingIds.add(item.entity_id);
    const m = (item.machine_id || "").trim().toLowerCase();
    if (!m) continue;
    if (item.kind === "board") {
      incomingBoardMachines.add(m);
    } else if (item.kind === "conversation") {
      incomingConvMachines.add(m);
    }
  }

  const preservedMachines: string[] = [];
  const toRestore: DirectoryEntity[] = [];
  for (const [m, boards] of prevBoardsByMachine.entries()) {
    if (options?.skipMachines?.has(m)) continue;
    // Machine still reports live conversations in this exact response, yet all of its boards vanished
    if (incomingConvMachines.has(m) && !incomingBoardMachines.has(m) && boards.length > 0) {
      preservedMachines.push(m);
      for (const b of boards) {
        if (!incomingIds.has(b.entity_id)) {
          toRestore.push(b);
        }
      }
    }
  }

  if (toRestore.length === 0) {
    return { entities: incoming, preservedMachines: [] };
  }
  return {
    entities: [...incoming, ...toRestore],
    preservedMachines,
  };
}
