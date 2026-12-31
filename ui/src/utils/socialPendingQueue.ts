import type { CleanMessageView } from "../api/types.ts";
import { FRIEND_MAX_UPLOAD_BYTES } from "./chunkedUpload.ts";
import {
  generateOutboxDedupeKey,
  sanitizeRemoteForwardSource,
  type OutboxRemoteForwardSource,
} from "./outboxStore.ts";

export interface SocialPendingAttachmentInput {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  role?: "attachment" | "voice";
  localFile?: Blob | File;
  remoteSource?: OutboxRemoteForwardSource;
  uploadedFileId?: string;
  previewUrl?: string;
}

export interface SocialPendingJobInput {
  entityId: string;
  body: string;
  inReplyTo?: string | null;
  sticker?: { id: string; label: string; data_url: string } | null;
  voice?: { duration_ms?: number; mime_type?: string; name?: string } | null;
  attachments?: SocialPendingAttachmentInput[];
  selfUid?: string | null;
  senderDisplayTitle?: string;
  platformName?: string;
}

export interface SocialPendingJobState {
  tempMsgId: string;
  dedupeKey: string;
  entityId: string;
  status: "sending" | "failed";
  error?: string;
  createdAtMs: number;
}

export interface SocialPendingQueueAdapter {
  fetchRemoteBlob: (
    source: OutboxRemoteForwardSource,
    att: SocialPendingAttachmentInput,
    signal: AbortSignal
  ) => Promise<File | Blob>;
  uploadSocialAttachment: (
    file: Blob | File,
    name: string,
    entityId: string,
    signal: AbortSignal
  ) => Promise<{ file_id: string; name?: string; mime_type?: string; bytes?: number }>;
  sendFriendMessage: (params: {
    entity_id: string;
    body: string;
    file_ids: string[];
    in_reply_to: string | null;
    sticker: { id: string; label: string; data_url: string } | null;
    voice: { duration_ms?: number; mime_type?: string; file_id?: string; name?: string } | null;
    dedupe_key: string;
    signal?: AbortSignal;
  }) => Promise<{ msg_id: string; message?: CleanMessageView }>;
  onUpsertOptimisticMessage: (entityId: string, msg: CleanMessageView) => void;
  onReplaceOptimisticMessage: (
    entityId: string,
    tempMsgId: string,
    finalMsg: CleanMessageView
  ) => void;
  onRemoveOptimisticMessage: (entityId: string, tempMsgId: string) => void;
  onDiscardStagedAttachment?: (fileId: string) => void;
  onClearStagedAttachments?: () => void;
  onJobError?: (entityId: string, errorMessage: string) => void;
}

interface InternalSocialJob {
  tempMsgId: string;
  dedupeKey: string;
  entityId: string;
  body: string;
  inReplyTo: string | null;
  sticker: { id: string; label: string; data_url: string } | null;
  voice: { duration_ms?: number; mime_type?: string; name?: string } | null;
  attachments: SocialPendingAttachmentInput[];
  selfUid: string;
  senderDisplayTitle: string;
  platformName: string;
  status: "queued" | "sending" | "failed";
  error?: string;
  createdAtMs: number;
  ownedBlobUrls: string[];
}

export const SOCIAL_PENDING_MSG_PREFIX = "social_pending_";

export function isSocialPendingMessageId(msgId?: string | null): boolean {
  return typeof msgId === "string" && msgId.startsWith(SOCIAL_PENDING_MSG_PREFIX);
}

function revokeUrlSafely(url?: string | null): void {
  if (!url || !url.startsWith("blob:")) return;
  try {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  } catch {
    // ignore revoke errors
  }
}

function isAbortLikeError(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: unknown }).name === "AbortError");
}

