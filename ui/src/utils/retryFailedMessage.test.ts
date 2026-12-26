import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView } from "../api/types.ts";
import type { OutboxItem } from "./outboxStore.ts";
import {
  buildRetryPayloadFromFailedMessage,
  canRetryFailedMessage,
  extractSupersededFailedMsgIds,
  filterSupersededFailedMessages,
  findRetriableOutboxMatch,
  mergeRetryOfMsgIdsIntoMeta,
} from "./retryFailedMessage.ts";
import { summarizeMessageStage } from "./themeSchedule.ts";

function makeFailedConvMsg(overrides: Partial<CleanMessageView> = {}): CleanMessageView {
  return {
    msg_id: "msg_demo_failed_001",
    dedupe_key: "catlink_demo_dedupe_001",
    target_entity: "conv:development:antigravity:demo-conv-0001",
    from_peer: "P_dev_catlink_bridge",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: 1798093150469,
    op: "message",
    recipients: [],
    in_reply_to: "msg_parent_1",
    body: "示例长消息正文：核对布局与重试参数",
    meta: {
      conversation_entity: "conv:development:antigravity:demo-conv-0001",
      core_message_id: "old-core-id",
      client_msg_id: "old-client-id",
      dedupe_key: "old-meta-dedupe",
      client_created_at_ms: 1798093150000,
      failed_stage: 3,
      failed_before_send: true,
      delivery_result: "failed",
      delivery_status: "failed_before_send",
      stream_status: "aborted",
      reply_preview: { sender: "助手", excerpt: "上一轮示例摘要" },
      quote_excerpts: [{ id: "q1", msg_id: "m0", sender_title: "助手", text: "示例引用片段" }],
      attachments: [
        { file_id: "f_img_1", name: "a.jpg", bytes: 1024, mime_type: "image/jpeg" },
        { file_id: "f_img_1", name: "dup.jpg", bytes: 1024 },
      ],
      context_refs: [
        {
          kind: "conversation",
          entity_id: "conv:development:antigravity:other",
          title: "其他对话",
          preview_items: [{ id: "p1", kind: "text", text: "UI-only preview" }],
        },
      ],
      context_refs_preview: [{ kind: "conversation", title: "UI-only" }],
      mentions: ["member_a", "member_a", "member_b"],
    },
    sender_display: { title: "主人", host: "cloud_app", machine_id: "development" },
    states: [
      {
        msg_id: "msg_demo_failed_001",
        target_entity: "conv:development:antigravity:demo-conv-0001",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_dev_catlink_bridge",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 100,
        result: "failed",
        note: "fetch failed",
        meta: {},
        updated_at_ms: 1798093150497,
      },
    ],
    ...overrides,
  };
}

test("canRetryFailedMessage only enables retry for outgoing failed messages and guards friend encrypted media", () => {
  const failed = makeFailedConvMsg();
  const summary = summarizeMessageStage(failed);
  assert.equal(summary.tone, "danger");

  assert.equal(canRetryFailedMessage(failed, { isOut: true, stageSummary: summary }), true);
  assert.equal(canRetryFailedMessage(failed, { isOut: false, stageSummary: summary }), false);

  // Recovered message (earlier failed + later stage=5 done) must NOT be treated as failed even without stageSummary
  const recovered = makeFailedConvMsg({
    states: [
      failed.states[0],
      {
        ...failed.states[0],
        ack_seq: 105,
        result: "done",
        note: "对方已回复",
        updated_at_ms: failed.states[0].updated_at_ms + 5000,
      },
    ],
  });
  assert.equal(canRetryFailedMessage(recovered, { isOut: true }), false);

  // Friend plain text failed -> allowed
  const friendFailedText = makeFailedConvMsg({
    target_entity: "dm:u_a:u_b",
    social_receipt: "failed",
    states: [],
    meta: {},
  });
  assert.equal(canRetryFailedMessage(friendFailedText, { isOut: true, isFriendChat: true }), true);

  // Friend delivered receipt wins over stale failed state entry
  const friendDelivered = makeFailedConvMsg({
    target_entity: "dm:u_a:u_b",
    social_receipt: "delivered",
    states: [failed.states[0]],
    meta: {},
  });
  assert.equal(canRetryFailedMessage(friendDelivered, { isOut: true, isFriendChat: true }), false);

  // P0-2: Friend failed voice note ("[语音消息]") and text+image mixed message MUST NOT retry as stripped plain text
  const friendFailedVoice = makeFailedConvMsg({
    target_entity: "dm:u_a:u_b",
    social_receipt: "failed",
    states: [],
    body: "[语音消息]",
    meta: { voice: { duration_ms: 3200, mime_type: "audio/mp4" }, attachments: [{ file_id: "s_v1", name: "voice.m4a", bytes: 4200 }] },
  });
  assert.equal(canRetryFailedMessage(friendFailedVoice, { isOut: true, isFriendChat: true }), false);
  assert.equal(buildRetryPayloadFromFailedMessage(friendFailedVoice, "dm:u_a:u_b", { isFriendChat: true }).ok, false);

  const friendFailedMixedTextAndImage = makeFailedConvMsg({
    target_entity: "dm:u_a:u_b",
    social_receipt: "failed",
    states: [],
    body: "看看这张图",
    meta: { attachments: [{ file_id: "s_img_1", name: "pic.jpg", bytes: 9800 }] },
  });
  assert.equal(canRetryFailedMessage(friendFailedMixedTextAndImage, { isOut: true, isFriendChat: true }), false);
  assert.equal(
    buildRetryPayloadFromFailedMessage(friendFailedMixedTextAndImage, "dm:u_a:u_b", { isFriendChat: true }).ok,
    false
  );
});

