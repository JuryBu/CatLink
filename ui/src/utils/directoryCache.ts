import type { DirectoryEntity, DirectorySourceKind, EntityKind } from "../api/types.ts";
import {
  INBOX_ENTITY_ID,
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  parseEntityCoordinates,
} from "./entityHelpers.ts";

export const DIRECTORY_CACHE_STORAGE_KEY = "catlink.directory_cache.v1";
export const DIRECTORY_CACHE_MAX_BYTES = 256 * 1024;

export interface OutboxEntitySynthesisInput {
  targetEntityId: string;
  targetKind: string;
  targetMachineId?: string | null;
  targetTitleSnapshot?: string;
  createdAtMs: number;
  body?: string;
}

interface CompactDirectoryCacheRecord {
  entity_id: string;
  kind: EntityKind;
  title: string;
  subtitle?: string;
  machine_id?: string;
  host?: string;
  workspace?: string;
  last_preview?: string;
  last_message_at_ms?: number;
  pinned?: boolean;
  muted?: boolean;
  archived?: boolean;
  surface_kind?: string;
}

interface DirectoryCacheEnvelope {
  version: 1;
  saved_at_ms: number;
  entities: CompactDirectoryCacheRecord[];
}

export type MinimalStorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const VALID_ENTITY_KINDS = new Set<EntityKind>([
  "inbox",
  "transfer",
  "board",
  "conversation",
  "peer",
  "event",
  "friend",
  "room",
]);

function getDefaultStorage(): MinimalStorageLike | null {
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // ignore storage access errors in restricted environments
  }
  return null;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return unescape(encodeURIComponent(text)).length;
}

