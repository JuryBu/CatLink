import type {
  BoardMemberInfo,
  BoardPostItem,
  CleanMessageView,
  DirectoryEntity,
  UiPersonalization,
} from "../api/types.ts";
import {
  INBOX_ENTITY_ID,
  formatHostName,
  formatMachineName,
  isGenericOrRawTitle,
  parseEntityCoordinates,
} from "./entityHelpers.ts";
import { sanitizeRasterImageDataUrl } from "./storageBudget.ts";

export interface ParsedBoardIdentity {
  machine_id?: string;
  host?: string;
  surface?: string;
  conversation_id?: string;
  entity_id?: string;
  is_owner: boolean;
}

export type RawBoardIdentityObject = {
  machine_id?: string;
  host?: string;
  surface?: string;
  conversation_id?: string;
  entity_id?: string;
};

export type RawBoardIdentityInput = string | RawBoardIdentityObject | null | undefined;

export interface BoardResolveContext {
  entities: DirectoryEntity[];
  personalization: Pick<
    UiPersonalization,
    | "entity_aliases"
    | "resolved_titles"
    | "entity_avatars"
    | "owner_display_name"
    | "owner_avatar_data_url"
  >;
  ownerPeerId?: string;
}

export interface ResolvedBoardActor {
  entityId?: string;
  displayName: string;
  avatarDataUrl: string | null;
  isOwner: boolean;
  machineId?: string;
  host?: string;
  workspace?: string;
  role?: string;
  deliveryMode?: string;
  filterMode?: string;
  subscriptionState?: string;
  joinedAt?: string;
  rawKey?: string;
  member?: BoardMemberInfo;
  canJumpDirect: boolean;
}

export interface ResolvedBoardMentionChip {
  label: string;
  entityId?: string;
  isOwner: boolean;
  isAll: boolean;
  avatarDataUrl: string | null;
  raw: string;
}

export interface BoardFilterModeBadge {
  label: string;
  tone: "active" | "muted" | "selective";
}

export type BoardPostAuthorInput =
  | Partial<
      Pick<
        CleanMessageView,
        "origin_kind" | "from_peer" | "from_machine" | "sender_display" | "meta" | "target_entity"
      >
    >
  | Partial<BoardPostItem>;

const OWNER_CONVERSATION_ID = "owner-catlink";
const CATLINK_OWNER_PLACEHOLDER_RE =
  /^catlink(?:\s*·\s*[^()]+)?\s*(?:会话|对话)?\s*\(\s*owner(?:[-_a-z0-9]*)?\s*\)$/i;
const CATLINK_GENERIC_SYNTHETIC_RE =
  /^catlink(?:\s*·\s*[^()]+)?\s*(?:会话|对话)?\s*\([0-9a-zA-Z_-]{4,24}\)$/i;
const CANONICAL_ENTITY_PREFIX_RE = /^(?:conv|board):[^:\s]+:[^:\s]+(?::.+)?$/i;
const BRIDGE_PEER_RE = /(?:catlink_bridge|^P_[a-zA-Z0-9_-]+$)/;
const UNSUBSCRIBED_STATES = new Set(["unsubscribed", "left", "removed", "inactive", "kicked"]);

function trimNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizeHostCanonical(host?: string): string | undefined {
  const clean = trimNonEmpty(host)?.toLowerCase();
  if (!clean) return undefined;
  if (clean === "ag" || clean === "antigravity") return "antigravity";
  if (clean === "codex") return "codex";
  if (clean === "wsf" || clean === "windsurf" || clean === "devin") return "windsurf";
  if (clean === "cc" || clean === "claude-code" || clean === "claude") return "claude-code";
  if (clean === "dsh" || clean === "deepseek-harness") return "deepseek-harness";
  return clean;
}

function normalizeMachineCanonical(machineId?: string): string | undefined {
  const clean = trimNonEmpty(machineId)?.toLowerCase();
  if (!clean) return undefined;
  return clean;
}

function isOwnerToken(raw: string, ownerPeerId?: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (
    trimmed === "P_owner" ||
    lower === "p_owner" ||
    lower === OWNER_CONVERSATION_ID ||
    lower === INBOX_ENTITY_ID
  ) {
    return true;
  }
  const normalizedOwnerPeer = trimNonEmpty(ownerPeerId);
  if (normalizedOwnerPeer && trimmed === normalizedOwnerPeer) {
    return true;
  }
  if (CATLINK_OWNER_PLACEHOLDER_RE.test(trimmed)) {
    return true;
  }
  return false;
}

function isOwnerFields(fields: {
  host?: string;
  conversation_id?: string;
  entity_id?: string;
}): boolean {
  const hostLower = fields.host?.trim().toLowerCase();
  const convLower = fields.conversation_id?.trim().toLowerCase();
  const eid = fields.entity_id?.trim();
  if (convLower === OWNER_CONVERSATION_ID) return true;
  if (hostLower === "catlink" && convLower === OWNER_CONVERSATION_ID) return true;
  if (eid && isOwnerToken(eid)) return true;
  return false;
}

