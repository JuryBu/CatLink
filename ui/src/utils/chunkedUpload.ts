import type {
  ChunkedTransferSummary,
  UploadProgressPhase,
  UploadProgressSnapshot,
} from "../api/types.ts";

export type { UploadProgressPhase, UploadProgressSnapshot };

export const CHUNKED_UPLOAD_THRESHOLD_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CHUNK_PART_BYTES = 8 * 1024 * 1024;
export const MIN_CHUNK_PART_BYTES = 1 * 1024 * 1024;
export const MAX_CHUNK_PART_BYTES = 16 * 1024 * 1024;
export const MAX_CHUNK_TOTAL_BYTES = 4 * 1024 * 1024 * 1024;
export const LEGACY_SINGLE_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
export const FRIEND_MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
export const CHUNK_UPLOAD_CONCURRENCY = 3;
export const CHUNK_PART_TIMEOUT_MS = 90_000;
export const CHUNK_INIT_TIMEOUT_MS = 30_000;
export const CHUNK_COMPLETE_TIMEOUT_MS = 120_000;
export const CHUNK_PART_MAX_RETRIES = 3;
export const CHUNK_RETRY_BASE_DELAY_MS = 500;

const SAFE_MACHINE_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const SAFE_UPLOAD_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const SAFE_SHARED_INBOX_SEGMENT_RE = /^[A-Za-z0-9_-]{1,96}$/;
const SAFE_SHARED_INBOX_EXT_RE = /^([A-Za-z0-9_-]{1,96})(?:\.[A-Za-z0-9]{1,16})?$/;

const FAIL_FAST_STATUSES = new Set([400, 401, 403, 404, 405, 409, 413, 422, 501, 507]);
const RETRYABLE_CONFLICT_CODES = new Set(["PART_IN_PROGRESS", "UPLOAD_COMPLETING"]);

export type ChunkedUploadStage = "init" | "part" | "complete";

export interface ChunkedTransferConfig {
  enabled: boolean;
  probed: boolean;
  maxTotalBytes: number;
  defaultPartBytes: number;
  minPartBytes: number;
  maxPartBytes: number;
  concurrency: number;
}

export const DEFAULT_CHUNKED_TRANSFER_CONFIG: ChunkedTransferConfig = {
  enabled: false,
  probed: false,
  maxTotalBytes: MAX_CHUNK_TOTAL_BYTES,
  defaultPartBytes: DEFAULT_CHUNK_PART_BYTES,
  minPartBytes: MIN_CHUNK_PART_BYTES,
  maxPartBytes: MAX_CHUNK_PART_BYTES,
  concurrency: CHUNK_UPLOAD_CONCURRENCY,
};

export class ChunkedUploadHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly data?: Record<string, unknown>;
  readonly stage?: ChunkedUploadStage;

  constructor(
    message: string,
    status: number,
    code?: string,
    data?: Record<string, unknown>,
    stage?: ChunkedUploadStage
  ) {
    super(message);
    this.name = "ChunkedUploadHttpError";
    this.status = status;
    this.code = code;
    this.data = data;
    this.stage = stage;
  }
}

export interface ChunkedUploadParams {
  baseUrl: string;
  authToken: string;
  file: File | Blob;
  fileName?: string;
  mimeType?: string;
  scope?: "upload" | "uploads" | "transfer";
  targetMachine?: string;
  clientUploadId?: string;
  partBytes?: number;
  minPartBytes?: number;
  maxPartBytes?: number;
  maxTotalBytes?: number;
  concurrency?: number;
  partTimeoutMs?: number;
  initTimeoutMs?: number;
  completeTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  transport?: UploadProgressSnapshot["transport"];
  signal?: AbortSignal;
  onProgress?: (info: UploadProgressSnapshot) => void;
  fetchImpl?: typeof fetch;
}

export interface ChunkedUploadResult {
  file_id: string;
  name: string;
  bytes: number;
  mime_type?: string;
  sha256?: string;
  scope?: string;
  preview_url?: string;
  handled_machine?: string;
  handled_by_machine?: string;
  upload_id: string;
  client_upload_id: string;
}

function createAbortError(message = "操作已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isAbortErrorLike(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

function sanitizeMachine(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return SAFE_MACHINE_RE.test(trimmed) ? trimmed : undefined;
}

function positiveFiniteInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return Math.floor(raw);
}

export function resolveChunkedTransferConfig(input?: {
  enabled?: boolean;
  probed?: boolean;
  chunked_max_total_bytes?: number;
  chunked_default_part_bytes?: number;
  chunked_min_part_bytes?: number;
  chunked_max_part_bytes?: number;
  chunked_transfer?: ChunkedTransferSummary | null;
}): ChunkedTransferConfig {
  const summary = input?.chunked_transfer ?? undefined;
  const minPartBytes = Math.max(
    MIN_CHUNK_PART_BYTES,
    positiveFiniteInt(input?.chunked_min_part_bytes) ??
      positiveFiniteInt(summary?.min_part_bytes) ??
      MIN_CHUNK_PART_BYTES
  );
  const maxPartBytes = Math.max(
    minPartBytes,
    positiveFiniteInt(input?.chunked_max_part_bytes) ??
      positiveFiniteInt(summary?.max_part_bytes) ??
      MAX_CHUNK_PART_BYTES
  );
  const rawDefaultPart =
    positiveFiniteInt(input?.chunked_default_part_bytes) ??
    positiveFiniteInt(summary?.default_part_bytes) ??
    DEFAULT_CHUNK_PART_BYTES;
  const defaultPartBytes = Math.max(minPartBytes, Math.min(maxPartBytes, rawDefaultPart));
  const maxTotalBytes = Math.max(
    LEGACY_SINGLE_UPLOAD_MAX_BYTES,
    positiveFiniteInt(input?.chunked_max_total_bytes) ??
      positiveFiniteInt(summary?.max_total_bytes) ??
      MAX_CHUNK_TOTAL_BYTES
  );
  const rawConcurrency =
    positiveFiniteInt(summary?.max_concurrent_parts) ??
    positiveFiniteInt(summary?.concurrency) ??
    CHUNK_UPLOAD_CONCURRENCY;
  const concurrency = Math.max(1, Math.min(6, rawConcurrency));
  const enabled = Boolean(input?.enabled || summary?.enabled === true);
  return {
    enabled,
    probed: input?.probed !== undefined ? Boolean(input.probed) : true,
    maxTotalBytes,
    defaultPartBytes,
    minPartBytes,
    maxPartBytes,
    concurrency,
  };
}

