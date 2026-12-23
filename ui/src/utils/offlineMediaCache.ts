/**
 * Persistent IndexedDB cache for offline original images and previewable files in CatLink.
 *
 * Keeps owner/bridge original images (`kind: "orig"`) and previewable file blobs
 * (`kind: "file"`) accessible offline while staying strictly bounded in disk footprint
 * (default 160 MiB / 240 entries LRU, 16 MiB max single item).
 *
 * Security & Isolation:
 * - Strictly scoped by stable account/domain namespace (`scope`); missing or invalid
 *   scopes are always rejected so cross-account or unscoped reads/writes can never happen.
 * - Explicitly refuses friend E2EE media (`/api/v1/social/media/*`, `/social-media/*`)
 *   and arbitrary external URLs.
 * - Strips volatile host, random port, query params (`?token=`, `?source_machine=`,
 *   `?variant=`), and `#fragment` so entries survive LAN <-> 5G switches and token refreshes.
 */

const DB_NAME = "catlink_offline_media_cache_v1";
const STORE_NAME = "media";
const DB_VERSION = 1;
const LRU_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export const OFFLINE_MEDIA_CACHE_MAX_BYTES = 160 * 1024 * 1024;
export const OFFLINE_MEDIA_CACHE_MAX_ENTRIES = 240;
export const OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES = 16 * 1024 * 1024;

export type OfflineMediaKind = "orig" | "file";

export interface OfflineMediaCacheEntry {
  key: string;
  kind: OfflineMediaKind;
  blob: Blob;
  bytes: number;
  updatedAtMs: number;
}

export interface OfflineMediaCacheStats {
  count: number;
  approxBytes: number;
  origCount: number;
  fileCount: number;
}

const FILE_ENDPOINT_RE = /^\/api\/v1\/files\/[A-Za-z0-9_.-]{4,128}$/;
const BUNDLE_ENTRY_RE = /^\/api\/v1\/bundles\/[A-Za-z0-9_.-]{4,128}\/entries\/([^/?#]+)$/;
const UNSAFE_SCHEME_RE = /^(?:blob|data|file):/i;

/**
 * Normalizes a tenant/owner/domain scope identifier into a safe namespace prefix.
 * Returns null if no trustworthy scope is available.
 */
export function normalizeOfflineMediaScope(rawScope: string | null | undefined): string | null {
  if (typeof rawScope !== "string") return null;
  const cleaned = rawScope
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]/g, "_")
    .slice(0, 96);
  return cleaned.length >= 2 ? cleaned : null;
}

