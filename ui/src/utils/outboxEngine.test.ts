import assert from "node:assert/strict";
import test from "node:test";
import type { BoardPostItem, CleanMessageView } from "../api/types.ts";
import {
  evaluateTargetAvailability,
  type MachinePresenceState,
} from "./machinePresence.ts";

class MockGatewayHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "GatewayHttpError";
    this.status = status;
    this.code = code;
    this.data = data;
  }
}
import {
  OUTBOX_FALLBACK_STORAGE_KEY,
  OutboxQuotaError,
  createLocalStorageOutboxBackend,
  createMemoryOutboxBackend,
  createOutboxStore,
  generateOutboxDedupeKey,
  type OutboxItem,
  type OutboxStore,
} from "./outboxStore.ts";
import {
  classifyOutboxError,
  createOutboxEngine,
  type OutboxDeliveredEvent,
  type OutboxTransportAdapter,
  type OutboxUploadedFileResult,
} from "./outboxEngine.ts";

function makeBaseItem(overrides: Partial<OutboxItem> = {}): OutboxItem {
  const now = overrides.createdAtMs ?? 1_700_000_000_000;
  return {
    id: overrides.id ?? `item_${Math.random().toString(36).slice(2, 8)}`,
    dedupeKey: overrides.dedupeKey ?? generateOutboxDedupeKey("test"),
    targetEntityId: overrides.targetEntityId ?? "owner:transfer",
    targetKind: overrides.targetKind ?? "transfer",
    targetMachineId: overrides.targetMachineId ?? null,
    targetTitleSnapshot: overrides.targetTitleSnapshot ?? "文件传输助手",
    scope: overrides.scope ?? "transfer",
    body: overrides.body ?? "测试消息",
    attachments: overrides.attachments ?? [],
    status: overrides.status ?? "queued",
    attemptCount: overrides.attemptCount ?? 0,
    createdAtMs: now,
    updatedAtMs: overrides.updatedAtMs ?? now,
    ...overrides,
  };
}

function makeCleanMessage(overrides: Partial<CleanMessageView> = {}): CleanMessageView {
  return {
    msg_id: overrides.msg_id ?? "m_1",
    dedupe_key: overrides.dedupe_key,
    target_entity: overrides.target_entity ?? "owner:transfer",
    from_peer: overrides.from_peer ?? "P_owner",
    from_machine: overrides.from_machine ?? "development",
    origin_kind: overrides.origin_kind ?? "human_owner",
    created_at_ms: overrides.created_at_ms ?? 1_700_000_000_000,
    op: overrides.op ?? "send_message",
    recipients: overrides.recipients ?? [],
    body: overrides.body ?? "测试消息",
    meta: overrides.meta ?? {},
    sender_display: overrides.sender_display ?? {
      title: "主人",
      host: "catlink",
      machine_id: "development",
    },
    states: overrides.states ?? [],
    ...overrides,
  };
}

function createHarness(options?: {
  presence?: () => MachinePresenceState;
  connected?: () => boolean;
  adapterOverrides?: Partial<OutboxTransportAdapter>;
  maxGlobalUploads?: number;
  store?: OutboxStore;
}) {
  const store = options?.store ?? createOutboxStore(createMemoryOutboxBackend());
  const delivered: OutboxDeliveredEvent[] = [];
  const failed: Array<{ item: OutboxItem; error: string }> = [];
  const defaultPresence: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: ["development", "training"],
    onlinePeers: [
      { peer_id: "P_dev", machine_id: "development", is_primary: true },
      { peer_id: "P_train", machine_id: "training", is_primary: false },
    ],
    updatedAtMs: 1_700_000_000_000,
  };

  const baseAdapter: OutboxTransportAdapter = {
    evaluateAvailability(item) {
      return evaluateTargetAvailability({
        entityId: item.targetEntityId,
        connected: options?.connected ? options.connected() : true,
        presence: options?.presence ? options.presence() : defaultPresence,
      });
    },
    async uploadBlob(params): Promise<OutboxUploadedFileResult> {
      return {
        file_id: `f_${params.name}`,
        name: params.name,
        mime_type: params.mimeType,
        bytes: params.blob.size,
        handled_by_machine: params.targetMachine || "development",
      };
    },
    async sendMessage(params) {
      return {
        message: makeCleanMessage({
          msg_id: `msg_${params.dedupeKey}`,
          dedupe_key: params.dedupeKey,
          target_entity: params.targetEntityId,
          body: params.body,
          meta: params.meta ?? {},
        }),
        handledByMachine: params.targetMachine || "development",
      };
    },
    async postBoardMessage(params) {
      const post: BoardPostItem = {
        post_id: `post_${params.clientPostId}`,
        origin_client_post_id: params.clientPostId,
        body: params.body,
        mentions: params.mentions,
      };
      return { post, handledByMachine: params.targetMachine || params.machineId };
    },
    async expandBoardAllMentions() {
      return ["conv:development:codex:a", "conv:development:antigravity:b"];
    },
    async fetchRecentMessages() {
      return { messages: [], handledByMachine: "development" };
    },
    async fetchBoardPosts() {
      return { posts: [] };
    },
    async triggerSync() {
      return { ok: true };
    },
    onItemDelivered(ev) {
      delivered.push(ev);
    },
    onItemFailed(item, error) {
      failed.push({ item, error });
    },
    ...options?.adapterOverrides,
  };

  const engine = createOutboxEngine(store, baseAdapter, {
    maxGlobalUploads: options?.maxGlobalUploads ?? 2,
  });

  return { store, engine, delivered, failed };
}