function buildCanonicalConvEntityId(
  machineId?: string,
  host?: string,
  conversationId?: string
): string | undefined {
  const m = trimNonEmpty(machineId);
  const h = trimNonEmpty(host);
  const c = trimNonEmpty(conversationId);
  if (!m || !h || !c) return undefined;
  return `conv:${m}:${h}:${c}`;
}

function parseBoardIdentityObject(obj: RawBoardIdentityObject): ParsedBoardIdentity | null {
  let machine_id = trimNonEmpty(obj.machine_id);
  let host = trimNonEmpty(obj.host);
  const surface = trimNonEmpty(obj.surface);
  let conversation_id = trimNonEmpty(obj.conversation_id);
  const rawEntityId = trimNonEmpty(obj.entity_id);

  if (rawEntityId) {
    if (isOwnerToken(rawEntityId)) {
      return {
        machine_id,
        host: host || (rawEntityId.toLowerCase() === OWNER_CONVERSATION_ID ? "catlink" : undefined),
        surface,
        conversation_id:
          conversation_id ||
          (rawEntityId.toLowerCase() === OWNER_CONVERSATION_ID ? OWNER_CONVERSATION_ID : undefined),
        entity_id: rawEntityId.toLowerCase() === INBOX_ENTITY_ID ? INBOX_ENTITY_ID : undefined,
        is_owner: true,
      };
    }
    if (rawEntityId.startsWith("conv:")) {
      const coords = parseEntityCoordinates({ entity_id: rawEntityId });
      if (!machine_id && coords.machine_id) machine_id = coords.machine_id;
      if (!host && coords.host) host = coords.host;
      if (!conversation_id && coords.conversation_id) conversation_id = coords.conversation_id;
    }
  }

  if (!machine_id && !host && !surface && !conversation_id && !rawEntityId) {
    return null;
  }

  const is_owner = isOwnerFields({ host, conversation_id, entity_id: rawEntityId });
  const canonicalEntityId = is_owner
    ? undefined
    : rawEntityId && rawEntityId.startsWith("conv:")
      ? rawEntityId
      : buildCanonicalConvEntityId(machine_id, host, conversation_id) ||
        (rawEntityId && !isRawMemberKeyString(rawEntityId) ? rawEntityId : undefined);

  return {
    ...(machine_id ? { machine_id } : {}),
    ...(host ? { host } : {}),
    ...(surface ? { surface } : {}),
    ...(conversation_id ? { conversation_id } : {}),
    ...(canonicalEntityId ? { entity_id: canonicalEntityId } : {}),
    is_owner,
  };
}

/**
 * Parses raw board identity representations:
 * - JSON tuple string: '["development","antigravity","desktop","uuid"]'
 * - Canonical entity string: 'conv:<machine>:<host>:<convId>'
 * - Owner sentinels: 'P_owner', 'owner-catlink', 'owner:inbox', 'catlink 会话 (owner-ca)'
 * - Structured object: { machine_id, host, surface, conversation_id }
 */
export function parseBoardIdentityKey(raw: RawBoardIdentityInput): ParsedBoardIdentity | null {
  if (raw == null) return null;

  if (typeof raw === "object") {
    return parseBoardIdentityObject(raw);
  }

  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (isOwnerToken(trimmed)) {
    const lower = trimmed.toLowerCase();
    if (CATLINK_OWNER_PLACEHOLDER_RE.test(trimmed)) {
      return {
        host: "catlink",
        conversation_id: OWNER_CONVERSATION_ID,
        is_owner: true,
      };
    }
    return {
      ...(lower === OWNER_CONVERSATION_ID ? { conversation_id: OWNER_CONVERSATION_ID } : {}),
      ...(lower === INBOX_ENTITY_ID ? { entity_id: INBOX_ENTITY_ID } : {}),
      is_owner: true,
    };
  }

  if (trimmed.startsWith("conv:")) {
    const parts = trimmed.split(":");
    if (parts.length >= 4) {
      const machine_id = trimNonEmpty(parts[1]);
      const host = trimNonEmpty(parts[2]);
      const conversation_id = trimNonEmpty(parts.slice(3).join(":"));
      if (machine_id || host || conversation_id) {
        const is_owner = isOwnerFields({ host, conversation_id });
        const entity_id = is_owner
          ? undefined
          : buildCanonicalConvEntityId(machine_id, host, conversation_id) || trimmed;
        return {
          ...(machine_id ? { machine_id } : {}),
          ...(host ? { host } : {}),
          ...(conversation_id ? { conversation_id } : {}),
          ...(entity_id ? { entity_id } : {}),
          is_owner,
        };
      }
    }
    return null;
  }

  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length >= 3 && parsed.every((v) => typeof v === "string")) {
        const items = parsed.map((v) => v.trim());
        const machine_id = items[0] || undefined;
        const host = items[1] || undefined;
        const surface = items.length >= 4 ? items[2] || undefined : undefined;
        const conversation_id =
          items.length >= 4 ? items[3] || undefined : items[2] || undefined;
        if (!machine_id && !host && !conversation_id) return null;
        const is_owner = isOwnerFields({ host, conversation_id });
        const entity_id = is_owner
          ? undefined
          : buildCanonicalConvEntityId(machine_id, host, conversation_id);
        return {
          ...(machine_id ? { machine_id } : {}),
          ...(host ? { host } : {}),
          ...(surface ? { surface } : {}),
          ...(conversation_id ? { conversation_id } : {}),
          ...(entity_id ? { entity_id } : {}),
          is_owner,
        };
      }
    } catch {
      // Not valid JSON tuple
    }
    return null;
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) {
        return parseBoardIdentityObject({
          machine_id: trimNonEmpty(parsed.machine_id),
          host: trimNonEmpty(parsed.host),
          surface: trimNonEmpty(parsed.surface),
          conversation_id: trimNonEmpty(parsed.conversation_id),
          entity_id: trimNonEmpty(parsed.entity_id),
        });
      }
    } catch {
      // Not valid JSON object
    }
    return null;
  }

  return null;
}

