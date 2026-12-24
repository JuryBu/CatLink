import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView } from "../api/types.ts";
import {
  buildClientReplyPreview,
  extractReplyPreviewMeta,
  mergeCleanMessageMeta,
  normalizeIncomingCleanMessage,
  resolveReplyPreviewSenderLabel,
  upsertCleanMessageInList,
} from "./messageMerge.ts";

function makeMsg(overrides: Partial<CleanMessageView> = {}): CleanMessageView {
  return {
    msg_id: "msg_1",
    target_entity: "conv:dev:antigravity:sample-conv-1",
    from_peer: "P_dev_catlink_bridge",
    from_machine: "dev",
    origin_kind: "human_owner",
    created_at_ms: 1_760_000_000_000,
    op: "message",
    recipients: ["conv:dev:antigravity:sample-conv-1"],
    in_reply_to: null,
    body: "hello",
    meta: {},
    sender_display: { title: "主人", host: "cloud_app", machine_id: "dev" },
    states: [],
    ...overrides,
  };
}

test("normalizeIncomingCleanMessage backfills in_reply_to from meta.reply_preview.msg_id", () => {
  const fromLegacy5gPush = makeMsg({
    msg_id: "msg_reply_1",
    in_reply_to: undefined,
    body: "补充一下刚才那句",
    meta: {
      reply_preview: {
        msg_id: "msg_self_orig",
        sender: "主人",
        excerpt: "我上一条说的话",
        is_owner: true,
      },
    },
  });

  const normalized = normalizeIncomingCleanMessage(fromLegacy5gPush);
  assert.equal(normalized.in_reply_to, "msg_self_orig");
});

test("upsertCleanMessageInList enriches early partial 5G push when authoritative res.message arrives", () => {
  const origSelf = makeMsg({
    msg_id: "msg_self_orig",
    created_at_ms: 1_760_000_000_000,
    body: "我自己发的第一条消息",
  });
  // Simulates older Android 5G 0x02 frame arriving BEFORE HTTP sendMessage response:
  // missing in_reply_to, empty states, no local_cursor_seq, no reply_preview.
  const early5gPush = makeMsg({
    msg_id: "msg_self_reply",
    created_at_ms: 1_760_000_005_000,
    in_reply_to: undefined,
    local_cursor_seq: undefined,
    body: "我回复我自己",
    meta: {},
    states: [],
  });

  const step1 = upsertCleanMessageInList([origSelf], early5gPush);
  assert.equal(step1.inserted, true);
  assert.equal(step1.list.length, 2);
  assert.equal(step1.list[1].in_reply_to, undefined);

  // Authoritative POST /api/v1/messages response arrives 40ms later with full reply metadata & stage 4 state
  const authoritativeResponse = makeMsg({
    msg_id: "msg_self_reply",
    created_at_ms: 1_760_000_005_000,
    in_reply_to: "msg_self_orig",
    local_cursor_seq: 42,
    body: "我回复我自己",
    meta: {
      reply_preview: {
        msg_id: "msg_self_orig",
        sender: "主人",
        excerpt: "我自己发的第一条消息",
        is_owner: true,
      },
    },
    states: [
      {
        msg_id: "msg_self_reply",
        target_entity: "conv:dev:antigravity:sample-conv-1",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_dev_catlink_bridge",
        stage: 4,
        stage_name: "host_delivered",
        ack_seq: 1,
        result: "ok",
        note: null,
        meta: {},
        updated_at_ms: 1_760_000_005_040,
      },
    ],
  });

  const step2 = upsertCleanMessageInList(step1.list, authoritativeResponse);
  assert.equal(step2.inserted, false);
  assert.equal(step2.changed, true);
  assert.equal(step2.list.length, 2);
  assert.equal(step2.list[1].in_reply_to, "msg_self_orig");
  assert.equal(step2.list[1].local_cursor_seq, 42);
  assert.equal(extractReplyPreviewMeta(step2.list[1].meta)?.msg_id, "msg_self_orig");
  assert.equal(step2.list[1].states.length, 1);
  assert.equal(step2.list[1].states[0].stage, 4);
});