function hasPathTraversalOrBackslash(segment: string): boolean {
  if (!segment) return false;
  if (segment.includes("..") || segment.includes("\\")) return true;
  if (/%(?:2e|5c)/i.test(segment)) {
    try {
      const decoded = decodeURIComponent(segment);
      if (decoded.includes("..") || decoded.includes("\\")) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function isSocialMediaPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return (
    lower === "/api/v1/social/media" ||
    lower.startsWith("/api/v1/social/media/") ||
    lower === "/social-media" ||
    lower.startsWith("/social-media/") ||
    lower.includes("/social/media/")
  );
}

/**
 * Normalizes a bridge file or bundle-entry URL into a strictly scoped stable cache key:
 * `${safeScope}::${kind}::${pathname}`.
 *
 * Strips scheme, host, port, all query parameters (`?token=`, `?source_machine=`,
 * `?variant=`), and `#fragment`. Explicitly rejects friend E2EE paths, unsafe schemes,
 * traversal segments, unrecognized endpoints, and missing/invalid scopes.
 */
export function normalizeOfflineMediaKey(
  rawUrl: string,
  kind: OfflineMediaKind,
  scope: string | null | undefined
): string | null {
  if (kind !== "orig" && kind !== "file") return null;
  const safeScope = normalizeOfflineMediaScope(scope);
  if (!safeScope) return null;
  if (typeof rawUrl !== "string") return null;

  const trimmed = rawUrl.trim();
  if (!trimmed || UNSAFE_SCHEME_RE.test(trimmed) || /^catlink-social-media:/i.test(trimmed)) return null;

  let rawPathPart = "";
  let pathname = "";

  if (trimmed.startsWith("/")) {
    const hashIdx = trimmed.indexOf("#");
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const qIdx = withoutHash.indexOf("?");
    rawPathPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
    pathname = rawPathPart;
  } else if (/^https?:\/\//i.test(trimmed)) {
    const hashIdx = trimmed.indexOf("#");
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const qIdx = withoutHash.indexOf("?");
    const beforeQuery = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
    const schemeEnd = beforeQuery.indexOf("://");
    const pathStart = beforeQuery.indexOf("/", schemeEnd + 3);
    rawPathPart = pathStart >= 0 ? beforeQuery.slice(pathStart) : "";
    if (hasPathTraversalOrBackslash(rawPathPart)) return null;
    try {
      const parsed = new URL(trimmed);
      pathname = parsed.pathname || "";
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!pathname || hasPathTraversalOrBackslash(rawPathPart) || hasPathTraversalOrBackslash(pathname)) {
    return null;
  }

  // Explicit privacy guard: NEVER persist friend E2EE media into plaintext IndexedDB
  if (isSocialMediaPath(pathname)) {
    return null;
  }

  const isFileEndpoint = FILE_ENDPOINT_RE.test(pathname);
  let isBundleEntry = false;
  if (!isFileEndpoint) {
    const bundleMatch = BUNDLE_ENTRY_RE.exec(pathname);
    if (bundleMatch) {
      const encodedName = bundleMatch[1];
      if (!hasPathTraversalOrBackslash(encodedName)) {
        try {
          const decodedName = decodeURIComponent(encodedName);
          if (
            decodedName.length > 0 &&
            !decodedName.includes("..") &&
            !decodedName.includes("/") &&
            !decodedName.includes("\\")
          ) {
            isBundleEntry = true;
          }
        } catch {
          return null;
        }
      }
    }
  }

  if (!isFileEndpoint && !isBundleEntry) {
    return null;
  }

  return `${safeScope}::${kind}::${pathname}`;
}

/**
 * Pure helper computing which keys to evict under LRU (oldest `updatedAtMs` first)
 * so total entries <= maxEntries and total bytes <= maxBytes.
 */
export function selectOfflineMediaKeysToEvict(
  items: Array<{ key: string; bytes: number; updatedAtMs: number }>,
  maxBytes = OFFLINE_MEDIA_CACHE_MAX_BYTES,
  maxEntries = OFFLINE_MEDIA_CACHE_MAX_ENTRIES,
  protectedKey?: string
): string[] {
  const safeMaxBytes = Math.max(0, Number.isFinite(maxBytes) ? maxBytes : OFFLINE_MEDIA_CACHE_MAX_BYTES);
  const safeMaxEntries = Math.max(0, Number.isFinite(maxEntries) ? maxEntries : OFFLINE_MEDIA_CACHE_MAX_ENTRIES);

  let totalBytes = 0;
  for (const it of items) {
    totalBytes += Math.max(0, Number(it.bytes) || 0);
  }
  if (items.length <= safeMaxEntries && totalBytes <= safeMaxBytes) {
    return [];
  }

  const sorted = [...items].sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  const evict: string[] = [];
  let remainingCount = items.length;
  for (const it of sorted) {
    if (remainingCount <= safeMaxEntries && totalBytes <= safeMaxBytes) break;
    if (protectedKey && it.key === protectedKey) continue;
    evict.push(it.key);
    remainingCount -= 1;
    totalBytes -= Math.max(0, Number(it.bytes) || 0);
  }
  return evict;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let openedIdbRef: IDBFactory | null = null;
let idbDisabledForRef: IDBFactory | null = null;
let offlineMediaCacheGeneration = 0;

/**
 * Monotonic generation counter incremented on every `clearOfflineMediaCache()` call.
 * Callers and in-flight writes use this to prevent stale data resurrection across sign-out/clear.
 */
export function getOfflineMediaCacheGeneration(): number {
  return offlineMediaCacheGeneration;
}

function openOfflineMediaDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined" || !indexedDB) {
    dbPromise = null;
    openedIdbRef = null;
    return Promise.resolve(null);
  }
  const currentIdb = indexedDB;
  if (idbDisabledForRef === currentIdb) {
    return Promise.resolve(null);
  }
  if (dbPromise && openedIdbRef === currentIdb) {
    return dbPromise;
  }

  openedIdbRef = currentIdb;
  const openPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = currentIdb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("updatedAtMs", "updatedAtMs", { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // ignore close error
          }
          if (dbPromise === openPromise) {
            dbPromise = null;
            openedIdbRef = null;
          }
        };
        resolve(db);
      };
      req.onerror = () => {
        const errName = req.error?.name || "";
        if (errName === "SecurityError" || errName === "InvalidStateError") {
          idbDisabledForRef = currentIdb;
        }
        if (dbPromise === openPromise) {
          dbPromise = null;
          openedIdbRef = null;
        }
        resolve(null);
      };
      req.onblocked = () => {
        if (dbPromise === openPromise) {
          dbPromise = null;
          openedIdbRef = null;
        }
        resolve(null);
      };
    } catch {
      idbDisabledForRef = currentIdb;
      if (dbPromise === openPromise) {
        dbPromise = null;
        openedIdbRef = null;
      }
      resolve(null);
    }
  });

  dbPromise = openPromise;
  return openPromise;
}

