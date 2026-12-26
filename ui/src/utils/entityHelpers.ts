import type { CleanMessageView, DirectoryEntity, NotifyMode, UiPersonalization } from "../api/types.ts";
import { formatRelativeTimeSmart } from "./dateFormat.ts";
import { cleanNativeConversationTitle } from "./nativeAgentFormat.ts";

export const TRANSFER_ENTITY_ID = "owner:transfer";
export const INBOX_ENTITY_ID = "owner:inbox";

export function isFriendEntityId(entityId?: string | null): boolean {
  const id = typeof entityId === "string" ? entityId.trim() : "";
  return id.startsWith("dm:") && id.split(":").length >= 3;
}

export function isRoomEntityId(entityId?: string | null): boolean {
  const id = typeof entityId === "string" ? entityId.trim() : "";
  return id.startsWith("room:") && id.length > 5;
}

export function isSocialEntityId(entityId?: string | null): boolean {
  return isFriendEntityId(entityId) || isRoomEntityId(entityId);
}

export function isFriendEntity(
  entity?: Pick<DirectoryEntity, "entity_id" | "kind"> | null
): boolean {
  if (!entity) return false;
  return entity.kind === "friend" || isFriendEntityId(entity.entity_id);
}

export function isRoomEntity(
  entity?: Pick<DirectoryEntity, "entity_id" | "kind"> | null
): boolean {
  if (!entity) return false;
  return entity.kind === "room" || isRoomEntityId(entity.entity_id);
}

export function buildCanonicalDmEntityId(uidA: string, uidB: string): string {
  const a = uidA.trim().toLowerCase();
  const b = uidB.trim().toLowerCase();
  return a <= b ? `dm:${a}:${b}` : `dm:${b}:${a}`;
}

export function parseDmPeerUid(entityId?: string | null, selfUid?: string | null): string | undefined {
  if (!isFriendEntityId(entityId)) return undefined;
  const parts = String(entityId).trim().split(":");
  if (parts.length < 3) return undefined;
  const u1 = parts[1];
  const u2 = parts[2];
  const self = typeof selfUid === "string" ? selfUid.trim().toLowerCase() : "";
  if (self && u1.toLowerCase() === self) return u2;
  if (self && u2.toLowerCase() === self) return u1;
  return u2 || u1;
}

export interface ParsedEntityCoordinates {
  machine_id?: string;
  host?: string;
  conversation_id?: string;
  board_id?: string;
}

/**
 * Extracts structured coordinates from explicit entity fields or canonical entity_id formats
 * (`conv:<machine>:<host>:<convId>` / `board:<machine>:<boardId>`), ensuring cross-window
 * references always carry complete addressing metadata for multi-machine agent lookup.
 */
export function parseEntityCoordinates(
  entity: Partial<Pick<DirectoryEntity, "entity_id" | "machine_id" | "host" | "conversation_id" | "board_id">>
): ParsedEntityCoordinates {
  let machine_id = entity.machine_id?.trim() || undefined;
  let host = entity.host?.trim() || undefined;
  let conversation_id = entity.conversation_id?.trim() || undefined;
  let board_id = entity.board_id?.trim() || undefined;
  const rawId = entity.entity_id?.trim() || "";

  if (rawId.startsWith("conv:")) {
    const parts = rawId.split(":");
    if (parts.length >= 4) {
      if (!machine_id && parts[1]) machine_id = parts[1];
      if (!host && parts[2]) host = parts[2];
      const tail = parts.slice(3).join(":");
      if (!conversation_id && tail) conversation_id = tail;
    }
  } else if (rawId.startsWith("board:")) {
    const parts = rawId.split(":");
    if (parts.length >= 3) {
      if (!machine_id && parts[1]) machine_id = parts[1];
      const tail = parts.slice(2).join(":");
      if (!board_id && tail) board_id = tail;
      if (!conversation_id && tail) conversation_id = tail;
    }
  }
  return { machine_id, host, conversation_id, board_id };
}

