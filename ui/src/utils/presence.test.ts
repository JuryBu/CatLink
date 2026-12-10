import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView, EntityPresenceState, StateTrackEntry } from "../api/types.ts";
import {
  CUSTOM_NOTE_GUARD_MS,
  DONE_BANNER_IDLE_GUARD_MS,
  deriveTrailingDoneBanner,
  deriveTrailingProcessingNote,
  hasAgentReplyAfterMessage,
  isConversationActivelyViewed,
  isGenericPresenceText,
  isReplyClearedDoneState,
  mergeMessageWithCachedNote,
  reducePresenceFromPresenceUpdate,
  reducePresenceFromStateUpdate,
} from "./presence.ts";

test("isGenericPresenceText distinguishes bridge heartbeats from specific ACK progress notes", () => {
  assert.equal(isGenericPresenceText("对方正在处理中..."), true);
  assert.equal(isGenericPresenceText("对方正在思考中..."), true);
  assert.equal(isGenericPresenceText("已送达，对方正在准备回复..."), true);
  assert.equal(isGenericPresenceText(""), true);
  assert.equal(isGenericPresenceText("正在看截图并核对气泡可折叠状态备注"), false);
});

test("generic bridge heartbeat does not clobber a custom ACK processing note", () => {
  const base = 1_700_000_000_000;
  const st: StateTrackEntry = {
    msg_id: "m-1",
    target_entity: "conv:dev:ag:1",
    stage: 5,
    result: "processing",
    note: "正在看截图并核对气泡可折叠状态备注",
    ack_seq: 2,
    updated_at_ms: base,
    from_peer: "bridge",
    reporter_peer: "bridge",
    stage_name: "PROCESSED",
  };
  const s1 = reducePresenceFromStateUpdate(undefined, st, base);
  assert.equal(s1?.phase, "typing");
  assert.equal(s1?.text, "正在看截图并核对气泡可折叠状态备注");
  assert.equal(s1?.custom_note, true);

  // 10s later bridge sends generic heartbeat ("对方正在处理中...")
  const s2 = reducePresenceFromPresenceUpdate(
    s1,
    { phase: "thinking", text: "对方正在处理中...", updated_at_ms: base + 10_000 },
    base + 10_000
  );
  assert.equal(s2.text, "正在看截图并核对气泡可折叠状态备注");
  assert.equal(s2.custom_note, true);
  assert.equal(s2.updated_at_ms, base + 10_000);

  // A new specific ACK progress note replaces the old custom note
  const s3 = reducePresenceFromPresenceUpdate(
    s2,
    { phase: "typing", text: "正在打包并校验 v0.3.4 资产", updated_at_ms: base + 25_000 },
    base + 25_000
  );
  assert.equal(s3.text, "正在打包并校验 v0.3.4 资产");
  assert.equal(s3.custom_note, true);
});

test("generic stage 4 delivery for a burst message preserves active custom processing note", () => {
  const base = 1_700_000_100_000;
  const active: EntityPresenceState = {
    phase: "typing",
    text: "正在核查日志并准备回复",
    updated_at_ms: base,
    last_msg_id: "m-1",
    custom_note: true,
  };
  const stage4: StateTrackEntry = {
    msg_id: "m-2",
    target_entity: "conv:dev:ag:1",
    stage: 4,
    note: "已送达，对方正在准备回复...",
    ack_seq: 1,
    updated_at_ms: base + 5_000,
    from_peer: "bridge",
    reporter_peer: "bridge",
    stage_name: "INJECTED",
  };
  const next = reducePresenceFromStateUpdate(active, stage4, base + 5_000);
  assert.equal(next?.text, "正在核查日志并准备回复");
  assert.equal(next?.custom_note, true);
  assert.equal(next?.last_msg_id, "m-2");
});