export function generateClientUploadId(prefix = "cu"): string {
  const cleanPrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 12) || "cu";
  const ts = Date.now().toString(36);
  let rand = "";
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(6);
    globalThis.crypto.getRandomValues(bytes);
    rand = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    rand = Math.random().toString(36).slice(2, 12);
  }
  return `${cleanPrefix}_${ts}_${rand}`;
}

export function buildDeterministicOutboxClientUploadId(blobKey: string): string {
  const cleanKey = blobKey.trim().replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 118);
  return `outbox_${cleanKey || "blob"}`;
}

export function computeChunkPlan(
  totalBytes: number,
  requestedPartBytes = DEFAULT_CHUNK_PART_BYTES,
  maxPartBytes = MAX_CHUNK_PART_BYTES,
  minPartBytes?: number
): { partSize: number; totalParts: number } {
  const safeTotal = Math.max(0, Math.floor(Number.isFinite(totalBytes) ? totalBytes : 0));
  const hasExplicitMin =
    typeof minPartBytes === "number" && Number.isFinite(minPartBytes) && minPartBytes > 0;
  const effectiveMin = hasExplicitMin
    ? Math.max(MIN_CHUNK_PART_BYTES, Math.floor(minPartBytes))
    : safeTotal > MIN_CHUNK_PART_BYTES
      ? MIN_CHUNK_PART_BYTES
      : 1;
  const effectiveMax = Math.max(
    effectiveMin,
    Math.floor(Number.isFinite(maxPartBytes) && maxPartBytes > 0 ? maxPartBytes : MAX_CHUNK_PART_BYTES)
  );
  const effectiveReq = Math.floor(
    Number.isFinite(requestedPartBytes) && requestedPartBytes > 0
      ? requestedPartBytes
      : DEFAULT_CHUNK_PART_BYTES
  );
  const partSize = Math.max(effectiveMin, Math.min(effectiveMax, effectiveReq));
  const totalParts = safeTotal === 0 ? 1 : Math.ceil(safeTotal / partSize);
  return { partSize, totalParts };
}

export function getChunkPartByteRange(
  totalBytes: number,
  partSize: number,
  partIndex: number
): { start: number; end: number; length: number } {
  const start = Math.min(totalBytes, Math.max(0, partIndex * partSize));
  const end = Math.min(totalBytes, start + partSize);
  return { start, end, length: Math.max(0, end - start) };
}

export function isFailFastChunkStatus(status: number): boolean {
  return FAIL_FAST_STATUSES.has(status);
}

export function isRetryableConflictCode(code?: string | null): boolean {
  if (typeof code !== "string") return false;
  return RETRYABLE_CONFLICT_CODES.has(code.trim().toUpperCase());
}

export function isRetryableChunkError(err: unknown): boolean {
  if (isAbortErrorLike(err)) return false;
  if (err instanceof ChunkedUploadHttpError) {
    if (err.status === 409 && isRetryableConflictCode(err.code)) {
      return true;
    }
    if (isFailFastChunkStatus(err.status)) return false;
    return err.status === 408 || err.status === 429 || (err.status >= 500 && err.status < 600);
  }
  const status =
    err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
      ? ((err as { status: number }).status)
      : undefined;
  const rawCode =
    err && typeof err === "object"
      ? typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : typeof (err as { error_code?: unknown }).error_code === "string"
          ? (err as { error_code: string }).error_code
          : undefined
      : undefined;
  if (status !== undefined) {
    if (status === 409 && isRetryableConflictCode(rawCode)) {
      return true;
    }
    if (isFailFastChunkStatus(status)) return false;
    return status === 408 || status === 429 || (status >= 500 && status < 600);
  }
  return true;
}

/**
 * Only classifies a chunked upload error as "legacy gateway without chunked transfer API" when it
 * happens during the `init` handshake with 404/405/501 and is NOT an `UPLOAD_NOT_FOUND` session error.
 */
export function isLegacyUnsupportedChunkedError(err: unknown): boolean {
  if (!(err instanceof ChunkedUploadHttpError)) return false;
  if (err.stage !== "init") return false;
  if (err.status !== 404 && err.status !== 405 && err.status !== 501) return false;
  const normalizedCode = typeof err.code === "string" ? err.code.trim().toUpperCase() : "";
  return normalizedCode !== "UPLOAD_NOT_FOUND";
}

/**
 * Prevents Android native vault staging failures for large files (>16 MiB) or quota/storage errors
 * from silently degrading into WebView IndexedDB (which would misreport a 256 MB cap or OOM).
 */
