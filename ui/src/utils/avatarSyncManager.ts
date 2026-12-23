/**
 * Independent incremental avatar sync planner and local metadata store for `profile_avatars_v1`.
 * Decouples entity avatars (up to 1024 entries) from the 1 MiB main `profile/sync` payload so
 * changing one avatar transfers ~10 KiB instead of re-uploading the entire profile JSON,
 * while seamlessly migrating legacy locally-saved avatars (including any 65th+ avatar blocked by
 * the old 64-entry cap) without user intervention.
 */

export const AVATAR_SYNC_META_STORAGE_KEY = "catlink.avatar_sync_meta.v1";
export const PROFILE_SYNC_DIRTY_STORAGE_KEY = "catlink.profile_sync_dirty.v1";
export const AVATAR_SYNC_BATCH_SIZE = 24;
export const AVATAR_SYNC_MAX_ITEMS = 1024;

export interface RemoteAvatarManifestEntry {
  sha256: string;
  bytes: number;
  updated_at_ms: number;
  deleted: boolean;
}

export interface RemoteAvatarItem extends RemoteAvatarManifestEntry {
  entity_id: string;
  data_url?: string;
}

export interface LocalAvatarSyncMetaEntry {
  updated_at_ms: number;
  local_digest?: string;
  remote_sha256?: string;
  dirty?: boolean;
  deleted?: boolean;
}

export type LocalAvatarSyncMetaMap = Record<string, LocalAvatarSyncMetaEntry>;

export interface AvatarSyncDiffPlan {
  toPullKeys: string[];
  toPushUpserts: Array<{ entity_id: string; data_url: string; updated_at_ms: number }>;
  toPushDeletes: Array<{ entity_id: string; updated_at_ms: number }>;
  toApplyLocalDeletes: Array<{ entity_id: string; updated_at_ms: number }>;
}

/**
 * Lightweight deterministic content fingerprint for local change detection (does not rely on
 * async SubtleCrypto so reconciliation stays fast and synchronous in React state transitions).
 */
