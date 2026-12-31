import type { BundleRef, ContextReference } from "../api/types.ts";

export type OutboxAttachmentRole = "attachment" | "voice";
export type OutboxAttachmentStorageKind =
  | "idb_blob"
  | "memory_blob"
  | "android_vault"
  | "remote_uploaded"
  | "remote_forward";

export interface OutboxRemoteForwardSource {
  url: string;
  sourceUrl?: string;
  fileId?: string;
  sourceScope?: "uploads" | "transfer" | "social";
  isImage?: boolean;
}

const SAFE_REMOTE_FORWARD_RELATIVE_PREFIXES = [
  "/api/v1/files/",
  "/api/v1/bundles/",
  "/api/v1/social/media/",
  "/social-media/",
  "/shared-inbox/",
];

const SAFE_REMOTE_FORWARD_ANDROID_APPASSETS_PREFIXES = [
  "https://appassets.androidplatform.net/shared-inbox/",
  "https://appassets.androidplatform.net/social-media/",
  "http://catlink-social-media.localhost/",
];

const SAFE_RASTER_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|webp|gif|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i;

function hasPathTraversalOrBackslash(raw: string): boolean {
  if (!raw) return false;
  if (raw.includes("\\") || raw.includes("..")) return true;
  if (/%(?:2e|2f|5c)/i.test(raw)) return true;
  let current = raw;
  for (let i = 0; i < 3; i += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      if (decoded.includes("\\") || decoded.includes("..") || /%(?:2e|2f|5c)/i.test(decoded)) {
        return true;
      }
      current = decoded;
    } catch {
      // Malformed percent encoding in a path is rejected fail-closed
      return true;
    }
  }
  return false;
}

/**
 * Strict SSRF & path-traversal guard for background remote-forward URLs stored in Outbox or
 * in-memory social queues. Allows only relative CatLink gateway/social paths, Android appassets /
 * local-bridge safe paths, browser-local `blob:`, or safe raster `data:image/*;base64,`.
 * Rejects arbitrary external HTTP(S) hosts, userinfo, backslashes, SVG data URLs, and encoded `..`.
 */
export function isSafeRemoteForwardUrl(rawUrl?: string | null): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  if (/[\r\n\0]/.test(trimmed)) return false;

  if (trimmed.startsWith("data:")) {
    return SAFE_RASTER_DATA_IMAGE_RE.test(trimmed);
  }
  if (trimmed.startsWith("blob:")) {
    if (trimmed.includes("\\") || /\s/.test(trimmed)) return false;
    return trimmed.length > "blob:".length;
  }

  if (trimmed.startsWith("//")) return false;
  const pathOnly = trimmed.split(/[?#]/, 1)[0];
  if (hasPathTraversalOrBackslash(pathOnly)) return false;

  if (SAFE_REMOTE_FORWARD_RELATIVE_PREFIXES.some((prefix) => pathOnly.startsWith(prefix))) {
    return true;
  }
  if (
    SAFE_REMOTE_FORWARD_ANDROID_APPASSETS_PREFIXES.some((prefix) => pathOnly.startsWith(prefix))
  ) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) return false;
      if (hasPathTraversalOrBackslash(parsed.pathname)) return false;
      return true;
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    const isLocalBridgeHost =
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (host === "127.0.0.1" || host === "localhost");
    if (
      isLocalBridgeHost &&
      !hasPathTraversalOrBackslash(parsed.pathname) &&
      SAFE_REMOTE_FORWARD_RELATIVE_PREFIXES.some((prefix) => parsed.pathname.startsWith(prefix))
    ) {
      return true;
    }
  } catch {
    // non-absolute URL already failed prefix whitelist above
  }
  return false;
}

/**
 * Individually sanitizes every URL field of an `OutboxRemoteForwardSource` so an unsafe `sourceUrl`
 * can never piggyback on a valid `url` (or vice versa).
 */
