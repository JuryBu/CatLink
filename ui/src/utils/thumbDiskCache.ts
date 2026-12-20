/**
 * Persistent IndexedDB thumbnail disk cache for CatLink (v0.9.6+).
 *
 * Keeps bridge/transfer image thumbnails readable offline (e.g. when desktop
 * Bridges reboot or go offline after syncing) while staying strictly bounded in
 * disk footprint (default 32 MiB / 600 entries LRU).
 *
 * Security & Isolation:
 * - Strictly scoped by stable account/domain namespace (`scope`) so switching
 *   accounts, tenants, or backend domains can never serve cross-account images.
 * - Explicitly refuses to persist external friend E2EE media (`/api/v1/social/media/*`)
 *   into plaintext shared IndexedDB.
 * - Strips volatile host/port and `?token=` params so entries seamlessly survive
 *   LAN <-> 5G switches, Bearer token refreshes, and failover between owner machines.
 */

const DB_NAME = "catlink_thumb_disk_cache_v2";
const LEGACY_DB_NAME = "catlink_thumb_disk_cache_v1";
const STORE_NAME = "thumbs";
const DB_VERSION = 1;

export const THUMB_DISK_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const THUMB_DISK_CACHE_MAX_ENTRIES = 600;
export const THUMB_DISK_CACHE_MAX_SINGLE_BYTES = 512 * 1024;

export interface ThumbDiskCacheEntry {
  key: string;
  blob: Blob;
  bytes: number;
  updatedAtMs: number;
}

export interface ThumbDiskCacheStats {
  count: number;
  approxBytes: number;
}

/**
 * Normalizes a tenant/owner/domain scope identifier into a safe namespace prefix.
 * Returns null if no trustworthy scope is available (callers must skip persistence).
 */
export function normalizeThumbCacheScope(rawScope: string | null | undefined): string | null {
  if (typeof rawScope !== "string") return null;
  const cleaned = rawScope
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]/g, "_")
    .slice(0, 96);
  return cleaned.length >= 2 ? cleaned : null;
}

/**
 * Strips protocol, host, query tokens (`?token=...`), and `#...` fragments so
 * bridge thumbnails map to one stable cache key across LAN, 5G, and machine failover.
 * Never persists friend E2EE media (`/api/v1/social/media/*`) or arbitrary remote URLs.
 */
export function normalizeThumbCacheKey(
  rawUrl: string,
  scope?: string | null
): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith("blob:") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("file:")
  ) {
    return null;
  }

  let pathname = "";
  let search = "";
  if (trimmed.startsWith("/")) {
    const hashIdx = trimmed.indexOf("#");
    const withoutHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
    const qIdx = withoutHash.indexOf("?");
    pathname = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
    search = qIdx >= 0 ? withoutHash.slice(qIdx) : "";
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      pathname = parsed.pathname || "";
      search = parsed.search || "";
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!pathname || pathname.includes("..") || pathname.includes("\\")) {
    return null;
  }

  // Only persist recognized owner/bridge media endpoints; NEVER persist E2EE friend media in plaintext IDB
  const isFileEndpoint = /^\/api\/v1\/files\/[A-Za-z0-9_.-]{4,128}$/.test(pathname);
  const isBundleEntry = /^\/api\/v1\/bundles\/[A-Za-z0-9_.-]{4,128}\/entries\/[^/?#]+$/.test(pathname);
  if (!isFileEndpoint && !isBundleEntry) {
    return null;
  }

  // Preserve safe variant tag if explicitly requested, strip volatile auth params
  const params = new URLSearchParams(search);
  const variant = (params.get("variant") || "").trim().toLowerCase();
  const relKey = variant === "thumb" ? `${pathname}?variant=thumb` : pathname;

  if (scope !== undefined) {
    const safeScope = normalizeThumbCacheScope(scope);
    if (!safeScope) return null;
    return `${safeScope}::${relKey}`;
  }
  return relKey;
}

/**
 * Pure helper computing which keys to evict under LRU (oldest `updatedAtMs` first)
 * so total entries <= maxEntries and total bytes <= maxBytes.
 */
