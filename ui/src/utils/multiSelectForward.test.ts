import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView } from "../api/types.ts";
import { formatFullTimestamp } from "./dateFormat.ts";
import { TRANSFER_ENTITY_ID } from "./entityHelpers.ts";
import { normalizeIncomingSharePayload } from "./incomingShare.ts";
import {
  MAX_MULTI_FORWARD_FILES,
  MAX_MULTI_SELECT_MESSAGES,
  buildBatchCopyText,
  buildCombinedForwardPayload,
  buildIndividualForwardPayloads,
  sortSelectedMessagesChronologically,
} from "./multiSelectForward.ts";

function localTs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0
): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

function makeMessage(overrides: Partial<CleanMessageView> & { msg_id: string }): CleanMessageView {
  return {
    target_entity: "conv:development:antigravity:catlink_dev",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: localTs(2026, 12, 20, 14, 0),
    op: "msg",
    recipients: [],
    body: "",
    meta: {},
    bundle_ref: null,
    sender_display: {
      title: "主人",
      host: "owner",
      machine_id: "development",
    },
    states: [],
    ...overrides,
  };
}

function makeAgentMessage(
  overrides: Partial<CleanMessageView> & { msg_id: string }
): CleanMessageView {
  return makeMessage({
    from_peer: "P_dev_ag",
    origin_kind: "agent_peer",
    sender_display: {
      title: "开发助手",
      host: "antigravity",
      machine_id: "development",
    },
    ...overrides,
  });
}

test("exports expected multi-select forward limit constants", () => {
  assert.equal(MAX_MULTI_FORWARD_FILES, 20);
  assert.equal(MAX_MULTI_SELECT_MESSAGES, 30);
});

test("sortSelectedMessagesChronologically filters, deduplicates msg_id, sorts ascending, and preserves order on equal timestamps", () => {
  const t1 = localTs(2026, 12, 20, 10, 0);
  const t2 = localTs(2026, 12, 20, 10, 5);
  const t3 = localTs(2026, 12, 20, 10, 10);

  const mLate = makeMessage({ msg_id: "m_late", created_at_ms: t3, body: "晚发" });
  const mTieA = makeMessage({ msg_id: "m_tie_a", created_at_ms: t2, body: "同刻A" });
  const mTieB = makeMessage({ msg_id: "m_tie_b", created_at_ms: t2, body: "同刻B" });
  const mEarly = makeMessage({ msg_id: "m_early", created_at_ms: t1, body: "早发" });
  const mEarlyDup = makeMessage({ msg_id: "m_early", created_at_ms: t3, body: "重复副本" });
  const mUnselected = makeMessage({ msg_id: "m_skip", created_at_ms: t1, body: "未选中" });

  const input = [mLate, mTieA, mUnselected, mEarly, mTieB, mEarlyDup];
  const snapshotIds = input.map((m) => m.msg_id);

  // Set input
  const sortedFromSet = sortSelectedMessagesChronologically(
    input,
    new Set(["m_late", "m_tie_b", "m_tie_a", "m_early", "m_not_found"])
  );
  assert.deepEqual(
    sortedFromSet.map((m) => m.msg_id),
    ["m_early", "m_tie_a", "m_tie_b", "m_late"]
  );
  // Keeps first occurrence when msg_id duplicates exist
  assert.equal(sortedFromSet[0].body, "早发");
  // Does not mutate input array
  assert.deepEqual(
    input.map((m) => m.msg_id),
    snapshotIds
  );

  // Array input with duplicate ids
  const sortedFromArray = sortSelectedMessagesChronologically(input, [
    "m_tie_b",
    "m_tie_a",
    "m_tie_a",
  ]);
  assert.deepEqual(
    sortedFromArray.map((m) => m.msg_id),
    ["m_tie_a", "m_tie_b"]
  );

  // Empty selection
  assert.deepEqual(sortSelectedMessagesChronologically(input, []), []);
  assert.deepEqual(sortSelectedMessagesChronologically([], new Set(["m_early"])), []);
});