test("buildRetryPayloadFromFailedMessage seeds pending_uploads for offline Outbox, strips stale attachments & ephemeral fields, and recovers voice file_id", () => {
  const failed = makeFailedConvMsg();
  const res = buildRetryPayloadFromFailedMessage(
    failed,
    "conv:development:antigravity:demo-conv-0001"
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.equal(res.payload.body, failed.body);
  assert.equal(res.payload.in_reply_to, "msg_parent_1");
  assert.deepEqual(res.payload.file_ids, ["f_img_1"]);
  assert.deepEqual(res.payload.mentions, ["member_a", "member_b"]);
  assert.equal(res.payload.bundle_ref, null);

  // P0-1: pending_uploads seeded so offline Outbox preserves remote_uploaded file_ids, and stale meta.attachments stripped
  assert.equal(res.payload.pending_uploads?.length, 1);
  assert.equal(res.payload.pending_uploads?.[0].file_id, "f_img_1");
  assert.equal(res.payload.pending_uploads?.[0].name, "a.jpg");
  assert.equal(res.payload.pending_uploads?.[0].uploadedByMachine, "development");
  assert.equal(res.payload.meta?.attachments, undefined);

  // Ephemeral attempt & failure metadata must all be stripped
  for (const key of [
    "core_message_id",
    "client_msg_id",
    "dedupe_key",
    "client_created_at_ms",
    "failed_stage",
    "failed_before_send",
    "delivery_result",
    "delivery_status",
    "stream_status",
    "context_refs_preview",
  ]) {
    assert.equal(res.payload.meta?.[key], undefined, `ephemeral key ${key} must be stripped`);
  }

  // Business metadata preserved
  assert.deepEqual(res.payload.meta?.reply_preview, { sender: "助手", excerpt: "上一轮示例摘要" });
  assert.equal(Array.isArray(res.payload.meta?.quote_excerpts), true);

  // context_refs must strip client-only preview_items
  assert.equal(res.payload.context_refs?.length, 1);
  assert.equal((res.payload.context_refs?.[0] as unknown as Record<string, unknown>).preview_items, undefined);
  const metaRefs = res.payload.meta?.context_refs as Array<Record<string, unknown>> | undefined;
  assert.equal(metaRefs?.[0]?.preview_items, undefined);

  // Voice-only message where file_id exists only in meta.voice.file_id
  const voiceOnly = makeFailedConvMsg({
    body: "[语音消息]",
    meta: { voice: { file_id: "f_voice_99", duration_ms: 4500, mime_type: "audio/webm", name: "v.webm" } },
  });
  const voiceRes = buildRetryPayloadFromFailedMessage(voiceOnly, failed.target_entity);
  assert.equal(voiceRes.ok, true);
  if (voiceRes.ok) {
    assert.deepEqual(voiceRes.payload.file_ids, ["f_voice_99"]);
    assert.equal(voiceRes.payload.pending_uploads?.[0].file_id, "f_voice_99");
  }
});

test("buildRetryPayloadFromFailedMessage enforces friend privacy redline on pure text retry", () => {
  const friendMsg = makeFailedConvMsg({
    target_entity: "dm:u_1:u_2",
    social_receipt: "failed",
    states: [],
    in_reply_to: null,
    body: "你好呀",
    meta: {
      context_refs: [{ kind: "conversation", title: "secret" }],
      mentions: ["internal_agent"],
      reply_preview: { msg_id: "msg_prev_dm", sender: "我", excerpt: "上一条" },
    },
  });
  const okRes = buildRetryPayloadFromFailedMessage(friendMsg, "dm:u_1:u_2", { isFriendChat: true });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.deepEqual(okRes.payload.file_ids, []);
    assert.equal(okRes.payload.pending_uploads, undefined);
    assert.equal(okRes.payload.context_refs, undefined);
    assert.equal(okRes.payload.mentions, undefined);
    assert.equal(okRes.payload.meta?.context_refs, undefined);
    assert.equal(okRes.payload.meta?.mentions, undefined);
    assert.equal(okRes.payload.meta?.reply_preview, undefined);
    assert.equal(okRes.payload.in_reply_to, "msg_prev_dm");
  }
});

