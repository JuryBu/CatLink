import type {
  BoardPostItem,
  BundleRef,
  CleanMessageView,
  ContextReference,
  UploadProgressSnapshot,
} from "../api/types.ts";
import { parseEntityCoordinates } from "./entityHelpers.ts";
import {
  extractEntityMachineId,
  isSocialEntityId,
  type TargetAvailability,
} from "./machinePresence.ts";
import {
  resolveValidClientCreatedAtMs,
  sanitizeOutgoingMetaContextRefs,
} from "./messagePreview.ts";
import {
  generateOutboxDedupeKey,
  sanitizeRemoteForwardSource,
  type OutboxAttachmentRef,
  type OutboxItem,
  type OutboxStore,
} from "./outboxStore.ts";
import {
  buildDeterministicOutboxClientUploadId,
  deleteEphemeralOutboxBlob,
  getEphemeralOutboxBlob,
  normalizeUploadProgressEvent,
} from "./chunkedUpload.ts";
import { mergeRetryOfMsgIdsIntoMeta } from "./retryFailedMessage.ts";

export interface OutboxUploadedFileResult {
  file_id: string;
  name: string;
  mime_type?: string;
  bytes: number;
  preview_url?: string;
  sha256?: string;
  handled_by_machine?: string;
}

export interface OutboxNativeBackgroundUploadedFile {
  id: string;
  file_id: string;
  name: string;
  bytes: number;
  mime_type?: string;
  handled_by_machine?: string;
  preview_url?: string;
  sha256?: string;
}

export interface OutboxNativeBackgroundTask {
  task_id: string;
  dedupe_key: string;
  target_entity_id: string;
  status: "running" | "delivered" | "failed" | "cancelled";
  handled_by_machine?: string;
  uploaded_files?: OutboxNativeBackgroundUploadedFile[];
  message?: CleanMessageView | Record<string, unknown>;
  post?: BoardPostItem | Record<string, unknown>;
  error_status?: number;
  error_code?: string;
  error_message?: string;
  progress?: Record<string, unknown> | null;
  updated_at_ms?: number;
}

export interface OutboxNativeBackgroundDispatchParams {
  task_id: string;
  dedupe_key: string;
  target_entity_id: string;
  target_kind: "conversation" | "transfer" | "board" | "inbox";
  target_machine_id?: string;
  target_title?: string;
  scope: "uploads" | "transfer";
  body: string;
  in_reply_to?: string | null;
  recipients?: string[];
  mentions?: string[];
  context_refs?: ContextReference[];
  delivery_mode?: "auto" | "interrupt" | "queue";
  bundle_ref?: Record<string, unknown> | null;
  meta?: Record<string, unknown>;
  attachments: Array<{
    id: string;
    role: "attachment" | "voice";
    name: string;
    mime_type: string;
    size_bytes: number;
    vault_id?: string;
    uploaded_file_id?: string;
    uploaded_by_machine?: string;
    voice_meta?: { duration_ms: number; mime_type: string; name: string } | null;
  }>;
  signal?: AbortSignal;
}

export type OutboxNativeBackgroundDispatchResult =
  | { ok: true; task_id: string; status: string; already_delivered?: boolean }
  | {
      ok: false;
      unsupported: boolean;
      status?: number;
      errorCode?: string;
      errorMessage?: string;
    };

export interface OutboxDeliveredEvent {
  item: OutboxItem;
  message?: CleanMessageView;
  post?: BoardPostItem;
  confirmedViaReconcile: boolean;
  handledByMachine?: string;
}