test("done_no_reply banner survives subsequent idle heartbeat until timeout expires, while auto-reply clears to idle", () => {
  const base = 1_700_000_200_000;
  const doneState = reducePresenceFromStateUpdate(
    undefined,
    {
      msg_id: "m-9",
      target_entity: "conv:dev:ag:1",
      stage: 5,
      result: "done",
      note: "已同步全局 RULES 并校验通过",
      ack_seq: 100,
      updated_at_ms: base,
      from_peer: "bridge",
      reporter_peer: "bridge",
      stage_name: "PROCESSED",
    },
    base
  );
  assert.equal(doneState?.phase, "done_no_reply");
  assert.equal(doneState?.text, "已同步全局 RULES 并校验通过");

  // Idle heartbeat 30s later should NOT erase done_no_reply
  const kept = reducePresenceFromPresenceUpdate(
    doneState,
    { phase: "idle", text: "", updated_at_ms: base + 30_000 },
    base + 30_000
  );
  assert.equal(kept.phase, "done_no_reply");
  assert.equal(kept.text, "已同步全局 RULES 并校验通过");

  // Idle heartbeat after timeout expires clears cleanly
  const cleared = reducePresenceFromPresenceUpdate(
    doneState,
    { phase: "idle", text: "", updated_at_ms: base + DONE_BANNER_IDLE_GUARD_MS + 1_000 },
    base + DONE_BANNER_IDLE_GUARD_MS + 1_000
  );
  assert.equal(cleared.phase, "idle");

  // Bridge auto-close "对方已回复" should settle to idle rather than redundant done_no_reply banner
  const autoReplied = reducePresenceFromPresenceUpdate(
    doneState,
    { phase: "done_no_reply", text: "对方已回复", updated_at_ms: base + 40_000 },
    base + 40_000
  );
  assert.equal(autoReplied.phase, "idle");
});

test("mergeMessageWithCachedNote keeps meaningful custom note for generic done/processing reloads without clobbering 对方已回复", () => {
  const base = 1_700_000_300_000;
  const incomingGenericDone: CleanMessageView = {
    msg_id: "m-50",
    target_entity: "conv:1",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: base,
    op: "chat",
    recipients: ["conv:1"],
    body: "测试消息",
    states: [
      {
        msg_id: "m-50",
        target_entity: "conv:1",
        from_peer: "bridge",
        reporter_peer: "bridge",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 101,
        result: "done",
        note: "已阅并处理完成",
        updated_at_ms: base + 5000,
      },
    ],
  };
  const mergedDone = mergeMessageWithCachedNote(undefined, incomingGenericDone, "已定位草稿丢失根因并修复");
  assert.equal(mergedDone.states[0].note, "已定位草稿丢失根因并修复");

  const incomingGenericProcessing: CleanMessageView = {
    ...incomingGenericDone,
    msg_id: "m-51",
    states: [
      {
        ...incomingGenericDone.states[0],
        msg_id: "m-51",
        result: "processing",
        note: "对方正在处理中...",
      },
    ],
  };
  const mergedProcessing = mergeMessageWithCachedNote(
    undefined,
    incomingGenericProcessing,
    "正在拉取远端日志核查"
  );
  assert.equal(mergedProcessing.states[0].note, "正在拉取远端日志核查");
});

test("deriveTrailingDoneBanner hydrates persistent done banner only when latest message is owner done without reply", () => {
  const base = 1_700_000_400_000;
  const ownerDone: CleanMessageView = {
    msg_id: "m-60",
    target_entity: "conv:1",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: base,
    op: "chat",
    recipients: ["conv:1"],
    body: "收到了吗",
    states: [
      {
        msg_id: "m-60",
        target_entity: "conv:1",
        from_peer: "bridge",
        reporter_peer: "bridge",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 100,
        result: "done",
        note: "已核验并写入归档",
        updated_at_ms: base + 4000,
      },
    ],
  };
  const hydrated = deriveTrailingDoneBanner([ownerDone], "P_owner");
  assert.equal(hydrated?.msgId, "m-60");
  assert.equal(hydrated?.text, "已核验并写入归档");
  assert.equal(hydrated?.hasCustomNote, true);

  // Once an agent reply follows, trailing banner disappears cleanly
  const agentReply: CleanMessageView = {
    ...ownerDone,
    msg_id: "m-61",
    from_peer: "agent-1",
    origin_kind: "agent_peer",
    created_at_ms: base + 6000,
    body: "收到啦",
    states: [],
  };
  assert.equal(deriveTrailingDoneBanner([ownerDone, agentReply], "P_owner"), null);
});