test("findRetriableOutboxMatch locates non-sending outbox item with matching dedupe_key", () => {
  const failed = makeFailedConvMsg();
  const outbox: OutboxItem[] = [
    {
      id: "ob_1",
      dedupeKey: "catlink_demo_dedupe_001",
      targetEntityId: "conv:development:antigravity:demo-conv-0001",
      targetKind: "conversation",
      scope: "uploads",
      body: failed.body,
      attachments: [],
      status: "failed",
      attemptCount: 1,
      createdAtMs: 1000,
      updatedAtMs: 2000,
    },
  ];
  const hit = findRetriableOutboxMatch(failed, outbox);
  assert.equal(hit?.id, "ob_1");

  const sendingOnly = [{ ...outbox[0], status: "sending" as const }];
  assert.equal(findRetriableOutboxMatch(failed, sendingOnly), null);
});

test("v0.9.21: retry payload records retry_of_msg_id chain and hides superseded failed bubbles safely", () => {
  const failed1 = makeFailedConvMsg({ msg_id: "msg_fail_1", body: "第一次失败" });
  const retry1 = buildRetryPayloadFromFailedMessage(failed1, failed1.target_entity);
  assert.equal(retry1.ok, true);
  if (!retry1.ok) return;
  assert.equal(retry1.payload.meta?.retry_of_msg_id, "msg_fail_1");
  assert.deepEqual(retry1.payload.meta?.retry_of_msg_ids, ["msg_fail_1"]);

  // Second retry chains both failed msg ids so multi-failure history never leaves ghost bubbles
  const failed2 = makeFailedConvMsg({
    msg_id: "msg_fail_2",
    body: "第一次失败",
    meta: { ...retry1.payload.meta },
  });
  const retry2 = buildRetryPayloadFromFailedMessage(failed2, failed2.target_entity);
  assert.equal(retry2.ok, true);
  if (!retry2.ok) return;
  assert.equal(retry2.payload.meta?.retry_of_msg_id, "msg_fail_2");
  assert.deepEqual(retry2.payload.meta?.retry_of_msg_ids, ["msg_fail_1", "msg_fail_2"]);
  assert.deepEqual(extractSupersededFailedMsgIds(retry2.payload.meta), ["msg_fail_1", "msg_fail_2"]);

  // Delivered normal message and assistant message are NEVER hidden even if referenced
  const deliveredMsg = makeFailedConvMsg({
    msg_id: "msg_delivered_3",
    body: "第一次失败",
    meta: { ...retry2.payload.meta },
    states: [{ stage: "delivery", result: "done", updated_at_ms: 2000 }],
  });
  const incomingAssistant = makeFailedConvMsg({
    msg_id: "msg_ai_reply",
    from_peer: "antigravity:dev",
    origin_kind: "agent_message",
    states: [],
  });

  const visible = filterSupersededFailedMessages(
    [failed1, incomingAssistant, failed2, deliveredMsg],
    {
      ownerPeerId: "P_owner",
      selfUid: null,
      isFriendChat: false,
    }
  );
  assert.deepEqual(
    visible.map((m) => m.msg_id),
    ["msg_ai_reply", "msg_delivered_3"]
  );

  // Local immediate suppression hides failed bubble before server confirms,
  // but never hides a delivered message even if its id were mistakenly present
  const onlyFailedAndDelivered = filterSupersededFailedMessages([failed1, deliveredMsg], {
    ownerPeerId: "P_owner",
    selfUid: null,
    isFriendChat: false,
    localSuppressedIds: new Set(["msg_fail_1", "msg_delivered_3"]),
  });
  assert.deepEqual(
    onlyFailedAndDelivered.map((m) => m.msg_id),
    ["msg_delivered_3"]
  );

  // Outbox retry helper merges retry lineage into existing outbox meta
  const mergedMeta = mergeRetryOfMsgIdsIntoMeta({ custom: 1 }, "msg_fail_9");
  assert.equal(mergedMeta?.custom, 1);
  assert.equal(mergedMeta?.retry_of_msg_id, "msg_fail_9");
  assert.deepEqual(mergedMeta?.retry_of_msg_ids, ["msg_fail_9"]);
});