function buildOptimisticSocialMessage(
  job: InternalSocialJob,
  status: "sending" | "failed",
  statusNote?: string
): CleanMessageView {
  const meta: Record<string, unknown> = {
    dedupe_key: job.dedupeKey,
    social_pending: true,
    ...(statusNote ? { social_pending_note: statusNote } : {}),
    ...(job.error ? { social_pending_error: job.error } : {}),
  };
  if (job.sticker) {
    meta.sticker = { ...job.sticker };
  }
  if (job.voice) {
    meta.voice = { ...job.voice };
  }
  if (job.attachments.length > 0) {
    meta.attachments = job.attachments.map((att) => ({
      file_id: att.uploadedFileId || att.id,
      name: att.name,
      mime_type: att.mimeType,
      bytes: att.sizeBytes,
      ...(att.previewUrl ? { url: att.previewUrl, preview_url: att.previewUrl } : {}),
    }));
  }
  return {
    msg_id: job.tempMsgId,
    dedupe_key: job.dedupeKey,
    target_entity: job.entityId,
    from_peer: job.selfUid || "self",
    from_machine: job.platformName,
    origin_kind: "human_owner",
    is_self: true,
    sender_uid: job.selfUid || undefined,
    social_receipt: status,
    created_at_ms: job.createdAtMs,
    op: "dm_msg",
    recipients: [],
    in_reply_to: job.inReplyTo,
    body: job.body,
    meta,
    sender_display: {
      title: job.senderDisplayTitle || "我",
      host: "social",
      machine_id: "",
    },
    states:
      status === "failed"
        ? [
            {
              msg_id: job.tempMsgId,
              target_entity: job.entityId,
              from_peer: job.selfUid || "self",
              reporter_peer: job.selfUid || "self",
              stage: 1,
              stage_name: "failed_before_send",
              ack_seq: 1,
              result: "failed",
              note: job.error || "发送失败",
              meta: { failed_before_send: true },
              updated_at_ms: Date.now(),
            },
          ]
        : [],
  };
}

/**
 * Pure in-memory non-blocking FIFO sending queue for external E2EE friend chats (`dm:*` / `room:*`).
 *
 * Security invariant: NEVER persists friend plaintext, blobs, or metadata to localStorage,
 * IndexedDB, bridge SQLite, or Android NativeOutboxFileVault. Calling `clearAll()` immediately
 * aborts all in-flight transfers, discards all memory references, and revokes all preview ObjectURLs.
 */
export class SocialPendingQueue {
  private readonly adapter: SocialPendingQueueAdapter;
  private readonly jobsById = new Map<string, InternalSocialJob>();
  private readonly entityOrder = new Map<string, string[]>();
  private readonly activeEntityLoops = new Map<string, Promise<void>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private generation = 0;

  constructor(adapter: SocialPendingQueueAdapter) {
    this.adapter = adapter;
  }

  enqueue(input: SocialPendingJobInput): SocialPendingJobState {
    const tempMsgId = generateOutboxDedupeKey("social_pending");
    const dedupeKey = generateOutboxDedupeKey("catlink_dm");
    const createdAtMs = Date.now();
    const ownedBlobUrls: string[] = [];
    const attachments: SocialPendingAttachmentInput[] = (input.attachments || []).map((att) => {
      let previewUrl = att.previewUrl;
      if (
        !previewUrl &&
        att.localFile &&
        att.role !== "voice" &&
        /^image\//i.test(att.mimeType || "") &&
        !/svg/i.test(att.mimeType || "") &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function"
      ) {
        try {
          previewUrl = URL.createObjectURL(att.localFile);
          ownedBlobUrls.push(previewUrl);
        } catch {
          previewUrl = undefined;
        }
      } else if (previewUrl && previewUrl.startsWith("blob:")) {
        // Clone owned lifecycle only if created here; caller-owned composer previews are already revoked by consume
      }
      return {
        ...att,
        ...(previewUrl ? { previewUrl } : {}),
      };
    });

    const job: InternalSocialJob = {
      tempMsgId,
      dedupeKey,
      entityId: input.entityId,
      body: input.body,
      inReplyTo: input.inReplyTo ?? null,
      sticker: input.sticker ? { ...input.sticker } : null,
      voice: input.voice ? { ...input.voice } : null,
      attachments,
      selfUid: (input.selfUid || "self").trim() || "self",
      senderDisplayTitle: input.senderDisplayTitle || "我",
      platformName: input.platformName || "web",
      status: "queued",
      createdAtMs,
      ownedBlobUrls,
    };

    this.jobsById.set(tempMsgId, job);
    const list = this.entityOrder.get(job.entityId) || [];
    list.push(tempMsgId);
    this.entityOrder.set(job.entityId, list);

    this.adapter.onUpsertOptimisticMessage(
      job.entityId,
      buildOptimisticSocialMessage(
        job,
        "sending",
        job.attachments.length > 0 ? "正在加密准备附件..." : "发送中..."
      )
    );

    void this.pumpEntity(job.entityId);

    return {
      tempMsgId,
      dedupeKey,
      entityId: job.entityId,
      status: "sending",
      createdAtMs,
    };
  }