export function sanitizeRemoteForwardSource(
  raw?: OutboxRemoteForwardSource | null
): OutboxRemoteForwardSource | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const cleanUrl = typeof raw.url === "string" && isSafeRemoteForwardUrl(raw.url) ? raw.url.trim() : "";
  const cleanSourceUrl =
    typeof raw.sourceUrl === "string" && isSafeRemoteForwardUrl(raw.sourceUrl)
      ? raw.sourceUrl.trim()
      : "";
  const effectiveUrl = cleanUrl || cleanSourceUrl;
  if (!effectiveUrl) return undefined;
  const cleanFileId =
    typeof raw.fileId === "string" &&
    raw.fileId.trim().length > 0 &&
    !/[\\/\s]|\.\./.test(raw.fileId.trim())
      ? raw.fileId.trim()
      : undefined;
  const sourceScope =
    raw.sourceScope === "uploads" ||
    raw.sourceScope === "transfer" ||
    raw.sourceScope === "social"
      ? raw.sourceScope
      : undefined;
  return {
    url: effectiveUrl,
    ...(cleanSourceUrl ? { sourceUrl: cleanSourceUrl } : {}),
    ...(cleanFileId ? { fileId: cleanFileId } : {}),
    ...(sourceScope ? { sourceScope } : {}),
    ...(raw.isImage ? { isImage: true } : {}),
  };
}

export interface OutboxVoiceMeta {
  duration_ms: number;
  mime_type: string;
  name: string;
}

export interface OutboxUploadedAttachmentMeta {
  name: string;
  mime_type?: string;
  bytes: number;
  preview_url?: string;
  sha256?: string;
}

export interface OutboxAttachmentRef {
  id: string;
  role: OutboxAttachmentRole;
  name: string;
  mimeType: string;
  sizeBytes: number;
  storageKind: OutboxAttachmentStorageKind;
  blobKey?: string;
  vaultId?: string;
  voiceMeta?: OutboxVoiceMeta;
  uploadedFileId?: string;
  uploadedByMachine?: string;
  uploadedMeta?: OutboxUploadedAttachmentMeta;
  remoteSource?: OutboxRemoteForwardSource;
}

export type OutboxTargetKind = "transfer" | "inbox" | "conversation" | "board";
export type OutboxItemStatus = "queued" | "sending" | "uncertain" | "failed";

export interface OutboxItem {
  id: string;
  dedupeKey: string;
  targetEntityId: string;
  targetKind: OutboxTargetKind;
  targetMachineId?: string | null;
  targetTitleSnapshot?: string;
  scope: "uploads" | "transfer";
  body: string;
  recipients?: string[];
  inReplyTo?: string | null;
  mentions?: string[];
  contextRefs?: ContextReference[];
  deliveryMode?: "auto" | "interrupt" | "queue";
  bundleRef?: BundleRef | null;
  meta?: Record<string, unknown>;
  attachments: OutboxAttachmentRef[];
  status: OutboxItemStatus;
  statusReason?: string;
  lastError?: string;
  lastAttemptMachine?: string | null;
  attemptCount: number;
  createdAtMs: number;
  updatedAtMs: number;
  /** Internal flag set when reconcile confirms a terminal delivery failure so manual retry safely rotates dedupeKey. */
  rotateDedupeOnRetry?: boolean;
  /** True while Android's native background upload+send manager owns this item. */
  nativeBackgroundManaged?: boolean;
}

export const OUTBOX_IDB_NAME = "catlink_outbox_v1";
export const OUTBOX_IDB_VERSION = 1;
export const OUTBOX_BLOB_QUOTA_BYTES = 256 * 1024 * 1024;
export const OUTBOX_FALLBACK_STORAGE_KEY = "catlink.outbox.fallback.v1";
export const OUTBOX_FALLBACK_MAX_BYTES = 256 * 1024;

export class OutboxQuotaError extends Error {
  readonly code: string;

  constructor(message: string, code = "OUTBOX_QUOTA_EXCEEDED") {
    super(message);
    this.name = "OutboxQuotaError";
    this.code = code;
  }
}

export interface OutboxStoreBackend {
  readonly kind: "idb" | "localStorage" | "memory" | "custom";
  listItems(): Promise<OutboxItem[]>;
  getItem(id: string): Promise<OutboxItem | null>;
  putItem(item: OutboxItem): Promise<void>;
  deleteItemRecord(id: string): Promise<void>;
  putBlob(blobKey: string, blob: Blob): Promise<void>;
  getBlob(blobKey: string): Promise<Blob | null>;
  deleteBlob(blobKey: string): Promise<void>;
  listBlobRecords(): Promise<Array<{ blobKey: string; sizeBytes: number }>>;
}