export function shouldRejectAndroidVaultIdbFallback(
  fileSizeBytes: number,
  err: unknown
): boolean {
  if (Number.isFinite(fileSizeBytes) && fileSizeBytes > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
    return true;
  }
  const status =
    err && typeof err === "object" && typeof (err as { status?: unknown }).status === "number"
      ? (err as { status: number }).status
      : undefined;
  if (status === 413 || status === 507) {
    return true;
  }
  const rawCode =
    err && typeof err === "object"
      ? typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : typeof (err as { error_code?: unknown }).error_code === "string"
          ? (err as { error_code: string }).error_code
          : ""
      : "";
  const code = rawCode.trim().toUpperCase();
  if (
    code === "INSUFFICIENT_STORAGE" ||
    code === "VAULT_QUOTA_EXCEEDED" ||
    code === "QUOTA_EXCEEDED" ||
    code === "OUTBOX_QUOTA_EXCEEDED" ||
    code === "FILE_TOO_LARGE" ||
    code === "PAYLOAD_TOO_LARGE"
  ) {
    return true;
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (
    /(?:空间不足|配额|超出.*上限|超过.*上限|体积过大|过大|quota|storage|disk\s*full|no\s*space|enospc|too\s*large|\b507\b|\b413\b)/i.test(
      msg
    )
  ) {
    return true;
  }
  return false;
}

export interface AdoptedVaultFileRecord {
  source_file_id?: string;
  vault_id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
}

/**
 * Batch-adopts all Android `/shared-inbox/` items grouped by `batchId` in one native call per batch
 * so adopting item #1 never destroys `shared_inbox/<batchId>` before items #2..N are read.
 * Maps adopted records back by `source_file_id` (falling back to positional index for older bridges)
 * and rolls back all adopted vault files if any batch fails (never silently falling back on real errors).
 */
export function batchAdoptAndroidSharedInboxItems<T extends { id: string; url: string; name: string }>(
  items: T[],
  deps: {
    adoptBatch: (
      batchId: string,
      keptFileIds: string[]
    ) => { ok: boolean; files: AdoptedVaultFileRecord[]; error?: string };
    deleteVaultFile: (vaultId: string) => void;
  }
): {
  adoptedBySharedKey: Map<string, AdoptedVaultFileRecord>;
  adoptedVaultIds: string[];
} {
  const grouped = new Map<string, string[]>();
  for (const item of items) {
    const parsed = parseAndroidSharedInboxIds(item.url);
    if (!parsed) continue;
    let list = grouped.get(parsed.batchId);
    if (!list) {
      list = [];
      grouped.set(parsed.batchId, list);
    }
    if (!list.includes(parsed.fileId)) {
      list.push(parsed.fileId);
    }
  }

  const adoptedBySharedKey = new Map<string, AdoptedVaultFileRecord>();
  const adoptedVaultIds: string[] = [];

  const rollbackAdopted = () => {
    for (const vid of adoptedVaultIds) {
      try {
        deps.deleteVaultFile(vid);
      } catch {
        // ignore rollback cleanup errors
      }
    }
    adoptedVaultIds.length = 0;
  };

  for (const [sharedBatchId, fileIds] of grouped.entries()) {
    const res = deps.adoptBatch(sharedBatchId, fileIds);
    if (!res.ok) {
      if (res.error === "UNSUPPORTED") {
        continue;
      }
      rollbackAdopted();
      throw new Error(res.error || "本地离线保险箱暂存失败，请清理待发箱空间后重试");
    }
    for (const vf of res.files) {
      if (vf.vault_id) {
        adoptedVaultIds.push(vf.vault_id);
      }
    }
    if (res.files.length < fileIds.length) {
      rollbackAdopted();
      throw new Error("部分分享文件未能写入离线保险箱，请重新分享后再试");
    }

    const bySourceId = new Map<string, AdoptedVaultFileRecord>();
    for (const vf of res.files) {
      const sid = typeof vf.source_file_id === "string" ? vf.source_file_id.trim() : "";
      if (sid) {
        bySourceId.set(sid, vf);
      }
    }
    for (let i = 0; i < fileIds.length; i += 1) {
      const fid = fileIds[i];
      const matched = bySourceId.get(fid) ?? res.files[i];
      if (!matched) {
        rollbackAdopted();
        throw new Error("部分分享文件未能匹配离线保险箱记录，请重新分享后再试");
      }
      adoptedBySharedKey.set(`${sharedBatchId}:${fid}`, matched);
    }
  }

  return { adoptedBySharedKey, adoptedVaultIds };
}

/**
 * Best-effort cancellation hook that immediately notifies Android's local bridge to halt
 * in-flight parallel chunk workers and delete the remote upload session on the desktop bridge.
 */
export function dispatchAndroidLocalUploadCancel(
  base: string,
  secret: string,
  clientUploadId: string,
  fetchImpl: typeof fetch = globalThis.fetch
): void {
  const cleanBase = base.trim().replace(/\/+$/, "");
  const cleanSecret = secret.trim();
  const cleanId = clientUploadId.trim();
  if (!cleanBase || !cleanSecret || !cleanId || typeof fetchImpl !== "function") return;
  try {
    const cancelController = new AbortController();
    const timer = globalThis.setTimeout(() => cancelController.abort(), 5_000);
    void Promise.resolve(
      fetchImpl(`${cleanBase}/_local/uploads/${encodeURIComponent(cleanId)}`, {
        method: "DELETE",
        headers: {
          "X-CatLink-Local-Secret": cleanSecret,
        },
        signal: cancelController.signal,
      })
    )
      .catch(() => {})
      .finally(() => {
        globalThis.clearTimeout(timer);
      });
  } catch {
    // best-effort cancel never throws
  }
}

/**
 * Safely parses `{ batchId, fileId }` from an Android shared-inbox URL such as
 * `/shared-inbox/<batchId>/<fileId>.bin` or `https://appassets.androidplatform.net/shared-inbox/<batchId>/<fileId>`.
 */
export function parseAndroidSharedInboxIds(
  rawUrl: string
): { batchId: string; fileId: string } | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return null;

  let pathPart = "";
  if (trimmed.startsWith("/shared-inbox/")) {
    pathPart = trimmed.split(/[?#]/, 1)[0] || "";
  } else if (trimmed.startsWith("https://appassets.androidplatform.net/shared-inbox/")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.origin !== "https://appassets.androidplatform.net") return null;
      pathPart = parsed.pathname || "";
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (!pathPart.startsWith("/shared-inbox/")) return null;
  const remainder = pathPart.slice("/shared-inbox/".length);
  const segments = remainder.split("/");
  if (segments.length !== 2) return null;

  let rawBatch = "";
  let rawFile = "";
  try {
    rawBatch = decodeURIComponent(segments[0]);
    rawFile = decodeURIComponent(segments[1]);
  } catch {
    return null;
  }

  if (
    !rawBatch ||
    !rawFile ||
    rawBatch.includes("/") ||
    rawBatch.includes("\\") ||
    rawBatch.includes("..") ||
    rawFile.includes("/") ||
    rawFile.includes("\\") ||
    rawFile.includes("..")
  ) {
    return null;
  }

  if (!SAFE_SHARED_INBOX_SEGMENT_RE.test(rawBatch)) return null;
  const fileMatch = SAFE_SHARED_INBOX_EXT_RE.exec(rawFile);
  if (!fileMatch || !fileMatch[1]) return null;

  return { batchId: rawBatch, fileId: fileMatch[1] };
}

export function normalizeUploadProgressEvent(raw: unknown): UploadProgressSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const clientUploadId = String(r.client_upload_id ?? r.clientUploadId ?? "").trim();
  if (!clientUploadId) return null;

  const fileName = String(r.file_name ?? r.fileName ?? "文件").trim() || "文件";
  const rawTotal = Number(r.total_bytes ?? r.totalBytes ?? 0);
  const totalBytes = Number.isFinite(rawTotal) && rawTotal >= 0 ? Math.floor(rawTotal) : 0;
  const rawUploaded = Number(r.uploaded_bytes ?? r.uploadedBytes ?? 0);
  const uploadedBytes = Number.isFinite(rawUploaded) && rawUploaded >= 0
    ? totalBytes > 0
      ? Math.min(totalBytes, Math.floor(rawUploaded))
      : Math.floor(rawUploaded)
    : 0;
  const rawTotalParts = Number(r.total_parts ?? r.totalParts ?? 1);
  const totalParts = Number.isFinite(rawTotalParts) && rawTotalParts >= 1 ? Math.floor(rawTotalParts) : 1;
  const rawConfirmed = Number(r.confirmed_parts ?? r.confirmedParts ?? 0);
  const confirmedParts = Number.isFinite(rawConfirmed) && rawConfirmed >= 0
    ? Math.min(totalParts, Math.floor(rawConfirmed))
    : 0;
  const rawSpeed = Number(r.speed_bps ?? r.speedBps ?? 0);
  const speedBps = Number.isFinite(rawSpeed) && rawSpeed >= 0 ? Math.round(rawSpeed) : 0;
  const rawTransport = typeof r.transport === "string" ? r.transport.trim().toLowerCase() : "";
  const rawPhase = String(r.phase ?? "uploading").trim().toLowerCase();
  const phase: UploadProgressPhase =
    rawPhase === "init" ||
    rawPhase === "uploading" ||
    rawPhase === "completing" ||
    rawPhase === "done" ||
    rawPhase === "error"
      ? rawPhase
      : "uploading";
  const outboxItemId = String(r.outbox_item_id ?? r.outboxItemId ?? "").trim();
  const entityId = String(r.entity_id ?? r.entityId ?? "").trim();
  const rawFileIndex = Number(r.file_index ?? r.fileIndex);
  const fileIndex =
    Number.isFinite(rawFileIndex) && rawFileIndex >= 1 ? Math.floor(rawFileIndex) : undefined;
  const rawFileCount = Number(r.file_count ?? r.fileCount);
  const fileCount =
    Number.isFinite(rawFileCount) && rawFileCount >= 1 ? Math.floor(rawFileCount) : undefined;

  return {
    clientUploadId,
    fileName,
    uploadedBytes,
    totalBytes,
    confirmedParts,
    totalParts,
    speedBps,
    ...(rawTransport ? { transport: rawTransport } : {}),
    phase,
    ...(outboxItemId ? { outboxItemId } : {}),
    ...(entityId ? { entityId } : {}),
    ...(fileIndex !== undefined ? { fileIndex } : {}),
    ...(fileCount !== undefined ? { fileCount } : {}),
  };
}

const ACTIVE_UPLOAD_PHASE_ORDER: Record<UploadProgressPhase, number> = {
  init: 0,
  uploading: 1,
  completing: 2,
  done: 3,
  error: 3,
};

/**
 * Merges incoming active upload progress monotonically for the same `clientUploadId` so
 * out-of-order native/WebView progress ticks or part-retry rollbacks never make the upload
 * progress bar jump backwards.
 */
export function mergeMonotonicUploadProgress(
  prev: UploadProgressSnapshot | undefined,
  next: UploadProgressSnapshot
): UploadProgressSnapshot {
  if (!prev || prev.clientUploadId !== next.clientUploadId) {
    return next;
  }
  if (next.phase === "done" || next.phase === "error") {
    return next;
  }
  if (prev.phase === "done" || prev.phase === "error") {
    return prev;
  }
  const totalBytes = next.totalBytes > 0 ? next.totalBytes : prev.totalBytes;
  const totalParts = next.totalParts > 0 ? next.totalParts : prev.totalParts;
  const rawBytes = Math.max(prev.uploadedBytes, next.uploadedBytes);
  const uploadedBytes = totalBytes > 0 ? Math.min(totalBytes, rawBytes) : rawBytes;
  const rawParts = Math.max(prev.confirmedParts, next.confirmedParts);
  const confirmedParts = totalParts > 0 ? Math.min(totalParts, rawParts) : rawParts;
  const phase =
    ACTIVE_UPLOAD_PHASE_ORDER[next.phase] >= ACTIVE_UPLOAD_PHASE_ORDER[prev.phase]
      ? next.phase
      : prev.phase;
  return {
    ...next,
    phase,
    totalBytes,
    uploadedBytes,
    totalParts,
    confirmedParts,
    speedBps: next.speedBps > 0 ? next.speedBps : prev.speedBps,
  };
}

const ephemeralOutboxBlobRegistry = new Map<string, Blob>();

/**
 * Registers a large desktop/web File/Blob in memory (zero-copy `File.slice` handle) so
 * multi-hundred-MB uploads never hit browser IndexedDB quota limits during background send.
 */
export function registerEphemeralOutboxBlob(key: string, blob: Blob): void {
  const cleanKey = key.trim();
  if (!cleanKey || !blob) return;
  ephemeralOutboxBlobRegistry.set(cleanKey, blob);
}

export function getEphemeralOutboxBlob(key: string): Blob | null {
  const cleanKey = key.trim();
  if (!cleanKey) return null;
  return ephemeralOutboxBlobRegistry.get(cleanKey) ?? null;
}

export function deleteEphemeralOutboxBlob(key: string): boolean {
  const cleanKey = key.trim();
  if (!cleanKey) return false;
  return ephemeralOutboxBlobRegistry.delete(cleanKey);
}

export function clearAllEphemeralOutboxBlobs(): void {
  ephemeralOutboxBlobRegistry.clear();
}

export interface ShareBackgroundOutboxFileLike {
  url?: string;
  file_id?: string;
  source_url?: string;
  source_scope?: "uploads" | "transfer" | "social" | string;
  size_bytes?: number;
}

/**
 * Determines whether a system share or in-app forward should immediately enqueue into the
 * non-blocking background Outbox (instant modal dismissal + in-chat upload progress bubble)
 * instead of blocking inside ShareTargetModal.
 *
 * Keeps external friend E2EE chats, pure text shares, and pure reusable `file_id` fast-forwards
 * on their direct paths.
 */
export function shouldUseBackgroundOutboxForShare(params: {
  targetIsFriend: boolean;
  targetEntityId?: string;
  files?: ShareBackgroundOutboxFileLike[];
  individualPayloads?: Array<{ files?: ShareBackgroundOutboxFileLike[] }>;
}): boolean {
  if (params.targetIsFriend) return false;
  const allFiles =
    Array.isArray(params.individualPayloads) && params.individualPayloads.length > 0
      ? params.individualPayloads.flatMap((p) => (Array.isArray(p.files) ? p.files : []))
      : Array.isArray(params.files)
        ? params.files
        : [];
  if (allFiles.length === 0) return false;
  const targetIsTransfer = params.targetEntityId === "owner:transfer";
  return allFiles.some((f) => {
    const hasReusableFileId = Boolean(
      typeof f.file_id === "string" &&
        f.file_id.trim().length > 0 &&
        f.source_scope !== "social" &&
        f.source_scope !== "transfer" &&
        !targetIsTransfer
    );
    return !hasReusableFileId;
  });
}

export function formatUploadSpeed(speedBps: number): string {
  if (!Number.isFinite(speedBps) || speedBps <= 0) return "";
  if (speedBps < 1024) return `${Math.round(speedBps)} B/s`;
  if (speedBps < 1024 * 1024) return `${(speedBps / 1024).toFixed(1)} KB/s`;
  if (speedBps < 1024 * 1024 * 1024) return `${(speedBps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(speedBps / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

export function formatUploadTransportBadge(transport?: string, totalParts?: number): string {
  const norm = (transport || "").trim().toLowerCase();
  if (typeof totalParts === "number" && Number.isFinite(totalParts) && totalParts <= 1) {
    if (norm === "lan" || norm === "direct") return "局域网直传";
    if (norm === "cloud_5g" || norm === "5g") return "5G 上传";
    return "直传上传";
  }
  if (norm === "lan") return "局域网秒传";
  if (norm === "cloud_5g") return "5G 分片";
  if (norm === "5g") {
    return typeof totalParts === "number" && totalParts > 1 ? "5G 分片" : "分片传输";
  }
  if (norm === "direct") return "局域网直传";
  if (norm === "chunked") return "分片传输";
  return "分片传输";
}

// Standard FIPS 180-4 SHA-256 constants for pure-JS fallback when crypto.subtle is unavailable
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 implementation returning 64-char lowercase hex.
 * Used as a reliable fallback on non-secure origins (e.g. plain http://127.0.0.1) where `crypto.subtle` is absent.
 */
export function sha256BytesHex(data: Uint8Array): string {
  const len = data.length;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(data, 0);
  buf[len] = 0x80;

  const bitLen = len * 8;
  const hiBits = Math.floor(bitLen / 0x100000000);
  const loBits = bitLen >>> 0;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const x0 = w[i - 15];
      const s0 = ((x0 >>> 7) | (x0 << 25)) ^ ((x0 >>> 18) | (x0 << 14)) ^ (x0 >>> 3);
      const x1 = w[i - 2];
      const s1 = ((x1 >>> 17) | (x1 << 15)) ^ ((x1 >>> 19) | (x1 << 13)) ^ (x1 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

export async function computeBlobSha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", bytes);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall back to pure-JS SHA-256 on non-secure contexts
    }
  }
  return sha256BytesHex(bytes);
}

function sleepAbortable(ms: number, signals: Array<AbortSignal | undefined>): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    for (const s of signals) {
      if (s?.aborted) {
        reject(createAbortError());
        return;
      }
    }
    const cleanups: Array<() => void> = [];
    const cleanupAll = () => {
      for (const fn of cleanups) fn();
      cleanups.length = 0;
    };
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      cleanupAll();
      reject(createAbortError());
    };
    for (const s of signals) {
      if (!s) continue;
      s.addEventListener("abort", onAbort, { once: true });
      cleanups.push(() => s.removeEventListener("abort", onAbort));
    }
    const timer = globalThis.setTimeout(() => {
      cleanupAll();
      resolve();
    }, ms);
  });
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signals: Array<AbortSignal | undefined>
): Promise<Response> {
  for (const s of signals) {
    if (s?.aborted) {
      throw createAbortError();
    }
  }
  const controller = new AbortController();
  let timedOut = false;
  let abortedBySignal = false;
  const cleanups: Array<() => void> = [];

  const onSignalAbort = () => {
    abortedBySignal = true;
    controller.abort();
  };
  for (const s of signals) {
    if (!s) continue;
    s.addEventListener("abort", onSignalAbort, { once: true });
    cleanups.push(() => s.removeEventListener("abort", onSignalAbort));
  }
  const timer =
    timeoutMs > 0
      ? globalThis.setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (abortedBySignal || signals.some((s) => Boolean(s?.aborted))) {
      throw createAbortError();
    }
    if (timedOut || isAbortErrorLike(err)) {
      throw new Error("分片上传请求超时，请检查网络连接");
    }
    throw err;
  } finally {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
    }
    for (const fn of cleanups) fn();
  }
}

interface EnvelopePayload<T> {
  ok?: boolean;
  data?: T;
  error_code?: string;
  error_message?: string;
}

async function parseGatewayJson<T>(
  resp: Response,
  fallbackMessage: string,
  stage?: ChunkedUploadStage
): Promise<T> {
  const rawText = await resp.text();
  let json: EnvelopePayload<T> | null = null;
  try {
    json = rawText ? (JSON.parse(rawText) as EnvelopePayload<T>) : null;
  } catch {
    json = null;
  }
  if (!resp.ok || !json || json.ok !== true || json.data === undefined) {
    const msg =
      json?.error_message ||
      json?.error_code ||
      `${fallbackMessage} (HTTP ${resp.status})`;
    const errData =
      json?.data && typeof json.data === "object" && !Array.isArray(json.data)
        ? (json.data as Record<string, unknown>)
        : undefined;
    throw new ChunkedUploadHttpError(msg, resp.status, json?.error_code, errData, stage);
  }
  return json.data;
}

async function bestEffortDeleteUpload(params: {
  fetchImpl: typeof fetch;
  base: string;
  token: string;
  uploadId: string;
  lockedMachine?: string;
}): Promise<void> {
  const { fetchImpl, base, token, uploadId, lockedMachine } = params;
  try {
    const controller = new AbortController();
    const timer = globalThis.setTimeout(() => controller.abort(), 5_000);
    try {
      await fetchImpl(`${base}/api/v1/files/uploads/${encodeURIComponent(uploadId)}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(lockedMachine ? { "X-CatLink-Target-Machine": lockedMachine } : {}),
        },
        signal: controller.signal,
      });
    } finally {
      globalThis.clearTimeout(timer);
    }
  } catch {
    // best-effort server cleanup never blocks cancellation
  }
}