test("buildCombinedForwardPayload keeps single text or single-sender text+media clean without redundant header", () => {
  const singleText = makeMessage({
    msg_id: "m_single_1",
    body: "  明天下午三点开会，记得带测试机  ",
    created_at_ms: localTs(2026, 12, 20, 14, 10),
  });

  const payload1 = buildCombinedForwardPayload({
    messages: [singleText],
    sourceEntityId: "conv:development:antigravity:catlink_dev",
    sourceTitle: "猫猫连线开发",
  });
  assert.ok(payload1);
  assert.equal(payload1.mode, "forward");
  assert.equal(payload1.source_entity_id, "conv:development:antigravity:catlink_dev");
  assert.equal(payload1.text, "明天下午三点开会，记得带测试机");
  assert.equal(payload1.subject, "");
  assert.equal(payload1.files.length, 0);
  assert.equal(payload1.skipped_reasons.length, 0);

  // Single sender: 1 text message + 2 pure image messages -> preserve clean text directly
  const img1 = makeMessage({
    msg_id: "m_img_1",
    created_at_ms: localTs(2026, 12, 20, 14, 11),
    body: "",
    meta: {
      attachments: [
        { file_id: "f_img_0001", name: "shot1.png", bytes: 1024, mime_type: "image/png", kind: "image" },
      ],
    },
  });
  const img2 = makeMessage({
    msg_id: "m_img_2",
    created_at_ms: localTs(2026, 12, 20, 14, 12),
    body: "",
    meta: {
      attachments: [
        { file_id: "f_img_0002", name: "shot2.jpg", bytes: 2048, mime_type: "image/jpeg", kind: "image" },
      ],
    },
  });

  const payload2 = buildCombinedForwardPayload({
    messages: [img2, singleText, img1],
    sourceTitle: "猫猫连线开发",
  });
  assert.ok(payload2);
  assert.equal(payload2.text, "明天下午三点开会，记得带测试机");
  assert.deepEqual(
    payload2.files.map((f) => f.file_id),
    ["f_img_0001", "f_img_0002"]
  );
  assert.ok(normalizeIncomingSharePayload(payload2));
});

test("buildCombinedForwardPayload handles File Transfer Assistant pure multi-image and text+image merges cleanly", () => {
  const t1 = localTs(2026, 12, 20, 15, 0);
  const t2 = localTs(2026, 12, 20, 15, 1);
  const t3 = localTs(2026, 12, 20, 15, 2);

  const imgA = makeMessage({
    msg_id: "tr_1",
    target_entity: TRANSFER_ENTITY_ID,
    created_at_ms: t1,
    body: "",
    meta: {
      attachments: [
        { file_id: "f_tr_img_1", name: "photo1.png", bytes: 4096, mime_type: "image/png", kind: "image" },
      ],
    },
  });
  const imgB = makeMessage({
    msg_id: "tr_2",
    target_entity: TRANSFER_ENTITY_ID,
    created_at_ms: t2,
    body: "",
    meta: {
      attachments: [
        { file_id: "f_tr_img_2", name: "photo2.webp", bytes: 5120, mime_type: "image/webp", kind: "image" },
      ],
    },
  });

  // Pure media batch in transfer assistant leaves text empty
  const pureMediaPayload = buildCombinedForwardPayload({
    messages: [imgB, imgA],
  });
  assert.ok(pureMediaPayload);
  assert.equal(pureMediaPayload.source_entity_id, TRANSFER_ENTITY_ID);
  assert.equal(pureMediaPayload.text, "");
  assert.deepEqual(
    pureMediaPayload.files.map((f) => f.file_id),
    ["f_tr_img_1", "f_tr_img_2"]
  );
  assert.equal(pureMediaPayload.files[0].source_scope, "transfer");
  assert.equal(pureMediaPayload.files[1].source_scope, "transfer");

  // Single text note + images in transfer assistant (even across differing peer labels) stays concise without header
  const noteFromOtherDevice = makeMessage({
    msg_id: "tr_3",
    target_entity: TRANSFER_ENTITY_ID,
    from_peer: "P_phone_device",
    origin_kind: "human_peer",
    sender_display: { title: "手机端", host: "android", machine_id: "phone" },
    created_at_ms: t3,
    body: "刚才拍的两张白板照片",
  });
  const transferTextAndMedia = buildCombinedForwardPayload({
    messages: [imgA, imgB, noteFromOtherDevice],
    sourceEntityId: TRANSFER_ENTITY_ID,
    sourceTitle: "文件传输助手",
  });
  assert.ok(transferTextAndMedia);
  assert.equal(transferTextAndMedia.text, "刚才拍的两张白板照片");
  assert.equal(transferTextAndMedia.files.length, 2);
});