test("OutboxStore handles quota ceiling, QuotaExceededError, orphan blob cleanup, and localStorage text fallback", async () => {
  const k1 = generateOutboxDedupeKey("obx");
  const k2 = generateOutboxDedupeKey("obx");
  assert.notEqual(k1, k2);
  assert.ok(k1.startsWith("obx_"));

  // Quota check before write
  const smallQuotaStore = createOutboxStore(createMemoryOutboxBackend(), { maxBlobBytes: 100 });
  await smallQuotaStore.putBlob("b1", new Blob([new Uint8Array(60)]));
  await assert.rejects(
    () => smallQuotaStore.putBlob("b2", new Blob([new Uint8Array(50)])),
    (err: unknown) => err instanceof OutboxQuotaError && err.message.includes("上限")
  );

  // Underlying QuotaExceededError translated to Chinese OutboxQuotaError
  const failingQuotaStore = createOutboxStore(
    createMemoryOutboxBackend({ simulateQuotaErrorOnPutBlob: true })
  );
  await assert.rejects(
    () => failingQuotaStore.putBlob("b3", new Blob(["hi"])),
    (err: unknown) => err instanceof OutboxQuotaError && err.message.includes("存储空间不足")
  );

  // Delete item cleans linked blobs and reconcileOrphanBlobs removes unreferenced blobs
  const store = createOutboxStore(createMemoryOutboxBackend());
  await store.putBlob("blob_linked", new Blob(["hello"]));
  await store.putBlob("blob_orphan", new Blob(["stale"]));
  await store.putItem(
    makeBaseItem({
      id: "i1",
      attachments: [
        {
          id: "a1",
          role: "attachment",
          name: "a.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
          storageKind: "idb_blob",
          blobKey: "blob_linked",
        },
      ],
    })
  );
  assert.ok((await store.getTotalBytes()) >= 10);
  const swept = await store.reconcileOrphanBlobs();
  assert.equal(swept, 1);
  assert.equal(await store.getBlob("blob_orphan"), null);
  assert.ok(await store.getBlob("blob_linked"));

  await store.deleteItem("i1");
  assert.equal(await store.getBlob("blob_linked"), null);
  assert.equal(await store.getTotalBytes(), 0);

  // localStorage text-only fallback enforces 256 KiB cap and rejects blob writes cleanly
  const map = new Map<string, string>();
  const mockLs = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
  const fallbackStore = createOutboxStore(createLocalStorageOutboxBackend(mockLs, 512));
  await fallbackStore.putItem(makeBaseItem({ id: "t1", body: "短文本" }));
  assert.ok(map.has(OUTBOX_FALLBACK_STORAGE_KEY));
  assert.equal((await fallbackStore.listItems()).length, 1);
  await assert.rejects(
    () => fallbackStore.putItem(makeBaseItem({ id: "t2", body: "x".repeat(600) })),
    (err: unknown) => err instanceof OutboxQuotaError && err.message.includes("上限")
  );
  await assert.rejects(
    () => fallbackStore.putBlob("bk", new Blob(["123"])),
    (err: unknown) => err instanceof OutboxQuotaError && err.code === "OUTBOX_IDB_UNAVAILABLE"
  );
});

test("app crash recovery moves stuck sending items to uncertain (fail-closed, never back to queued)", async () => {
  const store = createOutboxStore(createMemoryOutboxBackend());
  await store.putItem(makeBaseItem({ id: "stuck_1", status: "sending", attemptCount: 1 }));
  await store.putItem(makeBaseItem({ id: "queued_1", status: "queued" }));

  const { engine } = createHarness({ store });
  const items = await engine.recoverOnBoot();
  const stuck = items.find((i) => i.id === "stuck_1");
  const queued = items.find((i) => i.id === "queued_1");

  assert.equal(stuck?.status, "uncertain");
  assert.equal(queued?.status, "queued");
});

