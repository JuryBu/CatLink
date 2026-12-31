import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView } from "../api/types.ts";
import {
  createSocialPendingQueue,
  isSocialPendingMessageId,
  SOCIAL_PENDING_MSG_PREFIX,
} from "./socialPendingQueue.ts";
import { isSafeRemoteForwardUrl, sanitizeRemoteForwardSource } from "./outboxStore.ts";
import { deduplicateHybridMessages } from "./nativeAgentFormat.ts";
import { sanitizeDraftMap } from "./drafts.ts";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

test("v0.9.29 SocialPendingQueue: strict per-entity FIFO, instant optimistic sending, and atomic replacement", async () => {
  const upserts: Array<{ entityId: string; msg: CleanMessageView }> = [];
  const replacements: Array<{ entityId: string; tempId: string; finalMsg: CleanMessageView }> = [];
  const removals: Array<{ entityId: string; tempId: string }> = [];
  const sentOrder: string[] = [];
  const deferredResolvers: Array<() => void> = [];

  const queue = createSocialPendingQueue({
    async fetchRemoteBlob() {
      return new Blob(["remote-bytes"], { type: "image/jpeg" });
    },
    async uploadSocialAttachment(_file, name) {
      return { file_id: `sf_${name}`, name };
    },
    async sendFriendMessage(params) {
      await new Promise<void>((resolve) => {
        deferredResolvers.push(resolve);
      });
      sentOrder.push(params.body);
      return {
        msg_id: `real_${sentOrder.length}`,
        message: {
          msg_id: `real_${sentOrder.length}`,
          dedupe_key: params.dedupe_key,
          target_entity: params.entity_id,
          from_peer: "u_me",
          from_machine: "android",
          origin_kind: "human_owner",
          is_self: true,
          sender_uid: "u_me",
          social_receipt: "sent",
          created_at_ms: Date.now(),
          op: "dm_msg",
          recipients: [],
          in_reply_to: params.in_reply_to,
          body: params.body,
          meta: {},
          sender_display: { title: "我", host: "social", machine_id: "" },
          states: [],
        },
      };
    },
    onUpsertOptimisticMessage(entityId, msg) {
      upserts.push({ entityId, msg });
    },
    onReplaceOptimisticMessage(entityId, tempId, finalMsg) {
      replacements.push({ entityId, tempId, finalMsg });
    },
    onRemoveOptimisticMessage(entityId, tempId) {
      removals.push({ entityId, tempId });
    },
  });

  const job1 = queue.enqueue({
    entityId: "dm:u_a:u_me",
    body: "第一条",
    selfUid: "u_me",
  });
  const job2 = queue.enqueue({
    entityId: "dm:u_a:u_me",
    body: "第二条",
    selfUid: "u_me",
  });

  assert.ok(job1.tempMsgId.startsWith(SOCIAL_PENDING_MSG_PREFIX));
  assert.equal(isSocialPendingMessageId(job1.tempMsgId), true);
  assert.equal(isSocialPendingMessageId("msg_real_1"), false);
  // Both optimistic bubbles appeared immediately before any network resolves
  assert.equal(upserts.length, 2);
  assert.equal(upserts[0].msg.social_receipt, "sending");
  assert.equal(upserts[1].msg.social_receipt, "sending");

  await flushMicrotasks();
  // Strict FIFO: only first sendFriendMessage has been invoked so far
  assert.equal(deferredResolvers.length, 1);
  deferredResolvers.shift()!();
  await flushMicrotasks();

  assert.equal(deferredResolvers.length, 1);
  deferredResolvers.shift()!();
  await flushMicrotasks();

  assert.deepEqual(sentOrder, ["第一条", "第二条"]);
  assert.equal(replacements.length, 2);
  assert.equal(replacements[0].tempId, job1.tempMsgId);
  assert.equal(replacements[0].finalMsg.msg_id, "real_1");
  assert.equal(replacements[1].tempId, job2.tempMsgId);
  assert.equal(replacements[1].finalMsg.msg_id, "real_2");
  assert.equal(queue.listJobs().length, 0);
  assert.equal(removals.length, 0);
});