/**
 * Identifies raw un-translated member keys / tuple strings / synthetic catlink owner placeholders
 * that must never leak verbatim onto UI labels or mention chips.
 */
export function isRawMemberKeyString(raw?: string | null): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  if (CANONICAL_ENTITY_PREFIX_RE.test(trimmed)) return true;
  if (CATLINK_OWNER_PLACEHOLDER_RE.test(trimmed)) return true;
  if (CATLINK_GENERIC_SYNTHETIC_RE.test(trimmed)) return true;
  if (isOwnerToken(trimmed)) return true;

  if (trimmed.startsWith("[")) {
    if (trimmed.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (
          Array.isArray(parsed) &&
          parsed.length >= 3 &&
          parsed.length <= 6 &&
          parsed.every((v) => typeof v === "string")
        ) {
          return true;
        }
      } catch {
        // fall through to truncated tuple check
      }
    }
    // Catch truncated or malformed JSON tuple keys like ["development","antigravity","desktop","trunc...
    if (/^\[\s*"[^"]+"\s*,\s*"[^"]+"\s*,\s*"[^"]+"/.test(trimmed)) {
      return true;
    }
  }

  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        isRecord(parsed) &&
        (typeof parsed.conversation_id === "string" || typeof parsed.machine_id === "string")
      ) {
        return true;
      }
    } catch {
      // ignore
    }
  }

  return false;
}

function isReadableBoardLabel(candidate: string | undefined, convId?: string): candidate is string {
  if (!candidate) return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (isRawMemberKeyString(trimmed)) return false;
  if (isGenericOrRawTitle(trimmed, convId)) return false;
  return true;
}

function buildFriendlyShortActorName(params: {
  machineId?: string;
  host?: string;
  conversationId?: string;
  entityId?: string;
}): string {
  const m = params.machineId ? formatMachineName(params.machineId) : "";
  const h = formatHostName(params.host);
  const rawTail =
    params.conversationId ||
    params.entityId?.replace(/^(?:conv|board):[^:]+:(?:[^:]+:)?/, "") ||
    "";
  const shortId = rawTail.trim().slice(0, 8);
  const prefix = [m, h].filter(Boolean).join(" ").trim();
  if (prefix && shortId) return `${prefix} · ${shortId}`;
  if (prefix) return prefix;
  if (shortId) return `成员 · ${shortId}`;
  return "协作板成员";
}

function mergeIdentityCandidates(
  candidates: Array<ParsedBoardIdentity | null | undefined>
): ParsedBoardIdentity {
  let machine_id: string | undefined;
  let host: string | undefined;
  let surface: string | undefined;
  let conversation_id: string | undefined;
  let entity_id: string | undefined;
  let is_owner = false;

  for (const item of candidates) {
    if (!item) continue;
    if (item.is_owner) is_owner = true;
    if (!machine_id && item.machine_id) machine_id = item.machine_id;
    if (!host && item.host) host = item.host;
    if (!surface && item.surface) surface = item.surface;
    if (!conversation_id && item.conversation_id) conversation_id = item.conversation_id;
    if (
      !entity_id &&
      item.entity_id &&
      (item.entity_id.startsWith("conv:") || !isRawMemberKeyString(item.entity_id))
    ) {
      entity_id = item.entity_id;
    }
  }

  if (!is_owner) {
    is_owner = isOwnerFields({ host, conversation_id, entity_id });
  }
  if (!is_owner && !entity_id) {
    entity_id = buildCanonicalConvEntityId(machine_id, host, conversation_id);
  }
  if (is_owner) {
    entity_id = undefined;
  }

  return {
    ...(machine_id ? { machine_id } : {}),
    ...(host ? { host } : {}),
    ...(surface ? { surface } : {}),
    ...(conversation_id ? { conversation_id } : {}),
    ...(entity_id ? { entity_id } : {}),
    is_owner,
  };
}