export interface OutboxStore {
  listItems(): Promise<OutboxItem[]>;
  getItem(id: string): Promise<OutboxItem | null>;
  putItem(item: OutboxItem): Promise<void>;
  patchItem(
    id: string,
    patch: Partial<OutboxItem> | ((prev: OutboxItem) => OutboxItem)
  ): Promise<OutboxItem | null>;
  deleteItem(id: string): Promise<void>;
  putBlob(blobKey: string, blob: Blob): Promise<void>;
  getBlob(blobKey: string): Promise<Blob | null>;
  deleteBlob(blobKey: string): Promise<void>;
  getTotalBytes(): Promise<number>;
  reconcileOrphanBlobs(): Promise<number>;
  recoverStuckSendingItems(
    nowMs?: number,
    options?: { skipIds?: ReadonlySet<string> }
  ): Promise<OutboxItem[]>;
}

let fallbackNonce = 0;

/**
 * Generates a stable idempotency key (`dedupe_key` / `client_post_id`), preferring `crypto.randomUUID()`.
 */
export function generateOutboxDedupeKey(prefix = "obx"): string {
  const cleanPrefix = prefix.trim().replace(/[^a-zA-Z0-9_-]/g, "") || "obx";
  try {
    if (
      typeof globalThis !== "undefined" &&
      globalThis.crypto &&
      typeof globalThis.crypto.randomUUID === "function"
    ) {
      return `${cleanPrefix}_${globalThis.crypto.randomUUID()}`;
    }
    if (
      typeof globalThis !== "undefined" &&
      globalThis.crypto &&
      typeof globalThis.crypto.getRandomValues === "function"
    ) {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      const hex = Array.from(bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return `${cleanPrefix}_${hex}`;
    }
  } catch {
    // fall through to monotonic fallback
  }
  fallbackNonce = (fallbackNonce + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 10);
  return `${cleanPrefix}_${Date.now().toString(36)}_${fallbackNonce.toString(36)}_${rand}`;
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return unescape(encodeURIComponent(text)).length;
}

function cloneItem(item: OutboxItem): OutboxItem {
  return {
    ...item,
    ...(item.recipients ? { recipients: [...item.recipients] } : {}),
    ...(item.mentions ? { mentions: [...item.mentions] } : {}),
    ...(item.contextRefs ? { contextRefs: item.contextRefs.map((ref) => ({ ...ref })) } : {}),
    ...(item.meta ? { meta: JSON.parse(JSON.stringify(item.meta)) as Record<string, unknown> } : {}),
    attachments: Array.isArray(item.attachments)
      ? item.attachments.map((att) => ({
          ...att,
          ...(att.voiceMeta ? { voiceMeta: { ...att.voiceMeta } } : {}),
          ...(att.uploadedMeta ? { uploadedMeta: { ...att.uploadedMeta } } : {}),
          ...(att.remoteSource ? { remoteSource: { ...att.remoteSource } } : {}),
        }))
      : [],
  };
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown; message?: unknown };
  if (rec.name === "QuotaExceededError" || rec.name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return true;
  }
  if (rec.code === 22 || rec.code === 1014) {
    return true;
  }
  if (typeof rec.message === "string" && /quota/i.test(rec.message)) {
    return true;
  }
  return false;
}

function sortItemsAscending(items: OutboxItem[]): OutboxItem[] {
  return [...items].sort((a, b) => {
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id.localeCompare(b.id);
  });
}

export function createMemoryOutboxBackend(options?: {
  simulateQuotaErrorOnPutBlob?: boolean;
}): OutboxStoreBackend {
  const items = new Map<string, OutboxItem>();
  const blobs = new Map<string, Blob>();

  return {
    kind: "memory",
    async listItems() {
      return sortItemsAscending(Array.from(items.values()).map(cloneItem));
    },
    async getItem(id) {
      const hit = items.get(id);
      return hit ? cloneItem(hit) : null;
    },
    async putItem(item) {
      items.set(item.id, cloneItem(item));
    },
    async deleteItemRecord(id) {
      items.delete(id);
    },
    async putBlob(blobKey, blob) {
      if (options?.simulateQuotaErrorOnPutBlob) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      blobs.set(blobKey, blob);
    },
    async getBlob(blobKey) {
      return blobs.get(blobKey) ?? null;
    },
    async deleteBlob(blobKey) {
      blobs.delete(blobKey);
    },
    async listBlobRecords() {
      return Array.from(blobs.entries()).map(([blobKey, blob]) => ({
        blobKey,
        sizeBytes: blob.size,
      }));
    },
  };
}