const GENERIC_PLACEHOLDER_TITLES = new Set([
  "主人",
  "unknown",
  "未知",
  "system",
  "agent",
  "assistant",
  "member",
  "成员",
  "bridge",
  "antigravity",
  "ag",
  "codex",
  "windsurf",
  "wsf",
  "devin",
  "claude-code",
  "claude",
  "cc",
  "deepseek-harness",
  "dsh",
  "qq",
]);

export function looksLikeRawConversationId(title: string, convId?: string): boolean {
  const t = title.trim();
  if (!t) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
  if (/^[0-9a-f]{24,64}$/i.test(t)) return true;
  // WSF / Devin random two-word slug IDs only when they equal the conversation_id itself
  if (convId && t === convId && /^[a-z]+-[a-z]+(?:-[a-z0-9]{1,8})?$/.test(t)) return true;
  return false;
}

const SYNTHETIC_FALLBACK_TITLE_RE =
  /^(?:(?:Antigravity|Codex|Windsurf|WSF|Claude(?:\s|-)?Code|DSH|DeepSeek(?:\s|-)?Harness|AG|CC|会话|对话)(?:\s*·\s*.+?)?\s*(?:会话|对话)?\s*\([0-9a-zA-Z_-]{4,16}\)|(?:开发机|训练机|本机|未知机器)\s+(?:AG|Codex|WSF|CC|DSH|Antigravity|Windsurf)\s*·\s*[0-9a-zA-Z_-]{4,16}|会话\s+[0-9a-f]{6,16})$/i;

const INTERNAL_PEER_OR_CHANNEL_ID_RE =
  /^(?:P_[A-Za-z0-9._:-]+|L_(?:catlink|board|room)[A-Za-z0-9._:-]*|catlink_[0-9a-f-]{16,})$/;

export function isGenericOrRawTitle(title: string, convId?: string): boolean {
  if (typeof title !== "string") return true;
  const t = title.trim();
  if (!t) return true;
  if (looksLikeRawConversationId(t, convId)) return true;
  if (/^(?:conv|board):[^:\s]+:[^:\s]+/i.test(t)) return true;
  if (/catlink_bridge/i.test(t) || INTERNAL_PEER_OR_CHANNEL_ID_RE.test(t)) return true;
  if (GENERIC_PLACEHOLDER_TITLES.has(t.toLowerCase())) return true;
  if (SYNTHETIC_FALLBACK_TITLE_RE.test(t)) return true;
  return false;
}

const MAX_RESOLVED_TITLES = 400;

export function sanitizeResolvedTitles(
  map?: Record<string, string>,
  priorityIds?: Iterable<string>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!map || typeof map !== "object") return out;
  const validEntries: Array<[string, string]> = [];
  for (const [eid, rawTitle] of Object.entries(map)) {
    if (typeof rawTitle !== "string") continue;
    const trimmed = rawTitle.trim();
    const convId = parseEntityCoordinates({ entity_id: eid }).conversation_id;
    if (!trimmed || isGenericOrRawTitle(trimmed, convId)) continue;
    validEntries.push([eid, trimmed]);
  }
  if (validEntries.length <= MAX_RESOLVED_TITLES) {
    for (const [eid, title] of validEntries) out[eid] = title;
    return out;
  }
  const prioritySet = new Set<string>(priorityIds ?? []);
  const keptPriority: Array<[string, string]> = [];
  const rest: Array<[string, string]> = [];
  for (const entry of validEntries) {
    if (prioritySet.has(entry[0])) keptPriority.push(entry);
    else rest.push(entry);
  }
  const remainingSlots = Math.max(0, MAX_RESOLVED_TITLES - keptPriority.length);
  const keptRest = remainingSlots > 0 ? rest.slice(-remainingSlots) : [];
  for (const [eid, title] of [...keptPriority.slice(-MAX_RESOLVED_TITLES), ...keptRest]) {
    out[eid] = title;
  }
  return out;
}