function extractMemberIdentity(
  member: Partial<BoardMemberInfo>,
  ownerPeerId?: string
): ParsedBoardIdentity {
  const fromExplicitFields = parseBoardIdentityKey({
    machine_id: member.machine_id,
    host: member.host,
    surface: member.surface,
    conversation_id: member.conversation_id,
    entity_id: member.entity_id,
  });
  const fromEntityId = parseBoardIdentityKey(member.entity_id);
  const fromMemberKey = parseBoardIdentityKey(member.member_key);
  const fromMemberId = parseBoardIdentityKey(member.member_id);
  const fromDisplayName = parseBoardIdentityKey(member.display_name);
  const fromTitle = parseBoardIdentityKey(member.title);
  const fromAlias = parseBoardIdentityKey(member.alias);

  const merged = mergeIdentityCandidates([
    fromExplicitFields,
    fromEntityId,
    fromMemberKey,
    fromMemberId,
    fromDisplayName,
    fromTitle,
    fromAlias,
  ]);

  const ownerByPeer = Boolean(
    (member.member_id && isOwnerToken(member.member_id, ownerPeerId)) ||
      (member.entity_id && isOwnerToken(member.entity_id, ownerPeerId)) ||
      (member.member_key && isOwnerToken(member.member_key, ownerPeerId))
  );

  if (ownerByPeer && !merged.is_owner) {
    return { ...merged, entity_id: undefined, is_owner: true };
  }
  return merged;
}

function findMatchingDirectoryEntity(
  identity: ParsedBoardIdentity,
  entities: DirectoryEntity[]
): DirectoryEntity | undefined {
  if (!Array.isArray(entities) || entities.length === 0) return undefined;

  if (identity.entity_id) {
    const exact = entities.find((e) => e.entity_id === identity.entity_id);
    if (exact) return exact;
  }

  const targetMachine = normalizeMachineCanonical(identity.machine_id);
  const targetHost = normalizeHostCanonical(identity.host);
  const targetConv = trimNonEmpty(identity.conversation_id);

  if (targetConv) {
    // 1. Match by (machine_id + canonical host + conversation_id)
    if (targetMachine && targetHost) {
      const fullCoordMatch = entities.find((e) => {
        const coords = parseEntityCoordinates(e);
        return (
          coords.conversation_id === targetConv &&
          normalizeMachineCanonical(coords.machine_id) === targetMachine &&
          normalizeHostCanonical(coords.host) === targetHost
        );
      });
      if (fullCoordMatch) return fullCoordMatch;
    }

    // 2. Match by conversation_id without contradicting known machine/host
    const convMatches = entities.filter((e) => {
      const coords = parseEntityCoordinates(e);
      if (coords.conversation_id !== targetConv) return false;
      if (
        targetMachine &&
        coords.machine_id &&
        normalizeMachineCanonical(coords.machine_id) !== targetMachine
      ) {
        return false;
      }
      if (targetHost && coords.host && normalizeHostCanonical(coords.host) !== targetHost) {
        return false;
      }
      return true;
    });
    if (convMatches.length === 1) return convMatches[0];
  }

  return undefined;
}

function lookupEntityMapValue(
  map: Record<string, string> | undefined,
  keys: Array<string | undefined>
): string | undefined {
  if (!map) return undefined;
  for (const key of keys) {
    if (!key) continue;
    const val = trimNonEmpty(map[key]);
    if (val) return val;
  }
  return undefined;
}

function getOwnerDisplayName(ctx: BoardResolveContext): string {
  return trimNonEmpty(ctx.personalization.owner_display_name) || "主人";
}

function getOwnerAvatar(ctx: BoardResolveContext): string | null {
  return sanitizeRasterImageDataUrl(ctx.personalization.owner_avatar_data_url);
}

/**
 * Resolves a board member into a clean display name, sanitized avatar, canonical entityId,
 * and direct-jump capability. Never leaks raw JSON tuples or synthetic owner placeholders.
 */