export function createLocalStorageOutboxBackend(
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  maxBytes: number = OUTBOX_FALLBACK_MAX_BYTES
): OutboxStoreBackend {
  const readMap = (): Map<string, OutboxItem> => {
    try {
      const raw = storage.getItem(OUTBOX_FALLBACK_STORAGE_KEY);
      if (!raw) return new Map();
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? (parsed as OutboxItem[])
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
          ? ((parsed as { items: OutboxItem[] }).items)
          : [];
      const map = new Map<string, OutboxItem>();
      for (const item of list) {
        if (item && typeof item === "object" && typeof item.id === "string" && item.id) {
          map.set(item.id, cloneItem(item));
        }
      }
      return map;
    } catch {
      return new Map();
    }
  };

  const writeMap = (map: Map<string, OutboxItem>): void => {
    const payload = JSON.stringify({
      version: 1,
      items: sortItemsAscending(Array.from(map.values())),
    });
    if (utf8ByteLength(payload) > maxBytes) {
      throw new OutboxQuotaError(
        "本地纯文本待发队列已达 256 KB 上限，请等待发送完成或取消部分待发消息后再试",
        "OUTBOX_FALLBACK_QUOTA_EXCEEDED"
      );
    }
    try {
      storage.setItem(OUTBOX_FALLBACK_STORAGE_KEY, payload);
    } catch (err) {
      if (isQuotaExceededError(err)) {
        throw new OutboxQuotaError(
          "浏览器本地存储空间不足，无法暂存更多待发消息",
          "OUTBOX_STORAGE_QUOTA_EXCEEDED"
        );
      }
      throw err;
    }
  };

  return {
    kind: "localStorage",
    async listItems() {
      return sortItemsAscending(Array.from(readMap().values()));
    },
    async getItem(id) {
      return readMap().get(id) ?? null;
    },
    async putItem(item) {
      const map = readMap();
      map.set(item.id, cloneItem(item));
      writeMap(map);
    },
    async deleteItemRecord(id) {
      const map = readMap();
      if (!map.delete(id)) return;
      if (map.size === 0) {
        try {
          storage.removeItem(OUTBOX_FALLBACK_STORAGE_KEY);
        } catch {
          // ignore remove errors
        }
        return;
      }
      writeMap(map);
    },
    async putBlob() {
      throw new OutboxQuotaError(
        "当前浏览器环境不支持离线附件缓存，请仅暂存纯文本消息",
        "OUTBOX_IDB_UNAVAILABLE"
      );
    },
    async getBlob() {
      return null;
    },
    async deleteBlob() {
      // no-op in text-only fallback mode
    },
    async listBlobRecords() {
      return [];
    },
  };
}

interface StoredBlobEntry {
  blobKey: string;
  blob: Blob;
  sizeBytes: number;
  createdAtMs: number;
}