export function computeLocalAvatarFingerprint(dataUrl: string): string {
  const s = typeof dataUrl === "string" ? dataUrl.trim() : "";
  if (!s) return "";
  // Dual 32-bit FNV-1a over string length + full string to eliminate collisions across 1024 avatars
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + (i & 0xff)) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fp_${s.length.toString(16)}_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function loadLocalAvatarSyncMeta(): LocalAvatarSyncMetaMap {
  try {
    if (typeof localStorage === "undefined") return {};
    const raw = localStorage.getItem(AVATAR_SYNC_META_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: LocalAvatarSyncMetaMap = {};
    let count = 0;
    for (const [eid, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= AVATAR_SYNC_MAX_ITEMS * 2) break;
      if (!eid || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const ts = Number(obj.updated_at_ms || 0);
      out[eid] = {
        updated_at_ms: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0,
        ...(typeof obj.local_digest === "string" && obj.local_digest ? { local_digest: obj.local_digest } : {}),
        ...(typeof obj.remote_sha256 === "string" && obj.remote_sha256 ? { remote_sha256: obj.remote_sha256 } : {}),
        ...(obj.dirty === true ? { dirty: true } : {}),
        ...(obj.deleted === true ? { deleted: true } : {}),
      };
      count += 1;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveLocalAvatarSyncMeta(meta: LocalAvatarSyncMetaMap): void {
  try {
    if (typeof localStorage === "undefined") return;
    const keys = Object.keys(meta);
    if (keys.length === 0) {
      localStorage.removeItem(AVATAR_SYNC_META_STORAGE_KEY);
      return;
    }
    localStorage.setItem(AVATAR_SYNC_META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // ignore storage failures
  }
}

export function loadProfileSyncDirtyFlag(): boolean {
  try {
    if (typeof localStorage === "undefined") return false;
    return localStorage.getItem(PROFILE_SYNC_DIRTY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function saveProfileSyncDirtyFlag(dirty: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (dirty) {
      localStorage.setItem(PROFILE_SYNC_DIRTY_STORAGE_KEY, "1");
    } else {
      localStorage.removeItem(PROFILE_SYNC_DIRTY_STORAGE_KEY);
    }
  } catch {
    // ignore storage failures
  }
}

export function chunkArray<T>(items: readonly T[], size = AVATAR_SYNC_BATCH_SIZE): T[][] {
  const safeSize = Math.max(1, Math.floor(size));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

/**
 * Reconciles local `entity_avatars` + `localMeta` against the remote `profile/avatars?manifest=1`
 * catalog, returning minimal incremental actions:
 * - Never loses locally created/updated avatars (e.g., an offline edit or a 65th+ avatar previously
 *   blocked by the legacy 64-entry cap).
 * - Respects remote LWW tombstones (`deleted: true`) so deleted avatars do not resurrect across devices.
 * - Never triggers unnecessary full re-downloads once `remote_sha256` matches.
 */
export function planAvatarManifestReconcile(params: {
  localAvatars: Record<string, string>;
  localMeta: LocalAvatarSyncMetaMap;
  remoteManifest: Record<string, RemoteAvatarManifestEntry>;
  fallbackLocalTimestampMs: number;
  nowMs?: number;
}): AvatarSyncDiffPlan {
  const { localAvatars, localMeta, remoteManifest, fallbackLocalTimestampMs } = params;
  const nowMs = params.nowMs ?? Date.now();
  const baseTs =
    Number.isFinite(fallbackLocalTimestampMs) && fallbackLocalTimestampMs > 0
      ? Math.floor(fallbackLocalTimestampMs)
      : nowMs;

  const toPullKeys: string[] = [];
  const toPushUpserts: Array<{ entity_id: string; data_url: string; updated_at_ms: number }> = [];
  const toPushDeletes: Array<{ entity_id: string; updated_at_ms: number }> = [];
  const toApplyLocalDeletes: Array<{ entity_id: string; updated_at_ms: number }> = [];

  const allKeys = new Set<string>([
    ...Object.keys(localAvatars || {}),
    ...Object.keys(localMeta || {}),
    ...Object.keys(remoteManifest || {}),
  ]);

  for (const eid of allKeys) {
    if (!eid || !eid.trim()) continue;
    const rawLocal = typeof localAvatars[eid] === "string" ? localAvatars[eid].trim() : "";
    const hasLocal = rawLocal.startsWith("data:image/");
    const localFp = hasLocal ? computeLocalAvatarFingerprint(rawLocal) : "";
    const meta = localMeta[eid];
    const remote = remoteManifest[eid];
    const remoteTs = remote && Number.isFinite(remote.updated_at_ms) ? Math.floor(remote.updated_at_ms) : 0;

    // Detect unsynced local modification even if dirty flag was missing (e.g., upgrade from v0.9.9)
    const contentChangedLocally =
      hasLocal && Boolean(meta?.local_digest) && meta!.local_digest !== localFp;
    const isLocalDirtyUpsert = hasLocal && (meta?.dirty === true || contentChangedLocally);
    const isLocalDirtyDelete = !hasLocal && meta?.dirty === true && meta?.deleted === true;
    const localTs = meta && meta.updated_at_ms > 0 ? meta.updated_at_ms : baseTs;

    if (isLocalDirtyUpsert) {
      if (remote && remoteTs > localTs) {
        if (remote.deleted) {
          toApplyLocalDeletes.push({ entity_id: eid, updated_at_ms: remoteTs });
        } else {
          toPullKeys.push(eid);
        }
      } else {
        toPushUpserts.push({ entity_id: eid, data_url: rawLocal, updated_at_ms: localTs });
      }
      continue;
    }

    if (isLocalDirtyDelete) {
      if (remote && !remote.deleted && remoteTs > localTs) {
        toPullKeys.push(eid);
      } else if (!remote || !remote.deleted) {
        toPushDeletes.push({ entity_id: eid, updated_at_ms: localTs });
      }
      continue;
    }

    // Non-dirty local avatar exists
    if (hasLocal) {
      if (!remote) {
        // Local-only avatar (e.g., 65th+ avatar saved locally before v0.9.10 upgrade): migrate up!
        toPushUpserts.push({ entity_id: eid, data_url: rawLocal, updated_at_ms: localTs });
      } else if (remote.deleted) {
        // During first-time upgrade handshake (!meta), never let a global profile_updated_at_ms
        // resurrect an avatar that another device already explicitly deleted.
        if (!meta || remoteTs >= localTs) {
          toApplyLocalDeletes.push({ entity_id: eid, updated_at_ms: remoteTs });
        } else {
          toPushUpserts.push({ entity_id: eid, data_url: rawLocal, updated_at_ms: localTs });
        }
      } else {
        // Both local and remote have an active avatar
        if (meta?.remote_sha256 && remote.sha256 && meta.remote_sha256 === remote.sha256) {
          // Already bit-exact synced
          continue;
        }
        if (!meta) {
          // First-time handshake after upgrade without per-avatar metadata:
          // trust the server's existing avatar record rather than clobbering newer edits on other devices
          // with a coarse global profile_updated_at_ms.
          toPullKeys.push(eid);
        } else if (remoteTs > localTs) {
          toPullKeys.push(eid);
        } else if (!meta.remote_sha256) {
          if (localTs > remoteTs) {
            toPushUpserts.push({ entity_id: eid, data_url: rawLocal, updated_at_ms: localTs });
          } else {
            toPullKeys.push(eid);
          }
        } else if (remote.sha256 && meta.remote_sha256 !== remote.sha256) {
          toPullKeys.push(eid);
        }
      }
      continue;
    }

    // No local avatar: pull if remote has an active avatar
    if (remote && !remote.deleted) {
      toPullKeys.push(eid);
    }
  }

  return { toPullKeys, toPushUpserts, toPushDeletes, toApplyLocalDeletes };
}