export async function uploadFileChunked(params: ChunkedUploadParams): Promise<ChunkedUploadResult> {
  const base = params.baseUrl.trim().replace(/\/+$/, "");
  if (!base) {
    throw new Error("尚未配置猫猫连线网关地址");
  }
  const token = params.authToken.trim();
  if (!token) {
    throw new Error("尚未配置访问令牌，请先完成网关配对");
  }
  if (params.signal?.aborted) {
    throw createAbortError();
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const file = params.file;
  const totalBytes = Math.max(0, Math.floor(file.size));
  const maxTotalBytes = Math.max(
    1,
    Math.floor(params.maxTotalBytes ?? MAX_CHUNK_TOTAL_BYTES)
  );
  if (totalBytes > maxTotalBytes) {
    throw new ChunkedUploadHttpError(
      `单个文件超过分片上传上限 (${Math.round(maxTotalBytes / (1024 * 1024))} MiB)`,
      413,
      "FILE_TOO_LARGE",
      undefined,
      "init"
    );
  }

  const fileName =
    (params.fileName && params.fileName.trim()) ||
    (typeof File !== "undefined" && file instanceof File && file.name.trim()) ||
    `upload-${Date.now()}.bin`;
  const mimeType = (params.mimeType || file.type || "application/octet-stream").trim();
  const scope: "upload" | "transfer" = params.scope === "transfer" ? "transfer" : "upload";
  const initialTargetMachine = sanitizeMachine(params.targetMachine);
  const clientUploadId =
    params.clientUploadId && SAFE_UPLOAD_ID_RE.test(params.clientUploadId.trim())
      ? params.clientUploadId.trim()
      : generateClientUploadId("cu");
  const transport = params.transport || "chunked";

  const initialPlan = computeChunkPlan(
    totalBytes,
    params.partBytes ?? DEFAULT_CHUNK_PART_BYTES,
    params.maxPartBytes ?? MAX_CHUNK_PART_BYTES,
    params.minPartBytes
  );

  const emitProgress = (snapshot: UploadProgressSnapshot) => {
    try {
      params.onProgress?.(snapshot);
    } catch {
      // isolate subscriber errors
    }
  };

  emitProgress({
    clientUploadId,
    fileName,
    uploadedBytes: 0,
    totalBytes,
    confirmedParts: 0,
    totalParts: initialPlan.totalParts,
    speedBps: 0,
    transport,
    phase: "init",
  });

  let uploadId = "";
  let lockedMachine = initialTargetMachine;
  let effectivePartSize = initialPlan.partSize;
  let effectiveTotalParts = initialPlan.totalParts;
  let uploadedBytes = 0;
  let confirmedCount = 0;
  let smoothedSpeedBps = 0;
  let deleteDispatched = false;

  const cleanupCancelledUpload = async () => {
    if (!uploadId || deleteDispatched) return;
    deleteDispatched = true;
    await bestEffortDeleteUpload({
      fetchImpl,
      base,
      token,
      uploadId,
      lockedMachine,
    });
  };

  try {
    // 1. Initialize upload session (also discovers already-confirmed parts for resume)
    const initResp = await fetchWithTimeout(
      fetchImpl,
      `${base}/api/v1/files/uploads/init`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...(initialTargetMachine ? { "X-CatLink-Target-Machine": initialTargetMachine } : {}),
        },
        body: JSON.stringify({
          client_upload_id: clientUploadId,
          filename: fileName,
          mime_type: mimeType,
          total_bytes: totalBytes,
          part_size: initialPlan.partSize,
          total_parts: initialPlan.totalParts,
          scope,
        }),
      },
      params.initTimeoutMs ?? CHUNK_INIT_TIMEOUT_MS,
      [params.signal]
    );

    const initHeaderMachine = sanitizeMachine(initResp.headers.get("X-CatLink-Handled-Machine"));
    const initData = await parseGatewayJson<{
      upload_id: string;
      part_size?: number;
      total_parts?: number;
      received_parts?: number[];
      expires_at_ms?: number;
      handled_machine?: string;
      handled_by_machine?: string;
      handled_peer?: string;
    }>(initResp, "初始化分片上传失败", "init");

    uploadId = typeof initData.upload_id === "string" ? initData.upload_id.trim() : "";
    if (!uploadId) {
      throw new ChunkedUploadHttpError("分片上传初始化缺少 upload_id", 500, "INVALID_UPLOAD_INIT", undefined, "init");
    }

    lockedMachine =
      sanitizeMachine(initData.handled_machine) ||
      sanitizeMachine(initData.handled_by_machine) ||
      initHeaderMachine ||
      initialTargetMachine;

    if (
      typeof initData.part_size === "number" &&
      Number.isFinite(initData.part_size) &&
      initData.part_size > 0
    ) {
      effectivePartSize = Math.floor(initData.part_size);
    }
    if (
      typeof initData.total_parts === "number" &&
      Number.isFinite(initData.total_parts) &&
      initData.total_parts >= 1
    ) {
      effectiveTotalParts = Math.floor(initData.total_parts);
    } else {
      effectiveTotalParts = totalBytes === 0 ? 1 : Math.ceil(totalBytes / effectivePartSize);
    }

    const confirmedSet = new Set<number>();
    if (Array.isArray(initData.received_parts)) {
      for (const idx of initData.received_parts) {
        if (
          typeof idx === "number" &&
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < effectiveTotalParts
        ) {
          confirmedSet.add(idx);
        }
      }
    }

    uploadedBytes = 0;
    for (const partIdx of confirmedSet) {
      uploadedBytes += getChunkPartByteRange(totalBytes, effectivePartSize, partIdx).length;
    }
    confirmedCount = confirmedSet.size;

    const pendingParts: number[] = [];
    for (let i = 0; i < effectiveTotalParts; i += 1) {
      if (!confirmedSet.has(i)) {
        pendingParts.push(i);
      }
    }

    emitProgress({
      clientUploadId,
      fileName,
      uploadedBytes,
      totalBytes,
      confirmedParts: confirmedCount,
      totalParts: effectiveTotalParts,
      speedBps: 0,
      transport,
      phase: pendingParts.length === 0 ? "completing" : "uploading",
    });

    // 2. Upload remaining parts using a bounded parallel sliding window
    if (pendingParts.length > 0) {
      const workerCount = Math.max(
        1,
        Math.min(
          Math.floor(params.concurrency ?? CHUNK_UPLOAD_CONCURRENCY),
          pendingParts.length
        )
      );
      const maxRetries = Math.max(0, Math.floor(params.maxRetries ?? CHUNK_PART_MAX_RETRIES));
      const retryBaseDelayMs = Math.max(
        0,
        Math.floor(params.retryBaseDelayMs ?? CHUNK_RETRY_BASE_DELAY_MS)
      );
      const partTimeoutMs = Math.max(
        1_000,
        Math.floor(params.partTimeoutMs ?? CHUNK_PART_TIMEOUT_MS)
      );

      const fatalAbortController = new AbortController();
      let fatalError: unknown = null;
      let cursor = 0;
      const transferStartedMs = Date.now();
      let lastSampleMs = transferStartedMs;
      let newlyUploadedBytes = 0;
      let windowBytes = 0;

      const uploadOnePart = async (partIndex: number): Promise<void> => {
        const range = getChunkPartByteRange(totalBytes, effectivePartSize, partIndex);
        // Slice only this single part so the full file is never read into memory at once
        const chunkBlob = file.slice(range.start, range.end);
        const partSha256 = await computeBlobSha256Hex(chunkBlob);

        for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
          if (params.signal?.aborted) {
            throw createAbortError();
          }
          if (fatalAbortController.signal.aborted) {
            return;
          }

          try {
            const resp = await fetchWithTimeout(
              fetchImpl,
              `${base}/api/v1/files/uploads/${encodeURIComponent(uploadId)}/parts/${partIndex}`,
              {
                method: "PUT",
                headers: {
                  Authorization: `Bearer ${token}`,
                  "Content-Type": "application/octet-stream",
                  "X-Part-Sha256": partSha256,
                  ...(lockedMachine ? { "X-CatLink-Target-Machine": lockedMachine } : {}),
                },
                body: chunkBlob,
              },
              partTimeoutMs,
              [params.signal, fatalAbortController.signal]
            );

            await parseGatewayJson<{
              part_index?: number;
              received_count?: number;
              total_parts?: number;
            }>(resp, `分片 #${partIndex} 上传失败`, "part");

            if (!confirmedSet.has(partIndex)) {
              confirmedSet.add(partIndex);
              confirmedCount = confirmedSet.size;
              uploadedBytes = Math.min(totalBytes, uploadedBytes + range.length);
              newlyUploadedBytes += range.length;
              windowBytes += range.length;
            }

            const nowMs = Date.now();
            const deltaMs = Math.max(1, nowMs - lastSampleMs);
            const totalElapsedMs = Math.max(1, nowMs - transferStartedMs);
            if (deltaMs >= 250 || confirmedCount === effectiveTotalParts) {
              const instantBps = (windowBytes * 1000) / deltaMs;
              const avgBps = (newlyUploadedBytes * 1000) / totalElapsedMs;
              smoothedSpeedBps =
                smoothedSpeedBps > 0
                  ? Math.round(smoothedSpeedBps * 0.65 + instantBps * 0.35)
                  : Math.round(Math.max(instantBps, avgBps));
              lastSampleMs = nowMs;
              windowBytes = 0;
            } else if (smoothedSpeedBps === 0 && newlyUploadedBytes > 0) {
              smoothedSpeedBps = Math.round((newlyUploadedBytes * 1000) / totalElapsedMs);
            }

            emitProgress({
              clientUploadId,
              fileName,
              uploadedBytes,
              totalBytes,
              confirmedParts: confirmedCount,
              totalParts: effectiveTotalParts,
              speedBps: smoothedSpeedBps,
              transport,
              phase: "uploading",
            });
            return;
          } catch (err) {
            if (params.signal?.aborted) {
              throw createAbortError();
            }
            if (fatalAbortController.signal.aborted) {
              return;
            }
            if (!isRetryableChunkError(err) || attempt >= maxRetries) {
              throw err;
            }
            const delayMs = retryBaseDelayMs * Math.pow(2, attempt);
            await sleepAbortable(delayMs, [params.signal, fatalAbortController.signal]);
          }
        }
      };

      const runWorker = async (): Promise<void> => {
        while (true) {
          if (params.signal?.aborted || fatalAbortController.signal.aborted) {
            return;
          }
          const nextIdx = cursor;
          if (nextIdx >= pendingParts.length) {
            return;
          }
          cursor += 1;
          const partIndex = pendingParts[nextIdx];
          try {
            await uploadOnePart(partIndex);
          } catch (err) {
            if (params.signal?.aborted) {
              fatalAbortController.abort();
              return;
            }
            if (fatalError === null) {
              fatalError = err;
              fatalAbortController.abort();
            }
            return;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

      if (params.signal?.aborted) {
        await cleanupCancelledUpload();
        throw createAbortError();
      }
      if (fatalError !== null) {
        throw fatalError;
      }
    }

    if (params.signal?.aborted) {
      await cleanupCancelledUpload();
      throw createAbortError();
    }

    // 3. Finalize upload session
    emitProgress({
      clientUploadId,
      fileName,
      uploadedBytes: totalBytes,
      totalBytes,
      confirmedParts: effectiveTotalParts,
      totalParts: effectiveTotalParts,
      speedBps: smoothedSpeedBps,
      transport,
      phase: "completing",
    });

    const completeMaxRetries = Math.max(0, Math.floor(params.maxRetries ?? CHUNK_PART_MAX_RETRIES));
    const completeRetryBaseDelayMs = Math.max(
      0,
      Math.floor(params.retryBaseDelayMs ?? CHUNK_RETRY_BASE_DELAY_MS)
    );
    let completeHeaderMachine: string | undefined;
    let completeData: {
      file_id: string;
      name: string;
      bytes: number;
      mime_type?: string;
      sha256?: string;
      scope?: string;
      preview_url?: string;
      handled_machine?: string;
      handled_by_machine?: string;
    } | null = null;

    for (let attempt = 0; attempt <= completeMaxRetries; attempt += 1) {
      if (params.signal?.aborted) {
        await cleanupCancelledUpload();
        throw createAbortError();
      }
      try {
        const completeResp = await fetchWithTimeout(
          fetchImpl,
          `${base}/api/v1/files/uploads/${encodeURIComponent(uploadId)}/complete`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              ...(lockedMachine ? { "X-CatLink-Target-Machine": lockedMachine } : {}),
            },
            body: "{}",
          },
          params.completeTimeoutMs ?? CHUNK_COMPLETE_TIMEOUT_MS,
          [params.signal]
        );

        completeHeaderMachine = sanitizeMachine(
          completeResp.headers.get("X-CatLink-Handled-Machine")
        );
        completeData = await parseGatewayJson<{
          file_id: string;
          name: string;
          bytes: number;
          mime_type?: string;
          sha256?: string;
          scope?: string;
          preview_url?: string;
          handled_machine?: string;
          handled_by_machine?: string;
        }>(completeResp, "合并分片文件失败", "complete");
        break;
      } catch (err) {
        if (params.signal?.aborted || isAbortErrorLike(err)) {
          throw err;
        }
        if (!isRetryableChunkError(err) || attempt >= completeMaxRetries) {
          throw err;
        }
        const delayMs = completeRetryBaseDelayMs * Math.pow(2, attempt);
        await sleepAbortable(delayMs, [params.signal]);
      }
    }

    if (!completeData || !completeData.file_id) {
      throw new ChunkedUploadHttpError(
        "分片合并完成但缺少 file_id",
        500,
        "INVALID_UPLOAD_COMPLETE",
        undefined,
        "complete"
      );
    }

    const finalMachine =
      sanitizeMachine(completeData.handled_by_machine) ||
      sanitizeMachine(completeData.handled_machine) ||
      completeHeaderMachine ||
      lockedMachine;

    emitProgress({
      clientUploadId,
      fileName: completeData.name || fileName,
      uploadedBytes: completeData.bytes ?? totalBytes,
      totalBytes: completeData.bytes ?? totalBytes,
      confirmedParts: effectiveTotalParts,
      totalParts: effectiveTotalParts,
      speedBps: smoothedSpeedBps,
      transport,
      phase: "done",
    });

    return {
      file_id: completeData.file_id,
      name: completeData.name || fileName,
      bytes: typeof completeData.bytes === "number" ? completeData.bytes : totalBytes,
      mime_type: completeData.mime_type || mimeType,
      sha256: completeData.sha256,
      scope: completeData.scope,
      preview_url: completeData.preview_url,
      ...(finalMachine ? { handled_machine: finalMachine, handled_by_machine: finalMachine } : {}),
      upload_id: uploadId,
      client_upload_id: clientUploadId,
    };
  } catch (err) {
    if (params.signal?.aborted || isAbortErrorLike(err)) {
      await cleanupCancelledUpload();
      throw createAbortError();
    }
    emitProgress({
      clientUploadId,
      fileName,
      uploadedBytes,
      totalBytes,
      confirmedParts: confirmedCount,
      totalParts: effectiveTotalParts,
      speedBps: 0,
      transport,
      phase: "error",
    });
    throw err;
  }
}