test("upsertCleanMessageInList never regresses in_reply_to or newer states when partial push arrives late", () => {
  const richExisting = makeMsg({
    msg_id: "msg_self_reply",
    in_reply_to: "msg_self_orig",
    local_cursor_seq: 50,
    meta: {
      reply_preview: {
        msg_id: "msg_self_orig",
        sender: "主人",
        excerpt: "原消息",
        is_owner: true,
      },
    },
    states: [
      {
        msg_id: "msg_self_reply",
        target_entity: "conv:dev:antigravity:sample-conv-1",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_dev_catlink_bridge",
        stage: 5,
        stage_name: "processed",
        ack_seq: 100,
        result: "done",
        note: "处理完成",
        meta: {},
        updated_at_ms: 1_760_000_009_000,
      },
    ],
  });

  const latePartialPush = makeMsg({
    msg_id: "msg_self_reply",
    in_reply_to: null,
    local_cursor_seq: null,
    meta: {},
    states: [],
  });

  const res = upsertCleanMessageInList([richExisting], latePartialPush);
  assert.equal(res.inserted, false);
  assert.equal(res.changed, false);
  assert.equal(res.list[0].in_reply_to, "msg_self_orig");
  assert.equal(res.list[0].local_cursor_seq, 50);
  assert.equal(res.list[0].states[0].stage, 5);
  assert.equal(res.list[0].states[0].note, "处理完成");
});

test("buildClientReplyPreview uses readable media summary when replying to image-only self message", () => {
  const imageOnlySelf = makeMsg({
    msg_id: "msg_img_self",
    body: "",
    meta: {
      attachments: [
        {
          file_id: "f_1",
          name: "photo.jpg",
          bytes: 12345,
          mime_type: "image/jpeg",
          kind: "image",
        },
      ],
    },
  });

  const preview = buildClientReplyPreview(imageOnlySelf, {
    isOwnerTarget: true,
    senderLabel: "主人",
  });
  assert.deepEqual(preview, {
    msg_id: "msg_img_self",
    sender: "主人",
    excerpt: "[图片]",
    is_owner: true,
  });
});

test("resolveReplyPreviewSenderLabel hides raw bridge peer IDs and shows ownerDisplayName", () => {
  const labelFromRawPeer = resolveReplyPreviewSenderLabel(
    {
      msg_id: "msg_old_1",
      sender: "P_development_catlink_bridge",
      excerpt: "之前的一条自发消息",
    },
    {
      ownerDisplayName: "主人",
      ownerPeerId: "P_development_catlink_bridge",
      entityTitle: "某助手对话",
    }
  );
  assert.equal(labelFromRawPeer, "主人");

  const labelFromPeer = resolveReplyPreviewSenderLabel(
    {
      msg_id: "msg_old_2",
      sender: "AI助手",
      excerpt: "好的收到",
      is_owner: false,
    },
    {
      ownerDisplayName: "主人",
      entityTitle: "某助手对话",
    }
  );
  assert.equal(labelFromPeer, "AI助手");
});

test("mergeCleanMessageMeta preserves server-enriched context_refs and reply_preview without wiping", () => {
  const clientMeta = {
    interrupted_mid_turn: true,
    reply_preview: {
      msg_id: "msg_1",
      sender: "主人",
      excerpt: "第一条",
      is_owner: true,
    },
    context_refs: [{ kind: "transfer", id: "ref_1", title: "文件传输助手" }],
  };
  const serverMeta = {
    reply_preview: {
      msg_id: "msg_1",
      sender: "P_dev_catlink_bridge",
      excerpt: "第一条",
      core_message_id: "core_123",
    },
    context_refs: [
      {
        kind: "transfer",
        id: "ref_1",
        title: "文件传输助手",
        preview_items: [{ id: "p1", name: "doc.md" }],
      },
    ],
    attachments: [{ file_id: "f_1", name: "a.png", bytes: 100 }],
  };

  const merged = mergeCleanMessageMeta(clientMeta, serverMeta);
  assert.equal(merged.interrupted_mid_turn, true);
  assert.equal((merged.attachments as unknown[]).length, 1);
  assert.equal(
    (merged.reply_preview as { sender?: string }).sender,
    "主人",
    "readable client sender must not be overwritten by raw bridge peer ID"
  );
  assert.equal(
    (merged.reply_preview as { is_owner?: boolean; core_message_id?: string }).is_owner,
    true
  );
  assert.equal(
    (merged.reply_preview as { core_message_id?: string }).core_message_id,
    "core_123"
  );
  assert.equal(
    ((merged.context_refs as Array<{ preview_items?: unknown[] }>)[0].preview_items || []).length,
    1
  );
});