test("buildCombinedForwardPayload formats multi-turn and cross-sender mixed text/media chronologically with header", () => {
  const t1 = localTs(2026, 12, 20, 9, 30);
  const t2 = localTs(2026, 12, 20, 9, 32);
  const t3 = localTs(2026, 12, 20, 9, 35);
  const t4 = localTs(2026, 12, 20, 9, 36);

  const msg1 = makeMessage({
    msg_id: "c_1",
    created_at_ms: t1,
    body: "帮我看下这个报错截图",
  });
  const msg2 = makeMessage({
    msg_id: "c_2",
    created_at_ms: t2,
    body: "",
    meta: {
      attachments: [
        { file_id: "f_err_img_1", name: "crash.png", bytes: 8192, mime_type: "image/png", kind: "image" },
      ],
    },
  });
  const msg3 = makeAgentMessage({
    msg_id: "c_3",
    created_at_ms: t3,
    body: "定位到了，是空指针问题，我把补丁放附件里了",
    meta: {
      attachments: [
        { file_id: "f_patch_01", name: "fix.diff", bytes: 1200, mime_type: "text/plain", kind: "file" },
      ],
    },
  });
  const msg4 = makeAgentMessage({
    msg_id: "c_4",
    created_at_ms: t4,
    body: "[语音消息]",
    meta: {
      voice: {
        file_id: "f_voice_01",
        name: "explain.webm",
        mime_type: "audio/webm",
        duration_ms: 4200,
      },
    },
  });

  // Intentionally pass out-of-order messages
  const payload = buildCombinedForwardPayload({
    messages: [msg4, msg2, msg3, msg1],
    sourceEntityId: "conv:development:antigravity:catlink_dev",
    sourceTitle: "猫猫连线开发",
    ownerDisplayName: "星尘",
  });

  assert.ok(payload);
  assert.equal(payload.mode, "forward");
  assert.deepEqual(
    payload.files.map((f) => f.file_id),
    ["f_err_img_1", "f_patch_01", "f_voice_01"]
  );
  // Multi-message forward does not attach single-message voice_meta
  assert.equal(payload.voice_meta, undefined);

  const expectedText = [
    "【合并转发 · 猫猫连线开发（4 条消息）】",
    `[星尘 ${formatFullTimestamp(t1)}]\n帮我看下这个报错截图`,
    `[星尘 ${formatFullTimestamp(t2)}]\n[图片: crash.png]`,
    `[开发助手 ${formatFullTimestamp(t3)}]\n定位到了，是空指针问题，我把补丁放附件里了`,
    `[开发助手 ${formatFullTimestamp(t4)}]\n[语音: explain.webm]`,
  ].join("\n\n");
  assert.equal(payload.text, expectedText);

  // Cross-sender: 1 text from owner + 1 pure image from friend still keeps attribution and header
  const friendDm = "dm:u_11111111111111111111:u_22222222222222222222";
  const myAsk = makeMessage({
    msg_id: "dm_1",
    target_entity: friendDm,
    is_self: true,
    sender_uid: "u_11111111111111111111",
    origin_kind: "human_peer",
    created_at_ms: t1,
    body: "拍一下封面给我看看",
    sender_display: { title: "", host: "social", machine_id: "" },
  });
  const friendPic = makeMessage({
    msg_id: "dm_2",
    target_entity: friendDm,
    is_self: false,
    sender_uid: "u_22222222222222222222",
    from_peer: "u_22222222222222222222",
    origin_kind: "human_peer",
    created_at_ms: t2,
    body: "",
    sender_display: { title: "小明", host: "social", machine_id: "" },
    meta: {
      attachments: [
        { file_id: "f_cover_01", name: "cover.jpg", bytes: 4096, mime_type: "image/jpeg", kind: "image" },
      ],
    },
  });

  const socialCombined = buildCombinedForwardPayload({
    messages: [friendPic, myAsk],
    sourceEntityId: friendDm,
    selfUid: "u_11111111111111111111",
  });
  assert.ok(socialCombined);
  assert.equal(socialCombined.files[0].source_scope, "social");
  assert.equal(
    socialCombined.text,
    [
      "【合并转发（2 条消息）】",
      `[我 ${formatFullTimestamp(t1)}]\n拍一下封面给我看看`,
      `[小明 ${formatFullTimestamp(t2)}]\n[图片: cover.jpg]`,
    ].join("\n\n")
  );
});