export function hostFilterToApiValue(hostFilter?: string): string | undefined {
  if (!hostFilter || hostFilter === "all") return undefined;
  const lower = hostFilter.trim().toLowerCase();
  if (lower === "ag" || lower === "antigravity") return "antigravity";
  if (lower === "codex") return "codex";
  if (lower === "wsf" || lower === "windsurf" || lower === "devin") return "windsurf";
  if (lower === "cc" || lower === "claude-code") return "claude-code";
  if (lower === "dsh" || lower === "deepseek-harness") return "deepseek-harness";
  return hostFilter;
}

export const NOTIFY_MODE_META: Record<
  NotifyMode,
  { label: string; shortLabel: string; description: string }
> = {
  notify: {
    label: "正常提醒",
    shortLabel: "提醒",
    description: "显示红点数字、响铃与系统弹窗提醒",
  },
  quiet: {
    label: "提醒但免打扰",
    shortLabel: "免打扰",
    description: "保留列表轻量灰点提示，不响铃不弹窗",
  },
  assistant: {
    label: "收录到消息助手",
    shortLabel: "助手收纳",
    description: "从主消息列表折叠进「消息助手」统一查看",
  },
  mute: {
    label: "完全静音屏蔽",
    shortLabel: "静音",
    description: "静默接收记录，不计红点也不提醒",
  },
};

function buildFallbackEntityTitle(
  entity: Pick<DirectoryEntity, "entity_id" | "conversation_id"> &
    Partial<Pick<DirectoryEntity, "machine_id" | "host" | "peer_uid" | "kind">>
): string {
  if (entity.entity_id === TRANSFER_ENTITY_ID) return "文件传输助手";
  if (entity.entity_id === INBOX_ENTITY_ID) return "主人通知收件箱";
  if (entity.kind === "friend" || isFriendEntityId(entity.entity_id)) {
    const peer = entity.peer_uid?.trim() || parseDmPeerUid(entity.entity_id) || entity.entity_id;
    const shortUid = peer.replace(/^u_/, "").slice(0, 6).toUpperCase();
    return shortUid ? `好友 · ${shortUid}` : "好友私聊";
  }
  if (entity.kind === "room" || isRoomEntityId(entity.entity_id)) {
    const shortRoom = entity.entity_id.replace(/^room:/, "").slice(0, 8);
    return shortRoom ? `群聊 · ${shortRoom}` : "混合群聊";
  }
  const coords = parseEntityCoordinates(entity);
  const m = formatMachineName(coords.machine_id);
  const h = formatHostName(coords.host);
  const rawTail =
    coords.conversation_id ||
    coords.board_id ||
    entity.entity_id.replace(/^(?:conv|board):[^:]+:(?:[^:]+:)?/, "") ||
    entity.entity_id;
  const shortId = rawTail.trim().slice(0, 8) || entity.entity_id.slice(0, 8);
  return h ? `${m} ${h} · ${shortId}` : `${m} · ${shortId}`;
}

export function getDisplayTitle(
  entity: Pick<DirectoryEntity, "entity_id" | "title" | "alias" | "conversation_id"> &
    Partial<Pick<DirectoryEntity, "machine_id" | "host">>,
  personalization: Pick<UiPersonalization, "entity_aliases" | "resolved_titles">
): string {
  const customAlias = personalization.entity_aliases?.[entity.entity_id]?.trim();
  if (customAlias) return customAlias;
  const convId = entity.conversation_id || parseEntityCoordinates(entity).conversation_id;
  // Prefer fresh authoritative titles from backend over stale local resolved_titles cache
  const entityAlias = entity.alias?.trim();
  if (entityAlias && !isGenericOrRawTitle(entityAlias, convId)) {
    return entityAlias;
  }
  const entityTitle = entity.title?.trim();
  if (entityTitle && !isGenericOrRawTitle(entityTitle, convId)) {
    return cleanNativeConversationTitle(entityTitle) || entityTitle;
  }
  const resolved = personalization.resolved_titles?.[entity.entity_id]?.trim();
  if (resolved && !isGenericOrRawTitle(resolved, convId)) {
    return cleanNativeConversationTitle(resolved) || resolved;
  }
  return buildFallbackEntityTitle(entity);
}