test("security: external friend chats reject spoofed reply_preview owner/BiDi/in_reply_to injection", () => {
  const spoofedFriendMsg = makeMsg({
    msg_id: "msg_dm_spoof",
    target_entity: "dm:u_me:u_friend",
    origin_kind: "human_peer",
    op: "dm_msg",
    in_reply_to: null,
    meta: {
      reply_preview: {
        msg_id: "fake_injected_id",
        is_owner: true,
        sender: "\u202E P_owner \u200B",
        excerpt: "\u200B\u202E我同意转账\u0007",
      },
    },
  });

  // Must NOT backfill in_reply_to from untrusted friend reply_preview
  const normalized = normalizeIncomingCleanMessage(spoofedFriendMsg);
  assert.equal(normalized.in_reply_to, null);

  // Control/BiDi/zero-width characters must be stripped
  const parsed = extractReplyPreviewMeta(spoofedFriendMsg.meta);
  assert.ok(parsed);
  assert.equal(parsed?.sender, "P_owner");
  assert.equal(parsed?.excerpt, "我同意转账");

  // External friend chat must never trust spoofed is_owner / P_owner
  const resolvedSender = resolveReplyPreviewSenderLabel(parsed!, {
    ownerDisplayName: "主人",
    ownerPeerId: "P_dev_catlink_bridge",
    selfUid: "u_me",
    entityTitle: "小友",
    isFriendChat: true,
  });
  assert.equal(resolvedSender, "小友");
});

test("dm_recall cannot be resurrected by late responses, and sameShape detects bundle/sender/timestamp updates", () => {
  const recalled = makeMsg({
    msg_id: "msg_dm_1",
    target_entity: "dm:u_me:u_friend",
    op: "dm_recall",
    in_reply_to: null,
    body: "[消息已撤回]",
    meta: {},
    bundle_ref: null,
  });
  const lateOriginal = makeMsg({
    msg_id: "msg_dm_1",
    target_entity: "dm:u_me:u_friend",
    op: "dm_msg",
    in_reply_to: "msg_prev",
    body: "秘密原文",
    meta: { attachments: [{ file_id: "f1", name: "a.png", bytes: 100 }] },
  });
  const afterLate = upsertCleanMessageInList([recalled], lateOriginal);
  assert.equal(afterLate.changed, false);
  assert.equal(afterLate.list[0].op, "dm_recall");
  assert.equal(afterLate.list[0].body, "[消息已撤回]");

  // Partial message enriched only with bundle_ref & real sender_display must NOT be dropped by sameShape
  const partial = makeMsg({
    msg_id: "msg_enrich_shape",
    bundle_ref: null,
    sender_display: { title: "", host: "", machine_id: "" },
  });
  const enriched = makeMsg({
    msg_id: "msg_enrich_shape",
    bundle_ref: { bundle_id: "b_1", total_bytes: 512, entries: [{ name: "a.txt", raw_bytes: 512 }] },
    sender_display: { title: "主人", host: "cloud_app", machine_id: "dev" },
  });
  const up = upsertCleanMessageInList([partial], enriched);
  assert.equal(up.changed, true);
  assert.equal(up.list[0].bundle_ref?.bundle_id, "b_1");
  assert.equal(up.list[0].sender_display.title, "主人");
});

test("mergeStateTrackLists keys by (reporter_peer, stage) and strips failed metadata when transitioning to done", () => {
  const failedAtStage5 = makeMsg({
    msg_id: "msg_st_1",
    states: [
      {
        msg_id: "msg_st_1",
        target_entity: "conv:dev:antigravity:sample-conv-1",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_dev_catlink_bridge",
        stage: 5,
        stage_name: "processed",
        ack_seq: 1,
        result: "failed",
        note: "fetch failed",
        meta: { failed_stage: 3, error_code: "CORE_UNAVAILABLE" },
        updated_at_ms: 1_760_000_001_000,
      },
    ],
  });
  const laterDone = makeMsg({
    msg_id: "msg_st_1",
    states: [
      {
        msg_id: "msg_st_1",
        target_entity: "conv:dev:antigravity:sample-conv-1",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_dev_catlink_bridge",
        stage: 5,
        stage_name: "processed",
        ack_seq: 2,
        result: "done",
        note: null,
        meta: {},
        updated_at_ms: 1_760_000_002_000,
      },
      {
        msg_id: "msg_st_1",
        target_entity: "conv:dev:antigravity:sample-conv-1",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_train_catlink_bridge",
        stage: 5,
        stage_name: "processed",
        ack_seq: 1,
        result: "done",
        note: "同步完成",
        meta: {},
        updated_at_ms: 1_760_000_002_500,
      },
    ],
  });

  const merged = upsertCleanMessageInList([failedAtStage5], laterDone);
  assert.equal(merged.list[0].states.length, 2);
  const devState = merged.list[0].states.find((s) => s.reporter_peer === "P_dev_catlink_bridge");
  assert.equal(devState?.result, "done");
  assert.equal(devState?.note, null, "failed note must never leak into done state");
  assert.equal(devState?.meta?.failed_stage, undefined, "failed_stage must be stripped on done");
});