test("buildCombinedForwardPayload preserves single voice_meta when only one voice message is selected", () => {
  const voiceMsg = makeMessage({
    msg_id: "v_only_1",
    created_at_ms: localTs(2026, 12, 20, 16, 0),
    body: "[语音消息]",
    meta: {
      voice: {
        file_id: "f_voice_only_99",
        name: "note.webm",
        mime_type: "audio/webm",
        duration_ms: 6300,
        transcript: "晚点一起吃饭",
      },
    },
  });

  const payload = buildCombinedForwardPayload({ messages: [voiceMsg] });
  assert.ok(payload);
  assert.equal(payload.text, "");
  assert.equal(payload.files.length, 1);
  assert.deepEqual(payload.voice_meta, {
    duration_ms: 6300,
    transcript: "晚点一起吃饭",
    mime_type: "audio/webm",
    name: "note.webm",
  });
});

test("buildCombinedForwardPayload deduplicates files by file_id or url and truncates above 20 files with skipped_reasons", () => {
  const baseTs = localTs(2026, 12, 20, 11, 0);
  const stickerDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

  // Build 6 messages carrying 25 unique files + several duplicate file_id and url entries
  const msgs: CleanMessageView[] = [];
  let fileSeq = 1;
  for (let m = 0; m < 5; m++) {
    const attachments: Array<Record<string, unknown>> = [];
    for (let k = 0; k < 5; k++) {
      attachments.push({
        file_id: `f_bulk_${String(fileSeq).padStart(3, "0")}`,
        name: `file_${fileSeq}.txt`,
        bytes: 100 + fileSeq,
        mime_type: "text/plain",
        kind: "file",
      });
      fileSeq += 1;
    }
    // Inject a duplicate file_id from message 0 into later messages
    if (m > 0) {
      attachments.push({
        file_id: "f_bulk_001",
        name: "file_1_duplicate_name.txt",
        bytes: 999,
        mime_type: "text/plain",
        kind: "file",
      });
    }
    msgs.push(
      makeMessage({
        msg_id: `bulk_${m}`,
        created_at_ms: baseTs + m * 60_000,
        body: "",
        meta: { attachments },
      })
    );
  }

  // Two messages with identical bundle entry URL and identical sticker data URL (no file_id)
  const bundleAndStickerA = makeMessage({
    msg_id: "dup_url_a",
    created_at_ms: baseTs - 20_000,
    body: "[表情包: 猫猫]",
    bundle_ref: {
      bundle_id: "bnd_shared",
      total_bytes: 256,
      entries: [{ name: "readme.md", raw_bytes: 256, mime: "text/markdown" }],
    },
    meta: {
      sticker: { label: "猫猫", data_url: stickerDataUrl },
    },
  });
  const bundleAndStickerB = makeMessage({
    msg_id: "dup_url_b",
    created_at_ms: baseTs - 10_000,
    body: "[表情包: 猫猫]",
    bundle_ref: {
      bundle_id: "bnd_shared",
      total_bytes: 256,
      entries: [{ name: "readme.md", raw_bytes: 256, mime: "text/markdown" }],
    },
    meta: {
      sticker: { label: "猫猫", data_url: stickerDataUrl },
    },
  });

  // Total unique files: 2 (bundle + sticker) + 25 (bulk) = 27 -> truncated to 20 (omitted 7)
  const payload = buildCombinedForwardPayload({
    messages: [...msgs, bundleAndStickerB, bundleAndStickerA],
  });
  assert.ok(payload);
  assert.equal(payload.text, "");
  assert.equal(payload.files.length, MAX_MULTI_FORWARD_FILES);
  // First two come from bundleAndStickerA (earliest timestamp), deduplicated against bundleAndStickerB
  assert.equal(payload.files[0].url, "/api/v1/bundles/bnd_shared/entries/readme.md");
  assert.equal(payload.files[1].url, stickerDataUrl);
  assert.equal(payload.files[2].file_id, "f_bulk_001");
  assert.equal(payload.files[2].name, "file_1.txt");
  assert.equal(payload.files[19].file_id, "f_bulk_018");
  // All generated file ids in combined payload are unique
  assert.equal(new Set(payload.files.map((f) => f.id)).size, MAX_MULTI_FORWARD_FILES);
  assert.equal(payload.skipped_reasons.length, 1);
  assert.ok(payload.skipped_reasons[0].includes("20"));
  assert.ok(payload.skipped_reasons[0].includes("7"));

  // Custom maxFiles override
  const capped3 = buildCombinedForwardPayload({
    messages: [bundleAndStickerA, bundleAndStickerB, msgs[0]],
    maxFiles: 3,
  });
  assert.ok(capped3);
  assert.equal(capped3.files.length, 3);
  assert.ok(capped3.skipped_reasons.some((r) => r.includes("3") && r.includes("4")));
});