function createIndexedDbOutboxBackend(idbFactory: IDBFactory): OutboxStoreBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      try {
        const req = idbFactory.open(OUTBOX_IDB_NAME, OUTBOX_IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains("items")) {
            db.createObjectStore("items", { keyPath: "id" });
          }
          if (!db.objectStoreNames.contains("blobs")) {
            db.createObjectStore("blobs", { keyPath: "blobKey" });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => {
            dbPromise = null;
          };
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error ?? new Error("IndexedDB 打开失败"));
        };
        req.onblocked = () => {
          dbPromise = null;
          reject(new Error("IndexedDB 被其他标签页占用"));
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });
    return dbPromise;
  };

  const runTx = async <T>(
    storeName: "items" | "blobs",
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> => {
    const db = await openDb();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const store = tx.objectStore(storeName);
      const req = work(store);
      let resultValue: T;
      let hasResult = false;
      req.onsuccess = () => {
        resultValue = req.result;
        hasResult = true;
      };
      req.onerror = () => {
        reject(req.error ?? new Error("IndexedDB 请求失败"));
      };
      tx.oncomplete = () => {
        resolve(hasResult ? resultValue : (undefined as T));
      };
      tx.onerror = () => {
        reject(tx.error ?? req.error ?? new Error("IndexedDB 事务失败"));
      };
      tx.onabort = () => {
        reject(tx.error ?? req.error ?? new Error("IndexedDB 事务中止"));
      };
    });
  };

  return {
    kind: "idb",
    async listItems() {
      const all = await runTx<OutboxItem[]>("items", "readonly", (s) => s.getAll());
      return sortItemsAscending(Array.isArray(all) ? all.map(cloneItem) : []);
    },
    async getItem(id) {
      const hit = await runTx<OutboxItem | undefined>("items", "readonly", (s) => s.get(id));
      return hit ? cloneItem(hit) : null;
    },
    async putItem(item) {
      await runTx("items", "readwrite", (s) => s.put(cloneItem(item)));
    },
    async deleteItemRecord(id) {
      await runTx("items", "readwrite", (s) => s.delete(id));
    },
    async putBlob(blobKey, blob) {
      const entry: StoredBlobEntry = {
        blobKey,
        blob,
        sizeBytes: blob.size,
        createdAtMs: Date.now(),
      };
      await runTx("blobs", "readwrite", (s) => s.put(entry));
    },
    async getBlob(blobKey) {
      const hit = await runTx<StoredBlobEntry | undefined>("blobs", "readonly", (s) => s.get(blobKey));
      return hit?.blob ?? null;
    },
    async deleteBlob(blobKey) {
      await runTx("blobs", "readwrite", (s) => s.delete(blobKey));
    },
    async listBlobRecords() {
      const all = await runTx<StoredBlobEntry[]>("blobs", "readonly", (s) => s.getAll());
      if (!Array.isArray(all)) return [];
      return all.map((entry) => ({
        blobKey: entry.blobKey,
        sizeBytes:
          typeof entry.sizeBytes === "number" && Number.isFinite(entry.sizeBytes)
            ? entry.sizeBytes
            : entry.blob?.size ?? 0,
      }));
    },
  };
}

function resolveDefaultBackend(): OutboxStoreBackend {
  try {
    if (typeof globalThis !== "undefined" && "indexedDB" in globalThis && globalThis.indexedDB) {
      return createIndexedDbOutboxBackend(globalThis.indexedDB);
    }
  } catch {
    // fall through to localStorage fallback
  }
  try {
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
      return createLocalStorageOutboxBackend(globalThis.localStorage);
    }
  } catch {
    // fall through to in-memory backend
  }
  return createMemoryOutboxBackend();
}