test("v0.9.29 SocialPendingQueue: remote forward fetch -> upload -> failure -> retry & cancel + clearAll safety", async () => {
  const upserts: CleanMessageView[] = [];
  const replacements: CleanMessageView[] = [];
  const removals: string[] = [];
  let failOnce = true;
  let fetchCount = 0;
  let uploadCount = 0;

  const queue = createSocialPendingQueue({
    async fetchRemoteBlob(source) {
      fetchCount += 1;
      assert.equal(source.url, "/api/v1/files/f_demo_42");
      return new Blob(["hello-img"], { type: "image/png" });
    },
    async uploadSocialAttachment() {
      uploadCount += 1;
      return { file_id: "sf_encrypted_1" };
    },
    async sendFriendMessage(params) {
      if (failOnce) {
        failOnce = false;
        throw new Error("暂时断开");
      }
      assert.deepEqual(params.file_ids, ["sf_encrypted_1"]);
      return { msg_id: "dm_sent_ok" };
    },
    onUpsertOptimisticMessage(_eid, msg) {
      upserts.push(msg);
    },
    onReplaceOptimisticMessage(_eid, _tempId, finalMsg) {
      replacements.push(finalMsg);
    },
    onRemoveOptimisticMessage(_eid, tempId) {
      removals.push(tempId);
    },
  });

  const job = queue.enqueue({
    entityId: "dm:u_friend:u_me",
    body: "转发给你",
    attachments: [
      {
        id: "att_1",
        name: "pic.png",
        mimeType: "image/png",
        sizeBytes: 9,
        remoteSource: {
          url: "/api/v1/files/f_demo_42",
          fileId: "f_demo_42",
          sourceScope: "uploads",
          isImage: true,
        },
      },
    ],
  });

  await flushMicrotasks();
  assert.equal(fetchCount, 1);
  assert.equal(uploadCount, 1);
  const failedState = queue.listJobs("dm:u_friend:u_me")[0];
  assert.ok(failedState);
  assert.equal(failedState.status, "failed");
  assert.match(failedState.error || "", /暂时断开/);

  // Retry reuses already-uploaded file_id without redundant re-fetch/re-upload
  assert.equal(queue.retry(job.tempMsgId), true);
  await flushMicrotasks();
  assert.equal(fetchCount, 1);
  assert.equal(uploadCount, 1);
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].msg_id, "dm_sent_ok");

  // Unsafe external SSRF URL is rejected cleanly
  const badJob = queue.enqueue({
    entityId: "dm:u_friend:u_me",
    body: "bad",
    attachments: [
      {
        id: "att_bad",
        name: "evil.png",
        mimeType: "image/png",
        sizeBytes: 10,
        remoteSource: {
          url: "https://evil.example.com/steal.png",
        },
      },
    ],
  });
  await flushMicrotasks();
  assert.equal(queue.listJobs()[0]?.status, "failed");
  assert.equal(queue.cancel(badJob.tempMsgId), true);
  assert.deepEqual(removals, [badJob.tempMsgId]);
  assert.equal(queue.listJobs().length, 0);

  // clearAll immediately drops all in-memory jobs
  queue.enqueue({ entityId: "dm:u_friend:u_me", body: "purge-me" });
  queue.clearAll();
  assert.equal(queue.listJobs().length, 0);
});

test("v0.9.29 isSafeRemoteForwardUrl enforces strict SSRF whitelist", () => {
  assert.equal(isSafeRemoteForwardUrl("/api/v1/files/f_123"), true);
  assert.equal(isSafeRemoteForwardUrl("/api/v1/bundles/b_1/entries/a.pdf"), true);
  assert.equal(isSafeRemoteForwardUrl("/social-media/sf_1"), true);
  assert.equal(isSafeRemoteForwardUrl("/shared-inbox/batch1/f1"), true);
  assert.equal(isSafeRemoteForwardUrl("https://appassets.androidplatform.net/shared-inbox/b/f"), true);
  assert.equal(isSafeRemoteForwardUrl("http://127.0.0.1:19800/api/v1/files/f_1?token=x"), true);
  assert.equal(isSafeRemoteForwardUrl("blob:https://app.local/1234"), true);
  assert.equal(isSafeRemoteForwardUrl("data:image/png;base64,AAAA"), true);

  assert.equal(isSafeRemoteForwardUrl("https://evil.example.com/api/v1/files/f_1"), false);
  assert.equal(isSafeRemoteForwardUrl("http://203.0.113.10/latest/meta-data/"), false);
  assert.equal(isSafeRemoteForwardUrl("//evil.example.com/api/v1/files/f_1"), false);
  assert.equal(isSafeRemoteForwardUrl("/api/v1/files/../../etc/passwd"), false);
  assert.equal(isSafeRemoteForwardUrl("javascript:alert(1)"), false);
  assert.equal(isSafeRemoteForwardUrl("file:///C:/Windows/win.ini"), false);
  assert.equal(isSafeRemoteForwardUrl(""), false);
  // P0-1 adversarial regression: encoded traversal, backslashes, userinfo, SVG data URLs
  assert.equal(isSafeRemoteForwardUrl("/api/v1/files/%2e%2e/social/identity/export"), false);
  assert.equal(isSafeRemoteForwardUrl("http://127.0.0.1:19800/api/v1/files/%2e%2e%2fsecret"), false);
  assert.equal(isSafeRemoteForwardUrl("https://appassets.androidplatform.net/shared-inbox/%2e%2e/databases/social.db"), false);
  assert.equal(isSafeRemoteForwardUrl("http://user:pass@127.0.0.1:8080/api/v1/files/x"), false);
  assert.equal(isSafeRemoteForwardUrl("data:image/svg+xml;base64,PHN2Zy8+"), false);
  assert.equal(isSafeRemoteForwardUrl("/api/v1/files/a\\b"), false);

  // sanitizeRemoteForwardSource individually filters url & sourceUrl (no OR piggyback)
  const sanitized = sanitizeRemoteForwardSource({
    url: "/api/v1/files/f_ok",
    sourceUrl: "/api/v1/social/identity/export-recovery",
    fileId: "f_ok",
    sourceScope: "uploads",
  });
  assert.deepEqual(sanitized, {
    url: "/api/v1/files/f_ok",
    fileId: "f_ok",
    sourceScope: "uploads",
  });
  assert.equal(
    sanitizeRemoteForwardSource({
      url: "https://evil.example.com/x",
      sourceUrl: "/api/v1/files/%2e%2e/secret",
    }),
    undefined
  );
});