function trimClip(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function normalizeEntityKind(raw: unknown, entityId: string): EntityKind {
  if (typeof raw === "string" && VALID_ENTITY_KINDS.has(raw as EntityKind)) {
    return raw as EntityKind;
  }
  if (entityId === TRANSFER_ENTITY_ID) return "transfer";
  if (entityId === INBOX_ENTITY_ID) return "inbox";
  if (entityId.startsWith("board:")) return "board";
  if (entityId.startsWith("dm:")) return "friend";
  if (entityId.startsWith("room:")) return "room";
  return "conversation";
}

function inferSourceKindForCached(kind: EntityKind): DirectorySourceKind {
  if (kind === "transfer") return "transfer";
  if (kind === "inbox") return "inbox";
  if (kind === "board") return "board";
  if (kind === "friend") return "social_friend";
  if (kind === "room") return "social_room";
  return "recent_live";
}

function toCompactRecord(
  entity: DirectoryEntity & { subtitle?: string; surface_kind?: string }
): CompactDirectoryCacheRecord | null {
  const entityId = trimClip(entity.entity_id, 200);
  if (!entityId) return null;
  const kind = normalizeEntityKind(entity.kind, entityId);
  const title = trimClip(entity.title, 120) || entityId;
  const subtitle = trimClip(entity.subtitle ?? entity.note, 160);
  const machineId = trimClip(entity.machine_id, 80);
  const host = trimClip(entity.host, 48);
  const workspace = trimClip(entity.workspace, 120);
  const lastPreview = trimClip(entity.last_preview, 180);
  const surfaceKind = trimClip(
    entity.surface_kind ?? entity.origin_surface ?? entity.surface ?? entity.session_kind,
    48
  );
  const lastMsgTs =
    typeof entity.last_message_at_ms === "number" &&
    Number.isFinite(entity.last_message_at_ms) &&
    entity.last_message_at_ms > 0
      ? Math.floor(entity.last_message_at_ms)
      : undefined;

  const rec: CompactDirectoryCacheRecord = {
    entity_id: entityId,
    kind,
    title,
  };
  if (subtitle) rec.subtitle = subtitle;
  if (machineId) rec.machine_id = machineId;
  if (host) rec.host = host;
  if (workspace) rec.workspace = workspace;
  if (lastPreview) rec.last_preview = lastPreview;
  if (lastMsgTs !== undefined) rec.last_message_at_ms = lastMsgTs;
  if (entity.pinned === true) rec.pinned = true;
  if (entity.muted === true) rec.muted = true;
  if (entity.archived === true || entity.is_archived === true) rec.archived = true;
  if (surfaceKind) rec.surface_kind = surfaceKind;
  return rec;
}

function fromCompactRecord(raw: unknown): DirectoryEntity | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Partial<CompactDirectoryCacheRecord>;
  const entityId = trimClip(rec.entity_id, 200);
  if (!entityId) return null;
  const kind = normalizeEntityKind(rec.kind, entityId);
  const coords = parseEntityCoordinates({
    entity_id: entityId,
    machine_id: rec.machine_id,
    host: rec.host,
  });
  const entity: DirectoryEntity & { subtitle?: string; surface_kind?: string } = {
    entity_id: entityId,
    kind,
    title: trimClip(rec.title, 120) || entityId,
    source_kind: inferSourceKindForCached(kind),
    unread_count: 0,
  };
  if (coords.machine_id) entity.machine_id = coords.machine_id;
  if (coords.host) entity.host = coords.host;
  if (coords.conversation_id) entity.conversation_id = coords.conversation_id;
  if (coords.board_id) entity.board_id = coords.board_id;
  if (typeof rec.workspace === "string" && rec.workspace.trim()) {
    entity.workspace = rec.workspace.trim();
  }
  if (typeof rec.subtitle === "string" && rec.subtitle.trim()) {
    entity.note = rec.subtitle.trim();
    entity.subtitle = rec.subtitle.trim();
  }
  if (typeof rec.last_preview === "string" && rec.last_preview.trim()) {
    entity.last_preview = rec.last_preview.trim();
  }
  if (
    typeof rec.last_message_at_ms === "number" &&
    Number.isFinite(rec.last_message_at_ms) &&
    rec.last_message_at_ms > 0
  ) {
    entity.last_message_at_ms = Math.floor(rec.last_message_at_ms);
    entity.last_activity_ms = Math.floor(rec.last_message_at_ms);
  }
  if (typeof rec.pinned === "boolean") entity.pinned = rec.pinned;
  if (typeof rec.muted === "boolean") entity.muted = rec.muted;
  if (typeof rec.archived === "boolean") entity.archived = rec.archived;
  if (typeof rec.surface_kind === "string" && rec.surface_kind.trim()) {
    const sk = rec.surface_kind.trim();
    entity.surface = sk;
    entity.origin_surface = sk;
    entity.surface_kind = sk;
  }
  return entity;
}

function priorityScore(rec: CompactDirectoryCacheRecord): number {
  if (rec.entity_id === TRANSFER_ENTITY_ID) return 3;
  if (rec.entity_id === INBOX_ENTITY_ID) return 2;
  if (rec.pinned) return 1;
  return 0;
}

function sortRecordsByRecency(records: CompactDirectoryCacheRecord[]): CompactDirectoryCacheRecord[] {
  return [...records].sort((a, b) => {
    const pa = priorityScore(a);
    const pb = priorityScore(b);
    if (pa !== pb) return pb - pa;
    const ta = a.last_message_at_ms ?? 0;
    const tb = b.last_message_at_ms ?? 0;
    if (ta !== tb) return tb - ta;
    return a.entity_id.localeCompare(b.entity_id);
  });
}