async function touchOfflineMediaEntry(
  db: IDBDatabase,
  key: string,
  expectedGen: number
): Promise<void> {
  if (expectedGen !== offlineMediaCacheGeneration) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        if (expectedGen !== offlineMediaCacheGeneration) return;
        const fresh = getReq.result as OfflineMediaCacheEntry | undefined;
        if (fresh && fresh.blob instanceof Blob && fresh.blob.size > 0) {
          store.put({ ...fresh, updatedAtMs: Date.now() });
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function readOfflineMediaByKind(
  rawUrl: string,
  kind: OfflineMediaKind,
  scope: string | null | undefined
): Promise<Blob | null> {
  const key = normalizeOfflineMediaKey(rawUrl, kind, scope);
  if (!key) return null;
  const gen = offlineMediaCacheGeneration;
  const db = await openOfflineMediaDb();
  if (!db || gen !== offlineMediaCacheGeneration) return null;

  const entry = await new Promise<OfflineMediaCacheEntry | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as OfflineMediaCacheEntry | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (gen !== offlineMediaCacheGeneration) return null;

  if (entry && entry.blob instanceof Blob && entry.blob.size > 0) {
    if (Date.now() - (entry.updatedAtMs || 0) > LRU_TOUCH_INTERVAL_MS) {
      void touchOfflineMediaEntry(db, key, gen);
    }
    return entry.blob;
  }
  return null;
}

let pruneRunning = false;
let prunePending = false;
let pruneProtectedKey: string | undefined;
let pruneExpectedGen = 0;

/**
 * Single readwrite transaction LRU prune so concurrent writes/touches cannot be
 * deleted based on a stale readonly snapshot.
 */
async function pruneOfflineMediaDiskCacheSingleTx(
  db: IDBDatabase,
  maxBytes: number,
  maxEntries: number,
  protectedKey?: string,
  expectedGen?: number,
  minReclaimFraction?: number
): Promise<void> {
  if (expectedGen !== undefined && expectedGen !== offlineMediaCacheGeneration) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const metaList: Array<{ key: string; bytes: number; updatedAtMs: number }> = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        if (expectedGen !== undefined && expectedGen !== offlineMediaCacheGeneration) {
          try {
            tx.abort();
          } catch {
            // ignore
          }
          return;
        }
        const cursor = req.result;
        if (!cursor) {
          let effectiveMaxBytes = maxBytes;
          let effectiveMaxEntries = maxEntries;
          if (typeof minReclaimFraction === "number" && minReclaimFraction > 0 && minReclaimFraction < 1) {
            let currentBytes = 0;
            for (const it of metaList) {
              currentBytes += Math.max(0, Number(it.bytes) || 0);
            }
            const keepRatio = 1 - minReclaimFraction;
            effectiveMaxBytes = Math.min(effectiveMaxBytes, Math.floor(currentBytes * keepRatio));
            effectiveMaxEntries = Math.min(effectiveMaxEntries, Math.floor(metaList.length * keepRatio));
          }
          const toEvict = selectOfflineMediaKeysToEvict(
            metaList,
            effectiveMaxBytes,
            effectiveMaxEntries,
            protectedKey
          );
          for (const k of toEvict) {
            store.delete(k);
          }
          return;
        }
        const val = cursor.value as Partial<OfflineMediaCacheEntry> | undefined;
        if (val && typeof val.key === "string") {
          metaList.push({
            key: val.key,
            bytes: typeof val.bytes === "number" ? val.bytes : val.blob?.size ?? 0,
            updatedAtMs: typeof val.updatedAtMs === "number" ? val.updatedAtMs : 0,
          });
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function schedulePrune(db: IDBDatabase, protectedKey: string, expectedGen: number): void {
  pruneProtectedKey = protectedKey;
  pruneExpectedGen = expectedGen;
  if (pruneRunning) {
    prunePending = true;
    return;
  }
  pruneRunning = true;
  const run = async () => {
    try {
      do {
        prunePending = false;
        const pKey = pruneProtectedKey;
        const pGen = pruneExpectedGen;
        if (pGen !== offlineMediaCacheGeneration) break;
        await pruneOfflineMediaDiskCacheSingleTx(
          db,
          OFFLINE_MEDIA_CACHE_MAX_BYTES,
          OFFLINE_MEDIA_CACHE_MAX_ENTRIES,
          pKey,
          pGen
        );
      } while (prunePending);
    } finally {
      pruneRunning = false;
    }
  };
  void run();
}

async function putOfflineMediaEntryOnce(
  db: IDBDatabase,
  entry: OfflineMediaCacheEntry
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  return await new Promise<{ ok: boolean; quotaExceeded: boolean }>((resolve) => {
    let quotaExceeded = false;
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const req = tx.objectStore(STORE_NAME).put(entry);
      req.onerror = () => {
        if (req.error?.name === "QuotaExceededError") quotaExceeded = true;
      };
      tx.oncomplete = () => resolve({ ok: true, quotaExceeded: false });
      tx.onerror = () => {
        if (tx.error?.name === "QuotaExceededError") quotaExceeded = true;
        resolve({ ok: false, quotaExceeded });
      };
      tx.onabort = () => {
        if (tx.error?.name === "QuotaExceededError") quotaExceeded = true;
        resolve({ ok: false, quotaExceeded });
      };
    } catch (err) {
      const isQuota = Boolean(
        err && typeof err === "object" && (err as { name?: string }).name === "QuotaExceededError"
      );
      resolve({ ok: false, quotaExceeded: isQuota });
    }
  });
}

async function writeOfflineMediaByKind(
  rawUrl: string,
  kind: OfflineMediaKind,
  blob: Blob,
  scope: string | null | undefined
): Promise<boolean> {
  if (!(blob instanceof Blob) || blob.size <= 0 || blob.size > OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES) {
    return false;
  }
  const key = normalizeOfflineMediaKey(rawUrl, kind, scope);
  if (!key) return false;

  const gen = offlineMediaCacheGeneration;
  const db = await openOfflineMediaDb();
  if (!db || gen !== offlineMediaCacheGeneration) return false;

  const entry: OfflineMediaCacheEntry = {
    key,
    kind,
    blob,
    bytes: blob.size,
    updatedAtMs: Date.now(),
  };

  let res = await putOfflineMediaEntryOnce(db, entry);
  if (!res.ok && res.quotaExceeded && gen === offlineMediaCacheGeneration) {
    // Reclaim 35% of space in a single readwrite transaction and retry once
    await pruneOfflineMediaDiskCacheSingleTx(
      db,
      Math.floor(OFFLINE_MEDIA_CACHE_MAX_BYTES * 0.65),
      Math.floor(OFFLINE_MEDIA_CACHE_MAX_ENTRIES * 0.65),
      key,
      gen,
      0.35
    );
    if (gen !== offlineMediaCacheGeneration) return false;
    res = await putOfflineMediaEntryOnce(db, entry);
  }

  if (res.ok && gen === offlineMediaCacheGeneration) {
    schedulePrune(db, key, gen);
  }
  return res.ok && gen === offlineMediaCacheGeneration;
}

export async function readOfflineOriginalImage(
  rawUrl: string,
  scope: string | null | undefined
): Promise<Blob | null> {
  return await readOfflineMediaByKind(rawUrl, "orig", scope);
}

export async function writeOfflineOriginalImage(
  rawUrl: string,
  blob: Blob,
  scope: string | null | undefined
): Promise<boolean> {
  return await writeOfflineMediaByKind(rawUrl, "orig", blob, scope);
}

export async function readOfflineFileBlob(
  rawUrl: string,
  scope: string | null | undefined
): Promise<Blob | null> {
  return await readOfflineMediaByKind(rawUrl, "file", scope);
}

export async function writeOfflineFileBlob(
  rawUrl: string,
  blob: Blob,
  scope: string | null | undefined
): Promise<boolean> {
  return await writeOfflineMediaByKind(rawUrl, "file", blob, scope);
}

/**
 * Checks whether a non-empty cached entry exists for the given URL, kind, and scope
 * without mutating LRU timestamps.
 */
export async function hasOfflineMediaItem(
  rawUrl: string,
  kind: OfflineMediaKind,
  scope: string | null | undefined
): Promise<boolean> {
  const key = normalizeOfflineMediaKey(rawUrl, kind, scope);
  if (!key) return false;
  const gen = offlineMediaCacheGeneration;
  const db = await openOfflineMediaDb();
  if (!db || gen !== offlineMediaCacheGeneration) return false;

  const exists = await new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => {
        const entry = req.result as OfflineMediaCacheEntry | undefined;
        resolve(Boolean(entry && entry.blob instanceof Blob && entry.blob.size > 0));
      };
      req.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  return gen === offlineMediaCacheGeneration ? exists : false;
}

/**
 * Removes both `orig` and `file` cached variants for a URL or raw file ID within `scope`.
 */
export async function deleteOfflineMediaItem(
  rawUrlOrFileId: string,
  scope: string | null | undefined
): Promise<void> {
  if (typeof rawUrlOrFileId !== "string") return;
  const raw = rawUrlOrFileId.trim();
  if (!raw || UNSAFE_SCHEME_RE.test(raw)) return;
  const asPath =
    raw.startsWith("/") || /^https?:\/\//i.test(raw)
      ? raw
      : `/api/v1/files/${encodeURIComponent(raw)}`;

  const origKey = normalizeOfflineMediaKey(asPath, "orig", scope);
  const fileKey = normalizeOfflineMediaKey(asPath, "file", scope);
  const keys = Array.from(new Set([origKey, fileKey].filter((k): k is string => Boolean(k))));
  if (keys.length === 0) return;

  const db = await openOfflineMediaDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const k of keys) {
        store.delete(k);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Clears all entries from the offline media IndexedDB cache and increments the
 * generation guard so any in-flight writes from prior sessions cannot resurrect stale data.
 */
export async function clearOfflineMediaCache(): Promise<void> {
  offlineMediaCacheGeneration += 1;
  const db = await openOfflineMediaDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function inferKindFromEntry(val: Partial<OfflineMediaCacheEntry> | undefined): OfflineMediaKind | null {
  if (!val) return null;
  if (val.kind === "orig" || val.kind === "file") return val.kind;
  if (typeof val.key === "string") {
    if (val.key.includes("::orig::")) return "orig";
    if (val.key.includes("::file::")) return "file";
  }
  return null;
}

export async function getOfflineMediaCacheStats(): Promise<OfflineMediaCacheStats> {
  const db = await openOfflineMediaDb();
  if (!db) {
    return { count: 0, approxBytes: 0, origCount: 0, fileCount: 0 };
  }
  return await new Promise<OfflineMediaCacheStats>((resolve) => {
    let count = 0;
    let approxBytes = 0;
    let origCount = 0;
    let fileCount = 0;
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve({ count, approxBytes, origCount, fileCount });
          return;
        }
        const val = cursor.value as Partial<OfflineMediaCacheEntry> | undefined;
        count += 1;
        approxBytes += typeof val?.bytes === "number" ? val.bytes : val?.blob?.size ?? 0;
        const kind = inferKindFromEntry(val);
        if (kind === "orig") origCount += 1;
        else if (kind === "file") fileCount += 1;
        cursor.continue();
      };
      req.onerror = () => resolve({ count, approxBytes, origCount, fileCount });
    } catch {
      resolve({ count, approxBytes, origCount, fileCount });
    }
  });
}