test("isConversationActivelyViewed guards mobile list tab and unfocused desktop windows from clearing unread", () => {
  // Mobile sitting on conversation list (not entered chat yet) -> MUST NOT clear unread
  assert.equal(
    isConversationActivelyViewed({
      entityId: "conv:1",
      selectedEntityId: "conv:1",
      activeTab: "messages",
      mobileInChat: false,
      isNarrowViewport: true,
      isDocumentVisible: true,
      isWindowFocused: true,
      requireFocus: false,
    }),
    false
  );

  // Mobile inside chat -> actively viewed
  assert.equal(
    isConversationActivelyViewed({
      entityId: "conv:1",
      selectedEntityId: "conv:1",
      activeTab: "messages",
      mobileInChat: true,
      isNarrowViewport: true,
      isDocumentVisible: true,
      isWindowFocused: true,
      requireFocus: false,
    }),
    true
  );

  // Desktop left open unattended (unfocused) -> MUST NOT silently clear unread across devices
  assert.equal(
    isConversationActivelyViewed({
      entityId: "conv:1",
      selectedEntityId: "conv:1",
      activeTab: "messages",
      mobileInChat: false,
      isNarrowViewport: false,
      isDocumentVisible: true,
      isWindowFocused: false,
      requireFocus: true,
    }),
    false
  );

  // Desktop focused on messages tab -> actively viewed
  assert.equal(
    isConversationActivelyViewed({
      entityId: "conv:1",
      selectedEntityId: "conv:1",
      activeTab: "messages",
      mobileInChat: false,
      isNarrowViewport: false,
      isDocumentVisible: true,
      isWindowFocused: true,
      requireFocus: true,
    }),
    true
  );

  // Settings tab -> NOT viewing chat
  assert.equal(
    isConversationActivelyViewed({
      entityId: "conv:1",
      selectedEntityId: "conv:1",
      activeTab: "settings",
      mobileInChat: true,
      isNarrowViewport: false,
      isDocumentVisible: true,
      isWindowFocused: true,
      requireFocus: true,
    }),
    false
  );
});

test("deriveTrailingProcessingNote restores rich custom ACK note across app restarts and long runs (>9 min)", () => {
  const base = 1_700_000_500_000;
  const inFlightMsg: CleanMessageView = {
    msg_id: "m-long-1",
    target_entity: "conv:dev:ag:1",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: base,
    op: "send",
    recipients: [],
    body: "顶部搜索栏增加搜索聊天内容",
    meta: {},
    sender_display: { title: "主人", host: "owner", machine_id: "development" },
    states: [
      {
        msg_id: "m-long-1",
        target_entity: "conv:dev:ag:1",
        from_peer: "bridge",
        reporter_peer: "bridge",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 1,
        result: "processing",
        note: "已收到 5 张 QQ 搜索聊天内容参考图，正在细看并纳入 v0.5.0 统一规划与落地",
        meta: {},
        updated_at_ms: base + 1_000,
      },
    ],
  };

  const restored = deriveTrailingProcessingNote([inFlightMsg], "P_owner", base + 10 * 60 * 1000);
  assert.deepEqual(restored, {
    msgId: "m-long-1",
    text: "已收到 5 张 QQ 搜索聊天内容参考图，正在细看并纳入 v0.5.0 统一规划与落地",
  });

  // Stale (>12h) abandoned processing message must NOT resurrect a ghost banner across restarts
  const expired = deriveTrailingProcessingNote([inFlightMsg], "P_owner", base + 13 * 60 * 60 * 1000);
  assert.equal(expired, null);

  // Even 10 minutes later (> old 3 min guard), a generic bridge heartbeat must NOT overwrite the custom note
  const curPresence: EntityPresenceState = {
    phase: "typing",
    text: restored!.text,
    updated_at_ms: base + 1_000,
    last_msg_id: "m-long-1",
    custom_note: true,
  };
  assert.ok(CUSTOM_NOTE_GUARD_MS >= 60 * 60 * 1000);
  const afterTenMin = reducePresenceFromPresenceUpdate(
    curPresence,
    { phase: "thinking", text: "对方正在处理中...", updated_at_ms: base + 10 * 60 * 1000 },
    base + 10 * 60 * 1000
  );
  assert.equal(afterTenMin.text, restored!.text);
  assert.equal(afterTenMin.custom_note, true);

  // Once an agent reply arrives after the owner message, no trailing processing note should remain
  const agentReply: CleanMessageView = {
    ...inFlightMsg,
    msg_id: "m-long-2",
    from_peer: "agent-1",
    origin_kind: "agent_peer",
    created_at_ms: base + 12 * 60 * 1000,
    body: "已经全部做完啦",
    states: [],
  };
  assert.equal(deriveTrailingProcessingNote([inFlightMsg, agentReply], "P_owner"), null);
});