export function getFriendlyDisplayTitle(
  entity: Pick<DirectoryEntity, "entity_id" | "title" | "alias" | "conversation_id" | "machine_id" | "host">,
  personalization: Pick<UiPersonalization, "entity_aliases" | "resolved_titles">
): string {
  const customAlias = personalization.entity_aliases?.[entity.entity_id]?.trim();
  if (customAlias) return customAlias;
  const raw = getDisplayTitle(entity, personalization);
  const convId = entity.conversation_id || parseEntityCoordinates(entity).conversation_id;
  if (!isGenericOrRawTitle(raw, convId)) return raw;
  return buildFallbackEntityTitle(entity);
}

export function resolveSafeMessageSenderTitle(
  msg: {
    sender_display?: { title?: string; host?: string; machine_id?: string } | null;
    from_peer?: string;
    from_machine?: string;
    target_entity?: string;
    op?: string;
  },
  fallbackEntityTitle?: string,
  explicitConvId?: string
): string {
  const coords = parseEntityCoordinates({
    entity_id: msg.target_entity || "",
    machine_id: msg.sender_display?.machine_id || msg.from_machine,
    host: msg.sender_display?.host,
    conversation_id: explicitConvId,
  });
  const convId = explicitConvId || coords.conversation_id;
  const rawSenderTitle = msg.sender_display?.title?.trim() || "";
  if (rawSenderTitle && !isGenericOrRawTitle(rawSenderTitle, convId)) {
    return rawSenderTitle;
  }

  const isBoardMsg =
    msg.op === "board_post" ||
    Boolean(
      msg.target_entity &&
        (msg.target_entity.startsWith("board:") || msg.target_entity.startsWith("L_board"))
    );

  const cleanEntityTitle = fallbackEntityTitle?.trim() || "";
  if (!isBoardMsg && cleanEntityTitle && !isGenericOrRawTitle(cleanEntityTitle, convId)) {
    return cleanEntityTitle;
  }

  const machineLabel = coords.machine_id ? formatMachineName(coords.machine_id) : "";
  const hostLabel = formatHostName(coords.host);
  const formattedHostFallback = [machineLabel, hostLabel].filter(Boolean).join(" ").trim();
  if (formattedHostFallback) {
    return formattedHostFallback;
  }

  if (cleanEntityTitle && !isGenericOrRawTitle(cleanEntityTitle, convId)) {
    return cleanEntityTitle;
  }

  const rawPeer = msg.from_peer?.trim() || "";
  if (
    rawPeer &&
    !rawPeer.includes("catlink_bridge") &&
    !/^P_[a-zA-Z0-9_-]+$/.test(rawPeer) &&
    !isGenericOrRawTitle(rawPeer, convId)
  ) {
    return rawPeer;
  }

  if (msg.target_entity) {
    return buildFallbackEntityTitle({
      entity_id: msg.target_entity,
      conversation_id: convId,
      machine_id: coords.machine_id,
      host: coords.host,
    });
  }

  return isBoardMsg ? "协作板成员" : "对话成员";
}