export function resolveBoardMemberDisplay(
  member: BoardMemberInfo,
  ctx: BoardResolveContext
): ResolvedBoardActor {
  const identity = extractMemberIdentity(member, ctx.ownerPeerId);
  const rawKey = trimNonEmpty(member.member_key) || trimNonEmpty(member.entity_id) || trimNonEmpty(member.member_id);

  if (identity.is_owner) {
    return {
      displayName: getOwnerDisplayName(ctx),
      avatarDataUrl: getOwnerAvatar(ctx),
      isOwner: true,
      machineId: identity.machine_id,
      host: identity.host || "catlink",
      workspace: trimNonEmpty(member.workspace),
      role: trimNonEmpty(member.role),
      deliveryMode: trimNonEmpty(member.delivery_mode),
      filterMode: trimNonEmpty(member.filter_mode),
      subscriptionState: trimNonEmpty(member.subscription_state),
      joinedAt: trimNonEmpty(member.joined_at),
      rawKey,
      member,
      canJumpDirect: false,
    };
  }

  const matchedEntity = findMatchingDirectoryEntity(identity, ctx.entities);
  const matchedCoords = matchedEntity ? parseEntityCoordinates(matchedEntity) : undefined;

  const canonicalEntityId =
    matchedEntity?.entity_id ||
    identity.entity_id ||
    buildCanonicalConvEntityId(
      identity.machine_id || matchedCoords?.machine_id,
      identity.host || matchedCoords?.host,
      identity.conversation_id || matchedCoords?.conversation_id
    );

  const machineId = identity.machine_id || matchedCoords?.machine_id;
  const host = identity.host || matchedCoords?.host;
  const conversationId = identity.conversation_id || matchedCoords?.conversation_id;
  const workspace = trimNonEmpty(member.workspace) || trimNonEmpty(matchedEntity?.workspace);

  const lookupKeys = [
    canonicalEntityId,
    identity.entity_id,
    matchedEntity?.entity_id,
    buildCanonicalConvEntityId(machineId, normalizeHostCanonical(host), conversationId),
  ];

  // Priority 1: Owner custom remark alias
  const customAlias = lookupEntityMapValue(ctx.personalization.entity_aliases, lookupKeys);

  // Priority 2: Live directory entity real name (alias > title, filtering raw/placeholder)
  let liveEntityName: string | undefined;
  if (matchedEntity) {
    const entAlias = trimNonEmpty(matchedEntity.alias);
    const entTitle = trimNonEmpty(matchedEntity.title);
    if (isReadableBoardLabel(entAlias, conversationId)) {
      liveEntityName = entAlias;
    } else if (isReadableBoardLabel(entTitle, conversationId)) {
      liveEntityName = entTitle;
    }
  }

  // Priority 3: Board member display_name > alias > title (filtering JSON tuples & generic placeholders)
  let boardMemberName: string | undefined;
  for (const cand of [member.display_name, member.alias, member.title]) {
    const clean = trimNonEmpty(cand);
    if (isReadableBoardLabel(clean, conversationId)) {
      boardMemberName = clean;
      break;
    }
  }

  // Priority 4: Locally cached resolved title
  const cachedTitleRaw = lookupEntityMapValue(ctx.personalization.resolved_titles, lookupKeys);
  const cachedTitle = isReadableBoardLabel(cachedTitleRaw, conversationId)
    ? cachedTitleRaw
    : undefined;

  // Priority 5: Friendly short fallback name
  const displayName =
    customAlias ||
    liveEntityName ||
    boardMemberName ||
    cachedTitle ||
    buildFriendlyShortActorName({
      machineId,
      host,
      conversationId,
      entityId: canonicalEntityId,
    });

  const rawAvatar = lookupEntityMapValue(ctx.personalization.entity_avatars, lookupKeys);
  const avatarDataUrl = sanitizeRasterImageDataUrl(rawAvatar);

  return {
    ...(canonicalEntityId ? { entityId: canonicalEntityId } : {}),
    displayName,
    avatarDataUrl,
    isOwner: false,
    ...(machineId ? { machineId } : {}),
    ...(host ? { host } : {}),
    ...(workspace ? { workspace } : {}),
    ...(trimNonEmpty(member.role) ? { role: trimNonEmpty(member.role) } : {}),
    ...(trimNonEmpty(member.delivery_mode) ? { deliveryMode: trimNonEmpty(member.delivery_mode) } : {}),
    ...(trimNonEmpty(member.filter_mode) ? { filterMode: trimNonEmpty(member.filter_mode) } : {}),
    ...(trimNonEmpty(member.subscription_state)
      ? { subscriptionState: trimNonEmpty(member.subscription_state) }
      : {}),
    ...(trimNonEmpty(member.joined_at) ? { joinedAt: trimNonEmpty(member.joined_at) } : {}),
    ...(rawKey ? { rawKey } : {}),
    member,
    canJumpDirect: Boolean(canonicalEntityId),
  };
}

function findMatchingBoardMember(
  identity: ParsedBoardIdentity,
  boardMembers: BoardMemberInfo[],
  rawKeyHint: string | undefined,
  readableNameHint: string | undefined,
  ownerPeerId?: string
): BoardMemberInfo | undefined {
  if (!Array.isArray(boardMembers) || boardMembers.length === 0) return undefined;

  if (identity.is_owner) {
    return boardMembers.find((m) => extractMemberIdentity(m, ownerPeerId).is_owner);
  }

  const targetMachine = normalizeMachineCanonical(identity.machine_id);
  const targetHost = normalizeHostCanonical(identity.host);
  const targetConv = trimNonEmpty(identity.conversation_id);
  const targetEntityId = trimNonEmpty(identity.entity_id);

  // 1. Canonical entity_id match
  if (targetEntityId) {
    const byEid = boardMembers.find((m) => {
      const mid = extractMemberIdentity(m, ownerPeerId);
      return mid.entity_id === targetEntityId || trimNonEmpty(m.entity_id) === targetEntityId;
    });
    if (byEid) return byEid;
  }

  // 2. Full (machine_id + host + conversation_id) coordinate match
  if (targetConv && targetMachine && targetHost) {
    const byCoords = boardMembers.find((m) => {
      const mid = extractMemberIdentity(m, ownerPeerId);
      return (
        mid.conversation_id === targetConv &&
        normalizeMachineCanonical(mid.machine_id) === targetMachine &&
        normalizeHostCanonical(mid.host) === targetHost
      );
    });
    if (byCoords) return byCoords;
  }

  // 3. Unique conversation_id match without conflicting machine/host
  if (targetConv) {
    const convMatches = boardMembers.filter((m) => {
      const mid = extractMemberIdentity(m, ownerPeerId);
      if (mid.conversation_id !== targetConv) return false;
      if (
        targetMachine &&
        mid.machine_id &&
        normalizeMachineCanonical(mid.machine_id) !== targetMachine
      ) {
        return false;
      }
      if (targetHost && mid.host && normalizeHostCanonical(mid.host) !== targetHost) {
        return false;
      }
      return true;
    });
    if (convMatches.length === 1) return convMatches[0];
  }

  // 4. Raw member_key string match
  if (rawKeyHint) {
    const cleanHint = rawKeyHint.trim();
    const byRawKey = boardMembers.find(
      (m) => trimNonEmpty(m.member_key) === cleanHint || trimNonEmpty(m.member_id) === cleanHint
    );
    if (byRawKey) return byRawKey;
  }

  // 5. Fallback: unique readable name match (when coordinates are absent)
  if (!targetConv && !targetEntityId && readableNameHint) {
    const lowerHint = readableNameHint.trim().toLowerCase();
    const byName = boardMembers.filter((m) => {
      const candidates = [m.display_name, m.alias, m.title]
        .map((v) => trimNonEmpty(v)?.toLowerCase())
        .filter((v): v is string => Boolean(v));
      return candidates.includes(lowerHint);
    });
    if (byName.length === 1) return byName[0];
  }

  return undefined;
}