test("batch atomic machine pinning: attachment #1 pins machine for #2..N, thumbnails, and sendMessage; 503 resets whole batch for failover machine", async () => {
  let activePresence: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: ["development", "training"],
    onlinePeers: [
      { peer_id: "P_dev", machine_id: "development", is_primary: true },
      { peer_id: "P_train", machine_id: "training", is_primary: false },
    ],
    updatedAtMs: 100,
  };

  const uploadCalls: Array<{ name: string; targetMachine?: string }> = [];
  const thumbCalls: Array<{ fileId: string; targetMachine?: string }> = [];
  const sendCalls: Array<{ targetMachine?: string; fileIds?: string[] }> = [];
  let failSecondAttachmentOnDev = true;

  const { store, engine, delivered } = createHarness({
    presence: () => activePresence,
    adapterOverrides: {
      async uploadBlob(params) {
        uploadCalls.push({ name: params.name, targetMachine: params.targetMachine });
        if (params.name === "img2.png" && params.targetMachine === "development" && failSecondAttachmentOnDev) {
          throw new MockGatewayHttpError("target offline", 503, "TARGET_MACHINE_OFFLINE");
        }
        const handled = params.targetMachine || (activePresence.onlineMachines.includes("development") ? "development" : "training");
        return {
          file_id: `fid_${handled}_${params.name}`,
          name: params.name,
          mime_type: params.mimeType,
          bytes: params.blob.size,
          handled_by_machine: handled,
        };
      },
      async generateThumbnail() {
        return new Blob([new Uint8Array(16)], { type: "image/webp" });
      },
      async uploadThumbnail(params) {
        thumbCalls.push({ fileId: params.fileId, targetMachine: params.targetMachine });
        return true;
      },
      async sendMessage(params) {
        sendCalls.push({ targetMachine: params.targetMachine, fileIds: params.fileIds });
        return {
          message: makeCleanMessage({
            dedupe_key: params.dedupeKey,
            target_entity: params.targetEntityId,
          }),
          handledByMachine: params.targetMachine,
        };
      },
    },
  });

  await store.putBlob("b_img1", new Blob([new Uint8Array(32)], { type: "image/png" }));
  await store.putBlob("b_img2", new Blob([new Uint8Array(32)], { type: "image/png" }));
  await store.putBlob("b_img3", new Blob([new Uint8Array(32)], { type: "image/png" }));

  const item = makeBaseItem({
    id: "batch_1",
    targetEntityId: "owner:transfer",
    targetKind: "transfer",
    attachments: [
      {
        id: "att1",
        role: "attachment",
        name: "img1.png",
        mimeType: "image/png",
        sizeBytes: 32,
        storageKind: "idb_blob",
        blobKey: "b_img1",
      },
      {
        id: "att2",
        role: "attachment",
        name: "img2.png",
        mimeType: "image/png",
        sizeBytes: 32,
        storageKind: "idb_blob",
        blobKey: "b_img2",
      },
      {
        id: "att3",
        role: "attachment",
        name: "img3.png",
        mimeType: "image/png",
        sizeBytes: 32,
        storageKind: "idb_blob",
        blobKey: "b_img3",
      },
    ],
  });
  await engine.enqueueItem(item);

  // Attempt 1: img1 succeeds on development, img2 hits 503 TARGET_MACHINE_OFFLINE -> whole batch resets!
  await engine.flushAll();
  const afterFailure = await store.getItem("batch_1");
  assert.ok(afterFailure);
  assert.equal(afterFailure.status, "queued");
  for (const att of afterFailure.attachments) {
    assert.equal(att.uploadedFileId, undefined, "all uploadedFileId must be cleared atomically");
    assert.equal(att.uploadedByMachine, undefined, "all uploadedByMachine must be cleared atomically");
    assert.equal(att.storageKind, "idb_blob", "storageKind must restore to idb_blob");
  }
  assert.equal(sendCalls.length, 0);

  // Now development is offline, training takes over!
  failSecondAttachmentOnDev = false;
  activePresence = {
    known: true,
    source: "cloud_5g",
    onlineMachines: ["training"],
    onlinePeers: [{ peer_id: "P_train", machine_id: "training", is_primary: false }],
    updatedAtMs: 200,
  };
  uploadCalls.length = 0;
  thumbCalls.length = 0;

  await engine.flushAll();
  assert.equal(delivered.length, 1);
  assert.equal(await store.getItem("batch_1"), null);

  // Attachment #1 discovered training, #2 and #3 + thumbnails + sendMessage all pinned to training
  assert.equal(uploadCalls[0].name, "img1.png");
  assert.equal(uploadCalls[0].targetMachine, undefined);
  assert.equal(uploadCalls[1].targetMachine, "training");
  assert.equal(uploadCalls[2].targetMachine, "training");
  assert.equal(thumbCalls.length, 3);
  for (const tc of thumbCalls) {
    assert.equal(tc.targetMachine, "training");
  }
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].targetMachine, "training");
  assert.deepEqual(sendCalls[0].fileIds, [
    "fid_training_img1.png",
    "fid_training_img2.png",
    "fid_training_img3.png",
  ]);
});

test("400 UPLOADED_FILE_NOT_FOUND retries upload batch once and caps retry to prevent infinite loop", async () => {
  let uploadCount = 0;
  let sendCount = 0;

  const { store, engine, delivered } = createHarness({
    adapterOverrides: {
      async uploadBlob(params) {
        uploadCount += 1;
        return {
          file_id: `f_try_${uploadCount}`,
          name: params.name,
          mime_type: params.mimeType,
          bytes: params.blob.size,
          handled_by_machine: "development",
        };
      },
      async sendMessage(params) {
        sendCount += 1;
        if (sendCount === 1) {
          throw new MockGatewayHttpError("uploaded file missing", 400, "UPLOADED_FILE_NOT_FOUND");
        }
        return {
          message: makeCleanMessage({ dedupe_key: params.dedupeKey }),
          handledByMachine: "development",
        };
      },
    },
  });

  await store.putBlob("b_retry", new Blob(["payload"]));
  await engine.enqueueItem(
    makeBaseItem({
      id: "retry_once",
      attachments: [
        {
          id: "a1",
          role: "attachment",
          name: "doc.txt",
          mimeType: "text/plain",
          sizeBytes: 7,
          storageKind: "idb_blob",
          blobKey: "b_retry",
        },
      ],
    })
  );

  await engine.flushAll();
  assert.equal(uploadCount, 2);
  assert.equal(sendCount, 2);
  assert.equal(delivered.length, 1);

  // Persistent 400 UPLOADED_FILE_NOT_FOUND stops after 1 retry and transitions to failed
  let permanentUploadCount = 0;
  const h2 = createHarness({
    adapterOverrides: {
      async uploadBlob(params) {
        permanentUploadCount += 1;
        return {
          file_id: `f_bad_${permanentUploadCount}`,
          name: params.name,
          bytes: params.blob.size,
          handled_by_machine: "development",
        };
      },
      async sendMessage() {
        throw new MockGatewayHttpError("still missing", 400, "UPLOADED_FILE_NOT_FOUND");
      },
    },
  });
  await h2.store.putBlob("b_bad", new Blob(["payload"]));
  await h2.engine.enqueueItem(
    makeBaseItem({
      id: "retry_cap",
      attachments: [
        {
          id: "a1",
          role: "attachment",
          name: "bad.txt",
          mimeType: "text/plain",
          sizeBytes: 7,
          storageKind: "idb_blob",
          blobKey: "b_bad",
        },
      ],
    })
  );
  await h2.engine.flushAll();
  assert.equal(permanentUploadCount, 2);
  const failedItem = await h2.store.getItem("retry_cap");
  assert.equal(failedItem?.status, "failed");
});