export function isOwnerMessage(
  msg: Pick<CleanMessageView, "origin_kind" | "from_peer"> & {
    target_entity?: string;
    body?: string;
    meta?: Record<string, unknown>;
    is_self?: boolean;
    sender_uid?: string;
  } | null | undefined,
  ownerPeerId?: string | null,
  selfUid?: string | null
): boolean {
  if (!msg) return false;
  if (typeof msg.is_self === "boolean") {
    return msg.is_self;
  }
  const cleanSelfUid = typeof selfUid === "string" ? selfUid.trim().toLowerCase() : "";
  if (cleanSelfUid && typeof msg.sender_uid === "string" && msg.sender_uid.trim()) {
    return msg.sender_uid.trim().toLowerCase() === cleanSelfUid;
  }
  // Security boundary: in external friend/room chats, never fall back to untrusted origin_kind or ownerPeerId
  if (isFriendEntityId(msg.target_entity) || isRoomEntityId(msg.target_entity)) {
    return false;
  }
  // Security boundary: never label forwarded agent messages or external events as direct owner input
  const envMeta = msg.meta?.comm_core_envelope as { sourceKind?: string } | undefined;
  if (envMeta?.sourceKind === "agent_message" || envMeta?.sourceKind === "external_event") {
    return false;
  }
  if (typeof msg.body === "string" && msg.body.includes("[COMMUNICATION_CORE")) {
    const head = msg.body.slice(0, 640);
    if (
      /来源类型[：:]\s*(?:agent_message|external_event)/i.test(head) ||
      /来自「[^」]+」代理对话/.test(head)
    ) {
      return false;
    }
  }
  if (msg.origin_kind === "human_owner") return true;
  if (
    msg.origin_kind === "human_peer" ||
    msg.origin_kind === "agent_peer" ||
    msg.origin_kind === "agent_in_room" ||
    msg.origin_kind === "external_event"
  ) {
    return false;
  }
  const normalizedOwner = ownerPeerId?.trim() || "P_owner";
  return Boolean(msg.from_peer && msg.from_peer === normalizedOwner);
}

export function normalizeMachineIdKey(machineId?: string): string {
  const clean = typeof machineId === "string" ? machineId.trim() : "";
  if (!clean) return "";
  const lower = clean.toLowerCase();
  if (lower === "development") return "development";
  if (lower === "training") return "training";
  return clean;
}

export function formatMachineName(machineId?: string, displayName?: string): string {
  const explicit = typeof displayName === "string" ? displayName.trim() : "";
  if (explicit) return explicit;
  const clean = typeof machineId === "string" ? machineId.trim() : "";
  if (!clean) return "本机";
  const lower = clean.toLowerCase();
  if (lower === "development") return "开发机";
  if (lower === "training") return "训练机";
  return clean;
}

export function formatHostName(host?: string): string {
  if (!host) return "";
  const lower = host.trim().toLowerCase();
  if (lower === "antigravity" || lower === "ag") return "AG";
  if (lower === "codex") return "Codex";
  if (lower === "windsurf" || lower === "wsf" || lower === "devin") return "WSF";
  if (lower === "claude-code" || lower === "cc") return "CC";
  if (lower === "deepseek-harness" || lower === "dsh") return "DSH";
  return host;
}

const CLI_SURFACE_RE =
  /^(?:cli|terminal|tui|shell|console|headless|exec|codex[_-]?cli(?:[_-]?rs)?|codex[_-]?exec|claude[_-]?cli)$/i;
const CLI_SUFFIX_RE = /(?:^|[\s_-])(?:cli|tui|terminal|headless)$/i;

/**
 * Detects whether a conversation entity originates from a CLI/terminal agent session
 * rather than a desktop GUI / IDE host (supports `surface`, `origin_surface`, `session_kind`,
 * `-cli` host suffixes, and native `meta.originator` / `meta.is_cli` hints).
 */