test("cross-machine transit text '投递结果确认中...' never locks subsequent delivery/thinking/custom notes", () => {
  const base = 1_700_000_900_000;
  assert.equal(isGenericPresenceText("投递结果确认中..."), true);
  assert.equal(isGenericPresenceText("正在跨机投递中..."), true);

  // 1. Cross-machine transit presence arrives first
  const transit = reducePresenceFromPresenceUpdate(
    undefined,
    { phase: "queued", text: "投递结果确认中...", updated_at_ms: base },
    base
  );
  assert.equal(transit.custom_note, false);
  assert.equal(transit.text, "投递结果确认中...");

  // 2. Stage 4 delivered updates smoothly without being blocked
  const delivered = reducePresenceFromStateUpdate(
    transit,
    {
      msg_id: "m-cross-1",
      target_entity: "conv:training:ag:1",
      from_peer: "bridge",
      reporter_peer: "bridge",
      stage: 4,
      stage_name: "DELIVERED",
      ack_seq: 1,
      result: null,
      note: "已送达，对方正在准备回复...",
      meta: {},
      updated_at_ms: base + 5_000,
    },
    base + 5_000
  );
  assert.equal(delivered?.text, "已送达，对方正在准备回复...");
  assert.equal(delivered?.custom_note, false);

  // 3. Generic thinking heartbeat advances smoothly
  const thinking = reducePresenceFromPresenceUpdate(
    delivered,
    { phase: "thinking", text: "对方正在思考中...", updated_at_ms: base + 12_000 },
    base + 12_000
  );
  assert.equal(thinking.text, "对方正在思考中...");
  assert.equal(thinking.custom_note, false);

  // 4. Stage 5 custom ACK note from training agent takes over and stays protected
  const customAck = reducePresenceFromStateUpdate(
    thinking,
    {
      msg_id: "m-cross-1",
      target_entity: "conv:training:ag:1",
      from_peer: "bridge",
      reporter_peer: "bridge",
      stage: 5,
      stage_name: "PROCESSED",
      ack_seq: 2,
      result: "processing",
      note: "收到截图啦，正在检查训练机日志喵",
      meta: {},
      updated_at_ms: base + 20_000,
    },
    base + 20_000
  );
  assert.equal(customAck?.text, "收到截图啦，正在检查训练机日志喵");
  assert.equal(customAck?.custom_note, true);
});