test("buildCombinedForwardPayload returns null when all selected messages are empty or non-forwardable", () => {
  const empty1 = makeMessage({ msg_id: "e_1", body: "   \n\t  ", meta: {} });
  const empty2 = makeMessage({
    msg_id: "e_2",
    body: "",
    meta: {
      attachments: [{ file_id: "../bad", name: "invalid.txt", bytes: 10 }],
    },
  });

  assert.equal(buildCombinedForwardPayload({ messages: [] }), null);
  assert.equal(buildCombinedForwardPayload({ messages: [empty1, empty2] }), null);
});

test("buildIndividualForwardPayloads produces chronological per-message payloads and counts skipped empty messages", () => {
  const t1 = localTs(2026, 12, 20, 12, 0);
  const t2 = localTs(2026, 12, 20, 12, 1);
  const t3 = localTs(2026, 12, 20, 12, 2);
  const t4 = localTs(2026, 12, 20, 12, 3);

  const m1 = makeMessage({ msg_id: "ind_1", created_at_ms: t1, body: "第一条" });
  const mEmpty = makeMessage({ msg_id: "ind_empty", created_at_ms: t2, body: "   " });
  const mInvalidAtt = makeMessage({
    msg_id: "ind_bad",
    created_at_ms: t3,
    body: "",
    meta: { attachments: [{ file_id: "x", name: "too_short_id.txt", bytes: 12 }] },
  });
  const m4 = makeMessage({
    msg_id: "ind_4",
    created_at_ms: t4,
    body: "第四条带图",
    meta: {
      attachments: [
        { file_id: "f_ind_img_4", name: "pic.png", bytes: 512, mime_type: "image/png", kind: "image" },
      ],
    },
  });

  const result = buildIndividualForwardPayloads({
    messages: [m4, mInvalidAtt, m1, mEmpty, m1],
    sourceEntityId: "conv:development:antigravity:custom_src",
  });

  assert.equal(result.skippedCount, 2);
  assert.equal(result.payloads.length, 2);
  assert.equal(result.payloads[0].text, "第一条");
  assert.equal(result.payloads[0].source_entity_id, "conv:development:antigravity:custom_src");
  assert.equal(result.payloads[1].text, "第四条带图");
  assert.equal(result.payloads[1].files.length, 1);
  assert.equal(result.payloads[1].files[0].file_id, "f_ind_img_4");
  assert.notEqual(result.payloads[0].batch_id, result.payloads[1].batch_id);

  assert.deepEqual(buildIndividualForwardPayloads({ messages: [] }), {
    payloads: [],
    skippedCount: 0,
  });
  assert.deepEqual(buildIndividualForwardPayloads({ messages: [mEmpty, mInvalidAtt] }), {
    payloads: [],
    skippedCount: 2,
  });
});