function serializeWithBudget(
  sortedRecords: CompactDirectoryCacheRecord[],
  maxBytes: number
): string {
  const savedAtMs = Date.now();
  const buildJson = (sliceLen: number): string => {
    const envelope: DirectoryCacheEnvelope = {
      version: 1,
      saved_at_ms: savedAtMs,
      entities: sortedRecords.slice(0, sliceLen),
    };
    return JSON.stringify(envelope);
  };

  const fullJson = buildJson(sortedRecords.length);
  if (utf8ByteLength(fullJson) <= maxBytes) {
    return fullJson;
  }

  let lo = 0;
  let hi = sortedRecords.length;
  let bestJson = buildJson(0);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = buildJson(mid);
    if (utf8ByteLength(candidate) <= maxBytes) {
      bestJson = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return bestJson;
}

/**
 * Loads the cached compact directory snapshot from `localStorage`.
 * Returns an empty array if missing, inaccessible, or malformed.
 */
export function loadCachedDirectoryEntities(
  storage: MinimalStorageLike | null = getDefaultStorage()
): DirectoryEntity[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(DIRECTORY_CACHE_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<DirectoryCacheEnvelope> | unknown[];
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray(parsed.entities)
        ? parsed.entities
        : [];
    const seen = new Set<string>();
    const out: DirectoryEntity[] = [];
    for (const item of list) {
      const entity = fromCompactRecord(item);
      if (!entity || seen.has(entity.entity_id)) continue;
      seen.add(entity.entity_id);
      out.push(entity);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Saves a compact directory snapshot to `catlink.directory_cache.v1`,
 * truncating oldest entries to stay strictly within the 256 KB budget.
 */
export function saveCachedDirectoryEntities(
  entities: DirectoryEntity[],
  storage: MinimalStorageLike | null = getDefaultStorage(),
  maxBytes: number = DIRECTORY_CACHE_MAX_BYTES
): void {
  if (!storage || !Array.isArray(entities)) return;
  try {
    const byId = new Map<string, CompactDirectoryCacheRecord>();
    for (const entity of entities) {
      const compact = toCompactRecord(entity);
      if (!compact) continue;
      byId.set(compact.entity_id, compact);
    }
    const sorted = sortRecordsByRecency(Array.from(byId.values()));
    const serialized = serializeWithBudget(sorted, Math.max(256, maxBytes));
    storage.setItem(DIRECTORY_CACHE_STORAGE_KEY, serialized);
  } catch {
    // ignore storage quota/privacy failures
  }
}

function buildSynthesizedTransferEntity(): DirectoryEntity {
  return {
    entity_id: TRANSFER_ENTITY_ID,
    title: "文件传输助手",
    kind: "transfer",
    source_kind: "transfer",
    unread_count: 0,
    note: "手机↔电脑双向极速互传文件、图片与备忘",
  };
}

function buildSynthesizedTitle(
  entityId: string,
  kind: EntityKind,
  titleSnapshot?: string,
  machineId?: string
): string {
  const cleanSnap = typeof titleSnapshot === "string" ? titleSnapshot.trim() : "";
  if (cleanSnap) return cleanSnap;
  if (entityId === TRANSFER_ENTITY_ID || kind === "transfer") return "文件传输助手";
  if (entityId === INBOX_ENTITY_ID || kind === "inbox") return "主人通知收件箱";
  const coords = parseEntityCoordinates({ entity_id: entityId, machine_id: machineId });
  const m = formatMachineName(coords.machine_id);
  const h = formatHostName(coords.host);
  const tail =
    coords.conversation_id ||
    coords.board_id ||
    entityId.replace(/^(?:conv|board):[^:]+:(?:[^:]+:)?/, "") ||
    entityId;
  const shortId = tail.trim().slice(0, 8);
  if (kind === "board") {
    return shortId ? `${m} 交流板 · ${shortId}` : `${m} 交流板`;
  }
  return h ? `${m} ${h} · ${shortId}` : `${m} · ${shortId}`;
}

/**
 * Guarantees essential offline entities are always present in the conversation directory:
 * - Always synthesizes `owner:transfer` when `!pureSocialMode`.
 * - Always synthesizes a clickable placeholder entity for any `outboxItems` target missing from `entities`.
 * Never overwrites existing real entities.
 */
export function synthesizeOfflineRequiredEntities(
  entities: DirectoryEntity[],
  outboxItems: OutboxEntitySynthesisInput[],
  pureSocialMode: boolean
): DirectoryEntity[] {
  const result: DirectoryEntity[] = Array.isArray(entities) ? [...entities] : [];
  const existingIds = new Set<string>(result.map((e) => e.entity_id));

  if (!pureSocialMode && !existingIds.has(TRANSFER_ENTITY_ID)) {
    result.push(buildSynthesizedTransferEntity());
    existingIds.add(TRANSFER_ENTITY_ID);
  }

  if (!Array.isArray(outboxItems) || outboxItems.length === 0) {
    return result;
  }

  const aggregated = new Map<
    string,
    {
      targetEntityId: string;
      targetKind: string;
      targetMachineId?: string;
      targetTitleSnapshot?: string;
      latestCreatedAtMs: number;
      latestBody?: string;
    }
  >();

  for (const item of outboxItems) {
    const eid = typeof item?.targetEntityId === "string" ? item.targetEntityId.trim() : "";
    if (!eid || existingIds.has(eid)) continue;

    const prev = aggregated.get(eid);
    const createdAtMs =
      typeof item.createdAtMs === "number" && Number.isFinite(item.createdAtMs)
        ? item.createdAtMs
        : 0;
    const titleSnap =
      typeof item.targetTitleSnapshot === "string" && item.targetTitleSnapshot.trim()
        ? item.targetTitleSnapshot.trim()
        : undefined;
    const machineId =
      typeof item.targetMachineId === "string" && item.targetMachineId.trim()
        ? item.targetMachineId.trim()
        : undefined;
    const body =
      typeof item.body === "string" && item.body.trim() ? item.body.trim() : undefined;

    if (!prev) {
      aggregated.set(eid, {
        targetEntityId: eid,
        targetKind: item.targetKind,
        targetMachineId: machineId,
        targetTitleSnapshot: titleSnap,
        latestCreatedAtMs: createdAtMs,
        latestBody: body,
      });
    } else {
      const isNewer = createdAtMs >= prev.latestCreatedAtMs;
      aggregated.set(eid, {
        targetEntityId: eid,
        targetKind: prev.targetKind || item.targetKind,
        targetMachineId: prev.targetMachineId || machineId,
        targetTitleSnapshot: isNewer
          ? titleSnap || prev.targetTitleSnapshot
          : prev.targetTitleSnapshot || titleSnap,
        latestCreatedAtMs: Math.max(prev.latestCreatedAtMs, createdAtMs),
        latestBody: isNewer ? body || prev.latestBody : prev.latestBody || body,
      });
    }
  }

  for (const entry of aggregated.values()) {
    const kind = normalizeEntityKind(entry.targetKind, entry.targetEntityId);
    const coords = parseEntityCoordinates({
      entity_id: entry.targetEntityId,
      machine_id: entry.targetMachineId,
    });
    const title = buildSynthesizedTitle(
      entry.targetEntityId,
      kind,
      entry.targetTitleSnapshot,
      coords.machine_id
    );
    const previewBody = entry.latestBody ? entry.latestBody.slice(0, 80) : "";
    const synthesized: DirectoryEntity = {
      entity_id: entry.targetEntityId,
      title,
      kind,
      source_kind: inferSourceKindForCached(kind),
      unread_count: 0,
      last_preview: previewBody ? `[待发] ${previewBody}` : "[待发消息]",
      ...(entry.latestCreatedAtMs > 0
        ? {
            last_message_at_ms: entry.latestCreatedAtMs,
            last_activity_ms: entry.latestCreatedAtMs,
          }
        : {}),
      ...(coords.machine_id ? { machine_id: coords.machine_id } : {}),
      ...(coords.host ? { host: coords.host } : {}),
      ...(coords.conversation_id ? { conversation_id: coords.conversation_id } : {}),
      ...(coords.board_id ? { board_id: coords.board_id } : {}),
    };
    result.push(synthesized);
    existingIds.add(entry.targetEntityId);
  }

  return result;
}