test("voice attachment backfills real uploaded file_id into meta.voice.file_id", async () => {
  let capturedMeta: Record<string, unknown> | undefined;
  let capturedFileIds: string[] | undefined;

  const { store, engine, delivered } = createHarness({
    adapterOverrides: {
      async uploadBlob() {
        return {
          file_id: "f_voice_99",
          name: "voice-1.m4a",
          mime_type: "audio/mp4",
          bytes: 2048,
          handled_by_machine: "development",
        };
      },
      async sendMessage(params) {
        capturedMeta = params.meta;
        capturedFileIds = params.fileIds;
        return {
          message: makeCleanMessage({ dedupe_key: params.dedupeKey, meta: params.meta ?? {} }),
          handledByMachine: "development",
        };
      },
    },
  });

  await store.putBlob("b_voice", new Blob([new Uint8Array(2048)], { type: "audio/mp4" }));
  await engine.enqueueItem(
    makeBaseItem({
      id: "voice_msg",
      body: "[语音 4s]",
      meta: { voice: { duration_ms: 4200 } },
      attachments: [
        {
          id: "v1",
          role: "voice",
          name: "voice-1.m4a",
          mimeType: "audio/mp4",
          sizeBytes: 2048,
          storageKind: "idb_blob",
          blobKey: "b_voice",
          voiceMeta: {
            duration_ms: 4200,
            mime_type: "audio/mp4",
            name: "voice-1.m4a",
          },
        },
      ],
    })
  );

  await engine.flushAll();
  assert.equal(delivered.length, 1);
  assert.deepEqual(capturedFileIds, ["f_voice_99"]);
  const voiceMeta = capturedMeta?.voice as Record<string, unknown>;
  assert.equal(voiceMeta.file_id, "f_voice_99");
  assert.equal(voiceMeta.duration_ms, 4200);
  assert.equal(voiceMeta.mime_type, "audio/mp4");
  assert.equal(voiceMeta.name, "voice-1.m4a");
});

test("board @all deferred expansion never swallows @all on failure, and reconciles via origin_client_post_id & duplicate codes", async () => {
  let expandMode: "empty" | "error" | "ok" = "empty";
  const postedMentions: Array<string[] | undefined> = [];
  let postCallCount = 0;

  const { store, engine, delivered } = createHarness({
    adapterOverrides: {
      async expandBoardAllMentions() {
        if (expandMode === "empty") return [];
        if (expandMode === "error") {
          throw new MockGatewayHttpError("offline", 503, "TARGET_MACHINE_OFFLINE");
        }
        return ["conv:training:codex:m1", "conv:training:antigravity:m2"];
      },
      async postBoardMessage(params) {
        postCallCount += 1;
        postedMentions.push(params.mentions);
        return {
          post: {
            post_id: "p_1",
            origin_client_post_id: params.clientPostId,
            body: params.body,
            mentions: params.mentions,
          },
          handledByMachine: "training",
        };
      },
    },
  });

  await engine.enqueueItem(
    makeBaseItem({
      id: "board_all",
      targetEntityId: "board:training:b_ops",
      targetKind: "board",
      targetMachineId: "training",
      mentions: ["all", "conv:training:codex:m1", "conv:training:codex:m3"],
      body: "全员同步进展",
    })
  );

  // Empty expansion result must NOT swallow @all
  await engine.flushAll();
  assert.equal(postCallCount, 0);
  assert.equal((await store.getItem("board_all"))?.status, "queued");

  // Transient error during expansion must NOT swallow @all
  expandMode = "error";
  await engine.flushAll();
  assert.equal(postCallCount, 0);
  assert.equal((await store.getItem("board_all"))?.status, "queued");

  // Successful expansion deduplicates members and posts cleanly
  expandMode = "ok";
  await engine.flushAll();
  assert.equal(postCallCount, 1);
  assert.deepEqual(postedMentions[0], [
    "conv:training:codex:m1",
    "conv:training:antigravity:m2",
    "conv:training:codex:m3",
  ]);
  assert.equal(delivered.length, 1);

  // Board uncertain reconcile matches origin_client_post_id and destroys outbox without resending
  let resendAttempts = 0;
  const h2 = createHarness({
    adapterOverrides: {
      async fetchBoardPosts() {
        return {
          posts: [
            {
              post_id: "p_existing",
              origin_client_post_id: "dk_board_existing",
              body: "已落库帖子",
            },
          ],
        };
      },
      async postBoardMessage() {
        resendAttempts += 1;
        return {};
      },
    },
  });
  await h2.engine.enqueueItem(
    makeBaseItem({
      id: "board_uncertain_hit",
      dedupeKey: "dk_board_existing",
      targetEntityId: "board:training:b_ops",
      targetKind: "board",
      targetMachineId: "training",
      status: "uncertain",
    })
  );
  await h2.engine.flushAll();
  assert.equal(resendAttempts, 0);
  assert.equal(await h2.store.getItem("board_uncertain_hit"), null);
  assert.equal(h2.delivered[0]?.confirmedViaReconcile, true);

  // Board duplicate conflict error code on resend treated as delivered
  const h3 = createHarness({
    adapterOverrides: {
      async fetchBoardPosts() {
        return { posts: [] };
      },
      async postBoardMessage() {
        throw new MockGatewayHttpError("already exists", 409, "DUPLICATE_POST");
      },
    },
  });
  await h3.engine.enqueueItem(
    makeBaseItem({
      id: "board_dup_code",
      dedupeKey: "dk_board_dup",
      targetEntityId: "board:training:b_ops",
      targetKind: "board",
      targetMachineId: "training",
      status: "uncertain",
    })
  );
  await h3.engine.flushAll();
  assert.equal(await h3.store.getItem("board_dup_code"), null);
  assert.equal(h3.delivered[0]?.confirmedViaReconcile, true);
});