/**
 * Resolves the author of a board post (supporting both CleanMessageView and BoardPostItem),
 * matching active board members first and gracefully resolving departed authors via directory
 * entities, custom remarks, and custom avatars without ever leaking raw JSON tuples.
 */
export function resolveBoardPostAuthor(
  msgOrPost: BoardPostAuthorInput,
  boardMembers: BoardMemberInfo[],
  ctx: BoardResolveContext
): ResolvedBoardActor {
  const rec = (msgOrPost || {}) as Record<string, unknown>;
  const meta = isRecord(rec.meta) ? rec.meta : undefined;
  const senderDisplay = isRecord(rec.sender_display) ? rec.sender_display : undefined;

  const originKind = trimNonEmpty(rec.origin_kind);
  const fromPeer = trimNonEmpty(rec.from_peer);
  const fromMachine = trimNonEmpty(rec.from_machine);

  const authorEntityId =
    trimNonEmpty(rec.author_entity_id) ||
    trimNonEmpty(meta?.author_entity_id) ||
    trimNonEmpty(meta?.sender_entity_id);

  const rawAuthorKey = rec.author_key ?? meta?.author_key;
  const authorKeyStr = trimNonEmpty(rawAuthorKey);

  const rawAuthorObj = rec.author ?? meta?.author;
  const authorTitle =
    trimNonEmpty(rec.author_title) ||
    trimNonEmpty(meta?.author_title) ||
    trimNonEmpty(senderDisplay?.title);

  const authorHost =
    trimNonEmpty(rec.author_host) ||
    trimNonEmpty(meta?.author_host) ||
    trimNonEmpty(senderDisplay?.host);

  const authorMachine =
    trimNonEmpty(rec.author_machine) ||
    trimNonEmpty(meta?.author_machine) ||
    trimNonEmpty(senderDisplay?.machine_id);

  const authorRole = trimNonEmpty(rec.author_role) || trimNonEmpty(meta?.author_role);

  const ownerByOrigin =
    originKind === "human_owner" ||
    (originKind !== "agent_peer" &&
      originKind !== "external_event" &&
      Boolean(fromPeer && isOwnerToken(fromPeer, ctx.ownerPeerId)));

  const parsedFromEntityId = parseBoardIdentityKey(authorEntityId);
  const parsedFromAuthorKey = parseBoardIdentityKey(rawAuthorKey as RawBoardIdentityInput);
  const parsedFromAuthor = parseBoardIdentityKey(rawAuthorObj as RawBoardIdentityInput);
  const parsedFromTitle = parseBoardIdentityKey(authorTitle);
  const rawParsedFromPeer =
    fromPeer && !fromPeer.includes("catlink_bridge") ? parseBoardIdentityKey(fromPeer) : null;
  const parsedFromPeer =
    rawParsedFromPeer &&
    rawParsedFromPeer.is_owner &&
    (originKind === "agent_peer" || originKind === "external_event")
      ? null
      : rawParsedFromPeer;

  const fallbackCoordMachine = authorMachine || fromMachine;
  const parsedFallbackCoords =
    authorHost || fallbackCoordMachine
      ? parseBoardIdentityKey({
          machine_id: fallbackCoordMachine,
          host: authorHost,
        })
      : null;

  const mergedIdentity = mergeIdentityCandidates([
    parsedFromEntityId,
    parsedFromAuthorKey,
    parsedFromAuthor,
    parsedFromTitle,
    parsedFromPeer,
    parsedFallbackCoords,
  ]);

  const effectiveIdentity: ParsedBoardIdentity = ownerByOrigin
    ? { ...mergedIdentity, entity_id: undefined, is_owner: true }
    : mergedIdentity;

  const readableTitleHint = isReadableBoardLabel(authorTitle, effectiveIdentity.conversation_id)
    ? authorTitle
    : undefined;

  const matchedMember = findMatchingBoardMember(
    effectiveIdentity,
    boardMembers,
    authorKeyStr,
    readableTitleHint,
    ctx.ownerPeerId
  );

  if (matchedMember) {
    const enrichedMember: BoardMemberInfo = {
      ...matchedMember,
      entity_id: matchedMember.entity_id || effectiveIdentity.entity_id,
      member_key: matchedMember.member_key || authorKeyStr,
      machine_id: matchedMember.machine_id || effectiveIdentity.machine_id,
      host: matchedMember.host || effectiveIdentity.host,
      surface: matchedMember.surface || effectiveIdentity.surface,
      conversation_id: matchedMember.conversation_id || effectiveIdentity.conversation_id,
      role: matchedMember.role || authorRole,
    };
    const resolved = resolveBoardMemberDisplay(enrichedMember, ctx);
    return { ...resolved, member: matchedMember };
  }

  // Departed author or unindexed sender: synthesize temporary member and resolve cleanly
  const safeFromPeerName =
    fromPeer && !BRIDGE_PEER_RE.test(fromPeer) && isReadableBoardLabel(fromPeer, effectiveIdentity.conversation_id)
      ? fromPeer
      : undefined;

  const syntheticMember: BoardMemberInfo = {
    entity_id: effectiveIdentity.entity_id,
    member_key:
      authorKeyStr ||
      (typeof rawAuthorObj === "string" ? rawAuthorObj : undefined) ||
      (authorTitle && isRawMemberKeyString(authorTitle) ? authorTitle : undefined),
    machine_id: effectiveIdentity.machine_id,
    host: effectiveIdentity.host,
    surface: effectiveIdentity.surface,
    conversation_id: effectiveIdentity.conversation_id,
    role: authorRole,
    title: readableTitleHint || safeFromPeerName || "",
  };

  if (effectiveIdentity.is_owner) {
    return {
      displayName: getOwnerDisplayName(ctx),
      avatarDataUrl: getOwnerAvatar(ctx),
      isOwner: true,
      machineId: effectiveIdentity.machine_id,
      host: effectiveIdentity.host || "catlink",
      ...(authorRole ? { role: authorRole } : {}),
      ...(syntheticMember.member_key ? { rawKey: syntheticMember.member_key } : {}),
      canJumpDirect: false,
    };
  }

  const resolved = resolveBoardMemberDisplay(syntheticMember, ctx);
  return {
    ...resolved,
    member: undefined,
  };
}