  hasJob(tempMsgId: string): boolean {
    return this.jobsById.has(tempMsgId);
  }

  listJobs(entityId?: string): SocialPendingJobState[] {
    const out: SocialPendingJobState[] = [];
    for (const job of this.jobsById.values()) {
      if (entityId && job.entityId !== entityId) continue;
      out.push({
        tempMsgId: job.tempMsgId,
        dedupeKey: job.dedupeKey,
        entityId: job.entityId,
        status: job.status === "failed" ? "failed" : "sending",
        error: job.error,
        createdAtMs: job.createdAtMs,
      });
    }
    return out;
  }

  retry(tempMsgId: string): boolean {
    const job = this.jobsById.get(tempMsgId);
    if (!job || job.status !== "failed") return false;
    job.status = "queued";
    job.error = undefined;
    job.dedupeKey = generateOutboxDedupeKey("catlink_dm");
    this.adapter.onUpsertOptimisticMessage(
      job.entityId,
      buildOptimisticSocialMessage(
        job,
        "sending",
        job.attachments.length > 0 ? "正在重新加密上传..." : "正在重发..."
      )
    );
    void this.pumpEntity(job.entityId);
    return true;
  }

  cancel(tempMsgId: string): boolean {
    const job = this.jobsById.get(tempMsgId);
    if (!job) return false;
    const controller = this.abortControllers.get(tempMsgId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(tempMsgId);
    }
    this.jobsById.delete(tempMsgId);
    const list = this.entityOrder.get(job.entityId);
    if (list) {
      const filtered = list.filter((id) => id !== tempMsgId);
      if (filtered.length === 0) {
        this.entityOrder.delete(job.entityId);
      } else {
        this.entityOrder.set(job.entityId, filtered);
      }
    }
    for (const att of job.attachments) {
      if (att.uploadedFileId) {
        this.adapter.onDiscardStagedAttachment?.(att.uploadedFileId);
      }
      att.localFile = undefined;
    }
    for (const url of job.ownedBlobUrls) {
      revokeUrlSafely(url);
    }
    job.ownedBlobUrls.length = 0;
    this.adapter.onRemoveOptimisticMessage(job.entityId, tempMsgId);
    return true;
  }

  /**
   * Reconciles and removes any matching pending optimistic job when a realtime push confirms
   * the message has already arrived from the social relay (prevents duplicate bubbles or stale failure overlay).
   */
  reconcileDeliveredByDedupeKey(
    entityId: string,
    dedupeKey?: string | null,
    finalMsg?: CleanMessageView
  ): boolean {
    const cleanKey = typeof dedupeKey === "string" ? dedupeKey.trim() : "";
    if (!cleanKey) return false;
    let matchedJob: InternalSocialJob | null = null;
    for (const job of this.jobsById.values()) {
      if (job.dedupeKey === cleanKey && (!entityId || job.entityId === entityId)) {
        matchedJob = job;
        break;
      }
    }
    if (!matchedJob) return false;
    const controller = this.abortControllers.get(matchedJob.tempMsgId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(matchedJob.tempMsgId);
    }
    this.jobsById.delete(matchedJob.tempMsgId);
    const list = this.entityOrder.get(matchedJob.entityId);
    if (list) {
      const filtered = list.filter((id) => id !== matchedJob!.tempMsgId);
      if (filtered.length === 0) {
        this.entityOrder.delete(matchedJob.entityId);
      } else {
        this.entityOrder.set(matchedJob.entityId, filtered);
      }
    }
    for (const att of matchedJob.attachments) {
      if (att.uploadedFileId) {
        this.adapter.onDiscardStagedAttachment?.(att.uploadedFileId);
      }
      att.localFile = undefined;
    }
    for (const url of matchedJob.ownedBlobUrls) {
      revokeUrlSafely(url);
    }
    matchedJob.ownedBlobUrls.length = 0;
    if (finalMsg) {
      this.adapter.onReplaceOptimisticMessage(matchedJob.entityId, matchedJob.tempMsgId, finalMsg);
    } else {
      this.adapter.onRemoveOptimisticMessage(matchedJob.entityId, matchedJob.tempMsgId);
    }
    return true;
  }