test("conv:* uncertain reconcile detects terminal failed state without deleting, and manual retry rotates dedupeKey", async () => {
  const sentDedupeKeys: string[] = [];
  let serverHasFailedEntry = true;

  const { store, engine, delivered, failed } = createHarness({
    adapterOverrides: {
      async fetchRecentMessages() {
        if (!serverHasFailedEntry) return { messages: [] };
        return {
          messages: [
            makeCleanMessage({
              msg_id: "m_failed_1",
              dedupe_key: "dk_conv_1",
              target_entity: "conv:development:codex:c1",
              states: [
                {
                  msg_id: "m_failed_1",
                  target_entity: "conv:development:codex:c1",
                  from_peer: "P_owner",
                  reporter_peer: "P_dev",
                  stage: 4,
                  stage_name: "failed_before_send",
                  ack_seq: 2,
                  result: "failed",
                  note: "目标 IDE 未打开",
                  meta: {},
                  updated_at_ms: 2000,
                },
              ],
            }),
          ],
        };
      },
      async sendMessage(params) {
        sentDedupeKeys.push(params.dedupeKey);
        return {
          message: makeCleanMessage({
            msg_id: `m_${params.dedupeKey}`,
            dedupe_key: params.dedupeKey,
            target_entity: params.targetEntityId,
          }),
          handledByMachine: "development",
        };
      },
    },
  });

  await engine.enqueueItem(
    makeBaseItem({
      id: "conv_fail_check",
      dedupeKey: "dk_conv_1",
      targetEntityId: "conv:development:codex:c1",
      targetKind: "conversation",
      targetMachineId: "development",
      scope: "uploads",
      status: "uncertain",
    })
  );

  // Reconcile hits message with failed state -> MUST NOT delete; transitions to failed!
  await engine.flushAll();
  assert.equal(sentDedupeKeys.length, 0);
  assert.equal(delivered.length, 0);
  assert.equal(failed.length, 1);

  const failedItem = await store.getItem("conv_fail_check");
  assert.ok(failedItem);
  assert.equal(failedItem.status, "failed");
  assert.equal(failedItem.lastError, "电脑端投递失败，请点重试安全重发");
  assert.equal(failedItem.rotateDedupeOnRetry, true);

  // Subsequent auto flush skips failed items
  await engine.flushAll();
  assert.equal(sentDedupeKeys.length, 0);

  // Manual retry rotates dedupeKey and succeeds
  serverHasFailedEntry = false;
  await engine.retryItem("conv_fail_check");
  assert.equal(sentDedupeKeys.length, 1);
  assert.notEqual(sentDedupeKeys[0], "dk_conv_1");
  assert.equal(delivered.length, 1);
  assert.equal(await store.getItem("conv_fail_check"), null);
});

test("owner:transfer uncertain item triggers sync before fetchRecentMessages when failover switched machine", async () => {
  const callOrder: string[] = [];
  const trainingOnlyPresence: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: ["training"],
    onlinePeers: [{ peer_id: "P_train", machine_id: "training", is_primary: false }],
    updatedAtMs: 9000,
  };

  let sendCount = 0;
  const { store, engine, delivered } = createHarness({
    presence: () => trainingOnlyPresence,
    adapterOverrides: {
      async triggerSync(entities) {
        callOrder.push(`sync:${(entities || []).join(",")}`);
        return { ok: true };
      },
      async fetchRecentMessages(params) {
        callOrder.push(`fetch:${params.targetEntityId}:latest=${params.latest}:limit=${params.limit}`);
        return {
          messages: [
            makeCleanMessage({
              msg_id: "m_synced",
              dedupe_key: "dk_transfer_failover",
              target_entity: "owner:transfer",
            }),
          ],
          handledByMachine: "training",
        };
      },
      async sendMessage() {
        sendCount += 1;
        return {};
      },
    },
  });

  await engine.enqueueItem(
    makeBaseItem({
      id: "transfer_uncertain",
      dedupeKey: "dk_transfer_failover",
      targetEntityId: "owner:transfer",
      targetKind: "transfer",
      status: "uncertain",
      lastAttemptMachine: "development",
    })
  );

  await engine.flushAll();
  assert.deepEqual(callOrder, [
    "sync:owner:transfer",
    "fetch:owner:transfer:latest=true:limit=50",
  ]);
  assert.equal(sendCount, 0);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].confirmedViaReconcile, true);
  assert.equal(await store.getItem("transfer_uncertain"), null);
});