export function createOutboxStore(
  injectedBackend?: OutboxStoreBackend,
  options?: { maxBlobBytes?: number }
): OutboxStore {
  const maxBlobBytes = options?.maxBlobBytes ?? OUTBOX_BLOB_QUOTA_BYTES;
  let activeBackend: OutboxStoreBackend | null = injectedBackend ?? null;
  let idbFallbackChecked = Boolean(injectedBackend);
  let writeChain: Promise<void> = Promise.resolve();

  const serializeWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writeChain.then(work, work);
    writeChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const getBackend = async (): Promise<OutboxStoreBackend> => {
    if (!activeBackend) {
      activeBackend = resolveDefaultBackend();
    }
    if (!idbFallbackChecked && activeBackend.kind === "idb") {
      idbFallbackChecked = true;
      try {
        await activeBackend.listItems();
      } catch {
        // Seamless fallback when IndexedDB fails at runtime (e.g. private browsing restrictions)
        try {
          if (typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage) {
            activeBackend = createLocalStorageOutboxBackend(globalThis.localStorage);
          } else {
            activeBackend = createMemoryOutboxBackend();
          }
        } catch {
          activeBackend = createMemoryOutboxBackend();
        }
      }
    }
    return activeBackend;
  };

  return {
    async listItems() {
      const backend = await getBackend();
      return backend.listItems();
    },

    async getItem(id) {
      const backend = await getBackend();
      return backend.getItem(id);
    },

    putItem(item) {
      return serializeWrite(async () => {
        const backend = await getBackend();
        try {
          await backend.putItem(cloneItem(item));
        } catch (err) {
          if (err instanceof OutboxQuotaError) throw err;
          if (isQuotaExceededError(err)) {
            throw new OutboxQuotaError(
              "本地存储空间不足，无法保存待发消息，请先清理空间或取消部分待发项"
            );
          }
          throw err;
        }
      });
    },

    patchItem(id, patch) {
      return serializeWrite(async () => {
        const backend = await getBackend();
        const prev = await backend.getItem(id);
        if (!prev) return null;
        const next: OutboxItem =
          typeof patch === "function"
            ? cloneItem(patch(prev))
            : cloneItem({
                ...prev,
                ...patch,
                id: prev.id,
              });
        try {
          await backend.putItem(next);
        } catch (err) {
          if (err instanceof OutboxQuotaError) throw err;
          if (isQuotaExceededError(err)) {
            throw new OutboxQuotaError("本地存储空间不足，无法更新待发消息状态");
          }
          throw err;
        }
        return next;
      });
    },

    deleteItem(id) {
      return serializeWrite(async () => {
        const backend = await getBackend();
        const existing = await backend.getItem(id);
        if (existing) {
          const blobKeys = new Set<string>();
          for (const att of existing.attachments || []) {
            if (att.blobKey) blobKeys.add(att.blobKey);
          }
          for (const key of blobKeys) {
            try {
              await backend.deleteBlob(key);
            } catch {
              // continue removing remaining blobs and item record
            }
          }
        }
        await backend.deleteItemRecord(id);
      });
    },

    putBlob(blobKey, blob) {
      return serializeWrite(async () => {
        const backend = await getBackend();
        const existingRecords = await backend.listBlobRecords();
        let currentBytes = 0;
        for (const rec of existingRecords) {
          if (rec.blobKey === blobKey) continue;
          currentBytes += Math.max(0, rec.sizeBytes);
        }
        if (currentBytes + blob.size > maxBlobBytes) {
          const limitMb = Math.round(maxBlobBytes / (1024 * 1024));
          throw new OutboxQuotaError(
            `本地待发附件总容量已达 ${limitMb} MB 上限，请先取消或等待部分待发消息发送完成后再试`
          );
        }
        try {
          await backend.putBlob(blobKey, blob);
        } catch (err) {
          if (err instanceof OutboxQuotaError) throw err;
          if (isQuotaExceededError(err)) {
            throw new OutboxQuotaError(
              "设备可用存储空间不足，无法离线暂存该附件，请清理空间后重试"
            );
          }
          throw err;
        }
      });
    },

    async getBlob(blobKey) {
      const backend = await getBackend();
      return backend.getBlob(blobKey);
    },

    deleteBlob(blobKey) {
      return serializeWrite(async () => {
        const backend = await getBackend();
        await backend.deleteBlob(blobKey);
      });
    },

    async getTotalBytes() {
      const backend = await getBackend();
      const [items, blobRecords] = await Promise.all([
        backend.listItems(),
        backend.listBlobRecords(),
      ]);
      if (items.length === 0 && blobRecords.length === 0) {
        return 0;
      }
      let total = 0;
      for (const rec of blobRecords) {
        total += Math.max(0, rec.sizeBytes);
      }
      if (items.length > 0) {
        total += utf8ByteLength(JSON.stringify(items));
      }
      return total;
    },

    reconcileOrphanBlobs() {
      return serializeWrite(async () => {
        const backend = await getBackend();
        const [items, blobRecords] = await Promise.all([
          backend.listItems(),
          backend.listBlobRecords(),
        ]);
        const referenced = new Set<string>();
        for (const item of items) {
          for (const att of item.attachments || []) {
            if (att.blobKey) referenced.add(att.blobKey);
          }
        }
        let removed = 0;
        for (const rec of blobRecords) {
          if (!referenced.has(rec.blobKey)) {
            await backend.deleteBlob(rec.blobKey);
            removed += 1;
          }
        }
        return removed;
      });
    },

    recoverStuckSendingItems(nowMs = Date.now(), options?: { skipIds?: ReadonlySet<string> }) {
      return serializeWrite(async () => {
        const backend = await getBackend();
        const items = await backend.listItems();
        const recovered: OutboxItem[] = [];
        const skipIds = options?.skipIds;
        for (const item of items) {
          if (item.status !== "sending") continue;
          if (skipIds && skipIds.has(item.id)) continue;
          // Fail-closed: never assume an interrupted send did not reach the server.
          const updated: OutboxItem = {
            ...item,
            status: "uncertain",
            nativeBackgroundManaged: false,
            statusReason: "上次发送中断，待上线核实投递结果",
            updatedAtMs: nowMs,
          };
          await backend.putItem(updated);
          recovered.push(updated);
        }
        return recovered;
      });
    },
  };
}

export const outboxStore: OutboxStore = createOutboxStore();