test("v0.9.29 adversarial regressions: realtime reconcile, deduplicateHybridMessages beats failed social_pending, staged cleanup, and no social drafts", async () => {
  // 1. reconcileDeliveredByDedupeKey + onDiscardStagedAttachment / onClearStagedAttachments
  const discarded: string[] = [];
  let clearedCount = 0;
  const replaced: Array<{ tempId: string; realId: string }> = [];
  let releaseSend: (() => void) | null = null;

  const q = createSocialPendingQueue({
    async fetchRemoteBlob() {
      return new Blob(["ok"]);
    },
    async uploadSocialAttachment() {
      return { file_id: "sf_staged_1" };
    },
    async sendFriendMessage() {
      await new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      return { msg_id: "dm_late_response" };
    },
    onUpsertOptimisticMessage() {},
    onReplaceOptimisticMessage(_eid, tempId, finalMsg) {
      replaced.push({ tempId, realId: finalMsg.msg_id });
    },
    onRemoveOptimisticMessage() {},
    onDiscardStagedAttachment(fid) {
      discarded.push(fid);
    },
    onClearStagedAttachments() {
      clearedCount += 1;
    },
  });

  const pendingJob = q.enqueue({
    entityId: "dm:u_a:u_b",
    body: "hi",
    attachments: [{ id: "a1", name: "x.png", mimeType: "image/png", sizeBytes: 2, localFile: new Blob(["ab"]) }],
  });
  await flushMicrotasks();
  assert.ok(releaseSend);

  const pushedFinal: CleanMessageView = {
    msg_id: "dm_real_from_ws",
    dedupe_key: pendingJob.dedupeKey,
    target_entity: "dm:u_a:u_b",
    from_peer: "u_a",
    from_machine: "android",
    origin_kind: "human_owner",
    is_self: true,
    sender_uid: "u_a",
    social_receipt: "sent",
    created_at_ms: pendingJob.createdAtMs - 5000, // even if phone clock is ahead of server
    op: "dm_msg",
    recipients: [],
    in_reply_to: null,
    body: "hi",
    meta: { dedupe_key: pendingJob.dedupeKey },
    sender_display: { title: "我", host: "social", machine_id: "" },
    states: [],
  };
  assert.equal(q.reconcileDeliveredByDedupeKey("dm:u_a:u_b", pendingJob.dedupeKey, pushedFinal), true);
  assert.deepEqual(replaced, [{ tempId: pendingJob.tempMsgId, realId: "dm_real_from_ws" }]);
  assert.deepEqual(discarded, ["sf_staged_1"]);
  releaseSend!();
  await flushMicrotasks();
  assert.equal(q.listJobs().length, 0);

  q.clearAll();
  assert.equal(clearedCount, 1);

  // 2. deduplicateHybridMessages always prefers confirmed message over failed social_pending placeholder
  const failedTemp: CleanMessageView = {
    ...pushedFinal,
    msg_id: pendingJob.tempMsgId,
    social_receipt: "failed",
    created_at_ms: pushedFinal.created_at_ms + 9999,
    states: [
      {
        msg_id: pendingJob.tempMsgId,
        target_entity: "dm:u_a:u_b",
        from_peer: "u_a",
        reporter_peer: "u_a",
        stage: 1,
        stage_name: "failed_before_send",
        ack_seq: 1,
        result: "failed",
        note: "timeout",
        meta: {},
        updated_at_ms: Date.now(),
      },
    ],
  };
  const deduped = deduplicateHybridMessages([failedTemp, { ...pushedFinal, dedupe_key: undefined }]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].msg_id, "dm_real_from_ws");
  assert.equal(deduped[0].social_receipt, "sent");

  // 3. sanitizeDraftMap never persists E2EE friend/room plaintext drafts
  const cleanDrafts = sanitizeDraftMap({
    "conv:dev:ag:1": "正常 AI 草稿",
    "dm:u_a:u_b": "私密好友明文草稿",
    "room:r_1": "私密群聊草稿",
    "u_12345": "私密账号草稿",
  });
  assert.deepEqual(cleanDrafts, { "conv:dev:ag:1": "正常 AI 草稿" });
});