  clearAll(): void {
    this.generation += 1;
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
    for (const job of this.jobsById.values()) {
      for (const att of job.attachments) {
        if (att.uploadedFileId) {
          this.adapter.onDiscardStagedAttachment?.(att.uploadedFileId);
        }
        att.localFile = undefined;
      }
      for (const url of job.ownedBlobUrls) {
        revokeUrlSafely(url);
      }
      job.ownedBlobUrls.length = 0;
    }
    this.jobsById.clear();
    this.entityOrder.clear();
    this.adapter.onClearStagedAttachments?.();
  }

  private pumpEntity(entityId: string): Promise<void> {
    const existing = this.activeEntityLoops.get(entityId);
    if (existing) return existing;
    const runGeneration = this.generation;
    const loop = (async () => {
      while (runGeneration === this.generation) {
        const order = this.entityOrder.get(entityId) || [];
        const nextId = order.find((id) => {
          const j = this.jobsById.get(id);
          return j && j.status === "queued";
        });
        if (!nextId) break;
        const job = this.jobsById.get(nextId);
        if (!job) continue;
        await this.executeJob(job, runGeneration);
      }
    })().finally(() => {
      if (this.activeEntityLoops.get(entityId) === loop) {
        this.activeEntityLoops.delete(entityId);
      }
    });
    this.activeEntityLoops.set(entityId, loop);
    return loop;
  }