test("uncertain miss safely resends with the exact same dedupeKey, and permanent 4xx halts automatic retries", async () => {
  const sentKeys: string[] = [];
  const { store, engine, delivered } = createHarness({
    adapterOverrides: {
      async fetchRecentMessages() {
        return { messages: [] };
      },
      async sendMessage(params) {
        sentKeys.push(params.dedupeKey);
        return {
          message: makeCleanMessage({ dedupe_key: params.dedupeKey }),
          handledByMachine: "development",
        };
      },
    },
  });

  await engine.enqueueItem(
    makeBaseItem({
      id: "uncertain_miss",
      dedupeKey: "dk_same_reuse",
      status: "uncertain",
    })
  );
  await engine.flushAll();
  assert.deepEqual(sentKeys, ["dk_same_reuse"]);
  assert.equal(delivered.length, 1);

  // Permanent 413 / 403 / 401 stops automatic retries
  let attempts413 = 0;
  const h4xx = createHarness({
    adapterOverrides: {
      async sendMessage() {
        attempts413 += 1;
        throw new MockGatewayHttpError("Payload Too Large", 413, "PAYLOAD_TOO_LARGE");
      },
    },
  });
  await h4xx.engine.enqueueItem(makeBaseItem({ id: "perm_413" }));
  await h4xx.engine.flushAll();
  await h4xx.engine.flushAll();
  assert.equal(attempts413, 1);
  const failed413 = await h4xx.store.getItem("perm_413");
  assert.equal(failed413?.status, "failed");
  assert.ok(failed413?.lastError?.includes("限制"));
});

test("global upload concurrency strictly caps at maxGlobalUploads=2 and per-entity ordering + mutual exclusion hold", async () => {
  let activeUploads = 0;
  let peakUploads = 0;
  const sendOrder: string[] = [];

  const { store, engine, delivered } = createHarness({
    maxGlobalUploads: 2,
    adapterOverrides: {
      async uploadBlob(params) {
        activeUploads += 1;
        peakUploads = Math.max(peakUploads, activeUploads);
        await new Promise((r) => setTimeout(r, 25));
        activeUploads -= 1;
        return {
          file_id: `f_${params.name}`,
          name: params.name,
          mime_type: params.mimeType,
          bytes: params.blob.size,
          handled_by_machine: params.targetMachine || "development",
        };
      },
      async sendMessage(params) {
        await new Promise((r) => setTimeout(r, 10));
        sendOrder.push(`${params.targetEntityId}:${params.body}`);
        return {
          message: makeCleanMessage({
            dedupe_key: params.dedupeKey,
            target_entity: params.targetEntityId,
            body: params.body,
          }),
          handledByMachine: "development",
        };
      },
    },
  });

  // 3 entities, 2 attachments each -> 6 uploads total competing globally
  for (let eIdx = 1; eIdx <= 3; eIdx += 1) {
    const eid = `conv:development:codex:e${eIdx}`;
    await store.putBlob(`b_${eIdx}_1`, new Blob(["1"]));
    await store.putBlob(`b_${eIdx}_2`, new Blob(["2"]));
    await engine.enqueueItem(
      makeBaseItem({
        id: `e${eIdx}_first`,
        targetEntityId: eid,
        targetKind: "conversation",
        targetMachineId: "development",
        scope: "uploads",
        body: "first",
        createdAtMs: 1000 + eIdx,
        attachments: [
          {
            id: `a_${eIdx}_1`,
            role: "attachment",
            name: `f_${eIdx}_1.bin`,
            mimeType: "application/octet-stream",
            sizeBytes: 1,
            storageKind: "idb_blob",
            blobKey: `b_${eIdx}_1`,
          },
          {
            id: `a_${eIdx}_2`,
            role: "attachment",
            name: `f_${eIdx}_2.bin`,
            mimeType: "application/octet-stream",
            sizeBytes: 1,
            storageKind: "idb_blob",
            blobKey: `b_${eIdx}_2`,
          },
        ],
      })
    );
    await engine.enqueueItem(
      makeBaseItem({
        id: `e${eIdx}_second`,
        targetEntityId: eid,
        targetKind: "conversation",
        targetMachineId: "development",
        scope: "uploads",
        body: "second",
        createdAtMs: 2000 + eIdx,
      })
    );
  }

  // Concurrent flush triggers must not duplicate any item
  await Promise.all([engine.flushAll(), engine.flushAll(), engine.flushEntity("conv:development:codex:e1")]);

  assert.equal(peakUploads, 2, `expected global upload concurrency peak === 2, got ${peakUploads}`);
  assert.equal(delivered.length, 6);
  assert.equal((await store.listItems()).length, 0);

  // Within each entity, "first" must strictly precede "second"
  for (let eIdx = 1; eIdx <= 3; eIdx += 1) {
    const eid = `conv:development:codex:e${eIdx}`;
    const firstIdx = sendOrder.indexOf(`${eid}:first`);
    const secondIdx = sendOrder.indexOf(`${eid}:second`);
    assert.ok(firstIdx >= 0 && secondIdx > firstIdx, `FIFO violated for ${eid}: ${sendOrder.join(", ")}`);
  }
});

