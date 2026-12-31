import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { writeThumbToDiskCache } from "../utils/thumbDiskCache";
import {
  sanitizeOutgoingMetaContextRefs,
  stripContextRefPreviewItems,
} from "../utils/messagePreview";
import type { CatLinkGatewayClient } from "../api/client";
import {
  ackAndroidBackgroundOutboxTask,
  cancelAndroidBackgroundOutboxTask,
  deleteAndroidOutboxVaultFile,
  dispatchAndroidBackgroundOutboxTask,
  getAndroidOutboxVaultStats,
  listAndroidBackgroundOutboxTasks,
  reconcileAndroidOutboxVault,
  stageBlobToAndroidOutboxVault,
  supportsAndroidBackgroundOutboxDispatch,
  supportsAndroidNativeOutboxVault,
  uploadAndroidOutboxVaultFile,
  type AndroidBackgroundOutboxTask,
} from "../api/platform";
import type {
  BoardPostItem,
  BundleRef,
  ContextReference,
  DirectoryEntity,
  UploadProgressSnapshot,
} from "../api/types";
import {
  evaluateTargetAvailability,
  extractEntityMachineId,
  isSocialEntityId,
  type MachinePresenceState,
} from "../utils/machinePresence";
import {
  createOutboxEngine,
  type OutboxDeliveredEvent,
  type OutboxEngine,
  type OutboxTransportAdapter,
} from "../utils/outboxEngine";
import {
  generateOutboxDedupeKey,
  outboxStore,
  sanitizeRemoteForwardSource,
  type OutboxAttachmentRef,
  type OutboxItem,
  type OutboxRemoteForwardSource,
  type OutboxTargetKind,
} from "../utils/outboxStore";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  buildDeterministicOutboxClientUploadId,
  deleteEphemeralOutboxBlob,
  getEphemeralOutboxBlob,
  registerEphemeralOutboxBlob,
  shouldRejectAndroidVaultIdbFallback,
} from "../utils/chunkedUpload";

export interface UseOutboxControllerParams {
  clientRef: React.MutableRefObject<CatLinkGatewayClient | null>;
  authToken: string;
  connected: boolean;
  socialConnected: boolean;
  machinePresence: MachinePresenceState;
  entities: DirectoryEntity[];
  machineNames?: Record<string, string>;
  getThumbCacheScope?: () => string | null;
  createThumbnailBlob?: (blob: Blob, mimeType: string) => Promise<Blob | null>;
  fetchRemoteForwardBlob?: (params: {
    attachment: OutboxAttachmentRef;
    item: OutboxItem;
    fileIndex: number;
    fileCount: number;
    signal?: AbortSignal;
  }) => Promise<Blob>;
  onItemDelivered: (ev: OutboxDeliveredEvent) => void;
  onUploadProgress?: (progress: UploadProgressSnapshot | null, item: OutboxItem) => void;
  onToast?: (msg: string) => void;
}

export interface EnqueueOutboxAttachmentInput {
  role: "attachment" | "voice";
  name: string;
  mimeType: string;
  sizeBytes: number;
  blob?: Blob;
  vaultId?: string;
  voiceMeta?: { duration_ms: number; mime_type: string; name: string };
  uploadedFileId?: string;
  uploadedByMachine?: string;
  uploadedMeta?: {
    name: string;
    mime_type?: string;
    bytes: number;
    preview_url?: string;
    sha256?: string;
  };
  remoteSource?: OutboxRemoteForwardSource;
}

export interface EnqueueOutboxMessageParams {
  targetEntityId: string;
  targetKind: OutboxTargetKind;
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
  attachments?: EnqueueOutboxAttachmentInput[];
  initialStatus?: "queued" | "uncertain";
  initialError?: string;
  statusReason?: string;
  dedupeKey?: string;
  lastAttemptMachine?: string | null;
}

export interface OutboxController {
  items: OutboxItem[];
  itemsByEntity: Record<string, OutboxItem[]>;
  countsByEntity: Record<string, number>;
  uploadProgressByItemId: Record<string, UploadProgressSnapshot>;
  totalBytes: number;
  enqueueMessage: (params: EnqueueOutboxMessageParams) => Promise<OutboxItem>;
  flushAll: (reason?: string) => Promise<void>;
  flushEntity: (entityId: string) => Promise<void>;
  retryItem: (
    id: string,
    options?: { forceRotateDedupe?: boolean; retryOfMsgId?: string; nonBlocking?: boolean }
  ) => Promise<void>;
  retryMatchingDedupeKey: (
    entityId: string,
    dedupeKey?: string | null,
    retryOfMsgId?: string | null
  ) => Promise<boolean>;
  cancelItem: (id: string) => Promise<void>;
  reconcileNativeBackgroundTasks: () => Promise<void>;
  applyNativeBackgroundTask: (task: AndroidBackgroundOutboxTask) => Promise<void>;
  suppressDeliveredByMessage: (entityId: string, dedupeKey?: string | null) => void;
  dismissStaleByDedupeKey: (entityId: string, dedupeKey?: string | null) => void;
  getBlobForPreview: (blobKey: string) => Promise<Blob | null>;
  suppressedDedupeKeys: Set<string>;
}

function buildBoardFallbackBody(params: {
  body: string;
  mentions?: string[];
  fileIds?: string[];
  contextRefs?: ContextReference[];
}): string {
  const trimmed = params.body.trim();
  if (trimmed) return trimmed;
  const mentions = params.mentions || [];
  const fileCount = params.fileIds?.length ?? 0;
  const refCount = params.contextRefs?.length ?? 0;
  if (mentions.length > 0 && fileCount === 0 && refCount === 0) {
    return mentions
      .map((m) => (m.trim().toLowerCase() === "all" ? "@全体成员" : `@${m.trim()}`))
      .join(" ");
  }
  if (refCount > 0 && fileCount === 0) {
    return "（上下文引用）";
  }
  return "（附件消息）";
}