export function selectThumbKeysToEvict(
  items: Array<{ key: string; bytes: number; updatedAtMs: number }>,
  maxBytes = THUMB_DISK_CACHE_MAX_BYTES,
  maxEntries = THUMB_DISK_CACHE_MAX_ENTRIES,
  protectedKey?: string
): string[] {
  let totalBytes = 0;
  for (const it of items) {
    totalBytes += Math.max(0, Number(it.bytes) || 0);
  }
  if (items.length <= maxEntries && totalBytes <= maxBytes) {
    return [];
  }
  const sorted = [...items].sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  const evict: string[] = [];
  let remainingCount = items.length;
  for (const it of sorted) {
    if (remainingCount <= maxEntries && totalBytes <= maxBytes) break;
    if (protectedKey && it.key === protectedKey) continue;
    evict.push(it.key);
    remainingCount -= 1;
    totalBytes -= Math.max(0, Number(it.bytes) || 0);
  }
  return evict;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;
let legacyCleaned = false;
let diskCacheGeneration = 0;

export function getThumbDiskCacheGeneration(): number {
  return diskCacheGeneration;
}

function cleanupLegacyUnscopedDb(): void {
  if (legacyCleaned) return;
  legacyCleaned = true;
  try {
    if (typeof indexedDB !== "undefined" && indexedDB && typeof indexedDB.deleteDatabase === "function") {
      indexedDB.deleteDatabase(LEGACY_DB_NAME);
    }
  } catch {
    // best-effort cleanup
  }
}

function openThumbDb(): Promise<IDBDatabase | null> {
  if (idbDisabled) return Promise.resolve(null);
  if (typeof indexedDB === "undefined" || !indexedDB) {
    idbDisabled = true;
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  cleanupLegacyUnscopedDb();

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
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
            // ignore
          }
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        const errName = req.error?.name || "";
        if (errName === "SecurityError" || errName === "InvalidStateError") {
          idbDisabled = true;
        }
        dbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        dbPromise = null;
        resolve(null);
      };
    } catch {
      idbDisabled = true;
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

/**
 * Resolves lookup keys in strict variant order:
 * - `?variant=thumb` requests may fall back to the bare file key (e.g. a cached bubble thumb)
 * - Bare (original/full) requests NEVER fall back to `?variant=thumb`, preventing low-res downgrade.
 */
export function resolveThumbLookupKeys(rawUrl: string, scope: string | null | undefined): string[] {
  const exact = normalizeThumbCacheKey(rawUrl, scope);
  if (!exact) return [];
  const keys = [exact];
  if (exact.endsWith("?variant=thumb")) {
    keys.push(exact.slice(0, -"?variant=thumb".length));
  }
  return keys;
}

/**
 * Looks up a cached thumbnail blob from IndexedDB within the given account/domain scope.
 */
export async function readThumbFromDiskCache(
  rawUrl: string,
  scope: string | null | undefined
): Promise<Blob | null> {
  const keys = resolveThumbLookupKeys(rawUrl, scope);
  if (keys.length === 0) return null;
  const gen = diskCacheGeneration;
  const db = await openThumbDb();
  if (!db || gen !== diskCacheGeneration) return null;

  for (const key of keys) {
    const entry = await new Promise<ThumbDiskCacheEntry | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => resolve((req.result as ThumbDiskCacheEntry | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (gen !== diskCacheGeneration) return null;
    if (entry && entry.blob instanceof Blob && entry.blob.size > 0) {
      // Best-effort LRU touch if older than 5 minutes (re-reads inside single rw tx to avoid overwriting fresher blob)
      if (Date.now() - (entry.updatedAtMs || 0) > 5 * 60 * 1000) {
        void touchThumbEntry(db, key, gen);
      }
      return entry.blob;
    }
  }
  return null;
}

async function touchThumbEntry(db: IDBDatabase, key: string, expectedGen: number): Promise<void> {
  if (expectedGen !== diskCacheGeneration) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        if (expectedGen !== diskCacheGeneration) return;
        const fresh = getReq.result as ThumbDiskCacheEntry | undefined;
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

let pruneRunning = false;
let prunePending = false;
let pruneProtectedKey: string | undefined;

/**
 * Single readwrite transaction LRU prune so concurrent writes/touches cannot be
 * erroneously deleted based on a stale readonly snapshot.
 */
async function pruneThumbDiskCacheSingleTx(
  db: IDBDatabase,
  maxBytes: number,
  maxEntries: number,
  protectedKey?: string
): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const metaList: Array<{ key: string; bytes: number; updatedAtMs: number }> = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          const toEvict = selectThumbKeysToEvict(metaList, maxBytes, maxEntries, protectedKey);
          for (const k of toEvict) {
            store.delete(k);
          }
          return;
        }
        const val = cursor.value as Partial<ThumbDiskCacheEntry> | undefined;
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

function schedulePrune(db: IDBDatabase, protectedKey?: string): void {
  pruneProtectedKey = protectedKey;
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
        await pruneThumbDiskCacheSingleTx(
          db,
          THUMB_DISK_CACHE_MAX_BYTES,
          THUMB_DISK_CACHE_MAX_ENTRIES,
          pKey
        );
      } while (prunePending);
    } finally {
      pruneRunning = false;
    }
  };
  void run();
}