export function isEntityCliSession(
  entity?: Pick<
    DirectoryEntity,
    "entity_id" | "kind" | "host" | "surface" | "origin_surface" | "session_kind" | "meta"
  > | null
): boolean {
  if (!entity) return false;
  if (
    entity.entity_id === TRANSFER_ENTITY_ID ||
    entity.entity_id === INBOX_ENTITY_ID ||
    entity.kind === "friend" ||
    entity.kind === "room" ||
    entity.kind === "board" ||
    entity.kind === "transfer" ||
    entity.kind === "inbox" ||
    isSocialEntityId(entity.entity_id)
  ) {
    return false;
  }

  const meta = entity.meta && typeof entity.meta === "object" ? entity.meta : undefined;
  if (meta?.is_cli === true || meta?.cli === true) return true;

  const candidates = [
    entity.surface,
    entity.origin_surface,
    entity.session_kind,
    typeof meta?.surface === "string" ? meta.surface : undefined,
    typeof meta?.origin_surface === "string" ? meta.origin_surface : undefined,
    typeof meta?.session_kind === "string" ? meta.session_kind : undefined,
    typeof meta?.originator === "string" ? meta.originator : undefined,
  ];
  for (const raw of candidates) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean) continue;
    if (CLI_SURFACE_RE.test(clean) || CLI_SUFFIX_RE.test(clean)) {
      return true;
    }
  }

  const rawHost = typeof entity.host === "string" ? entity.host.trim() : "";
  if (rawHost && (rawHost.toLowerCase() === "cli" || CLI_SUFFIX_RE.test(rawHost))) {
    return true;
  }
  return false;
}

/**
 * Formats a host bucket label that separates CLI sessions from desktop/IDE sessions
 * (e.g. `Codex` vs `Codex CLI`, `AG` vs `AG CLI`) while leaving non-CLI hosts 100% unchanged.
 */
export function formatEntityHostBucket(
  entity?: Pick<
    DirectoryEntity,
    "entity_id" | "kind" | "host" | "machine_id" | "conversation_id" | "surface" | "origin_surface" | "session_kind" | "meta"
  > | null
): string {
  if (!entity) return "";
  const rawHost = (entity.host || parseEntityCoordinates(entity).host || "").trim();
  const isCli = isEntityCliSession(entity);
  if (!isCli) {
    return formatHostName(rawHost).trim();
  }
  const stripped = rawHost.replace(/[\s_-]+(?:cli|tui|terminal|headless)$/i, "").trim();
  if (!stripped || stripped.toLowerCase() === "cli") {
    return "CLI";
  }
  const baseLabel = formatHostName(stripped).trim();
  return baseLabel ? `${baseLabel} CLI` : "CLI";
}

/**
 * Returns whether an entity is archived either by host metadata (`archived`, `is_archived`,
 * `archived_at_ms`, `status === "archived"`, `meta.archived`) or by manual user archiving in CatLink.
 * Built-in utilities (File Transfer Assistant, Owner Inbox) are never archived.
 */
export function isEntityArchived(
  entity?: Pick<
    DirectoryEntity,
    "entity_id" | "kind" | "archived" | "is_archived" | "archived_at_ms" | "status" | "session_kind" | "meta"
  > | null,
  personalization?: Partial<Pick<UiPersonalization, "archived_entities" | "unarchived_entities">>
): boolean {
  if (!entity) return false;
  if (
    entity.entity_id === TRANSFER_ENTITY_ID ||
    entity.entity_id === INBOX_ENTITY_ID ||
    entity.kind === "transfer" ||
    entity.kind === "inbox"
  ) {
    return false;
  }
  if (personalization?.archived_entities?.includes(entity.entity_id)) {
    return true;
  }
  if (personalization?.unarchived_entities?.includes(entity.entity_id)) {
    return false;
  }
  if (entity.archived === true || entity.is_archived === true) {
    return true;
  }
  if (typeof entity.archived_at_ms === "number" && Number.isFinite(entity.archived_at_ms) && entity.archived_at_ms > 0) {
    return true;
  }
  if (typeof entity.status === "string" && entity.status.trim().toLowerCase() === "archived") {
    return true;
  }
  if (typeof entity.session_kind === "string" && entity.session_kind.trim().toLowerCase() === "archived") {
    return true;
  }
  const meta = entity.meta && typeof entity.meta === "object" ? entity.meta : undefined;
  if (meta?.archived === true || meta?.is_archived === true) {
    return true;
  }
  return false;
}

export function formatRelativeTimeShort(ts?: number, nowMs?: number): string {
  return formatRelativeTimeSmart(ts, nowMs);
}