  private async executeJob(job: InternalSocialJob, runGeneration: number): Promise<void> {
    if (runGeneration !== this.generation || !this.jobsById.has(job.tempMsgId)) return;
    job.status = "sending";
    const controller = new AbortController();
    this.abortControllers.set(job.tempMsgId, controller);

    try {
      const uploadedFileIds: string[] = [];
      const totalAtts = job.attachments.length;
      for (let idx = 0; idx < totalAtts; idx += 1) {
        if (controller.signal.aborted || runGeneration !== this.generation) {
          throw Object.assign(new Error("操作已取消"), { name: "AbortError" });
        }
        const att = job.attachments[idx];
        if (att.uploadedFileId) {
          uploadedFileIds.push(att.uploadedFileId);
          continue;
        }
        let blobToUpload: Blob | File | undefined = att.localFile;
        if (!blobToUpload && att.remoteSource) {
          const safeRemote = sanitizeRemoteForwardSource(att.remoteSource);
          if (!safeRemote) {
            throw new Error(`待转发附件「${att.name}」地址无效，已安全拒绝`);
          }
          this.adapter.onUpsertOptimisticMessage(
            job.entityId,
            buildOptimisticSocialMessage(
              job,
              "sending",
              totalAtts > 1 ? `正在拉取附件 (${idx + 1}/${totalAtts})...` : "正在拉取待转发附件..."
            )
          );
          blobToUpload = await this.adapter.fetchRemoteBlob(
            safeRemote,
            att,
            controller.signal
          );
          if (blobToUpload.size > FRIEND_MAX_UPLOAD_BYTES) {
            throw new Error(
              `好友端到端加密单文件上限 32 MiB，「${att.name}」超出限额，请改发至文件传输助手`
            );
          }
          // Keep in memory only for retry within this session; purged on completion or clearAll()
          att.localFile = blobToUpload;
        }
        if (!blobToUpload) {
          throw new Error(`附件「${att.name}」缺少数据源，请重新选择`);
        }
        if (blobToUpload.size > FRIEND_MAX_UPLOAD_BYTES) {
          throw new Error(
            `好友端到端加密单文件上限 32 MiB，「${att.name}」超出限额，请改发至文件传输助手`
          );
        }
        this.adapter.onUpsertOptimisticMessage(
          job.entityId,
          buildOptimisticSocialMessage(
            job,
            "sending",
            totalAtts > 1 ? `正在加密上传 (${idx + 1}/${totalAtts})...` : "正在加密上传附件..."
          )
        );
        const uploaded = await this.adapter.uploadSocialAttachment(
          blobToUpload,
          att.name,
          job.entityId,
          controller.signal
        );
        att.uploadedFileId = uploaded.file_id;
        uploadedFileIds.push(uploaded.file_id);
      }

      if (controller.signal.aborted || runGeneration !== this.generation) {
        throw Object.assign(new Error("操作已取消"), { name: "AbortError" });
      }

      const effectiveVoice =
        job.voice && uploadedFileIds.length === 1
          ? { ...job.voice, file_id: uploadedFileIds[0] }
          : job.voice;

      const res = await this.adapter.sendFriendMessage({
        entity_id: job.entityId,
        body: job.body,
        file_ids: uploadedFileIds,
        in_reply_to: job.inReplyTo,
        sticker: job.sticker,
        voice: effectiveVoice,
        dedupe_key: job.dedupeKey,
        signal: controller.signal,
      });

      if (runGeneration !== this.generation || !this.jobsById.has(job.tempMsgId)) return;

      const finalMsg: CleanMessageView = res.message
        ? {
            ...res.message,
            in_reply_to: res.message.in_reply_to || job.inReplyTo || null,
          }
        : {
            msg_id: res.msg_id,
            dedupe_key: job.dedupeKey,
            target_entity: job.entityId,
            from_peer: job.selfUid,
            from_machine: job.platformName,
            origin_kind: "human_owner",
            is_self: true,
            sender_uid: job.selfUid,
            social_receipt: "sent",
            created_at_ms: job.createdAtMs,
            op: "dm_msg",
            recipients: [],
            in_reply_to: job.inReplyTo,
            body: job.body,
            meta: {
              ...(job.sticker ? { sticker: job.sticker } : {}),
              ...(effectiveVoice ? { voice: effectiveVoice } : {}),
            },
            sender_display: {
              title: job.senderDisplayTitle,
              host: "social",
              machine_id: "",
            },
            states: [],
          };

      this.jobsById.delete(job.tempMsgId);
      const list = this.entityOrder.get(job.entityId);
      if (list) {
        const remaining = list.filter((id) => id !== job.tempMsgId);
        if (remaining.length === 0) {
          this.entityOrder.delete(job.entityId);
        } else {
          this.entityOrder.set(job.entityId, remaining);
        }
      }
      for (const att of job.attachments) {
        att.localFile = undefined;
      }
      for (const url of job.ownedBlobUrls) {
        revokeUrlSafely(url);
      }
      job.ownedBlobUrls.length = 0;

      this.adapter.onReplaceOptimisticMessage(job.entityId, job.tempMsgId, finalMsg);
    } catch (err) {
      if (
        isAbortLikeError(err) ||
        runGeneration !== this.generation ||
        !this.jobsById.has(job.tempMsgId)
      ) {
        return;
      }
      const errMsg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "发送失败，请点击重试";
      job.status = "failed";
      job.error = errMsg;
      this.adapter.onUpsertOptimisticMessage(
        job.entityId,
        buildOptimisticSocialMessage(job, "failed")
      );
      this.adapter.onJobError?.(job.entityId, errMsg);
    } finally {
      if (this.abortControllers.get(job.tempMsgId) === controller) {
        this.abortControllers.delete(job.tempMsgId);
      }
    }
  }
}

export function createSocialPendingQueue(adapter: SocialPendingQueueAdapter): SocialPendingQueue {
  return new SocialPendingQueue(adapter);
}