export interface OutboxTransportAdapter {
  evaluateAvailability(item: OutboxItem): TargetAvailability;
  uploadBlob(params: {
    blob: Blob;
    name: string;
    mimeType: string;
    scope: "uploads" | "transfer";
    targetMachine?: string;
    blobKey?: string;
    clientUploadId?: string;
    outboxItemId?: string;
    entityId?: string;
    fileIndex?: number;
    fileCount?: number;
    onProgress?: (progress: UploadProgressSnapshot) => void;
    signal?: AbortSignal;
  }): Promise<OutboxUploadedFileResult>;
  fetchRemoteForwardBlob?(params: {
    attachment: OutboxAttachmentRef;
    item: OutboxItem;
    fileIndex: number;
    fileCount: number;
    signal?: AbortSignal;
  }): Promise<Blob>;
  uploadAndroidVault?(params: {
    vaultId: string;
    name: string;
    mimeType: string;
    scope: "uploads" | "transfer";
    targetMachine?: string;
    includeThumb?: boolean;
    signal?: AbortSignal;
  }): Promise<OutboxUploadedFileResult>;
  dispatchAndroidBackgroundTask?(
    params: OutboxNativeBackgroundDispatchParams
  ): Promise<OutboxNativeBackgroundDispatchResult>;
  listAndroidBackgroundTasks?(): Promise<{
    supported: boolean;
    tasks: OutboxNativeBackgroundTask[];
  }>;
  cancelAndroidBackgroundTask?(
    taskId: string
  ): Promise<{ ok: boolean; cancelled: boolean }> | void;
  ackAndroidBackgroundTask?(taskId: string): Promise<boolean> | void;
  generateThumbnail?(blob: Blob, mimeType: string): Promise<Blob | null>;
  uploadThumbnail?(params: {
    fileId: string;
    blob: Blob;
    mimeType: string;
    targetMachine?: string;
    signal?: AbortSignal;
  }): Promise<boolean>;
  sendMessage(params: {
    targetEntityId: string;
    body: string;
    dedupeKey: string;
    recipients?: string[];
    inReplyTo?: string | null;
    fileIds?: string[];
    bundleRef?: BundleRef | null;
    contextRefs?: ContextReference[];
    deliveryMode?: "auto" | "interrupt" | "queue";
    meta?: Record<string, unknown>;
    targetMachine?: string;
    signal?: AbortSignal;
  }): Promise<{ message?: CleanMessageView; handledByMachine?: string }>;
  postBoardMessage(params: {
    machineId: string;
    boardId: string;
    body: string;
    mentions?: string[];
    fileIds?: string[];
    contextRefs?: ContextReference[];
    clientPostId: string;
    meta?: Record<string, unknown>;
    targetMachine?: string;
    signal?: AbortSignal;
  }): Promise<{ post?: BoardPostItem; handledByMachine?: string } | unknown>;
  expandBoardAllMentions(params: {
    machineId: string;
    boardId: string;
    entityId: string;
    signal?: AbortSignal;
  }): Promise<string[]>;
  fetchRecentMessages(params: {
    targetEntityId: string;
    latest: true;
    limit: number;
    signal?: AbortSignal;
  }): Promise<{ messages: CleanMessageView[]; handledByMachine?: string }>;
  fetchBoardPosts(params: {
    machineId: string;
    boardId: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{ posts: BoardPostItem[] }>;
  triggerSync(entities?: string[]): Promise<unknown>;
  deleteAndroidVaultFile?(vaultId: string): void | Promise<void>;
  onUploadProgress?(progress: UploadProgressSnapshot | null, item: OutboxItem): void;
  onItemsChanged?(items: OutboxItem[]): void;
  onItemDelivered?(event: OutboxDeliveredEvent): void;
  onItemFailed?(item: OutboxItem, errorMessage: string): void;
}

export interface OutboxEngineOptions {
  maxGlobalUploads?: number;
  now?: () => number;
}

export type ClassifiedOutboxErrorKind =
  | "abort"
  | "target_machine_offline"
  | "no_online_bridge"
  | "uploaded_file_not_found"
  | "duplicate_already_delivered"
  | "permanent_4xx"
  | "transient_network_or_5xx";

export interface ClassifiedOutboxError {
  kind: ClassifiedOutboxErrorKind;
  status?: number;
  code?: string;
  message: string;
}

const PERMANENT_4XX_STATUSES = new Set([400, 401, 403, 404, 413, 422, 507]);
const PERMANENT_ERROR_CODES = new Set([
  "CHUNKED_UPLOAD_UNSUPPORTED",
  "UPLOAD_CONFLICT",
  "VAULT_FILE_NOT_FOUND",
  "INSUFFICIENT_STORAGE",
  "SOCIAL_ENTITY_NOT_ALLOWED",
  "VAULT_QUOTA_EXCEEDED",
]);
const DUPLICATE_ERROR_CODES = new Set([
  "DUPLICATE_POST",
  "ALREADY_EXISTS",
  "DUPLICATE_CLIENT_POST_ID",
  "DUPLICATE_MESSAGE",
]);

function createAbortError(message = "操作已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

function extractHttpMeta(err: unknown): { status?: number; code?: string; message: string } {
  if (!err || typeof err !== "object") {
    return { message: typeof err === "string" ? err : "发送失败" };
  }
  const rec = err as {
    status?: unknown;
    code?: unknown;
    error_code?: unknown;
    message?: unknown;
  };
  const status =
    typeof rec.status === "number" && Number.isFinite(rec.status) ? rec.status : undefined;
  const rawCode =
    typeof rec.code === "string"
      ? rec.code
      : typeof rec.error_code === "string"
        ? rec.error_code
        : undefined;
  const code = rawCode ? rawCode.trim().toUpperCase() : undefined;
  const message =
    typeof rec.message === "string" && rec.message.trim()
      ? rec.message.trim()
      : code || (status ? `HTTP ${status}` : "发送失败");
  return { status, code, message };
}

export function classifyOutboxError(err: unknown): ClassifiedOutboxError {
  if (isAbortLikeError(err)) {
    return { kind: "abort", message: "操作已取消" };
  }
  const { status, code, message } = extractHttpMeta(err);

  if (
    (code && DUPLICATE_ERROR_CODES.has(code)) ||
    (status === 409 && /duplicate|already[_\s-]?exists/i.test(code || message))
  ) {
    return { kind: "duplicate_already_delivered", status, code, message };
  }

  if (
    status === 400 &&
    (code === "UPLOADED_FILE_NOT_FOUND" || /UPLOADED_FILE_NOT_FOUND/i.test(message))
  ) {
    return { kind: "uploaded_file_not_found", status, code, message };
  }

  if (
    code === "TARGET_MACHINE_OFFLINE" ||
    (status === 503 && /TARGET_MACHINE_OFFLINE/i.test(message))
  ) {
    return { kind: "target_machine_offline", status, code, message };
  }

  if (
    code === "NO_ONLINE_BRIDGE" ||
    (status === 503 && /NO_ONLINE_BRIDGE/i.test(message))
  ) {
    return { kind: "no_online_bridge", status, code, message };
  }

  if (code && PERMANENT_ERROR_CODES.has(code)) {
    let userMessage = message;
    if (code === "VAULT_FILE_NOT_FOUND" && !/[\u4e00-\u9fff]/.test(userMessage)) {
      userMessage = "本地暂存附件已失效，请重新选择文件发送";
    } else if (code === "INSUFFICIENT_STORAGE" && !/[\u4e00-\u9fff]/.test(userMessage)) {
      userMessage = "目标电脑磁盘空间不足，无法接收该文件";
    }
    return { kind: "permanent_4xx", status, code, message: userMessage };
  }

  if (status !== undefined && PERMANENT_4XX_STATUSES.has(status)) {
    let userMessage = message;
    if (status === 401) {
      userMessage = "登录凭证已失效，请重新连接后重试";
    } else if (status === 403) {
      userMessage = "没有发送权限，无法送达该目标";
    } else if (status === 404) {
      if (!/[\u4e00-\u9fff]/.test(userMessage)) {
        userMessage = "目标资源或本地暂存文件不存在，无法发送";
      }
    } else if (status === 507) {
      if (!/[\u4e00-\u9fff]/.test(userMessage)) {
        userMessage = "目标电脑磁盘空间不足，无法接收该文件";
      }
    } else if (status === 413) {
      const hasExplicitChineseGuidance = /[\u4e00-\u9fff]/.test(userMessage);
      if (!hasExplicitChineseGuidance) {
        userMessage = "附件体积超出服务端限制，无法发送";
      }
    } else if (!userMessage || /^HTTP \d+$/.test(userMessage)) {
      userMessage =
        status === 422 ? "消息内容格式不被服务端接受" : "请求参数无效，无法发送";
    }
    return { kind: "permanent_4xx", status, code, message: userMessage };
  }

  return { kind: "transient_network_or_5xx", status, code, message };
}

class AsyncSemaphore {
  private readonly maxPermits: number;
  private inUse = 0;
  private readonly waiters: Array<{
    resolve: () => void;
    reject: (err: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(maxPermits: number) {
    this.maxPermits = Math.max(1, Math.floor(maxPermits));
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError();
    }
    if (this.inUse < this.maxPermits) {
      this.inUse += 1;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: {
        resolve: () => void;
        reject: (err: unknown) => void;
        signal?: AbortSignal;
        onAbort?: () => void;
      } = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(createAbortError());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  release(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (!next) break;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(createAbortError());
        continue;
      }
      next.resolve();
      return;
    }
    this.inUse = Math.max(0, this.inUse - 1);
  }
}

function isImageMime(mimeType?: string): boolean {
  return typeof mimeType === "string" && /^image\//i.test(mimeType.trim());
}

function isAllMentionToken(token: string): boolean {
  const clean = token.trim().replace(/^@+/, "").toLowerCase();
  return clean === "all" || clean === "全体成员" || clean === "全体" || clean === "所有人";
}

function hasAllMention(mentions?: string[]): boolean {
  return Array.isArray(mentions) && mentions.some((m) => typeof m === "string" && isAllMentionToken(m));
}

function mergeExpandedMentions(rawMentions: string[], expanded: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of rawMentions) {
    if (typeof token !== "string") continue;
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (isAllMentionToken(trimmed)) {
      for (const member of expanded) {
        const cleanMember = typeof member === "string" ? member.trim() : "";
        if (cleanMember && !seen.has(cleanMember)) {
          seen.add(cleanMember);
          out.push(cleanMember);
        }
      }
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function matchesMessageDedupeKey(msg: CleanMessageView, dedupeKey: string): boolean {
  if (!msg || !dedupeKey) return false;
  if (msg.dedupe_key === dedupeKey) return true;
  const meta = msg.meta;
  if (meta && typeof meta === "object") {
    if (meta.dedupe_key === dedupeKey) return true;
    if (meta.client_msg_id === dedupeKey) return true;
  }
  return false;
}

function matchesBoardPostDedupeKey(post: BoardPostItem, dedupeKey: string): boolean {
  if (!post || !dedupeKey) return false;
  if (post.origin_client_post_id === dedupeKey) return true;
  const extra = post as BoardPostItem & { client_post_id?: unknown };
  if (typeof extra.client_post_id === "string" && extra.client_post_id === dedupeKey) {
    return true;
  }
  return false;
}

export function hasTerminalDeliveryFailureState(msg: CleanMessageView): boolean {
  const states = Array.isArray(msg.states) ? msg.states : [];
  if (states.length > 0) {
    const ordered = [...states].sort((a, b) => {
      if ((a.ack_seq ?? 0) !== (b.ack_seq ?? 0)) return (a.ack_seq ?? 0) - (b.ack_seq ?? 0);
      return (a.updated_at_ms ?? 0) - (b.updated_at_ms ?? 0);
    });
    const latest = ordered[ordered.length - 1];
    if (latest && latest.stage === 5 && latest.result === "done") {
      return false;
    }
    for (const st of ordered) {
      if (st.result === "failed") return true;
      const stageName = typeof st.stage_name === "string" ? st.stage_name.trim().toLowerCase() : "";
      if (stageName === "failed_before_send" || stageName === "failed") return true;
      if (st.meta && typeof st.meta === "object") {
        if (st.meta.failed_before_send === true) return true;
        if (
          typeof st.meta.error_code === "string" &&
          st.meta.error_code.trim().toLowerCase() === "failed_before_send"
        ) {
          return true;
        }
      }
      if (typeof st.note === "string" && /failed_before_send/i.test(st.note)) {
        return true;
      }
    }
  }

  const meta = msg.meta;
  if (meta && typeof meta === "object") {
    if (meta.failed_before_send === true) return true;
    if (typeof meta.delivery_result === "string" && meta.delivery_result.toLowerCase() === "failed") {
      return true;
    }
  }
  return false;
}

function isMemoryBlobAttachment(att: OutboxAttachmentRef): boolean {
  if (att.storageKind === "memory_blob") return true;
  if (att.blobKey && (att.blobKey.startsWith("mem_") || getEphemeralOutboxBlob(att.blobKey) !== null)) {
    return true;
  }
  return false;
}

function resetAttachmentsUploadedState(attachments: OutboxAttachmentRef[]): OutboxAttachmentRef[] {
  return attachments.map((att) => {
    // Only clear uploadedFileId when a local durable copy (vaultId or blobKey) or a safe remote
    // forward source exists to re-upload; remote-only attachments from retried messages MUST
    // preserve their uploadedFileId across offline waits.
    const hasLocalCopy = Boolean(att.vaultId || att.blobKey);
    const safeRemoteSource = sanitizeRemoteForwardSource(att.remoteSource);
    const hasRemoteForwardSource = Boolean(safeRemoteSource);
    if (!hasLocalCopy && !hasRemoteForwardSource) {
      return att;
    }
    const restoredStorage: OutboxAttachmentRef["storageKind"] = att.vaultId
      ? "android_vault"
      : att.blobKey
        ? isMemoryBlobAttachment(att)
          ? "memory_blob"
          : "idb_blob"
        : "remote_forward";
    const next: OutboxAttachmentRef = {
      ...att,
      storageKind: restoredStorage,
      ...(safeRemoteSource ? { remoteSource: safeRemoteSource } : {}),
    };
    delete next.uploadedFileId;
    delete next.uploadedByMachine;
    delete next.uploadedMeta;
    return next;
  });
}

function buildEffectiveBoardBody(item: OutboxItem, mentions?: string[]): string {
  const trimmed = (item.body || "").trim();
  if (trimmed) return trimmed;
  const effMentions = mentions || item.mentions || [];
  const fileCount = item.attachments?.length ?? 0;
  const refCount = item.contextRefs?.length ?? 0;
  if (effMentions.length > 0 && fileCount === 0 && refCount === 0) {
    return effMentions
      .map((m) => (m.trim().toLowerCase() === "all" ? "@全体成员" : `@${m.trim()}`))
      .join(" ");
  }
  if (refCount > 0 && fileCount === 0) {
    return "（上下文引用）";
  }
  return "（附件消息）";
}

function mergeNativeUploadedFilesIntoAttachments(
  attachments: OutboxAttachmentRef[],
  uploadedFiles?: OutboxNativeBackgroundUploadedFile[],
  fallbackMachine?: string
): OutboxAttachmentRef[] {
  if (!Array.isArray(uploadedFiles) || uploadedFiles.length === 0) {
    return attachments;
  }
  const byId = new Map<string, OutboxNativeBackgroundUploadedFile>();
  const byName = new Map<string, OutboxNativeBackgroundUploadedFile[]>();
  for (const uf of uploadedFiles) {
    if (!uf || !uf.file_id) continue;
    if (uf.id) {
      byId.set(uf.id, uf);
    }
    if (uf.name) {
      const list = byName.get(uf.name) || [];
      list.push(uf);
      byName.set(uf.name, list);
    }
  }
  const consumed = new Set<OutboxNativeBackgroundUploadedFile>();
  return attachments.map((att) => {
    let hit = byId.get(att.id);
    if (!hit && !att.uploadedFileId && att.name) {
      const candidates = byName.get(att.name) || [];
      hit = candidates.find((c) => !consumed.has(c));
    }
    if (!hit) return att;
    consumed.add(hit);
    return {
      ...att,
      storageKind: "remote_uploaded" as const,
      uploadedFileId: hit.file_id,
      uploadedByMachine: hit.handled_by_machine || fallbackMachine || att.uploadedByMachine,
      uploadedMeta: {
        name: hit.name || att.name,
        mime_type: hit.mime_type || att.mimeType,
        bytes: hit.bytes > 0 ? hit.bytes : att.sizeBytes,
        preview_url: hit.preview_url,
        sha256: hit.sha256,
      },
    };
  });
}

function buildEffectiveMetaWithVoice(
  item: OutboxItem,
  attachments: OutboxAttachmentRef[]
): Record<string, unknown> | undefined {
  const voiceAtt = attachments.find((a) => a.role === "voice" && a.uploadedFileId);
  const baseMeta: Record<string, unknown> =
    sanitizeOutgoingMetaContextRefs(item.meta) ?? {};
  // Preserve valid original offline send timestamp so Bridge v3.1.4+ and UI display true send time
  const fallbackCreatedAt = Number.isFinite(item.createdAtMs)
    ? Math.floor(item.createdAtMs)
    : 0;
  const validatedClientTs = resolveValidClientCreatedAtMs(
    baseMeta,
    fallbackCreatedAt,
    undefined
  );
  if (
    Number.isSafeInteger(validatedClientTs) &&
    validatedClientTs >= 1_577_836_800_000
  ) {
    baseMeta.client_created_at_ms = validatedClientTs;
  } else {
    delete baseMeta.client_created_at_ms;
  }
  if (!voiceAtt) {
    return Object.keys(baseMeta).length > 0 ? baseMeta : undefined;
  }
  const prevVoice =
    baseMeta.voice && typeof baseMeta.voice === "object" && !Array.isArray(baseMeta.voice)
      ? (baseMeta.voice as Record<string, unknown>)
      : {};
  baseMeta.voice = {
    ...prevVoice,
    file_id: voiceAtt.uploadedFileId,
    name: voiceAtt.voiceMeta?.name || voiceAtt.name,
    mime_type: voiceAtt.voiceMeta?.mime_type || voiceAtt.mimeType,
    duration_ms:
      voiceAtt.voiceMeta?.duration_ms ??
      (typeof prevVoice.duration_ms === "number" ? prevVoice.duration_ms : 1000),
    bytes: voiceAtt.uploadedMeta?.bytes ?? voiceAtt.sizeBytes,
  };
  return baseMeta;
}

function resolveBoardCoordinates(item: OutboxItem): { machineId: string; boardId: string } | null {
  const coords = parseEntityCoordinates({
    entity_id: item.targetEntityId,
    machine_id: item.targetMachineId ?? undefined,
  });
  const machineId = (coords.machine_id || item.targetMachineId || "").trim();
  const boardId = (coords.board_id || "").trim();
  if (!machineId || !boardId) return null;
  return { machineId, boardId };
}

function isUnsupportedSyncError(err: unknown): boolean {
  const { status } = extractHttpMeta(err);
  return status === 404 || status === 405 || status === 501;
}

export class OutboxEngine {
  private readonly store: OutboxStore;
  private readonly adapter: OutboxTransportAdapter;
  private readonly uploadSemaphore: AsyncSemaphore;
  private readonly now: () => number;
  private readonly activeEntityLoops = new Map<string, Promise<void>>();
  private readonly pendingEntityRescan = new Set<string>();
  private readonly inFlightItemIds = new Set<string>();
  private readonly itemAbortControllers = new Map<string, AbortController>();
  private nativeTaskChain: Promise<void> = Promise.resolve();

  constructor(
    store: OutboxStore,
    adapter: OutboxTransportAdapter,
    options?: OutboxEngineOptions
  ) {
    this.store = store;
    this.adapter = adapter;
    this.uploadSemaphore = new AsyncSemaphore(options?.maxGlobalUploads ?? 2);
    this.now = options?.now ?? (() => Date.now());
  }

  private emitUploadProgress(progress: UploadProgressSnapshot | null, item: OutboxItem): void {
    try {
      this.adapter.onUploadProgress?.(progress, item);
    } catch {
      // isolate subscriber errors
    }
  }

  private cleanupEphemeralBlobsForItem(item: OutboxItem): void {
    for (const att of item.attachments || []) {
      if (att.blobKey) {
        deleteEphemeralOutboxBlob(att.blobKey);
      }
    }
  }

  private serializeNativeTaskWork<T>(work: () => Promise<T>): Promise<T> {
    const run = this.nativeTaskChain.then(work, work);
    this.nativeTaskChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async notifyItemsChanged(): Promise<OutboxItem[]> {
    const items = await this.store.listItems();
    try {
      this.adapter.onItemsChanged?.(items);
    } catch {
      // isolate subscriber errors
    }
    return items;
  }

  private async finalizeDelivered(
    item: OutboxItem,
    details: {
      message?: CleanMessageView;
      post?: BoardPostItem;
      confirmedViaReconcile: boolean;
      handledByMachine?: string;
    }
  ): Promise<void> {
    const vaultIds = item.attachments
      .map((a) => a.vaultId)
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    this.emitUploadProgress(null, item);
    this.cleanupEphemeralBlobsForItem(item);
    await this.store.deleteItem(item.id);
    for (const vid of vaultIds) {
      try {
        await this.adapter.deleteAndroidVaultFile?.(vid);
      } catch {
        // orphan vault files will also be swept on next reconcile
      }
    }
    try {
      this.adapter.onItemDelivered?.({
        item,
        message: details.message,
        post: details.post,
        confirmedViaReconcile: details.confirmedViaReconcile,
        handledByMachine: details.handledByMachine,
      });
    } catch {
      // isolate subscriber errors
    }
    await this.notifyItemsChanged();
  }

  /**
   * Startup recovery hook: inspects active Android native background tasks first so tasks still
   * `running` in native background keep `"sending"` status without flipping to `"uncertain"`,
   * moves remaining stuck `"sending"` items to `"uncertain"` (Fail-Closed), applies native
   * completed/failed/cancelled task results, and sweeps orphaned blobs.
   */
  async recoverOnBoot(): Promise<OutboxItem[]> {
    let nativeTasks: OutboxNativeBackgroundTask[] = [];
    let nativeSupported = false;
    if (this.adapter.listAndroidBackgroundTasks) {
      try {
        const res = await this.adapter.listAndroidBackgroundTasks();
        nativeSupported = Boolean(res?.supported);
        nativeTasks = Array.isArray(res?.tasks) ? res.tasks : [];
      } catch {
        nativeSupported = false;
        nativeTasks = [];
      }
    }
    const runningNativeIds = new Set<string>();
    for (const task of nativeTasks) {
      if (task.status === "running" && task.task_id) {
        runningNativeIds.add(task.task_id);
      }
    }
    await this.store.recoverStuckSendingItems(this.now(), {
      skipIds: runningNativeIds.size > 0 ? runningNativeIds : undefined,
    });
    if (nativeSupported && nativeTasks.length > 0) {
      for (const task of nativeTasks) {
        await this.applyNativeBackgroundTask(task);
      }
    }
    await this.store.reconcileOrphanBlobs();
    return this.notifyItemsChanged();
  }

  /**
   * Pulls Android native background upload+send tasks and reconciles every state transition.
   * Entire list + apply + fail-closed sweep runs serialized inside `serializeNativeTaskWork`
   * with a start-timestamp guard so a freshly dispatched native task can never be falsely
   * downgraded to `uncertain` by a stale concurrent snapshot.
   */
  async reconcileNativeBackgroundTasks(): Promise<OutboxItem[]> {
    if (!this.adapter.listAndroidBackgroundTasks) {
      return this.store.listItems();
    }
    const entitiesToResume = new Set<string>();
    await this.serializeNativeTaskWork(async () => {
      const reconcileStartedAtMs = this.now();
      let res: { supported: boolean; tasks: OutboxNativeBackgroundTask[] };
      try {
        res = await this.adapter.listAndroidBackgroundTasks!();
      } catch {
        return;
      }
      if (!res?.supported) {
        return;
      }
      const tasks = Array.isArray(res.tasks) ? res.tasks : [];
      const seenTaskIds = new Set<string>();
      for (const task of tasks) {
        if (task.task_id) seenTaskIds.add(task.task_id);
        const resumeEid = await this.applyNativeBackgroundTaskLocked(task);
        if (resumeEid) entitiesToResume.add(resumeEid);
      }
      // Fail-closed guard: if a native-managed sending item vanished from native task registry
      // (e.g. OS process kill before finalization), move it to uncertain so reconcile verifies delivery.
      const items = await this.store.listItems();
      let changed = false;
      for (const item of items) {
        if (
          item.status === "sending" &&
          item.nativeBackgroundManaged &&
          !this.inFlightItemIds.has(item.id) &&
          !seenTaskIds.has(item.id) &&
          item.updatedAtMs <= reconcileStartedAtMs
        ) {
          this.emitUploadProgress(null, item);
          await this.store.patchItem(item.id, {
            status: "uncertain",
            nativeBackgroundManaged: false,
            statusReason: "后台任务状态中断，待上线核实投递结果",
            updatedAtMs: this.now(),
          });
          changed = true;
        }
      }
      if (changed) {
        await this.notifyItemsChanged();
      }
    });
    for (const eid of entitiesToResume) {
      void this.flushEntity(eid);
    }
    return this.store.listItems();
  }

  /**
   * Applies a single Android native background task update (from real-time bridge event or poll).
   */
  async applyNativeBackgroundTask(task: OutboxNativeBackgroundTask): Promise<void> {
    if (!task || !task.task_id) return;
    let entityToResume: string | null = null;
    await this.serializeNativeTaskWork(async () => {
      entityToResume = await this.applyNativeBackgroundTaskLocked(task);
    });
    if (entityToResume) {
      void this.flushEntity(entityToResume);
    }
  }

  private async applyNativeBackgroundTaskLocked(
    task: OutboxNativeBackgroundTask
  ): Promise<string | null> {
    if (!task || !task.task_id) return null;
    let entityToResume: string | null = null;
    let item = await this.store.getItem(task.task_id);
    if (!item && task.dedupe_key) {
      const all = await this.store.listItems();
      item = all.find((it) => it.dedupeKey === task.dedupe_key) ?? null;
    }

    const emitFallbackProgressClear = () => {
      if (task.task_id || task.target_entity_id) {
        this.emitUploadProgress(null, {
          id: task.task_id,
          targetEntityId: task.target_entity_id,
        } as OutboxItem);
      }
    };

    if (task.status === "running") {
      if (!item) return null;
      let currentItem = item;
      if (item.status !== "sending" || !item.nativeBackgroundManaged) {
        currentItem =
          (await this.store.patchItem(item.id, {
            status: "sending",
            nativeBackgroundManaged: true,
            statusReason: undefined,
            lastError: undefined,
            updatedAtMs: this.now(),
          })) ?? item;
        await this.notifyItemsChanged();
      }
      if (task.progress) {
        const normalized = normalizeUploadProgressEvent(task.progress);
        if (normalized) {
          this.emitUploadProgress(
            {
              ...normalized,
              outboxItemId: normalized.outboxItemId || currentItem.id,
              entityId: normalized.entityId || currentItem.targetEntityId,
            },
            currentItem
          );
        }
      }
      return null;
    }

    if (task.status === "delivered") {
      if (item) {
        await this.finalizeDelivered(item, {
          message: task.message as CleanMessageView | undefined,
          post: task.post as BoardPostItem | undefined,
          confirmedViaReconcile: false,
          handledByMachine: task.handled_by_machine,
        });
        entityToResume = item.targetEntityId;
      } else {
        emitFallbackProgressClear();
      }
      try {
        await this.adapter.ackAndroidBackgroundTask?.(task.task_id);
      } catch {
        // best-effort ack
      }
      return entityToResume;
    }

    if (task.status === "failed") {
      if (item) {
        this.emitUploadProgress(null, item);
        const mergedAttachments = mergeNativeUploadedFilesIntoAttachments(
          item.attachments,
          task.uploaded_files,
          task.handled_by_machine
        );
        const rawErr = Object.assign(
          new Error(task.error_message || task.error_code || "后台上传发送失败"),
          {
            status: task.error_status,
            code: task.error_code,
          }
        );
        const classified = classifyOutboxError(rawErr);
        const errCodeUpper = (task.error_code || "").trim().toUpperCase();
        const isOfflineError =
          classified.kind === "target_machine_offline" ||
          classified.kind === "no_online_bridge";
        const isStage2Uncertain =
          !isOfflineError &&
          (errCodeUpper === "MESSAGE_DISPATCH_FAILED" ||
            errCodeUpper === "PROCESS_RESTARTED" ||
            errCodeUpper.startsWith("SEND_HTTP_") ||
            (mergedAttachments.length > 0 &&
              mergedAttachments.every((a) => Boolean(a.uploadedFileId))));

        if (classified.kind === "duplicate_already_delivered") {
          await this.finalizeDelivered(
            { ...item, attachments: mergedAttachments },
            {
              confirmedViaReconcile: true,
              handledByMachine: task.handled_by_machine,
            }
          );
          entityToResume = item.targetEntityId;
        } else if (classified.kind === "permanent_4xx") {
          const updated = await this.store.patchItem(item.id, {
            attachments: mergedAttachments,
            status: "failed",
            nativeBackgroundManaged: false,
            statusReason: classified.message,
            lastError: classified.message,
            rotateDedupeOnRetry: false,
            updatedAtMs: this.now(),
          });
          if (updated) {
            try {
              this.adapter.onItemFailed?.(updated, classified.message);
            } catch {
              // isolate subscriber errors
            }
            await this.notifyItemsChanged();
          }
        } else if (isStage2Uncertain) {
          await this.store.patchItem(item.id, {
            attachments: mergedAttachments,
            status: "uncertain",
            nativeBackgroundManaged: false,
            statusReason:
              errCodeUpper === "PROCESS_RESTARTED"
                ? "后台进程已重启，恢复后自动核实发送结果"
                : "发送结果待确认，网络恢复后自动核实",
            lastError: classified.message,
            updatedAtMs: this.now(),
          });
          await this.notifyItemsChanged();
        } else {
          const reason = isOfflineError
            ? "电脑暂离线，待上线自动发送"
            : "后台上传中断，待网络恢复自动重试";
          await this.store.patchItem(item.id, {
            attachments: mergedAttachments,
            status: "queued",
            nativeBackgroundManaged: false,
            statusReason: reason,
            lastError: classified.message,
            updatedAtMs: this.now(),
          });
          await this.notifyItemsChanged();
        }
      } else {
        emitFallbackProgressClear();
      }
      try {
        await this.adapter.ackAndroidBackgroundTask?.(task.task_id);
      } catch {
        // best-effort ack
      }
      return entityToResume;
    }

    if (task.status === "cancelled") {
      if (item) {
        this.emitUploadProgress(null, item);
        this.cleanupEphemeralBlobsForItem(item);
        const vaultIds = item.attachments
          .map((a) => a.vaultId)
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
        await this.store.deleteItem(item.id);
        for (const vid of vaultIds) {
          try {
            await this.adapter.deleteAndroidVaultFile?.(vid);
          } catch {
            // ignore cleanup errors
          }
        }
        await this.notifyItemsChanged();
        entityToResume = item.targetEntityId;
      } else {
        emitFallbackProgressClear();
      }
      try {
        await this.adapter.ackAndroidBackgroundTask?.(task.task_id);
      } catch {
        // best-effort ack
      }
    }
    return entityToResume;
  }

  async listItems(): Promise<OutboxItem[]> {
    return this.store.listItems();
  }

  async enqueueItem(item: OutboxItem): Promise<OutboxItem> {
    if (isSocialEntityId(item.targetEntityId)) {
      throw new Error("社交会话不使用桥接待发箱");
    }
    await this.store.putItem(item);
    await this.notifyItemsChanged();
    return item;
  }

  /**
   * Cancels and permanently deletes an outbox item and its local blobs / ephemeral memory blobs /
   * native vault files / active Android native background task.
   */
  async cancelItem(id: string): Promise<boolean> {
    const controller = this.itemAbortControllers.get(id);
    if (controller) {
      controller.abort();
    }
    const existing = await this.store.getItem(id);
    if (this.adapter.cancelAndroidBackgroundTask && (!existing || existing.nativeBackgroundManaged || existing.attachments.some((a) => Boolean(a.vaultId)))) {
      try {
        await this.adapter.cancelAndroidBackgroundTask(id);
      } catch {
        // best-effort native cancel
      }
    }
    if (!existing) return false;
    this.emitUploadProgress(null, existing);
    this.cleanupEphemeralBlobsForItem(existing);
    const vaultIds = existing.attachments
      .map((a) => a.vaultId)
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    await this.store.deleteItem(id);
    for (const vid of vaultIds) {
      try {
        await this.adapter.deleteAndroidVaultFile?.(vid);
      } catch {
        // ignore native cleanup errors
      }
    }
    await this.notifyItemsChanged();
    return true;
  }

  /**
   * Manually retries a queued, uncertain, or failed item.
   * For items confirmed as terminal server delivery failures, rotates `dedupeKey` safely before resending.
   */
  async retryItem(
    id: string,
    options?: { forceRotateDedupe?: boolean; retryOfMsgId?: string; nonBlocking?: boolean }
  ): Promise<void> {
    const existing = await this.store.getItem(id);
    if (!existing) return;

    const shouldForceRotate = Boolean(options?.forceRotateDedupe);
    const mergedMeta = options?.retryOfMsgId
      ? mergeRetryOfMsgIdsIntoMeta(existing.meta, options.retryOfMsgId)
      : existing.meta;
    if (existing.status === "failed" || (shouldForceRotate && existing.status !== "sending")) {
      const nextDedupeKey =
        shouldForceRotate || existing.rotateDedupeOnRetry
          ? generateOutboxDedupeKey()
          : existing.dedupeKey;
      await this.store.patchItem(id, {
        dedupeKey: nextDedupeKey,
        status: "queued",
        statusReason: undefined,
        lastError: undefined,
        rotateDedupeOnRetry: false,
        ...(mergedMeta !== existing.meta ? { meta: mergedMeta } : {}),
        updatedAtMs: this.now(),
      });
      await this.notifyItemsChanged();
    } else if (mergedMeta !== existing.meta) {
      await this.store.patchItem(id, {
        meta: mergedMeta,
        updatedAtMs: this.now(),
      });
      await this.notifyItemsChanged();
    }

    if (options?.nonBlocking) {
      void this.flushEntity(existing.targetEntityId);
      return;
    }
    await this.flushEntity(existing.targetEntityId);
  }

  /**
   * Flushes all entities with pending (`queued` / `uncertain`) items concurrently across entities
   * while maintaining strict per-entity FIFO ordering and global upload concurrency cap.
   */
  async flushAll(): Promise<void> {
    const items = await this.store.listItems();
    const targetEntities = new Set<string>();
    for (const item of items) {
      if (item.status === "queued" || item.status === "uncertain") {
        targetEntities.add(item.targetEntityId);
      }
    }
    if (targetEntities.size === 0) return;
    await Promise.all(Array.from(targetEntities).map((eid) => this.flushEntity(eid)));
  }

  /**
   * Serializes flushing for a single `targetEntityId` so messages within a conversation never reorder.
   */
  async flushEntity(targetEntityId: string): Promise<void> {
    const existingLoop = this.activeEntityLoops.get(targetEntityId);
    if (existingLoop) {
      this.pendingEntityRescan.add(targetEntityId);
      await existingLoop;
      const followUp = this.activeEntityLoops.get(targetEntityId);
      if (followUp) {
        await followUp;
      }
      return;
    }

    const loopPromise = this.runEntityFlushLoop(targetEntityId);
    this.activeEntityLoops.set(targetEntityId, loopPromise);
    try {
      await loopPromise;
    } finally {
      this.activeEntityLoops.delete(targetEntityId);
    }

    if (this.pendingEntityRescan.delete(targetEntityId)) {
      await this.flushEntity(targetEntityId);
    }
  }

  private async runEntityFlushLoop(targetEntityId: string): Promise<void> {
    const allItems = await this.store.listItems();
    const allEntityItems = allItems
      .filter((item) => item.targetEntityId === targetEntityId)
      .sort((a, b) => a.createdAtMs - b.createdAtMs);

    for (const item of allEntityItems) {
      const fresh = await this.store.getItem(item.id);
      if (!fresh) continue;
      // Strict per-entity FIFO: if an earlier item (e.g. a native background video upload) is still
      // actively sending, hold all subsequent messages in the same conversation until it settles.
      if (fresh.status === "sending") {
        break;
      }
      if (fresh.status !== "queued" && fresh.status !== "uncertain") continue;

      const availability = this.adapter.evaluateAvailability(fresh);
      if (!availability.canSendOnline) {
        break;
      }

      const outcome = await this.processItemExclusive(fresh, availability);
      if (outcome === "blocked_wait" || outcome === "uncertain_hold") {
        // Preserve strict FIFO order within this conversation when head item cannot yet proceed.
        break;
      }
    }
  }

  private async processItemExclusive(
    item: OutboxItem,
    availability: TargetAvailability
  ): Promise<"delivered" | "failed" | "blocked_wait" | "uncertain_hold"> {
    if (this.inFlightItemIds.has(item.id)) {
      return "blocked_wait";
    }
    this.inFlightItemIds.add(item.id);
    const controller = new AbortController();
    this.itemAbortControllers.set(item.id, controller);

    try {
      let working = item;

      // Fail-closed reconciliation before any resend of an uncertain item.
      if (working.status === "uncertain") {
        const reconcileResult = await this.reconcileUncertainItem(
          working,
          availability,
          controller.signal
        );
        if (reconcileResult === "delivered") {
          return "delivered";
        }
        if (reconcileResult === "terminal_failed") {
          return "failed";
        }
        if (reconcileResult === "hold_uncertain") {
          return "uncertain_hold";
        }
        // Not found on server -> safe to resend using the exact same dedupeKey.
        const refreshed = await this.store.getItem(working.id);
        if (!refreshed) return "delivered";
        working = refreshed;
      }

      return await this.executeSendPipeline(working, availability, controller.signal);
    } finally {
      this.inFlightItemIds.delete(item.id);
      if (this.itemAbortControllers.get(item.id) === controller) {
        this.itemAbortControllers.delete(item.id);
      }
    }
  }

  private async reconcileUncertainItem(
    item: OutboxItem,
    availability: TargetAvailability,
    signal: AbortSignal
  ): Promise<"delivered" | "not_found" | "terminal_failed" | "hold_uncertain"> {
    try {
      if (item.targetKind === "board") {
        const coords = resolveBoardCoordinates(item);
        if (!coords) {
          await this.markItemFailed(item.id, "交流板目标地址无效，无法核实投递结果", false);
          return "terminal_failed";
        }
        const res = await this.adapter.fetchBoardPosts({
          machineId: coords.machineId,
          boardId: coords.boardId,
          limit: 50,
          signal,
        });
        const matched = (res.posts || []).find((p) =>
          matchesBoardPostDedupeKey(p, item.dedupeKey)
        );
        if (matched) {
          await this.finalizeDelivered(item, {
            post: matched,
            confirmedViaReconcile: true,
            handledByMachine: coords.machineId,
          });
          return "delivered";
        }
        return "not_found";
      }

      // For machine-agnostic targets (`owner:transfer` / `owner:inbox`), sync before checking
      // when failover switched to a different online machine than `lastAttemptMachine`.
      if (item.targetKind === "transfer" || item.targetKind === "inbox") {
        const prevMachine = item.lastAttemptMachine?.trim() || "";
        const activeMachine = availability.activeMachine?.trim() || "";
        if (prevMachine && activeMachine && prevMachine !== activeMachine) {
          try {
            await this.adapter.triggerSync([item.targetEntityId]);
          } catch (syncErr) {
            if (!isUnsupportedSyncError(syncErr)) {
              return "hold_uncertain";
            }
          }
        }
      }

      const recent = await this.adapter.fetchRecentMessages({
        targetEntityId: item.targetEntityId,
        latest: true,
        limit: 50,
        signal,
      });
      const matched = (recent.messages || []).find((m) =>
        matchesMessageDedupeKey(m, item.dedupeKey)
      );
      if (!matched) {
        return "not_found";
      }

      if (hasTerminalDeliveryFailureState(matched)) {
        await this.markItemFailed(
          item.id,
          "电脑端投递失败，请点重试安全重发",
          true
        );
        return "terminal_failed";
      }

      await this.finalizeDelivered(item, {
        message: matched,
        confirmedViaReconcile: true,
        handledByMachine: recent.handledByMachine || availability.activeMachine || undefined,
      });
      return "delivered";
    } catch (err) {
      const classified = classifyOutboxError(err);
      if (classified.kind === "permanent_4xx") {
        await this.markItemFailed(item.id, classified.message, false);
        return "terminal_failed";
      }
      // Fail-closed: if reconciliation check itself fails, stay uncertain and never blindly resend.
      return "hold_uncertain";
    }
  }

  private async markItemFailed(
    id: string,
    errorMessage: string,
    rotateDedupeOnRetry: boolean
  ): Promise<void> {
    const updated = await this.store.patchItem(id, {
      status: "failed",
      statusReason: errorMessage,
      lastError: errorMessage,
      rotateDedupeOnRetry,
      updatedAtMs: this.now(),
    });
    if (updated) {
      try {
        this.adapter.onItemFailed?.(updated, errorMessage);
      } catch {
        // isolate subscriber errors
      }
      await this.notifyItemsChanged();
    }
  }

  private async resetUploadedAttachmentsAndRequeue(
    id: string,
    reason: string
  ): Promise<void> {
    const updated = await this.store.patchItem(id, (prev) => ({
      ...prev,
      attachments: resetAttachmentsUploadedState(prev.attachments),
      status: "queued",
      statusReason: reason,
      lastError: undefined,
      updatedAtMs: this.now(),
    }));
    if (updated) {
      await this.notifyItemsChanged();
    }
  }

  private async uploadSingleAttachment(
    item: OutboxItem,
    att: OutboxAttachmentRef,
    scope: "uploads" | "transfer",
    targetMachine: string | undefined,
    fileIndex: number,
    fileCount: number,
    signal: AbortSignal
  ): Promise<OutboxUploadedFileResult> {
    await this.uploadSemaphore.acquire(signal);
    try {
      if (att.storageKind === "android_vault" && att.vaultId) {
        if (!this.adapter.uploadAndroidVault) {
          throw new Error("当前环境不支持原生离线保险箱上传");
        }
        return await this.adapter.uploadAndroidVault({
          vaultId: att.vaultId,
          name: att.name,
          mimeType: att.mimeType,
          scope,
          targetMachine,
          includeThumb: att.role !== "voice" && isImageMime(att.mimeType),
          signal,
        });
      }

      if (att.storageKind === "memory_blob" && att.blobKey) {
        const memBlob = getEphemeralOutboxBlob(att.blobKey);
        if (!memBlob) {
          const missingErr = new Error(
            `页面刷新后大文件「${att.name}」需重新选择`
          ) as Error & {
            status?: number;
            code?: string;
          };
          missingErr.status = 422;
          missingErr.code = "EPHEMERAL_BLOB_MISSING";
          throw missingErr;
        }
        const uploaded = await this.adapter.uploadBlob({
          blob: memBlob,
          name: att.name,
          mimeType: att.mimeType || memBlob.type || "application/octet-stream",
          scope,
          targetMachine,
          blobKey: att.blobKey,
          clientUploadId: buildDeterministicOutboxClientUploadId(att.blobKey),
          outboxItemId: item.id,
          entityId: item.targetEntityId,
          fileIndex,
          fileCount,
          onProgress: (snap) => {
            this.emitUploadProgress(
              {
                ...snap,
                outboxItemId: item.id,
                entityId: item.targetEntityId,
                fileIndex,
                fileCount,
              },
              item
            );
          },
          signal,
        });
        const thumbTargetMachine = targetMachine || uploaded.handled_by_machine;
        if (
          att.role !== "voice" &&
          isImageMime(att.mimeType || memBlob.type) &&
          this.adapter.generateThumbnail &&
          this.adapter.uploadThumbnail
        ) {
          const thumbBlob = await this.adapter
            .generateThumbnail(memBlob, att.mimeType || memBlob.type)
            .catch(() => null);
          if (thumbBlob && thumbBlob.size > 0) {
            await this.adapter.uploadThumbnail({
              fileId: uploaded.file_id,
              blob: thumbBlob,
              mimeType: thumbBlob.type || "image/webp",
              targetMachine: thumbTargetMachine,
              signal,
            });
          }
        }
        return uploaded;
      }

      if (att.blobKey) {
        const blob = (await this.store.getBlob(att.blobKey)) ?? getEphemeralOutboxBlob(att.blobKey);
        if (!blob) {
          const missingErr = new Error(
            isMemoryBlobAttachment(att)
              ? `页面刷新后大文件「${att.name}」需重新选择`
              : `本地离线附件「${att.name}」已缺失，无法继续发送`
          ) as Error & {
            status?: number;
            code?: string;
          };
          missingErr.status = 422;
          missingErr.code = isMemoryBlobAttachment(att)
            ? "EPHEMERAL_BLOB_MISSING"
            : "LOCAL_BLOB_MISSING";
          throw missingErr;
        }
        const uploaded = await this.adapter.uploadBlob({
          blob,
          name: att.name,
          mimeType: att.mimeType || blob.type || "application/octet-stream",
          scope,
          targetMachine,
          blobKey: att.blobKey,
          clientUploadId: buildDeterministicOutboxClientUploadId(att.blobKey),
          outboxItemId: item.id,
          entityId: item.targetEntityId,
          fileIndex,
          fileCount,
          onProgress: (snap) => {
            this.emitUploadProgress(
              {
                ...snap,
                outboxItemId: item.id,
                entityId: item.targetEntityId,
                fileIndex,
                fileCount,
              },
              item
            );
          },
          signal,
        });
        const thumbTargetMachine = targetMachine || uploaded.handled_by_machine;
        if (
          att.role !== "voice" &&
          isImageMime(att.mimeType || blob.type) &&
          this.adapter.generateThumbnail &&
          this.adapter.uploadThumbnail
        ) {
          const thumbBlob = await this.adapter
            .generateThumbnail(blob, att.mimeType || blob.type)
            .catch(() => null);
          if (thumbBlob && thumbBlob.size > 0) {
            await this.adapter.uploadThumbnail({
              fileId: uploaded.file_id,
              blob: thumbBlob,
              mimeType: thumbBlob.type || "image/webp",
              targetMachine: thumbTargetMachine,
              signal,
            });
          }
        }
        return uploaded;
      }

      if (att.storageKind === "remote_forward" && att.remoteSource) {
        const safeRemoteSource = sanitizeRemoteForwardSource(att.remoteSource);
        if (!safeRemoteSource) {
          const unsafeErr = new Error(`待转发附件「${att.name}」来源地址无效，已安全拒绝`) as Error & {
            status?: number;
            code?: string;
          };
          unsafeErr.status = 403;
          unsafeErr.code = "UNSAFE_REMOTE_FORWARD_URL";
          throw unsafeErr;
        }
        if (!this.adapter.fetchRemoteForwardBlob) {
          const missingFetcher = new Error(
            `当前环境暂不支持后台拉取待转发附件「${att.name}」`
          ) as Error & { status?: number };
          missingFetcher.status = 422;
          throw missingFetcher;
        }
        const deterministicUploadId = buildDeterministicOutboxClientUploadId(
          `fwd_${item.id}_${att.id}`
        );
        this.emitUploadProgress(
          {
            clientUploadId: deterministicUploadId,
            outboxItemId: item.id,
            entityId: item.targetEntityId,
            fileName: att.name,
            fileIndex,
            fileCount,
            uploadedBytes: 0,
            totalBytes: Math.max(0, att.sizeBytes),
            confirmedParts: 0,
            totalParts: 1,
            speedBps: 0,
            phase: "init",
          },
          item
        );
        const fetchedBlob = await this.adapter.fetchRemoteForwardBlob({
          attachment: { ...att, remoteSource: safeRemoteSource },
          item,
          fileIndex,
          fileCount,
          signal,
        });
        const uploaded = await this.adapter.uploadBlob({
          blob: fetchedBlob,
          name: att.name,
          mimeType: att.mimeType || fetchedBlob.type || "application/octet-stream",
          scope,
          targetMachine,
          clientUploadId: deterministicUploadId,
          outboxItemId: item.id,
          entityId: item.targetEntityId,
          fileIndex,
          fileCount,
          onProgress: (snap) => {
            this.emitUploadProgress(
              {
                ...snap,
                outboxItemId: item.id,
                entityId: item.targetEntityId,
                fileIndex,
                fileCount,
              },
              item
            );
          },
          signal,
        });
        const thumbTargetMachine = targetMachine || uploaded.handled_by_machine;
        if (
          att.role !== "voice" &&
          isImageMime(att.mimeType || fetchedBlob.type) &&
          this.adapter.generateThumbnail &&
          this.adapter.uploadThumbnail
        ) {
          const thumbBlob = await this.adapter
            .generateThumbnail(fetchedBlob, att.mimeType || fetchedBlob.type)
            .catch(() => null);
          if (thumbBlob && thumbBlob.size > 0) {
            await this.adapter.uploadThumbnail({
              fileId: uploaded.file_id,
              blob: thumbBlob,
              mimeType: thumbBlob.type || "image/webp",
              targetMachine: thumbTargetMachine,
              signal,
            });
          }
        }
        return uploaded;
      }

      const missingErr = new Error(`附件「${att.name}」缺少本地数据源，无法上传`) as Error & {
        status?: number;
      };
      missingErr.status = 422;
      throw missingErr;
    } finally {
      this.uploadSemaphore.release();
    }
  }

  private async executeSendPipeline(
    initialItem: OutboxItem,
    availability: TargetAvailability,
    signal: AbortSignal
  ): Promise<"delivered" | "failed" | "blocked_wait" | "uncertain_hold"> {
    const fixedTargetMachine =
      extractEntityMachineId(initialItem.targetEntityId) ||
      (initialItem.targetKind === "conversation" || initialItem.targetKind === "board"
        ? initialItem.targetMachineId?.trim() || null
        : null);

    let uploadedFileNotFoundRetries = 0;

    while (uploadedFileNotFoundRetries <= 1) {
      let current = (await this.store.getItem(initialItem.id)) ?? initialItem;
      let batchTargetMachine: string | undefined = fixedTargetMachine || undefined;

      // If previous partial uploads belong to a different machine than the currently active machine,
      // clear them atomically before continuing so all files + message land on one machine.
      const priorMachines = new Set(
        current.attachments
          .map((a) => a.uploadedByMachine?.trim())
          .filter((m): m is string => Boolean(m))
      );
      if (priorMachines.size > 1) {
        current =
          (await this.store.patchItem(current.id, (prev) => ({
            ...prev,
            attachments: resetAttachmentsUploadedState(prev.attachments),
            updatedAtMs: this.now(),
          }))) ?? current;
      } else if (priorMachines.size === 1) {
        const prevUploadedMachine = Array.from(priorMachines)[0];
        if (fixedTargetMachine && prevUploadedMachine !== fixedTargetMachine) {
          current =
            (await this.store.patchItem(current.id, (prev) => ({
              ...prev,
              attachments: resetAttachmentsUploadedState(prev.attachments),
              updatedAtMs: this.now(),
            }))) ?? current;
        } else if (
          !fixedTargetMachine &&
          availability.activeMachine &&
          prevUploadedMachine !== availability.activeMachine
        ) {
          current =
            (await this.store.patchItem(current.id, (prev) => ({
              ...prev,
              attachments: resetAttachmentsUploadedState(prev.attachments),
              updatedAtMs: this.now(),
            }))) ?? current;
        } else {
          batchTargetMachine = prevUploadedMachine;
        }
      }

      // Android native background upload+send handoff (zero WebView lifecycle dependency).
      // Falls back seamlessly to JS-driven `uploadAndroidVault` when native shell returns `unsupported: true`.
      const hasPendingAndroidVault = current.attachments.some(
        (att) => att.storageKind === "android_vault" && Boolean(att.vaultId) && !att.uploadedFileId
      );
      const allPendingAreAndroidVault = current.attachments.every(
        (att) =>
          Boolean(att.uploadedFileId) ||
          (att.storageKind === "android_vault" && Boolean(att.vaultId))
      );
      if (
        this.adapter.dispatchAndroidBackgroundTask &&
        !isSocialEntityId(current.targetEntityId) &&
        hasPendingAndroidVault &&
        allPendingAreAndroidVault
      ) {
        let nativeMentions = current.mentions ? [...current.mentions] : undefined;
        let nativeBoardCoords: { machineId: string; boardId: string } | null = null;
        if (current.targetKind === "board") {
          nativeBoardCoords = resolveBoardCoordinates(current);
          if (!nativeBoardCoords) {
            await this.markItemFailed(current.id, "交流板目标地址无效，无法发送", false);
            return "failed";
          }
          if (hasAllMention(nativeMentions)) {
            try {
              const expanded = await this.adapter.expandBoardAllMentions({
                machineId: nativeBoardCoords.machineId,
                boardId: nativeBoardCoords.boardId,
                entityId: current.targetEntityId,
                signal,
              });
              const cleanExpanded = Array.isArray(expanded)
                ? expanded.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean)
                : [];
              if (cleanExpanded.length === 0) {
                await this.store.patchItem(current.id, {
                  status: "queued",
                  statusReason: "暂未获取到交流板成员列表，保留 @all 待重试",
                  updatedAtMs: this.now(),
                });
                await this.notifyItemsChanged();
                return "blocked_wait";
              }
              nativeMentions = mergeExpandedMentions(nativeMentions || [], cleanExpanded);
            } catch (expandErr) {
              const classified = classifyOutboxError(expandErr);
              if (classified.kind === "abort") {
                return "blocked_wait";
              }
              if (classified.kind === "permanent_4xx") {
                await this.markItemFailed(current.id, classified.message, false);
                return "failed";
              }
              await this.store.patchItem(current.id, {
                status: "queued",
                statusReason: "等待获取交流板成员列表以展开 @all",
                lastError: classified.message,
                updatedAtMs: this.now(),
              });
              await this.notifyItemsChanged();
              return "blocked_wait";
            }
          }
        }

        const nativeTargetMachine = batchTargetMachine || fixedTargetMachine || undefined;
        const nativeEffectiveBody =
          current.targetKind === "board"
            ? buildEffectiveBoardBody(current, nativeMentions)
            : current.body;
        const nativeMeta = buildEffectiveMetaWithVoice(current, current.attachments) ?? {
          client_created_at_ms: Math.floor(current.createdAtMs),
        };
        const dispatchRes = await this.serializeNativeTaskWork(async () => {
          const res = await this.adapter.dispatchAndroidBackgroundTask!({
            task_id: current.id,
            dedupe_key: current.dedupeKey,
            target_entity_id: current.targetEntityId,
            target_kind: current.targetKind,
            ...(nativeTargetMachine ? { target_machine_id: nativeTargetMachine } : {}),
            ...(current.targetTitleSnapshot ? { target_title: current.targetTitleSnapshot } : {}),
            scope: current.scope,
            body: nativeEffectiveBody,
            in_reply_to: current.inReplyTo ?? null,
            recipients: current.recipients ? [...current.recipients] : [],
            mentions: nativeMentions ? [...nativeMentions] : [],
            context_refs: current.contextRefs ? [...current.contextRefs] : [],
            delivery_mode: current.deliveryMode ?? "auto",
            ...(current.bundleRef
              ? { bundle_ref: current.bundleRef as unknown as Record<string, unknown> }
              : {}),
            meta: nativeMeta,
            attachments: current.attachments.map((att) => ({
              id: att.id,
              role: att.role,
              name: att.name,
              mime_type: att.mimeType,
              size_bytes: att.sizeBytes,
              ...(att.vaultId ? { vault_id: att.vaultId } : {}),
              ...(att.uploadedFileId ? { uploaded_file_id: att.uploadedFileId } : {}),
              ...(att.uploadedByMachine ? { uploaded_by_machine: att.uploadedByMachine } : {}),
              voice_meta: att.voiceMeta ? { ...att.voiceMeta } : null,
            })),
            signal,
          });
          if (res.ok && res.status !== "delivered" && !res.already_delivered) {
            const patched = await this.store.patchItem(current.id, {
              status: "sending",
              nativeBackgroundManaged: true,
              statusReason: undefined,
              lastError: undefined,
              lastAttemptMachine: nativeTargetMachine ?? availability.activeMachine ?? null,
              attemptCount: current.attemptCount + 1,
              updatedAtMs: this.now(),
            });
            if (!patched) {
              try {
                await this.adapter.cancelAndroidBackgroundTask?.(current.id);
              } catch {
                // ignore cancel errors
              }
              return { ...res, _cancelledDuringDispatch: true as const };
            }
            await this.notifyItemsChanged();
          }
          return res;
        });

        if (dispatchRes.ok) {
          if ("_cancelledDuringDispatch" in dispatchRes && dispatchRes._cancelledDuringDispatch) {
            return "delivered";
          }
          if (dispatchRes.status === "delivered" || dispatchRes.already_delivered) {
            await this.reconcileNativeBackgroundTasks();
            return "delivered";
          }
          return "blocked_wait";
        }

        if (!dispatchRes.unsupported) {
          const dispatchErr = Object.assign(
            new Error(dispatchRes.errorMessage || dispatchRes.errorCode || "提交后台上传失败"),
            { status: dispatchRes.status, code: dispatchRes.errorCode }
          );
          const classified = classifyOutboxError(dispatchErr);
          if (classified.kind === "abort") {
            return "blocked_wait";
          }
          if (classified.kind === "permanent_4xx") {
            await this.markItemFailed(current.id, classified.message, false);
            return "failed";
          }
          await this.store.patchItem(current.id, {
            status: "queued",
            nativeBackgroundManaged: false,
            statusReason: "后台上传暂未启动，待网络恢复自动重试",
            lastError: classified.message,
            updatedAtMs: this.now(),
          });
          await this.notifyItemsChanged();
          return "blocked_wait";
        }
        // unsupported === true -> fall through smoothly to legacy JS-driven Stage A uploadAndroidVault
      }

      // Stage A: Upload attachments with batch-level atomic machine pinning.
      const pendingIndices = current.attachments
        .map((att, idx) => (!att.uploadedFileId ? idx : -1))
        .filter((idx) => idx >= 0);

      if (pendingIndices.length > 0) {
        if (current.status !== "sending") {
          const uploadingCheckpoint = await this.store.patchItem(current.id, {
            status: "sending",
            nativeBackgroundManaged: false,
            statusReason: undefined,
            lastError: undefined,
            updatedAtMs: this.now(),
          });
          if (!uploadingCheckpoint) {
            return "delivered";
          }
          current = uploadingCheckpoint;
          await this.notifyItemsChanged();
        }

        const uploadBatchController = new AbortController();
        const onOuterAbort = () => uploadBatchController.abort();
        signal.addEventListener("abort", onOuterAbort, { once: true });

        try {
          let remainingIndices = pendingIndices;
          const totalUploadCount = pendingIndices.length;

          // For machine-agnostic targets without a pinned machine yet, upload attachment #1 first
          // to discover and pin `handled_by_machine` for the entire batch.
          if (!batchTargetMachine) {
            const firstIdx = pendingIndices[0];
            const firstAtt = current.attachments[firstIdx];
            const res = await this.uploadSingleAttachment(
              current,
              firstAtt,
              current.scope,
              undefined,
              1,
              totalUploadCount,
              uploadBatchController.signal
            );
            batchTargetMachine =
              res.handled_by_machine?.trim() || availability.activeMachine || undefined;
            current = await this.persistAttachmentUploaded(current.id, firstAtt.id, res, batchTargetMachine) ?? current;
            remainingIndices = pendingIndices.slice(1);
          }

          if (remainingIndices.length > 0) {
            const pinnedMachine = batchTargetMachine;
            const indexOffset = totalUploadCount - remainingIndices.length;
            const uploadPromises = remainingIndices.map(async (idx, pos) => {
              const att = current.attachments[idx];
              const res = await this.uploadSingleAttachment(
                current,
                att,
                current.scope,
                pinnedMachine,
                indexOffset + pos + 1,
                totalUploadCount,
                uploadBatchController.signal
              );
              await this.persistAttachmentUploaded(
                current.id,
                att.id,
                res,
                pinnedMachine || res.handled_by_machine?.trim()
              );
            });

            const results = await Promise.allSettled(uploadPromises);
            const firstRejected = results.find(
              (r): r is PromiseRejectedResult => r.status === "rejected"
            );
            if (firstRejected) {
              uploadBatchController.abort();
              throw firstRejected.reason;
            }
            current = (await this.store.getItem(current.id)) ?? current;
          }
        } catch (uploadErr) {
          uploadBatchController.abort();
          this.emitUploadProgress(null, current);
          const classified = classifyOutboxError(uploadErr);
          if (classified.kind === "abort") {
            const stillExists = await this.store.getItem(current.id);
            if (stillExists && stillExists.status === "sending") {
              await this.store.patchItem(current.id, {
                status: "queued",
                nativeBackgroundManaged: false,
                updatedAtMs: this.now(),
              });
              await this.notifyItemsChanged();
            }
            return "blocked_wait";
          }
          if (
            classified.kind === "target_machine_offline" ||
            classified.kind === "no_online_bridge"
          ) {
            await this.resetUploadedAttachmentsAndRequeue(
              current.id,
              "电脑暂离线，待上线后重新上传发送"
            );
            return "blocked_wait";
          }
          if (classified.kind === "uploaded_file_not_found") {
            await this.store.patchItem(current.id, (prev) => ({
              ...prev,
              attachments: resetAttachmentsUploadedState(prev.attachments),
              updatedAtMs: this.now(),
            }));
            if (uploadedFileNotFoundRetries < 1) {
              uploadedFileNotFoundRetries += 1;
              continue;
            }
            await this.markItemFailed(current.id, "附件缓存失效，重传后仍失败，请重试", false);
            return "failed";
          }
          if (classified.kind === "permanent_4xx") {
            await this.markItemFailed(current.id, classified.message, false);
            return "failed";
          }
          // Transient error during upload (sendMessage has not been invoked yet): safe to stay queued.
          await this.store.patchItem(current.id, {
            status: "queued",
            nativeBackgroundManaged: false,
            statusReason: "附件上传中断，待网络恢复自动重试",
            lastError: classified.message,
            updatedAtMs: this.now(),
          });
          await this.notifyItemsChanged();
          return "blocked_wait";
        } finally {
          signal.removeEventListener("abort", onOuterAbort);
        }
      }

      // Stage B: Deferred `@all` expansion for board posts right before sending.
      let effectiveMentions = current.mentions ? [...current.mentions] : undefined;
      let boardCoords: { machineId: string; boardId: string } | null = null;
      if (current.targetKind === "board") {
        boardCoords = resolveBoardCoordinates(current);
        if (!boardCoords) {
          await this.markItemFailed(current.id, "交流板目标地址无效，无法发送", false);
          return "failed";
        }
        if (hasAllMention(effectiveMentions)) {
          try {
            const expanded = await this.adapter.expandBoardAllMentions({
              machineId: boardCoords.machineId,
              boardId: boardCoords.boardId,
              entityId: current.targetEntityId,
              signal,
            });
            const cleanExpanded = Array.isArray(expanded)
              ? expanded.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean)
              : [];
            if (cleanExpanded.length === 0) {
              // Never swallow @all when board member list could not be fetched.
              await this.store.patchItem(current.id, {
                status: "queued",
                statusReason: "暂未获取到交流板成员列表，保留 @all 待重试",
                updatedAtMs: this.now(),
              });
              await this.notifyItemsChanged();
              return "blocked_wait";
            }
            effectiveMentions = mergeExpandedMentions(effectiveMentions || [], cleanExpanded);
          } catch (expandErr) {
            const classified = classifyOutboxError(expandErr);
            if (classified.kind === "abort") {
              return "blocked_wait";
            }
            if (classified.kind === "permanent_4xx") {
              await this.markItemFailed(current.id, classified.message, false);
              return "failed";
            }
            await this.store.patchItem(current.id, {
              status: "queued",
              statusReason: "等待获取交流板成员列表以展开 @all",
              lastError: classified.message,
              updatedAtMs: this.now(),
            });
            await this.notifyItemsChanged();
            return "blocked_wait";
          }
        }
      }

      // Stage C: Backfill uploaded voice `file_id` into `meta.voice.file_id`.
      const fileIds = current.attachments
        .map((a) => a.uploadedFileId)
        .filter((fid): fid is string => typeof fid === "string" && fid.trim().length > 0);
      const effectiveMeta = buildEffectiveMetaWithVoice(current, current.attachments);
      // Pin target machine only for directed entities or batches that uploaded attachments to a specific machine.
      const sendTargetMachine = batchTargetMachine || fixedTargetMachine || undefined;
      const recordedAttemptMachine =
        sendTargetMachine ?? availability.activeMachine ?? null;

      // Stage D: Persist `"sending"` checkpoint BEFORE issuing send RPC (Fail-Closed on crash/kill).
      const stillPresent = await this.store.patchItem(current.id, {
        status: "sending",
        statusReason: undefined,
        lastError: undefined,
        lastAttemptMachine: recordedAttemptMachine,
        attemptCount: current.attemptCount + 1,
        updatedAtMs: this.now(),
      });
      if (!stillPresent) {
        return "delivered";
      }
      current = stillPresent;
      await this.notifyItemsChanged();

      try {
        if (current.targetKind === "board" && boardCoords) {
          const resp = await this.adapter.postBoardMessage({
            machineId: boardCoords.machineId,
            boardId: boardCoords.boardId,
            body: current.body,
            mentions: effectiveMentions,
            fileIds: fileIds.length > 0 ? fileIds : undefined,
            contextRefs: current.contextRefs,
            clientPostId: current.dedupeKey,
            meta: effectiveMeta,
            targetMachine: sendTargetMachine,
            signal,
          });
          const respObj =
            resp && typeof resp === "object"
              ? (resp as { post?: BoardPostItem; handledByMachine?: string })
              : undefined;
          await this.finalizeDelivered(current, {
            post: respObj?.post,
            confirmedViaReconcile: false,
            handledByMachine: respObj?.handledByMachine || sendTargetMachine,
          });
          return "delivered";
        }

        const resp = await this.adapter.sendMessage({
          targetEntityId: current.targetEntityId,
          body: current.body,
          dedupeKey: current.dedupeKey,
          recipients: current.recipients,
          inReplyTo: current.inReplyTo,
          fileIds: fileIds.length > 0 ? fileIds : undefined,
          bundleRef: current.bundleRef ?? undefined,
          contextRefs: current.contextRefs,
          deliveryMode: current.deliveryMode,
          meta: effectiveMeta,
          targetMachine: sendTargetMachine,
          signal,
        });
        await this.finalizeDelivered(current, {
          message: resp?.message,
          confirmedViaReconcile: false,
          handledByMachine: resp?.handledByMachine || sendTargetMachine,
        });
        return "delivered";
      } catch (sendErr) {
        const classified = classifyOutboxError(sendErr);

        if (classified.kind === "duplicate_already_delivered") {
          await this.finalizeDelivered(current, {
            confirmedViaReconcile: true,
            handledByMachine: sendTargetMachine,
          });
          return "delivered";
        }

        if (classified.kind === "uploaded_file_not_found") {
          const hasUnrecoverableRemoteOnly = current.attachments.some(
            (att) =>
              !att.vaultId &&
              !att.blobKey &&
              !(
                this.adapter.fetchRemoteForwardBlob &&
                Boolean(sanitizeRemoteForwardSource(att.remoteSource))
              )
          );
          if (hasUnrecoverableRemoteOnly) {
            await this.markItemFailed(
              current.id,
              "原消息附件缓存已过期，请重新选择附件发送",
              false
            );
            return "failed";
          }
          await this.store.patchItem(current.id, (prev) => ({
            ...prev,
            attachments: resetAttachmentsUploadedState(prev.attachments),
            status: "queued",
            statusReason: "附件缓存失效，正在重新上传",
            updatedAtMs: this.now(),
          }));
          if (uploadedFileNotFoundRetries < 1) {
            uploadedFileNotFoundRetries += 1;
            continue;
          }
          await this.markItemFailed(current.id, "附件缓存失效，重传后仍未找到，请重试", false);
          return "failed";
        }

        if (
          classified.kind === "target_machine_offline" ||
          classified.kind === "no_online_bridge"
        ) {
          await this.resetUploadedAttachmentsAndRequeue(
            current.id,
            "电脑暂离线，待上线自动发送"
          );
          return "blocked_wait";
        }

        if (classified.kind === "permanent_4xx") {
          await this.markItemFailed(current.id, classified.message, false);
          return "failed";
        }

        if (classified.kind === "abort") {
          const check = await this.store.getItem(current.id);
          if (!check) return "delivered";
          await this.store.patchItem(current.id, {
            status: "uncertain",
            statusReason: "发送中断，待上线核实投递结果",
            updatedAtMs: this.now(),
          });
          await this.notifyItemsChanged();
          return "uncertain_hold";
        }

        // Fail-closed: send RPC outcome unknown -> transition to `"uncertain"` (never raw retry).
        await this.store.patchItem(current.id, {
          status: "uncertain",
          statusReason: "网络波动，待上线核实是否已送达",
          lastError: classified.message,
          updatedAtMs: this.now(),
        });
        await this.notifyItemsChanged();
        return "uncertain_hold";
      }
    }

    return "failed";
  }

  private async persistAttachmentUploaded(
    itemId: string,
    attachmentId: string,
    uploaded: OutboxUploadedFileResult,
    machineId?: string
  ): Promise<OutboxItem | null> {
    return this.store.patchItem(itemId, (prev) => ({
      ...prev,
      attachments: prev.attachments.map((att) =>
        att.id === attachmentId
          ? {
              ...att,
              storageKind: "remote_uploaded" as const,
              uploadedFileId: uploaded.file_id,
              uploadedByMachine: machineId || uploaded.handled_by_machine?.trim() || undefined,
              uploadedMeta: {
                name: uploaded.name || att.name,
                mime_type: uploaded.mime_type || att.mimeType,
                bytes: uploaded.bytes ?? att.sizeBytes,
                preview_url: uploaded.preview_url,
                sha256: uploaded.sha256,
              },
            }
          : att
      ),
      updatedAtMs: this.now(),
    }));
  }
}

export function createOutboxEngine(
  store: OutboxStore,
  adapter: OutboxTransportAdapter,
  options?: OutboxEngineOptions
): OutboxEngine {
  return new OutboxEngine(store, adapter, options);
}