async function putEntryOnce(
  db: IDBDatabase,
  entry: ThumbDiskCacheEntry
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
      const isQuota = Boolean(err && typeof err === "object" && (err as { name?: string }).name === "QuotaExceededError");
      resolve({ ok: false, quotaExceeded: isQuota });
    }
  });
}

/**
 * Writes a thumbnail blob into IndexedDB using its scoped normalized stable key,
 * self-recovers once from QuotaExceededError by evicting old entries, and
 * enforces bounded LRU eviction in a single readwrite transaction.
 */
export async function writeThumbToDiskCache(
  rawUrl: string,
  blob: Blob,
  scope: string | null | undefined
): Promise<boolean> {
  if (!(blob instanceof Blob) || blob.size <= 0 || blob.size > THUMB_DISK_CACHE_MAX_SINGLE_BYTES) {
    return false;
  }
  const key = normalizeThumbCacheKey(rawUrl, scope);
  if (!key) return false;
  const gen = diskCacheGeneration;
  const db = await openThumbDb();
  if (!db || gen !== diskCacheGeneration) return false;

  const entry: ThumbDiskCacheEntry = {
    key,
    blob,
    bytes: blob.size,
    updatedAtMs: Date.now(),
  };

  let res = await putEntryOnce(db, entry);
  if (!res.ok && res.quotaExceeded && gen === diskCacheGeneration) {
    // Reclaim 35% of budget and retry once
    await pruneThumbDiskCacheSingleTx(
      db,
      Math.floor(THUMB_DISK_CACHE_MAX_BYTES * 0.65),
      Math.floor(THUMB_DISK_CACHE_MAX_ENTRIES * 0.65),
      key
    );
    if (gen !== diskCacheGeneration) return false;
    res = await putEntryOnce(db, entry);
  }

  if (res.ok && gen === diskCacheGeneration) {
    schedulePrune(db, key);
  }
  return res.ok;
}

/**
 * Removes a single file's cached variants from IndexedDB (e.g. when a transfer item is deleted).
 */
export async function deleteThumbFromDiskCache(
  rawUrlOrFileId: string,
  scope: string | null | undefined
): Promise<void> {
  const raw = rawUrlOrFileId.trim();
  if (!raw) return;
  const asPath = raw.startsWith("/") || /^https?:\/\//i.test(raw)
    ? raw
    : `/api/v1/files/${encodeURIComponent(raw)}`;
  const thumbKey = normalizeThumbCacheKey(`${asPath}${asPath.includes("?") ? "&" : "?"}variant=thumb`, scope);
  const bareKey = normalizeThumbCacheKey(asPath, scope);
  const keys = Array.from(new Set([thumbKey, bareKey].filter((k): k is string => Boolean(k))));
  if (keys.length === 0) return;

  const db = await openThumbDb();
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

export async function clearThumbDiskCache(): Promise<void> {
  diskCacheGeneration += 1;
  cleanupLegacyUnscopedDb();
  const db = await openThumbDb();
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

export async function getThumbDiskCacheStats(): Promise<ThumbDiskCacheStats> {
  const db = await openThumbDb();
  if (!db) return { count: 0, approxBytes: 0 };
  return await new Promise<ThumbDiskCacheStats>((resolve) => {
    let count = 0;
    let approxBytes = 0;
    try {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve({ count, approxBytes });
          return;
        }
        const val = cursor.value as Partial<ThumbDiskCacheEntry> | undefined;
        count += 1;
        approxBytes += typeof val?.bytes === "number" ? val.bytes : val?.blob?.size ?? 0;
        cursor.continue();
      };
      req.onerror = () => resolve({ count, approxBytes });
    } catch {
      resolve({ count, approxBytes });
    }
  });
}