test("buildBatchCopyText returns raw text for single message and chronological sender-segmented text for multiple messages", () => {
  const t1 = localTs(2026, 12, 20, 18, 0);
  const t2 = localTs(2026, 12, 20, 18, 2);
  const t3 = localTs(2026, 12, 20, 18, 5);

  const m1 = makeMessage({
    msg_id: "cp_1",
    created_at_ms: t1,
    body: "单条消息原文\n第二行",
  });
  const m2 = makeAgentMessage({
    msg_id: "cp_2",
    created_at_ms: t2,
    body: "",
    meta: {
      attachments: [
        { file_id: "f_cp_doc_1", name: "summary.pdf", bytes: 4096, mime_type: "application/pdf", kind: "file" },
      ],
    },
  });
  const m3 = makeAgentMessage({
    msg_id: "cp_3",
    created_at_ms: t3,
    body: "补充说明如下",
    meta: {
      attachments: [
        { file_id: "f_cp_img_1", name: "arch.png", bytes: 2048, mime_type: "image/png", kind: "image" },
      ],
    },
  });
  const mEmpty = makeMessage({ msg_id: "cp_empty", created_at_ms: t2, body: "  " });

  // Single text message returns verbatim clean body
  assert.equal(buildBatchCopyText({ messages: [m1] }), "单条消息原文\n第二行");

  // Single pure attachment message returns clean attachment label
  assert.equal(buildBatchCopyText({ messages: [m2] }), "[附件: summary.pdf]");

  // Empty messages return empty string
  assert.equal(buildBatchCopyText({ messages: [mEmpty] }), "");
  assert.equal(buildBatchCopyText({ messages: [] }), "");

  // Multiple messages sorted chronologically with custom resolveSenderName
  const batchText = buildBatchCopyText({
    messages: [m3, mEmpty, m2, m1],
    resolveSenderName: (msg) => (msg.origin_kind === "human_owner" ? "我" : "猫猫架构师"),
  });

  const expected = [
    `我 (${formatFullTimestamp(t1)}):\n单条消息原文\n第二行`,
    `猫猫架构师 (${formatFullTimestamp(t2)}):\n[附件: summary.pdf]`,
    `猫猫架构师 (${formatFullTimestamp(t3)}):\n补充说明如下\n[图片: arch.png]`,
  ].join("\n\n");
  assert.equal(batchText, expected);

  // Fallback sender resolution via sourceTitle and graceful handling of missing timestamps
  const genericSenderMsg = makeAgentMessage({
    msg_id: "cp_generic_1",
    created_at_ms: 0,
    sender_display: { title: "agent", host: "antigravity", machine_id: "development" },
    body: "来自占位发送者的消息",
  });
  const ownerNoTimeMsg = makeMessage({
    msg_id: "cp_owner_2",
    created_at_ms: 0,
    body: "无时间戳回复",
  });
  const fallbackCopy = buildBatchCopyText({
    messages: [genericSenderMsg, ownerNoTimeMsg],
    sourceTitle: "核心架构室",
    ownerDisplayName: "星尘",
  });
  assert.equal(
    fallbackCopy,
    ["核心架构室:\n来自占位发送者的消息", "星尘:\n无时间戳回复"].join("\n\n")
  );
});

test("buildCombinedForwardPayload handles mixed image+file summary, >3 attachments summary, custom ownerPeerId, resolveSenderName, and invalid timestamps", () => {
  const m1 = makeMessage({
    msg_id: "edge_1",
    from_peer: "P_custom_owner",
    origin_kind: "custom_kind",
    created_at_ms: 0,
    body: "第一条无时间戳",
    sender_display: { title: "旧标题", host: "owner", machine_id: "development" },
  });
  const m2 = makeAgentMessage({
    msg_id: "edge_2",
    created_at_ms: localTs(2026, 12, 20, 20, 15),
    body: "",
    meta: {
      attachments: [
        { file_id: "f_mix_001", name: "a.png", bytes: 100, mime_type: "image/png", kind: "image" },
        { file_id: "f_mix_002", name: "b.pdf", bytes: 200, mime_type: "application/pdf", kind: "file" },
        { file_id: "f_mix_003", name: "c.txt", bytes: 300, mime_type: "text/plain", kind: "file" },
        { file_id: "f_mix_004", name: "d.zip", bytes: 400, mime_type: "application/zip", kind: "file" },
      ],
    },
  });

  const payload = buildCombinedForwardPayload({
    messages: [m1, m2],
    ownerPeerId: "P_custom_owner",
    ownerDisplayName: "自定义主人",
    sourceTitle: "测试群",
    resolveSenderName: (msg) => (msg.msg_id === "edge_2" ? "架构师\n小猫" : ""),
  });

  assert.ok(payload);
  assert.equal(payload.files.length, 4);
  assert.equal(
    payload.text,
    [
      "【合并转发 · 测试群（2 条消息）】",
      "[自定义主人]\n第一条无时间戳",
      `[架构师 小猫 ${formatFullTimestamp(m2.created_at_ms)}]\n[图片/附件: a.png, b.pdf, c.txt 等 4 个]`,
    ].join("\n\n")
  );
});