/**
 * Translates a raw mention token ('all', '@all', '所有人', JSON tuple, 'conv:...', or alias)
 * into a human-friendly chip with avatar and optional entityId.
 */
export function resolveBoardMentionChip(
  rawMention: string,
  boardMembers: BoardMemberInfo[],
  ctx: BoardResolveContext
): ResolvedBoardMentionChip {
  const raw = typeof rawMention === "string" ? rawMention : "";
  const clean = raw.trim().replace(/^@+/, "").trim();
  const lower = clean.toLowerCase();

  if (!clean) {
    return {
      label: "成员",
      isOwner: false,
      isAll: false,
      avatarDataUrl: null,
      raw,
    };
  }

  if (lower === "all" || clean === "所有人" || clean === "全体成员") {
    return {
      label: "所有人",
      isOwner: false,
      isAll: true,
      avatarDataUrl: null,
      raw,
    };
  }

  // 1. Structured identity key (JSON tuple, conv:..., owner sentinels)
  const parsed = parseBoardIdentityKey(clean);
  if (parsed) {
    if (parsed.is_owner) {
      return {
        label: getOwnerDisplayName(ctx),
        isOwner: true,
        isAll: false,
        avatarDataUrl: getOwnerAvatar(ctx),
        raw,
      };
    }
    const matchedMember = findMatchingBoardMember(parsed, boardMembers, clean, undefined, ctx.ownerPeerId);
    const actor = matchedMember
      ? resolveBoardMemberDisplay(matchedMember, ctx)
      : resolveBoardMemberDisplay(
          {
            entity_id: parsed.entity_id,
            member_key: clean,
            machine_id: parsed.machine_id,
            host: parsed.host,
            surface: parsed.surface,
            conversation_id: parsed.conversation_id,
            title: "",
          },
          ctx
        );
    return {
      label: actor.displayName,
      ...(actor.entityId ? { entityId: actor.entityId } : {}),
      isOwner: actor.isOwner,
      isAll: false,
      avatarDataUrl: actor.avatarDataUrl,
      raw,
    };
  }

  // 2. Owner name match
  const ownerName = getOwnerDisplayName(ctx);
  if (clean === "主人" || clean.toLowerCase() === ownerName.toLowerCase()) {
    return {
      label: ownerName,
      isOwner: true,
      isAll: false,
      avatarDataUrl: getOwnerAvatar(ctx),
      raw,
    };
  }

  // 3. Match against board members by alias / display_name / title / entity_id / member_key / resolved displayName
  for (const member of boardMembers || []) {
    const actor = resolveBoardMemberDisplay(member, ctx);
    const matchValues = [
      member.alias,
      member.display_name,
      member.title,
      member.entity_id,
      member.member_key,
      member.member_id,
      member.conversation_id,
      actor.entityId,
      actor.displayName,
    ]
      .map((v) => trimNonEmpty(v)?.toLowerCase())
      .filter((v): v is string => Boolean(v));

    if (matchValues.includes(lower)) {
      return {
        label: actor.displayName,
        ...(actor.entityId ? { entityId: actor.entityId } : {}),
        isOwner: actor.isOwner,
        isAll: false,
        avatarDataUrl: actor.avatarDataUrl,
        raw,
      };
    }
  }

  // 4. Match against directory entities or custom aliases
  for (const entity of ctx.entities || []) {
    const customAlias = trimNonEmpty(ctx.personalization.entity_aliases?.[entity.entity_id]);
    const matchValues = [
      customAlias,
      entity.alias,
      entity.title,
      entity.entity_id,
      entity.conversation_id,
    ]
      .map((v) => trimNonEmpty(v)?.toLowerCase())
      .filter((v): v is string => Boolean(v));

    if (matchValues.includes(lower)) {
      const actor = resolveBoardMemberDisplay(
        {
          entity_id: entity.entity_id,
          machine_id: entity.machine_id,
          host: entity.host,
          surface: entity.surface,
          conversation_id: entity.conversation_id,
          workspace: entity.workspace,
          alias: entity.alias,
          title: entity.title,
        },
        ctx
      );
      return {
        label: actor.displayName,
        ...(actor.entityId ? { entityId: actor.entityId } : {}),
        isOwner: false,
        isAll: false,
        avatarDataUrl: actor.avatarDataUrl,
        raw,
      };
    }
  }

  // 5. Guard against leaking malformed/truncated raw keys onto chips
  if (isRawMemberKeyString(clean)) {
    return {
      label: "协作板成员",
      isOwner: false,
      isAll: false,
      avatarDataUrl: null,
      raw,
    };
  }

  return {
    label: clean,
    isOwner: false,
    isAll: false,
    avatarDataUrl: null,
    raw,
  };
}