test("auto-reply done ('对方已回复') never gets replaced by cached processing note or resurrects done_no_reply", () => {
  const base = 1_796_760_000_000;
  const cachedProcessingNote = "已收到 4 项真机反馈与 3 张截图，正在查根因";

  const incomingAutoClosed: CleanMessageView = {
    msg_id: "m-reply-1",
    target_entity: "conv:1",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: base,
    op: "chat",
    recipients: ["conv:1"],
    body: "帮我看看这 4 个问题",
    states: [
      {
        msg_id: "m-reply-1",
        target_entity: "conv:1",
        from_peer: "bridge",
        reporter_peer: "bridge",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 12,
        result: "done",
        note: "对方已回复",
        updated_at_ms: base + 10_000,
      },
    ],
  };

  assert.equal(isReplyClearedDoneState(incomingAutoClosed.states![0]), true);

  // mergeMessageWithCachedNote MUST keep "对方已回复" intact so deriveTrailingDoneBanner stays null
  const merged = mergeMessageWithCachedNote(undefined, incomingAutoClosed, cachedProcessingNote);
  assert.equal(merged.states?.[0]?.note, "对方已回复");
  assert.equal(deriveTrailingDoneBanner([merged], "P_owner"), null);

  // Presence reducer MUST clear active typing to idle upon "对方已回复"
  const cleared = reducePresenceFromStateUpdate(
    {
      phase: "typing",
      text: cachedProcessingNote,
      updated_at_ms: base + 5_000,
      last_msg_id: "m-reply-1",
      custom_note: true,
    },
    incomingAutoClosed.states![0],
    base + 10_000
  );
  assert.equal(cleared?.phase, "idle");
  assert.equal(cleared?.custom_note, false);

  // hasAgentReplyAfterMessage detects an agent reply after an older owner message
  const agentReply: CleanMessageView = {
    ...incomingAutoClosed,
    msg_id: "m-reply-2",
    from_peer: "agent-1",
    origin_kind: "agent_peer",
    created_at_ms: base + 11_000,
    body: "收到啦，正在查！",
    states: [],
  };
  assert.equal(hasAgentReplyAfterMessage([merged, agentReply], "m-reply-1", "P_owner"), true);
  assert.equal(hasAgentReplyAfterMessage([merged], "m-reply-1", "P_owner"), false);

  // Also matches core_message_id / client_msg_id and trailing agent reply when old msg is off-page
  const withCoreId: CleanMessageView = {
    ...merged,
    msg_id: "m-local-1",
    meta: { core_message_id: "core-uuid-99", client_msg_id: "client-99" },
  };
  assert.equal(hasAgentReplyAfterMessage([withCoreId, agentReply], "core-uuid-99", "P_owner"), true);
  assert.equal(hasAgentReplyAfterMessage([withCoreId, agentReply], "client-99", "P_owner"), true);
  assert.equal(hasAgentReplyAfterMessage([agentReply], "off-page-old-msg", "P_owner"), true);

  // Generic done reload MUST NOT leak an earlier processing note when cachedDoneNote is null
  const genericDone: CleanMessageView = {
    ...incomingAutoClosed,
    states: [{ ...incomingAutoClosed.states![0], note: "已阅并处理完成" }],
  };
  const noLeak = mergeMessageWithCachedNote(
    {
      ...incomingAutoClosed,
      states: [{ ...incomingAutoClosed.states![0], result: "processing", note: cachedProcessingNote }],
    },
    genericDone,
    cachedProcessingNote,
    null
  );
  assert.equal(noLeak.states?.[0]?.note, "已阅并处理完成");

  // Higher ack_seq done must strictly beat an earlier processing state even if cross-machine clock skew makes updated_at_ms 1ms earlier
  const skewedMsg: CleanMessageView = {
    ...incomingAutoClosed,
    states: [
      {
        ...incomingAutoClosed.states![0],
        ack_seq: 10,
        result: "processing",
        note: cachedProcessingNote,
        updated_at_ms: base + 10_005,
      },
      {
        ...incomingAutoClosed.states![0],
        ack_seq: 11,
        result: "done",
        note: "对方已回复",
        updated_at_ms: base + 10_004,
      },
    ],
  };
  assert.equal(deriveTrailingDoneBanner([skewedMsg], "P_owner"), null);
  assert.equal(deriveTrailingProcessingNote([skewedMsg], "P_owner"), null);
});