/**
 * Returns the timestamp to show on a conversation row in the Messages list.
 * Conversations/transfer/inbox strictly display real chat message time (`last_message_at_ms`)
 * so background IDE activity heartbeats (`last_activity_ms`) never stamp stale chats as "刚刚".
 * Boards fall back to `last_activity_ms` because board activity represents actual board posts.
 */
export function getConversationListDisplayTimestamp(entity: DirectoryEntity): number | undefined {
  if (typeof entity.last_message_at_ms === "number" && entity.last_message_at_ms > 0) {
    return entity.last_message_at_ms;
  }
  if (entity.kind === "board" && typeof entity.last_activity_ms === "number" && entity.last_activity_ms > 0) {
    return entity.last_activity_ms;
  }
  return undefined;
}

export function compareConversationListByRecency(a: DirectoryEntity, b: DirectoryEntity): number {
  const aMsgTs = getConversationListDisplayTimestamp(a) || 0;
  const bMsgTs = getConversationListDisplayTimestamp(b) || 0;
  const aHasMsg = aMsgTs > 0;
  const bHasMsg = bMsgTs > 0;
  if (aHasMsg !== bHasMsg) return aHasMsg ? -1 : 1;
  if (aMsgTs !== bMsgTs) return bMsgTs - aMsgTs;
  return (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
}

export function getEffectiveNotifyMode(
  entityId: string,
  personalization: Pick<UiPersonalization, "entity_notify_modes">,
  mutedSet: Set<string>
): NotifyMode {
  const explicit = personalization.entity_notify_modes?.[entityId];
  if (explicit) return explicit;
  if (mutedSet.has(entityId)) return "quiet";
  return "notify";
}

export function isEntityInMyContacts(
  entity: DirectoryEntity,
  personalization: Pick<UiPersonalization, "my_contact_ids" | "removed_contact_ids">,
  chattedEntityIds: Set<string>
): boolean {
  if (
    entity.kind === "inbox" ||
    entity.kind === "board" ||
    entity.kind === "transfer" ||
    entity.kind === "friend" ||
    entity.kind === "room" ||
    isSocialEntityId(entity.entity_id)
  ) {
    return false;
  }
  if (entity.entity_id === TRANSFER_ENTITY_ID || entity.entity_id === INBOX_ENTITY_ID) return false;
  if (personalization.removed_contact_ids.includes(entity.entity_id)) return false;
  if (personalization.my_contact_ids.includes(entity.entity_id)) return true;
  if (entity.source_kind === "shared_contact") return true;
  if (chattedEntityIds.has(entity.entity_id) || Boolean(entity.last_preview?.trim())) return true;
  return false;
}

export function shouldShowInMainMessages(
  entity: DirectoryEntity,
  personalization: Pick<
    UiPersonalization,
    "pinned_entities" | "hidden_from_messages" | "entity_notify_modes" | "my_contact_ids"
  >,
  chattedEntityIds: Set<string>,
  mutedSet: Set<string>
): boolean {
  if (entity.kind === "inbox" || entity.kind === "transfer" || entity.entity_id === TRANSFER_ENTITY_ID) {
    return true;
  }
  const mode = getEffectiveNotifyMode(entity.entity_id, personalization, mutedSet);
  if (mode === "assistant") return false;
  if (personalization.hidden_from_messages.includes(entity.entity_id) && (entity.unread_count ?? 0) === 0) {
    return false;
  }
  if (personalization.pinned_entities.includes(entity.entity_id) || entity.pinned) return true;
  if ((entity.unread_count ?? 0) > 0) return true;
  if (entity.kind === "friend" || isFriendEntityId(entity.entity_id)) {
    return !entity.blocked;
  }
  if (entity.kind === "room" || isRoomEntityId(entity.entity_id)) {
    return true;
  }
  if (chattedEntityIds.has(entity.entity_id) || Boolean(entity.last_preview?.trim())) {
    return true;
  }
  if (entity.kind === "board") return true;
  if (personalization.my_contact_ids.includes(entity.entity_id)) return true;
  return false;
}