/**
 * Translates board subscription filter_mode / delivery_mode values into human-readable Chinese badges.
 */
export function formatBoardFilterModeLabel(
  filterMode?: string,
  deliveryMode?: string
): BoardFilterModeBadge {
  const fm = (filterMode || "").trim().toLowerCase();
  if (fm === "mute" || fm === "mentions_only" || fm === "mention_only" || fm === "at_only") {
    return { label: "仅 @ 穿透", tone: "muted" };
  }
  if (fm === "only" || fm === "selective" || fm === "allowlist" || fm === "authors") {
    return { label: "关注特定成员", tone: "selective" };
  }
  if (fm === "all" || fm === "every" || fm === "full") {
    return { label: "全帖提醒", tone: "active" };
  }

  const dm = (deliveryMode || "").trim().toLowerCase();
  if (dm === "mute" || dm === "quiet" || dm === "passive" || dm === "pull") {
    return { label: "仅 @ 穿透", tone: "muted" };
  }
  if (dm === "only" || dm === "selective") {
    return { label: "关注特定成员", tone: "selective" };
  }
  return { label: "全帖提醒", tone: "active" };
}

/**
 * Determines whether the owner is currently subscribed/joined to a board.
 * Respects explicit false flags first, then explicit true flags, then checks member rosters
 * for `owner-catlink`, and defaults to `true` when unknown for legacy gateway compatibility.
 */
export function isOwnerSubscribedToBoard(
  entity: DirectoryEntity,
  boardMembers?: BoardMemberInfo[]
): boolean {
  if (
    entity.is_member === false ||
    entity.owner_subscribed === false ||
    entity.subscribed === false ||
    entity.joined === false
  ) {
    return false;
  }

  // Gateway v1.7.4+ sets subscription_state explicitly to null for spectator (unjoined) boards
  // and "active" for joined boards, while legacy gateways omit subscription_state (undefined).
  if (entity.subscription_state === null) {
    return false;
  }

  const subState = trimNonEmpty(entity.subscription_state)?.toLowerCase();
  if (subState && UNSUBSCRIBED_STATES.has(subState)) {
    return false;
  }

  if (
    entity.is_member === true ||
    entity.owner_subscribed === true ||
    entity.subscribed === true ||
    entity.joined === true ||
    subState === "active"
  ) {
    return true;
  }

  const membersToCheck =
    Array.isArray(boardMembers) && boardMembers.length > 0
      ? boardMembers
      : Array.isArray(entity.members) && entity.members.length > 0
        ? entity.members
        : null;

  if (membersToCheck) {
    const ownerMember = membersToCheck.find((m) => extractMemberIdentity(m).is_owner);
    if (!ownerMember) return false;
    const memberState = trimNonEmpty(ownerMember.subscription_state)?.toLowerCase();
    if (memberState && UNSUBSCRIBED_STATES.has(memberState)) {
      return false;
    }
    return true;
  }

  return true;
}