test("android_vault attachment uploads via uploadAndroidVault and cleans up native vault file on delivery or cancel", async () => {
  const uploadedVaults: Array<{ vaultId: string; includeThumb?: boolean; targetMachine?: string }> = [];
  const deletedVaults: string[] = [];

  const { engine, delivered } = createHarness({
    adapterOverrides: {
      async uploadAndroidVault(params) {
        uploadedVaults.push({
          vaultId: params.vaultId,
          includeThumb: params.includeThumb,
          targetMachine: params.targetMachine,
        });
        return {
          file_id: `f_vault_${params.vaultId}`,
          name: params.name,
          mime_type: params.mimeType,
          bytes: 4096,
          handled_by_machine: "training",
        };
      },
      deleteAndroidVaultFile(vaultId) {
        deletedVaults.push(vaultId);
      },
    },
  });

  await engine.enqueueItem(
    makeBaseItem({
      id: "vault_send",
      attachments: [
        {
          id: "va1",
          role: "attachment",
          name: "photo.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 4096,
          storageKind: "android_vault",
          vaultId: "vault_photo_01",
        },
      ],
    })
  );

  await engine.enqueueItem(
    makeBaseItem({
      id: "vault_cancel",
      targetEntityId: "conv:development:codex:c9",
      targetKind: "conversation",
      targetMachineId: "development",
      attachments: [
        {
          id: "va2",
          role: "attachment",
          name: "cancel.pdf",
          mimeType: "application/pdf",
          sizeBytes: 1024,
          storageKind: "android_vault",
          vaultId: "vault_cancel_02",
        },
      ],
    })
  );

  await engine.cancelItem("vault_cancel");
  assert.deepEqual(deletedVaults, ["vault_cancel_02"]);

  await engine.flushAll();
  assert.equal(delivered.length, 1);
  assert.deepEqual(uploadedVaults, [
    { vaultId: "vault_photo_01", includeThumb: true, targetMachine: undefined },
  ]);
  assert.deepEqual(deletedVaults, ["vault_cancel_02", "vault_photo_01"]);
});

test("transient network error during sendMessage transitions to uncertain (fail-closed) and social entity is rejected from bridge outbox", async () => {
  const { store, engine } = createHarness({
    adapterOverrides: {
      async sendMessage() {
        throw new TypeError("Failed to fetch");
      },
    },
  });

  await assert.rejects(
    () =>
      engine.enqueueItem(
        makeBaseItem({
          id: "social_reject",
          targetEntityId: "dm:u_alice:u_bob",
        })
      ),
    /社交会话/
  );

  await engine.enqueueItem(
    makeBaseItem({
      id: "net_drop",
      dedupeKey: "dk_net_drop",
      targetEntityId: "owner:transfer",
    })
  );
  await engine.flushAll();

  const item = await store.getItem("net_drop");
  assert.ok(item);
  assert.equal(item.status, "uncertain");
  assert.equal(item.lastAttemptMachine, "development");
  assert.equal(item.attemptCount, 1);
});

test("v0.9.12 regressions: remote_uploaded attachments survive offline 503, unrecoverable 400 fails cleanly, and forceRotateDedupe resends uncertain in 1 tap", async () => {
  let attempt = 0;
  const sentPayloads: Array<{ dedupeKey: string; fileIds?: string[]; bundleId?: string }> = [];

  const { store, engine, delivered } = createHarness({
    adapterOverrides: {
      async sendMessage(params) {
        attempt += 1;
        sentPayloads.push({
          dedupeKey: params.dedupeKey,
          fileIds: params.fileIds,
          bundleId: params.bundleRef?.bundle_id,
        });
        if (attempt === 1) {
          throw new MockGatewayHttpError("target offline", 503, "TARGET_MACHINE_OFFLINE");
        }
        return {
          message: makeCleanMessage({
            dedupe_key: params.dedupeKey,
            target_entity: params.targetEntityId,
            body: params.body,
          }),
          handledByMachine: "development",
        };
      },
    },
  });

  // 1. Remote-only attachment (from retried failed message) survives 503 offline requeue without wiping uploadedFileId
  await engine.enqueueItem(
    makeBaseItem({
      id: "remote_only_retry",
      dedupeKey: "dk_remote_only_1",
      targetEntityId: "conv:development:antigravity:c1",
      targetKind: "conversation",
      targetMachineId: "development",
      body: "重发带图消息",
      attachments: [
        {
          id: "att_ro_1",
          role: "attachment",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 2048,
          storageKind: "remote_uploaded",
          uploadedFileId: "f_existing_99",
          uploadedByMachine: "development",
        },
      ],
    })
  );
  await engine.flushAll();
  const after503 = await store.getItem("remote_only_retry");
  assert.ok(after503);
  assert.equal(after503.status, "queued");
  assert.equal(after503.attachments[0].uploadedFileId, "f_existing_99");

  await engine.flushAll();
  assert.equal(delivered.length, 1);
  assert.deepEqual(sentPayloads[1].fileIds, ["f_existing_99"]);

  // 2. forceRotateDedupe immediately rotates dedupeKey on an uncertain item and resends in 1 tap without bouncing through reconcile
  await engine.enqueueItem(
    makeBaseItem({
      id: "uncertain_force_retry",
      dedupeKey: "dk_old_uncertain",
      targetEntityId: "conv:development:antigravity:c1",
      targetKind: "conversation",
      targetMachineId: "development",
      status: "uncertain",
      body: "一键强制重发",
      bundleRef: { bundle_id: "bnd_1", total_bytes: 100, entries: [] },
    })
  );
  await engine.retryItem("uncertain_force_retry", { forceRotateDedupe: true });
  assert.equal(delivered.length, 2);
  const lastSent = sentPayloads[sentPayloads.length - 1];
  assert.notEqual(lastSent.dedupeKey, "dk_old_uncertain");
  assert.equal(lastSent.bundleId, "bnd_1");

  // 3. Remote-only attachment getting 400 UPLOADED_FILE_NOT_FOUND fails cleanly with clear message (no blind re-upload loop)
  const { store: store2, engine: engine2 } = createHarness({
    adapterOverrides: {
      async sendMessage() {
        throw new MockGatewayHttpError("expired", 400, "UPLOADED_FILE_NOT_FOUND");
      },
    },
  });
  await engine2.enqueueItem(
    makeBaseItem({
      id: "remote_expired",
      dedupeKey: "dk_remote_expired",
      targetEntityId: "conv:development:antigravity:c1",
      targetKind: "conversation",
      attachments: [
        {
          id: "att_exp",
          role: "attachment",
          name: "old.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 100,
          storageKind: "remote_uploaded",
          uploadedFileId: "f_gone",
        },
      ],
    })
  );
  await engine2.flushAll();
  const expiredItem = await store2.getItem("remote_expired");
  assert.ok(expiredItem);
  assert.equal(expiredItem.status, "failed");
  assert.match(expiredItem.lastError || "", /缓存已过期/);
});