function collectActiveVaultIds(items: OutboxItem[]): string[] {
  const ids = new Set<string>();
  for (const item of items) {
    for (const att of item.attachments || []) {
      const vid = att.vaultId?.trim();
      if (vid) ids.add(vid);
    }
  }
  return Array.from(ids);
}

/**
 * Modular React controller wrapping OutboxEngine and persistent local storage
 * (IndexedDB + Android NativeOutboxFileVault) so App.tsx remains thin.
 */
export function useOutboxController({
  clientRef,
  authToken,
  connected,
  socialConnected,
  machinePresence,
  entities,
  machineNames,
  getThumbCacheScope,
  createThumbnailBlob,
  fetchRemoteForwardBlob,
  onItemDelivered,
  onUploadProgress,
  onToast,
}: UseOutboxControllerParams): OutboxController {
  const [rawItems, setRawItems] = useState<OutboxItem[]>([]);
  const [totalBytes, setTotalBytes] = useState<number>(0);
  const [suppressedDedupeKeys, setSuppressedDedupeKeys] = useState<Set<string>>(() => new Set());
  const [uploadProgressByItemId, setUploadProgressByItemId] = useState<
    Record<string, UploadProgressSnapshot>
  >({});

  const mountedRef = useRef(true);
  const authTokenRef = useRef(authToken);
  authTokenRef.current = authToken;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;
  const socialConnectedRef = useRef(socialConnected);
  socialConnectedRef.current = socialConnected;
  const machinePresenceRef = useRef(machinePresence);
  machinePresenceRef.current = machinePresence;
  const entitiesRef = useRef(entities);
  entitiesRef.current = entities;
  const machineNamesRef = useRef(machineNames);
  machineNamesRef.current = machineNames;
  const getThumbCacheScopeRef = useRef(getThumbCacheScope);
  getThumbCacheScopeRef.current = getThumbCacheScope;
  const createThumbnailBlobRef = useRef(createThumbnailBlob);
  createThumbnailBlobRef.current = createThumbnailBlob;
  const fetchRemoteForwardBlobRef = useRef(fetchRemoteForwardBlob);
  fetchRemoteForwardBlobRef.current = fetchRemoteForwardBlob;
  const onItemDeliveredRef = useRef(onItemDelivered);
  onItemDeliveredRef.current = onItemDelivered;
  const onUploadProgressRef = useRef(onUploadProgress);
  onUploadProgressRef.current = onUploadProgress;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const rawItemsRef = useRef<OutboxItem[]>(rawItems);
  rawItemsRef.current = rawItems;
  const suppressedSetRef = useRef<Set<string>>(suppressedDedupeKeys);
  suppressedSetRef.current = suppressedDedupeKeys;

  const bootReadyPromiseRef = useRef<Promise<void> | null>(null);

  const refreshTotalBytes = useCallback(async () => {
    try {
      const idbBytes = await outboxStore.getTotalBytes();
      const vaultStats = getAndroidOutboxVaultStats();
      const vaultBytes =
        vaultStats && typeof vaultStats.total_bytes === "number" && Number.isFinite(vaultStats.total_bytes)
          ? Math.max(0, vaultStats.total_bytes)
          : 0;
      const combined = Math.max(0, idbBytes) + vaultBytes;
      if (mountedRef.current) {
        setTotalBytes(combined);
      }
    } catch {
      // ignore storage estimation failures
    }
  }, []);

  const syncItemsFromStore = useCallback(
    (nextItems: OutboxItem[]) => {
      if (!mountedRef.current) return;
      rawItemsRef.current = nextItems;
      setRawItems(nextItems);
      void refreshTotalBytes();
    },
    [refreshTotalBytes]
  );

  const engineRef = useRef<OutboxEngine | null>(null);
  if (!engineRef.current) {
    const adapter: OutboxTransportAdapter = {
      evaluateAvailability(item) {
        const entity =
          entitiesRef.current.find((e) => e.entity_id === item.targetEntityId) ?? null;
        return evaluateTargetAvailability({
          entityId: item.targetEntityId,
          entity,
          connected: connectedRef.current,
          socialConnected: socialConnectedRef.current,
          presence: machinePresenceRef.current,
          machineNames: machineNamesRef.current,
        });
      },

      async uploadBlob({
        blob,
        name,
        mimeType,
        scope,
        targetMachine,
        blobKey,
        clientUploadId,
        onProgress,
        signal,
      }) {
        const client = clientRef.current;
        if (!client) {
          throw new Error("网关客户端尚未就绪");
        }
        const effectiveBlob =
          !blob.type && mimeType ? new Blob([blob], { type: mimeType }) : blob;
        const resolvedClientUploadId =
          clientUploadId?.trim() ||
          (blobKey ? buildDeterministicOutboxClientUploadId(blobKey) : undefined);
        const uploaded = await client.uploadFile(effectiveBlob, name, {
          scope,
          targetMachine,
          ...(resolvedClientUploadId ? { clientUploadId: resolvedClientUploadId } : {}),
          ...(onProgress ? { onProgress } : {}),
          signal,
        });
        return {
          file_id: uploaded.file_id,
          name: uploaded.name || name,
          mime_type: uploaded.mime_type || mimeType || blob.type || "application/octet-stream",
          bytes: uploaded.bytes ?? blob.size,
          preview_url: uploaded.preview_url,
          sha256: uploaded.sha256,
          handled_by_machine: uploaded.handled_by_machine,
        };
      },

      async fetchRemoteForwardBlob(params) {
        const fetcher = fetchRemoteForwardBlobRef.current;
        if (!fetcher) {
          throw new Error("当前环境不支持后台拉取待转发附件");
        }
        return fetcher(params);
      },

      async uploadAndroidVault({ vaultId, scope, targetMachine, includeThumb, signal }) {
        const token =
          authTokenRef.current.trim() || clientRef.current?.getAuthToken() || "";
        return uploadAndroidOutboxVaultFile(vaultId, {
          authToken: token,
          scope,
          targetMachine,
          includeThumb,
          clientUploadId: `outbox_${vaultId}`,
          signal,
        });
      },

      async dispatchAndroidBackgroundTask(params) {
        if (!supportsAndroidBackgroundOutboxDispatch()) {
          return { ok: false, unsupported: true };
        }
        const token =
          authTokenRef.current.trim() || clientRef.current?.getAuthToken() || "";
        const { signal, ...payload } = params;
        return dispatchAndroidBackgroundOutboxTask(payload, {
          authToken: token,
          signal,
        });
      },

      async listAndroidBackgroundTasks() {
        if (!supportsAndroidBackgroundOutboxDispatch()) {
          return { supported: false, tasks: [] };
        }
        const token =
          authTokenRef.current.trim() || clientRef.current?.getAuthToken() || "";
        return listAndroidBackgroundOutboxTasks({ authToken: token });
      },

      async cancelAndroidBackgroundTask(taskId) {
        if (!supportsAndroidBackgroundOutboxDispatch()) {
          return { ok: false, cancelled: false };
        }
        const token =
          authTokenRef.current.trim() || clientRef.current?.getAuthToken() || "";
        return cancelAndroidBackgroundOutboxTask(taskId, { authToken: token });
      },

      async ackAndroidBackgroundTask(taskId) {
        if (!supportsAndroidBackgroundOutboxDispatch()) {
          return false;
        }
        const token =
          authTokenRef.current.trim() || clientRef.current?.getAuthToken() || "";
        return ackAndroidBackgroundOutboxTask(taskId, { authToken: token });
      },

      async generateThumbnail(blob, mimeType) {
        if (!createThumbnailBlobRef.current) return null;
        return createThumbnailBlobRef.current(blob, mimeType);
      },

      async uploadThumbnail({ fileId, blob, targetMachine }) {
        const client = clientRef.current;
        if (!client) return false;
        const scope = getThumbCacheScopeRef.current?.() ?? null;
        if (scope) {
          void writeThumbToDiskCache(`/api/v1/files/${fileId}?variant=thumb`, blob, scope).catch(() => {});
        }
        return client.uploadFileThumbnail(fileId, blob, { targetMachine });
      },

      async sendMessage({
        targetEntityId,
        body,
        dedupeKey,
        recipients,
        inReplyTo,
        fileIds,
        bundleRef,
        contextRefs,
        deliveryMode,
        meta,
        targetMachine,
        signal,
      }) {
        const client = clientRef.current;
        if (!client) {
          throw new Error("网关客户端尚未就绪");
        }
        const res = await client.sendMessage(
          {
            target_entity: targetEntityId === "owner:inbox" ? "P_owner" : targetEntityId,
            body,
            dedupe_key: dedupeKey,
            recipients,
            in_reply_to: inReplyTo,
            file_ids: fileIds,
            bundle_ref: bundleRef ?? null,
            context_refs: contextRefs,
            delivery_mode: deliveryMode,
            meta,
          },
          { targetMachine, signal }
        );
        return {
          message: res.message,
          handledByMachine: res.handled_by_machine,
        };
      },

      async postBoardMessage({
        machineId,
        boardId,
        body,
        mentions,
        fileIds,
        contextRefs,
        clientPostId,
        meta,
        targetMachine,
        signal,
      }) {
        const client = clientRef.current;
        if (!client) {
          throw new Error("网关客户端尚未就绪");
        }
        const effectiveBody = buildBoardFallbackBody({
          body,
          mentions,
          fileIds,
          contextRefs,
        });
        const resp = await client.postBoardMessage(
          machineId,
          boardId,
          {
            body: effectiveBody,
            mentions: mentions && mentions.length > 0 ? mentions : undefined,
            file_ids: fileIds && fileIds.length > 0 ? fileIds : undefined,
            context_refs: contextRefs && contextRefs.length > 0 ? contextRefs : undefined,
            client_post_id: clientPostId,
            meta,
          },
          { targetMachine: targetMachine || machineId, signal }
        );
        if (resp && typeof resp === "object") {
          const rec = resp as Record<string, unknown>;
          const post =
            rec.post && typeof rec.post === "object"
              ? (rec.post as BoardPostItem)
              : undefined;
          const handledByMachine =
            typeof rec.handled_by_machine === "string"
              ? rec.handled_by_machine
              : typeof rec.handledByMachine === "string"
                ? rec.handledByMachine
                : targetMachine || machineId;
          return { post, handledByMachine };
        }
        return { handledByMachine: targetMachine || machineId };
      },

      async expandBoardAllMentions({ machineId, boardId, entityId }) {
        const client = clientRef.current;
        let roster = client ? await client.fetchBoardMembers(machineId, boardId) : [];
        if (roster.length === 0) {
          roster =
            entitiesRef.current.find((e) => e.entity_id === entityId)?.members ?? [];
        }
        const expanded: string[] = [];
        const seen = new Set<string>();
        for (const mem of roster) {
          const key = mem.member_key?.trim() || mem.entity_id?.trim() || "";
          if (!key) continue;
          if (/owner-catlink|P_owner/i.test(key)) continue;
          if (
            mem.subscription_state &&
            /unsubscribed|left|removed|inactive|kicked/i.test(mem.subscription_state)
          ) {
            continue;
          }
          if (!seen.has(key)) {
            seen.add(key);
            expanded.push(key);
          }
        }
        return expanded;
      },

      async fetchRecentMessages({ targetEntityId, latest, limit }) {
        const client = clientRef.current;
        if (!client) {
          throw new Error("网关客户端尚未就绪");
        }
        const res = await client.fetchMessages({
          target_entity: targetEntityId === "owner:inbox" ? "P_owner" : targetEntityId,
          latest,
          limit,
        });
        return {
          messages: Array.isArray(res.messages) ? res.messages : [],
          handledByMachine: res.handled_by_machine,
        };
      },

      async fetchBoardPosts({ machineId, boardId, limit }) {
        const client = clientRef.current;
        if (!client) {
          throw new Error("网关客户端尚未就绪");
        }
        const res = await client.fetchBoardPosts(machineId, boardId, 0, limit ?? 50);
        const posts = Array.isArray(res.posts)
          ? res.posts
          : Array.isArray(res.items)
            ? res.items
            : [];
        return { posts };
      },

      async triggerSync(syncEntities) {
        const client = clientRef.current;
        if (!client) {
          throw new Error("网关客户端尚未就绪");
        }
        return client.triggerSync(syncEntities);
      },

      deleteAndroidVaultFile(vaultId) {
        deleteAndroidOutboxVaultFile(vaultId);
      },

      onUploadProgress(progress, item) {
        if (mountedRef.current) {
          setUploadProgressByItemId((prev) => {
            if (!progress || progress.phase === "done" || progress.phase === "error") {
              if (!(item.id in prev)) return prev;
              const copy = { ...prev };
              delete copy[item.id];
              return copy;
            }
            const enriched: UploadProgressSnapshot = {
              ...progress,
              outboxItemId: progress.outboxItemId || item.id,
              entityId: progress.entityId || item.targetEntityId,
            };
            return { ...prev, [item.id]: enriched };
          });
        }
        onUploadProgressRef.current?.(progress, item);
      },

      onItemsChanged(nextItems) {
        syncItemsFromStore(nextItems);
      },

      onItemDelivered(ev) {
        const key = ev.item.dedupeKey?.trim();
        if (key && mountedRef.current) {
          setSuppressedDedupeKeys((prev) => {
            if (prev.has(key)) return prev;
            const next = new Set(prev);
            next.add(key);
            suppressedSetRef.current = next;
            return next;
          });
        }
        onItemDeliveredRef.current(ev);
      },

      onItemFailed(_item, errorMessage) {
        if (errorMessage) {
          onToastRef.current?.(`待发消息发送失败：${errorMessage}`);
        }
      },
    };

    engineRef.current = createOutboxEngine(outboxStore, adapter, {
      maxGlobalUploads: 2,
    });
  }

  const flushAll = useCallback(async (_reason?: string) => {
    if (bootReadyPromiseRef.current) {
      await bootReadyPromiseRef.current;
    }
    const engine = engineRef.current;
    if (!engine) return;
    await engine.flushAll();
  }, []);

  const flushEntity = useCallback(async (entityId: string) => {
    if (!entityId) return;
    if (bootReadyPromiseRef.current) {
      await bootReadyPromiseRef.current;
    }
    const engine = engineRef.current;
    if (!engine) return;
    await engine.flushEntity(entityId);
  }, []);

  const retryItem = useCallback(
    async (
      id: string,
      options?: { forceRotateDedupe?: boolean; retryOfMsgId?: string; nonBlocking?: boolean }
    ) => {
      if (!id) return;
      if (bootReadyPromiseRef.current) {
        await bootReadyPromiseRef.current;
      }
      const engine = engineRef.current;
      if (!engine) return;
      await engine.retryItem(id, {
        ...options,
        nonBlocking: options?.nonBlocking ?? true,
      });
    },
    []
  );

  /**
   * Look up any non-sending Outbox item (including items temporarily hidden by suppressedDedupeKeys)
   * matching a failed message's dedupeKey. If found, un-suppress it and force-rotate its dedupeKey
   * so a single tap immediately resends while preserving any durable local attachment copies.
   */
  const retryMatchingDedupeKey = useCallback(
    async (
      entityId: string,
      dedupeKey?: string | null,
      retryOfMsgId?: string | null
    ): Promise<boolean> => {
      const cleanKey = typeof dedupeKey === "string" ? dedupeKey.trim() : "";
      if (!cleanKey) return false;
      if (bootReadyPromiseRef.current) {
        await bootReadyPromiseRef.current;
      }
      const match = rawItemsRef.current.find(
        (it) =>
          it.dedupeKey === cleanKey &&
          it.status !== "sending" &&
          (!entityId || it.targetEntityId === entityId || entityId === "P_owner")
      );
      if (!match) return false;
      if (suppressedSetRef.current.has(cleanKey)) {
        setSuppressedDedupeKeys((prev) => {
          if (!prev.has(cleanKey)) return prev;
          const next = new Set(prev);
          next.delete(cleanKey);
          suppressedSetRef.current = next;
          return next;
        });
      }
      const engine = engineRef.current;
      if (!engine) return false;
      const cleanRetryOf = typeof retryOfMsgId === "string" ? retryOfMsgId.trim() : "";
      await engine.retryItem(match.id, {
        forceRotateDedupe: true,
        nonBlocking: true,
        ...(cleanRetryOf ? { retryOfMsgId: cleanRetryOf } : {}),
      });
      return true;
    },
    []
  );

  const cancelItem = useCallback(
    async (id: string) => {
      if (!id) return;
      if (bootReadyPromiseRef.current) {
        await bootReadyPromiseRef.current;
      }
      const engine = engineRef.current;
      if (!engine) return;
      await engine.cancelItem(id);
      if (mountedRef.current) {
        setUploadProgressByItemId((prev) => {
          if (!(id in prev)) return prev;
          const copy = { ...prev };
          delete copy[id];
          return copy;
        });
      }
      await refreshTotalBytes();
    },
    [refreshTotalBytes]
  );

  const reconcileNativeBackgroundTasks = useCallback(async () => {
    if (bootReadyPromiseRef.current) {
      await bootReadyPromiseRef.current;
    }
    const engine = engineRef.current;
    if (!engine) return;
    await engine.reconcileNativeBackgroundTasks();
  }, []);

  const applyNativeBackgroundTask = useCallback(async (task: AndroidBackgroundOutboxTask) => {
    if (bootReadyPromiseRef.current) {
      await bootReadyPromiseRef.current;
    }
    const engine = engineRef.current;
    if (!engine) return;
    await engine.applyNativeBackgroundTask(task);
  }, []);

  const enqueueMessage = useCallback(
    async (params: EnqueueOutboxMessageParams): Promise<OutboxItem> => {
      if (isSocialEntityId(params.targetEntityId)) {
        throw new Error("社交会话不使用桥接待发箱");
      }
      if (bootReadyPromiseRef.current) {
        await bootReadyPromiseRef.current;
      }

      const now = Date.now();
      const itemId = generateOutboxDedupeKey("obxi");
      const dedupeKey = params.dedupeKey?.trim() || generateOutboxDedupeKey("obx");
      const matchedEntity =
        entitiesRef.current.find((e) => e.entity_id === params.targetEntityId) ?? null;
      const targetMachineId = extractEntityMachineId(params.targetEntityId, matchedEntity);

      const stagedAttachments: OutboxAttachmentRef[] = [];
      const createdBlobKeys: string[] = [];
      const createdMemoryBlobKeys: string[] = [];
      const createdVaultIds: string[] = [];
      const canUseAndroidVault = supportsAndroidNativeOutboxVault();
      const preEnqueueAvailability = evaluateTargetAvailability({
        entityId: params.targetEntityId,
        entity: matchedEntity,
        connected: connectedRef.current,
        socialConnected: socialConnectedRef.current,
        presence: machinePresenceRef.current,
        machineNames: machineNamesRef.current,
      });
      // On Android, decide NativeOutboxFileVault at the MESSAGE level (not per-attachment):
      // if offline, or if the message already has a vaultId, or if any single attachment / combined
      // local blob payload exceeds 4 MiB, stage ALL local blobs of this message into android_vault
      // so NativeBackgroundUploadManager never gets disqualified by a mixed small-image + big-video batch.
      // Small online-only batches (<=4 MiB total) stay in durable IndexedDB to avoid notification flicker.
      const ANDROID_NATIVE_VAULT_INLINE_THRESHOLD_BYTES = 4 * 1024 * 1024;
      const rawAttList = params.attachments || [];
      let totalLocalBlobBytes = 0;
      let hasExistingVaultOrLargeBlob = false;
      for (const rawAtt of rawAttList) {
        if (rawAtt.vaultId?.trim()) {
          hasExistingVaultOrLargeBlob = true;
        }
        if (rawAtt.blob) {
          const sz = Math.max(0, rawAtt.sizeBytes || rawAtt.blob.size || 0);
          totalLocalBlobBytes += sz;
          if (sz > ANDROID_NATIVE_VAULT_INLINE_THRESHOLD_BYTES) {
            hasExistingVaultOrLargeBlob = true;
          }
        }
      }
      const preferAndroidVaultForMessageBlobs =
        canUseAndroidVault &&
        (!preEnqueueAvailability.canSendOnline ||
          hasExistingVaultOrLargeBlob ||
          totalLocalBlobBytes > ANDROID_NATIVE_VAULT_INLINE_THRESHOLD_BYTES);

      try {
        for (const rawAtt of rawAttList) {
          const attId = generateOutboxDedupeKey("att");
          const cleanMime =
            rawAtt.mimeType?.trim() ||
            rawAtt.blob?.type?.trim() ||
            "application/octet-stream";
          const cleanName = rawAtt.name?.trim() || "attachment.bin";
          const fallbackSize = Math.max(0, rawAtt.sizeBytes || rawAtt.blob?.size || 0);
          const safeRemoteSource = sanitizeRemoteForwardSource(rawAtt.remoteSource);

          if (rawAtt.vaultId?.trim()) {
            const vid = rawAtt.vaultId.trim();
            stagedAttachments.push({
              id: attId,
              role: rawAtt.role,
              name: cleanName,
              mimeType: cleanMime,
              sizeBytes: fallbackSize,
              storageKind: rawAtt.uploadedFileId ? "remote_uploaded" : "android_vault",
              vaultId: vid,
              ...(rawAtt.voiceMeta ? { voiceMeta: { ...rawAtt.voiceMeta } } : {}),
              ...(rawAtt.uploadedFileId ? { uploadedFileId: rawAtt.uploadedFileId } : {}),
              ...(rawAtt.uploadedByMachine ? { uploadedByMachine: rawAtt.uploadedByMachine } : {}),
              ...(rawAtt.uploadedMeta ? { uploadedMeta: { ...rawAtt.uploadedMeta } } : {}),
              ...(safeRemoteSource ? { remoteSource: safeRemoteSource } : {}),
            });
            continue;
          }

          if (rawAtt.blob) {
            let storedInVault = false;
            if (preferAndroidVaultForMessageBlobs) {
              try {
                const staged = await stageBlobToAndroidOutboxVault(
                  rawAtt.blob,
                  cleanName,
                  cleanMime
                );
                createdVaultIds.push(staged.vault_id);
                stagedAttachments.push({
                  id: attId,
                  role: rawAtt.role,
                  name: staged.name || cleanName,
                  mimeType: staged.mime_type || cleanMime,
                  sizeBytes: staged.size_bytes || fallbackSize,
                  storageKind: "android_vault",
                  vaultId: staged.vault_id,
                  ...(rawAtt.voiceMeta ? { voiceMeta: { ...rawAtt.voiceMeta } } : {}),
                  ...(rawAtt.uploadedFileId ? { uploadedFileId: rawAtt.uploadedFileId } : {}),
                  ...(rawAtt.uploadedByMachine ? { uploadedByMachine: rawAtt.uploadedByMachine } : {}),
                  ...(rawAtt.uploadedMeta ? { uploadedMeta: { ...rawAtt.uploadedMeta } } : {}),
                  ...(safeRemoteSource ? { remoteSource: safeRemoteSource } : {}),
                });
                storedInVault = true;
              } catch (vaultErr) {
                if (shouldRejectAndroidVaultIdbFallback(fallbackSize, vaultErr)) {
                  throw vaultErr;
                }
                // Fall back to IndexedDB blob storage only for small files on transient bridge errors
                storedInVault = false;
              }
            }

            if (!storedInVault) {
              if (!canUseAndroidVault && rawAtt.blob.size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
                const memKey = `mem_${itemId}_${attId}`;
                registerEphemeralOutboxBlob(memKey, rawAtt.blob);
                createdMemoryBlobKeys.push(memKey);
                stagedAttachments.push({
                  id: attId,
                  role: rawAtt.role,
                  name: cleanName,
                  mimeType: cleanMime,
                  sizeBytes: fallbackSize,
                  storageKind: "memory_blob",
                  blobKey: memKey,
                  ...(rawAtt.voiceMeta ? { voiceMeta: { ...rawAtt.voiceMeta } } : {}),
                  ...(rawAtt.uploadedFileId ? { uploadedFileId: rawAtt.uploadedFileId } : {}),
                  ...(rawAtt.uploadedByMachine ? { uploadedByMachine: rawAtt.uploadedByMachine } : {}),
                  ...(rawAtt.uploadedMeta ? { uploadedMeta: { ...rawAtt.uploadedMeta } } : {}),
                  ...(safeRemoteSource ? { remoteSource: safeRemoteSource } : {}),
                });
              } else {
                const blobKey = `${itemId}_${attId}`;
                await outboxStore.putBlob(blobKey, rawAtt.blob);
                createdBlobKeys.push(blobKey);
                stagedAttachments.push({
                  id: attId,
                  role: rawAtt.role,
                  name: cleanName,
                  mimeType: cleanMime,
                  sizeBytes: fallbackSize,
                  storageKind: "idb_blob",
                  blobKey,
                  ...(rawAtt.voiceMeta ? { voiceMeta: { ...rawAtt.voiceMeta } } : {}),
                  ...(rawAtt.uploadedFileId ? { uploadedFileId: rawAtt.uploadedFileId } : {}),
                  ...(rawAtt.uploadedByMachine ? { uploadedByMachine: rawAtt.uploadedByMachine } : {}),
                  ...(rawAtt.uploadedMeta ? { uploadedMeta: { ...rawAtt.uploadedMeta } } : {}),
                  ...(safeRemoteSource ? { remoteSource: safeRemoteSource } : {}),
                });
              }
            }
            continue;
          }

          if (!rawAtt.uploadedFileId && rawAtt.remoteSource) {
            if (!safeRemoteSource) {
              throw new Error(`待转发附件「${cleanName}」地址不受信任，已安全拒绝`);
            }
            stagedAttachments.push({
              id: attId,
              role: rawAtt.role,
              name: cleanName,
              mimeType: cleanMime,
              sizeBytes: fallbackSize,
              storageKind: "remote_forward",
              remoteSource: safeRemoteSource,
              ...(rawAtt.voiceMeta ? { voiceMeta: { ...rawAtt.voiceMeta } } : {}),
              ...(rawAtt.uploadedMeta ? { uploadedMeta: { ...rawAtt.uploadedMeta } } : {}),
            });
            continue;
          }

          stagedAttachments.push({
            id: attId,
            role: rawAtt.role,
            name: cleanName,
            mimeType: cleanMime,
            sizeBytes: fallbackSize,
            storageKind: "remote_uploaded",
            ...(rawAtt.voiceMeta ? { voiceMeta: { ...rawAtt.voiceMeta } } : {}),
            ...(rawAtt.uploadedFileId ? { uploadedFileId: rawAtt.uploadedFileId } : {}),
            ...(rawAtt.uploadedByMachine ? { uploadedByMachine: rawAtt.uploadedByMachine } : {}),
            ...(rawAtt.uploadedMeta ? { uploadedMeta: { ...rawAtt.uploadedMeta } } : {}),
            ...(safeRemoteSource ? { remoteSource: safeRemoteSource } : {}),
          });
        }
      } catch (stageErr) {
        // Roll back partially staged local files on quota or write error
        for (const key of createdBlobKeys) {
          await outboxStore.deleteBlob(key).catch(() => {});
        }
        for (const key of createdMemoryBlobKeys) {
          deleteEphemeralOutboxBlob(key);
        }
        for (const vid of createdVaultIds) {
          deleteAndroidOutboxVaultFile(vid);
        }
        throw stageErr;
      }

      const sanitizedContextRefs = stripContextRefPreviewItems(
        params.contextRefs as unknown as Array<Record<string, unknown>> | undefined
      ) as ContextReference[] | undefined;
      const sanitizedMeta = sanitizeOutgoingMetaContextRefs(params.meta);
      const initialStatus = params.initialStatus === "uncertain" ? "uncertain" : "queued";
      const item: OutboxItem = {
        id: itemId,
        dedupeKey,
        targetEntityId: params.targetEntityId,
        targetKind: params.targetKind,
        targetMachineId,
        ...(params.targetTitleSnapshot ? { targetTitleSnapshot: params.targetTitleSnapshot } : {}),
        scope: params.scope,
        body: params.body,
        ...(params.recipients ? { recipients: [...params.recipients] } : {}),
        ...(params.inReplyTo !== undefined ? { inReplyTo: params.inReplyTo } : {}),
        ...(params.mentions ? { mentions: [...params.mentions] } : {}),
        ...(sanitizedContextRefs ? { contextRefs: sanitizedContextRefs } : {}),
        ...(params.deliveryMode ? { deliveryMode: params.deliveryMode } : {}),
        ...(params.bundleRef ? { bundleRef: params.bundleRef } : {}),
        ...(sanitizedMeta ? { meta: sanitizedMeta } : {}),
        attachments: stagedAttachments,
        status: initialStatus,
        ...(params.statusReason
          ? { statusReason: params.statusReason }
          : initialStatus === "uncertain"
            ? { statusReason: params.initialError || "网络波动，恢复后自动确认" }
            : {}),
        ...(params.initialError ? { lastError: params.initialError } : {}),
        lastAttemptMachine: params.lastAttemptMachine ?? null,
        attemptCount: initialStatus === "uncertain" ? 1 : 0,
        createdAtMs: now,
        updatedAtMs: now,
      };

      const engine = engineRef.current!;
      // Ensure a freshly enqueued durable item is never masked by an early empty-state WS frame
      if (suppressedSetRef.current.has(dedupeKey)) {
        setSuppressedDedupeKeys((prev) => {
          if (!prev.has(dedupeKey)) return prev;
          const next = new Set(prev);
          next.delete(dedupeKey);
          suppressedSetRef.current = next;
          return next;
        });
      }
      try {
        await engine.enqueueItem(item);
      } catch (err) {
        for (const key of createdBlobKeys) {
          await outboxStore.deleteBlob(key).catch(() => {});
        }
        for (const key of createdMemoryBlobKeys) {
          deleteEphemeralOutboxBlob(key);
        }
        for (const vid of createdVaultIds) {
          deleteAndroidOutboxVaultFile(vid);
        }
        throw err;
      }

      // Immediately refresh React state and trigger flush when target is already online
      const availability = evaluateTargetAvailability({
        entityId: item.targetEntityId,
        entity: matchedEntity,
        connected: connectedRef.current,
        socialConnected: socialConnectedRef.current,
        presence: machinePresenceRef.current,
        machineNames: machineNamesRef.current,
      });
      if (availability.canSendOnline && initialStatus !== "uncertain") {
        void engine.flushEntity(item.targetEntityId);
      }

      return item;
    },
    []
  );

  const suppressDeliveredByMessage = useCallback(
    (entityId: string, dedupeKey?: string | null) => {
      const cleanKey = typeof dedupeKey === "string" ? dedupeKey.trim() : "";
      if (!cleanKey) return;

      if (!suppressedSetRef.current.has(cleanKey)) {
        setSuppressedDedupeKeys((prev) => {
          if (prev.has(cleanKey)) return prev;
          const next = new Set(prev);
          next.add(cleanKey);
          suppressedSetRef.current = next;
          return next;
        });
      }

      const matched = rawItemsRef.current.filter(
        (it) =>
          it.dedupeKey === cleanKey &&
          (!entityId || it.targetEntityId === entityId) &&
          it.status !== "failed"
      );
      if (matched.length === 0) return;

      void (async () => {
        for (const target of matched) {
          const vaultIds = target.attachments
            .map((a) => a.vaultId)
            .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
          for (const att of target.attachments) {
            if (att.blobKey) deleteEphemeralOutboxBlob(att.blobKey);
          }
          if (mountedRef.current) {
            setUploadProgressByItemId((prev) => {
              if (!(target.id in prev)) return prev;
              const copy = { ...prev };
              delete copy[target.id];
              return copy;
            });
          }
          onUploadProgressRef.current?.(null, target);
          try {
            await outboxStore.deleteItem(target.id);
          } catch {
            // ignore delete races
          }
          if (target.nativeBackgroundManaged && supportsAndroidBackgroundOutboxDispatch()) {
            const token =
              authTokenRef.current.trim() || clientRef.current?.getAuthToken() || "";
            void ackAndroidBackgroundOutboxTask(target.id, { authToken: token });
          }
          for (const vid of vaultIds) {
            deleteAndroidOutboxVaultFile(vid);
          }
        }
        try {
          const latest = await outboxStore.listItems();
          syncItemsFromStore(latest);
        } catch {
          // ignore refresh errors
        }
      })();
    },
    [syncItemsFromStore]
  );

  /**
   * Remove stale/suppressed Outbox remnants matching an already-retried failed message's
   * dedupeKey (only when no local durable attachment blobs/vault files would be lost).
   */
  const dismissStaleByDedupeKey = useCallback(
    (entityId: string, dedupeKey?: string | null) => {
      const cleanKey = typeof dedupeKey === "string" ? dedupeKey.trim() : "";
      if (!cleanKey) return;
      const matched = rawItemsRef.current.filter(
        (it) =>
          it.dedupeKey === cleanKey &&
          (!entityId || it.targetEntityId === entityId) &&
          it.status !== "sending" &&
          !it.attachments.some((a) => Boolean(a.blobKey || a.vaultId))
      );
      if (matched.length === 0) return;

      void (async () => {
        for (const target of matched) {
          try {
            await outboxStore.deleteItem(target.id);
          } catch {
            // ignore delete races
          }
        }
        try {
          const latest = await outboxStore.listItems();
          syncItemsFromStore(latest);
        } catch {
          // ignore refresh errors
        }
      })();
    },
    [syncItemsFromStore]
  );

  const getBlobForPreview = useCallback((blobKey: string): Promise<Blob | null> => {
    const ephemeral = getEphemeralOutboxBlob(blobKey);
    if (ephemeral) return Promise.resolve(ephemeral);
    return outboxStore.getBlob(blobKey);
  }, []);

  // Boot lifecycle: reconcile active Android background tasks first (so running tasks stay "sending"),
  // recover remaining stuck "sending" -> "uncertain", hydrate list, clean orphan blobs & Android vault files
  useEffect(() => {
    mountedRef.current = true;
    const bootTask = (async () => {
      try {
        const engine = engineRef.current!;
        const items = await engine.recoverOnBoot();
        syncItemsFromStore(items);
        if (supportsAndroidNativeOutboxVault()) {
          reconcileAndroidOutboxVault(collectActiveVaultIds(items));
        }
        await refreshTotalBytes();
      } catch {
        // tolerate restricted storage environments
      }
    })();
    bootReadyPromiseRef.current = bootTask;

    return () => {
      mountedRef.current = false;
    };
  }, [refreshTotalBytes, syncItemsFromStore]);

  // Auto-flush when link reconnects or desktop machines come online
  const onlineMachinesKey = machinePresence.onlineMachines.join(",");
  const prevOnlineStateRef = useRef<{
    connected: boolean;
    known: boolean;
    onlineKey: string;
    initialized: boolean;
  }>({
    connected: false,
    known: false,
    onlineKey: "",
    initialized: false,
  });

  useEffect(() => {
    const prev = prevOnlineStateRef.current;
    const currSet = new Set(machinePresence.onlineMachines);
    const prevSet = new Set(prev.onlineKey ? prev.onlineKey.split(",") : []);
    const hasNewOnlineMachine = Array.from(currSet).some((m) => !prevSet.has(m));
    const reconnected = !prev.connected && connected;
    const presenceBecameKnownWithMachines =
      !prev.known && machinePresence.known && currSet.size > 0;
    const firstConnectedBoot = !prev.initialized && connected;

    prevOnlineStateRef.current = {
      connected,
      known: machinePresence.known,
      onlineKey: onlineMachinesKey,
      initialized: true,
    };

    if (
      connected &&
      (reconnected || hasNewOnlineMachine || presenceBecameKnownWithMachines || firstConnectedBoot)
    ) {
      void flushAll("presence_online");
    }
  }, [connected, machinePresence.known, onlineMachinesKey, machinePresence.onlineMachines, flushAll]);

  // Auto-flush when page returns to foreground or browser network comes back online
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void reconcileNativeBackgroundTasks().finally(() => {
          void flushAll("visibility");
        });
      }
    };
    const handleOnline = () => {
      void flushAll("network_online");
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("online", handleOnline);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("online", handleOnline);
    };
  }, [flushAll, reconcileNativeBackgroundTasks]);

  const items = useMemo(() => {
    if (suppressedDedupeKeys.size === 0) return rawItems;
    return rawItems.filter((item) => !suppressedDedupeKeys.has(item.dedupeKey));
  }, [rawItems, suppressedDedupeKeys]);

  const { itemsByEntity, countsByEntity } = useMemo(() => {
    const grouped: Record<string, OutboxItem[]> = {};
    const counts: Record<string, number> = {};
    for (const item of items) {
      const eid = item.targetEntityId;
      if (!grouped[eid]) {
        grouped[eid] = [];
      }
      grouped[eid].push(item);
    }
    for (const [eid, list] of Object.entries(grouped)) {
      list.sort((a, b) => {
        if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
        return a.id.localeCompare(b.id);
      });
      counts[eid] = list.length;
    }
    return { itemsByEntity: grouped, countsByEntity: counts };
  }, [items]);

  return {
    items,
    itemsByEntity,
    countsByEntity,
    uploadProgressByItemId,
    totalBytes,
    enqueueMessage,
    flushAll,
    flushEntity,
    retryItem,
    retryMatchingDedupeKey,
    cancelItem,
    reconcileNativeBackgroundTasks,
    applyNativeBackgroundTask,
    suppressDeliveredByMessage,
    dismissStaleByDedupeKey,
    getBlobForPreview,
    suppressedDedupeKeys,
  };
}