test("v0.9.17 P1-6 & P2-11: classifyOutboxError treats CHUNKED_UPLOAD_UNSUPPORTED/UPLOAD_CONFLICT as permanent_4xx, preserves Chinese 413 guidance, and uploadBlob receives deterministic clientUploadId", async () => {
  // 1. CHUNKED_UPLOAD_UNSUPPORTED & UPLOAD_CONFLICT -> permanent_4xx preserving original message
  const unsupported = classifyOutboxError(
    new MockGatewayHttpError(
      "电脑端网关版本较旧，升级电脑端后即可不限大小分片传大文件",
      404,
      "CHUNKED_UPLOAD_UNSUPPORTED"
    )
  );
  assert.equal(unsupported.kind, "permanent_4xx");
  assert.equal(unsupported.code, "CHUNKED_UPLOAD_UNSUPPORTED");
  assert.equal(unsupported.message, "电脑端网关版本较旧，升级电脑端后即可不限大小分片传大文件");

  const conflict = classifyOutboxError(
    new MockGatewayHttpError("分片上传会话冲突，请重新发送", 409, "UPLOAD_CONFLICT")
  );
  assert.equal(conflict.kind, "permanent_4xx");
  assert.equal(conflict.code, "UPLOAD_CONFLICT");
  assert.equal(conflict.message, "分片上传会话冲突，请重新发送");

  // 2. 413 with explicit Chinese message is preserved instead of overwritten; English 413 falls back to Chinese default
  const chinese413 = classifyOutboxError(
    new MockGatewayHttpError(
      "单个文件超过分片上传上限 (4096 MiB)，请升级电脑端或拆分后重试",
      413,
      "FILE_TOO_LARGE"
    )
  );
  assert.equal(chinese413.kind, "permanent_4xx");
  assert.equal(chinese413.message, "单个文件超过分片上传上限 (4096 MiB)，请升级电脑端或拆分后重试");

  const english413 = classifyOutboxError(
    new MockGatewayHttpError("Payload Too Large", 413, "PAYLOAD_TOO_LARGE")
  );
  assert.equal(english413.kind, "permanent_4xx");
  assert.equal(english413.message, "附件体积超出服务端限制，无法发送");

  // 3. End-to-end: CHUNKED_UPLOAD_UNSUPPORTED halts retries immediately without requeueing;
  //    and transient upload retry reuses the exact same deterministic clientUploadId derived from blobKey
  let unsupportedUploadCalls = 0;
  const hUnsupported = createHarness({
    adapterOverrides: {
      async uploadBlob() {
        unsupportedUploadCalls += 1;
        throw new MockGatewayHttpError(
          "电脑端网关版本较旧，升级电脑端后即可不限大小分片传大文件",
          404,
          "CHUNKED_UPLOAD_UNSUPPORTED"
        );
      },
    },
  });
  await hUnsupported.store.putBlob("bk_old_gw", new Blob(["big"]));
  await hUnsupported.engine.enqueueItem(
    makeBaseItem({
      id: "old_gw_item",
      attachments: [
        {
          id: "att_old_gw",
          role: "attachment",
          name: "movie.mp4",
          mimeType: "video/mp4",
          sizeBytes: 3,
          storageKind: "idb_blob",
          blobKey: "bk_old_gw",
        },
      ],
    })
  );
  await hUnsupported.engine.flushAll();
  await hUnsupported.engine.flushAll();
  assert.equal(unsupportedUploadCalls, 1);
  const failedOldGw = await hUnsupported.store.getItem("old_gw_item");
  assert.equal(failedOldGw?.status, "failed");
  assert.match(failedOldGw?.lastError || "", /升级电脑端/);

  const capturedClientUploadIds: Array<string | undefined> = [];
  let resumeAttempts = 0;
  const hResume = createHarness({
    adapterOverrides: {
      async uploadBlob(params) {
        resumeAttempts += 1;
        capturedClientUploadIds.push(params.clientUploadId);
        assert.equal(params.blobKey, "bk_resume_stable");
        if (resumeAttempts === 1) {
          throw new TypeError("Simulated drop mid-upload");
        }
        return {
          file_id: "f_resumed_ok",
          name: params.name,
          mime_type: params.mimeType,
          bytes: params.blob.size,
          handled_by_machine: "development",
        };
      },
    },
  });
  await hResume.store.putBlob("bk_resume_stable", new Blob(["chunked-body"]));
  await hResume.engine.enqueueItem(
    makeBaseItem({
      id: "resume_id_item",
      attachments: [
        {
          id: "att_res",
          role: "attachment",
          name: "archive.tar.gz",
          mimeType: "application/gzip",
          sizeBytes: 12,
          storageKind: "idb_blob",
          blobKey: "bk_resume_stable",
        },
      ],
    })
  );
  await hResume.engine.flushAll();
  await hResume.engine.flushAll();
  assert.equal(resumeAttempts, 2);
  assert.equal(capturedClientUploadIds[0], "outbox_bk_resume_stable");
  assert.equal(capturedClientUploadIds[1], "outbox_bk_resume_stable");
  assert.equal(hResume.delivered.length, 1);
});
