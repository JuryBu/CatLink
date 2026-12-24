import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBytes,
  formatDeliveryFailureReason,
  formatHumanElapsed,
  formatLocalClock,
  inferFailedDeliveryStage,
  mergeMessageStateUpdate,
  resolveThemeBySchedule,
  sanitizeStageLatencyMs,
  summarizeMessageStage,
} from "./themeSchedule.ts";
import type { CleanMessageView, StateTrackEntry } from "../api/types.ts";

test("resolveThemeBySchedule follows Beijing 3-segment schedule", () => {
  // 10:00 BJT = 02:00 UTC -> light
  assert.equal(resolveThemeBySchedule("auto", undefined, new Date("2026-12-04T02:00:00Z")), "light");
  // 20:00 BJT = 12:00 UTC -> warm-dark
  assert.equal(resolveThemeBySchedule("auto", undefined, new Date("2026-12-04T12:00:00Z")), "warm-dark");
  // 23:30 BJT = 15:30 UTC -> midnight-blue
  assert.equal(resolveThemeBySchedule("auto", undefined, new Date("2026-12-04T15:30:00Z")), "midnight-blue");
  // Explicit override ignores clock
  assert.equal(resolveThemeBySchedule("warm_dark", undefined, new Date("2026-12-04T02:00:00Z")), "warm-dark");
});

test("resolveThemeBySchedule supports local clock option for real solar schedules", () => {
  const solarSchedule = {
    light_start: "06:51",
    warm_dark_start: "17:01",
    midnight_start: "21:00",
  };
  // 06:30 local -> before sunrise -> midnight-blue
  assert.equal(
    resolveThemeBySchedule("auto", solarSchedule, new Date(2026, 11, 8, 6, 30), { useLocalClock: true }),
    "midnight-blue"
  );
  // 07:00 local -> daytime -> light
  assert.equal(
    resolveThemeBySchedule("auto", solarSchedule, new Date(2026, 11, 8, 7, 0), { useLocalClock: true }),
    "light"
  );
  // 17:15 local -> after winter sunset -> warm-dark
  assert.equal(
    resolveThemeBySchedule("auto", solarSchedule, new Date(2026, 11, 8, 17, 15), { useLocalClock: true }),
    "warm-dark"
  );
  // 21:05 local -> late night -> midnight-blue
  assert.equal(
    resolveThemeBySchedule("auto", solarSchedule, new Date(2026, 11, 8, 21, 5), { useLocalClock: true }),
    "midnight-blue"
  );

  assert.equal(formatLocalClock(new Date(2026, 11, 8, 8, 5)), "08:05 当地");
});

test("summarizeMessageStage picks highest monotonic stage and computes latency", () => {
  const base: CleanMessageView = {
    msg_id: "m1",
    target_entity: "L_demo",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: 1000,
    op: "message",
    recipients: ["M_training"],
    body: "hello",
    meta: {},
    sender_display: { title: "主人", host: "catlink", machine_id: "development" },
    states: [
      {
        msg_id: "m1",
        target_entity: "L_demo",
        from_peer: "P_owner",
        reporter_peer: "cloud-sh-1",
        stage: 1,
        stage_name: "CLOUD_STORED",
        ack_seq: 1,
        result: null,
        note: null,
        meta: {},
        updated_at_ms: 1018,
      },
      {
        msg_id: "m1",
        target_entity: "L_demo",
        from_peer: "P_owner",
        reporter_peer: "M_training",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 2,
        result: "done",
        note: "ok",
        meta: {},
        updated_at_ms: 1024,
      },
    ],
  };

  const sum = summarizeMessageStage(base);
  assert.equal(sum.stage, 5);
  assert.equal(sum.tone, "success");
  assert.equal(sum.latencyMs, 24);
  assert.equal(sum.label, "已处理");
  assert.equal(sum.isLiveTicking, false);
  assert.equal(sum.startedAtMs, 1000);

  const failUpdate: StateTrackEntry = {
    msg_id: "m1",
    target_entity: "L_demo",
    from_peer: "P_owner",
    reporter_peer: "M_training",
    stage: 5,
    stage_name: "PROCESSED",
    ack_seq: 3,
    result: "failed",
    note: "timeout",
    meta: {},
    updated_at_ms: 1100,
  };
  const merged = mergeMessageStateUpdate([base], failUpdate);
  const sumAfter = summarizeMessageStage(merged[0]);
  assert.equal(sumAfter.tone, "danger");
  assert.equal(sumAfter.label, "处理失败");
  assert.equal(sumAfter.isLiveTicking, false);
  assert.equal(sumAfter.startedAtMs, 1000);
});

test("summarizeMessageStage sets isLiveTicking for stage 4 and stage 5 processing only", () => {
  const makeMsg = (states: StateTrackEntry[]): CleanMessageView => ({
    msg_id: "m_live",
    target_entity: "L_demo",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: 5000,
    op: "message",
    recipients: ["M_dev"],
    body: "ping",
    meta: {},
    sender_display: { title: "主人", host: "catlink", machine_id: "development" },
    states,
  });

  const stBase: Omit<StateTrackEntry, "stage" | "stage_name" | "result"> = {
    msg_id: "m_live",
    target_entity: "L_demo",
    from_peer: "P_owner",
    reporter_peer: "M_dev",
    ack_seq: 1,
    note: null,
    meta: {},
    updated_at_ms: 5500,
  };

  // Empty states -> not live ticking
  assert.equal(summarizeMessageStage(makeMsg([])).isLiveTicking, false);
  assert.equal(summarizeMessageStage(makeMsg([])).startedAtMs, 5000);

  // Stages 1..3 -> not live ticking
  for (const stage of [1, 2, 3] as const) {
    const s = summarizeMessageStage(
      makeMsg([{ ...stBase, stage, stage_name: `S${stage}`, result: null }])
    );
    assert.equal(s.isLiveTicking, false);
    assert.equal(s.startedAtMs, 5000);
  }

  // Stage 4 -> live ticking
  const s4 = summarizeMessageStage(
    makeMsg([{ ...stBase, stage: 4, stage_name: "INJECTED", result: null }])
  );
  assert.equal(s4.stage, 4);
  assert.equal(s4.isLiveTicking, true);
  assert.equal(s4.startedAtMs, 5000);

  // Stage 5 processing -> live ticking
  const s5Proc = summarizeMessageStage(
    makeMsg([{ ...stBase, stage: 5, stage_name: "PROCESSING", result: "processing" }])
  );
  assert.equal(s5Proc.stage, 5);
  assert.equal(s5Proc.tone, "working");
  assert.equal(s5Proc.isLiveTicking, true);
  assert.equal(s5Proc.startedAtMs, 5000);

  // Stage 5 done / failed -> stops ticking
  const s5Done = summarizeMessageStage(
    makeMsg([{ ...stBase, stage: 5, stage_name: "PROCESSED", result: "done" }])
  );
  assert.equal(s5Done.isLiveTicking, false);

  const s5Fail = summarizeMessageStage(
    makeMsg([{ ...stBase, stage: 5, stage_name: "PROCESSED", result: "failed" }])
  );
  assert.equal(s5Fail.isLiveTicking, false);
});

test("formatHumanElapsed formats ms, seconds, minutes and hours cleanly", () => {
  assert.equal(formatHumanElapsed(-1), "");
  assert.equal(formatHumanElapsed(Number.NaN), "");
  assert.equal(formatHumanElapsed(Number.POSITIVE_INFINITY), "");

  assert.equal(formatHumanElapsed(0), "0ms");
  assert.equal(formatHumanElapsed(248.4), "248ms");
  assert.equal(formatHumanElapsed(999), "999ms");

  assert.equal(formatHumanElapsed(1000), "1.0秒");
  assert.equal(formatHumanElapsed(2600), "2.6秒");
  assert.equal(formatHumanElapsed(9940), "9.9秒");
  assert.equal(formatHumanElapsed(9960), "10秒");

  assert.equal(formatHumanElapsed(10000), "10秒");
  assert.equal(formatHumanElapsed(45900), "45秒");
  assert.equal(formatHumanElapsed(59999), "59秒");

  assert.equal(formatHumanElapsed(60000), "1分0秒");
  assert.equal(formatHumanElapsed(147000), "2分27秒");
  assert.equal(formatHumanElapsed(3599000), "59分59秒");

  assert.equal(formatHumanElapsed(3600000), "1小时0分");
  assert.equal(formatHumanElapsed(5400000), "1小时30分");
  assert.equal(formatHumanElapsed(9060000), "2小时31分");
});

test("formatBytes formats readable units", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(18432), "18.0 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.00 MB");
});

test("summarizeMessageStage normalizes historical backfilled messages and filters bogus latency", () => {
  const createdMs = Date.parse("2026-12-06T04:13:00+08:00");
  const backfillSyncMs = Date.parse("2026-12-09T21:40:00+08:00"); // +89h27m later
  const nowMs = Date.parse("2026-12-10T21:00:00+08:00");

  const makeBackfill = (states: StateTrackEntry[], extra?: Partial<CleanMessageView>): CleanMessageView => ({
    msg_id: "msg_in_bf_8d8d1249445446852feb673eff06",
    target_entity: "conv:development:antigravity:demo",
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: createdMs,
    op: "message",
    recipients: ["P_dev"],
    body: "历史消息测试",
    meta: { backfilled: true },
    sender_display: { title: "主人", host: "catlink", machine_id: "development" },
    states,
    ...extra,
  });

  // 1. Backfilled empty states WITH subsequent agent reply -> 已回复 (green, no bogus latency)
  const bfReplied = summarizeMessageStage(makeBackfill([]), { hasSubsequentReply: true, nowMs });
  assert.equal(bfReplied.stage, 5);
  assert.equal(bfReplied.label, "已回复");
  assert.equal(bfReplied.tone, "success");
  assert.equal(bfReplied.latencyMs, null);
  assert.equal(bfReplied.isLiveTicking, false);

  // 2. Backfilled empty states WITHOUT subsequent reply -> 历史已送达 (muted, never stuck on 发送中)
  const bfUnreplied = summarizeMessageStage(makeBackfill([]), { hasSubsequentReply: false, nowMs });
  assert.equal(bfUnreplied.stage, 5);
  assert.equal(bfUnreplied.label, "历史已送达");
  assert.equal(bfUnreplied.tone, "muted");
  assert.equal(bfUnreplied.latencyMs, null);
  assert.equal(bfUnreplied.isLiveTicking, false);

  // 3. Backfilled message with late secondary-machine stage 2 report (+89h27m) -> 历史已送达 with null latency
  const lateStage2: StateTrackEntry = {
    msg_id: "msg_in_bf_8d8d1249445446852feb673eff06",
    target_entity: "conv:development:antigravity:demo",
    from_peer: "P_owner",
    reporter_peer: "P_training_catlink_bridge",
    stage: 2,
    stage_name: "TARGET_DELIVERED",
    ack_seq: 1,
    result: null,
    note: null,
    meta: {},
    updated_at_ms: backfillSyncMs,
  };
  const bfLateStage2 = summarizeMessageStage(makeBackfill([lateStage2]), {
    hasSubsequentReply: false,
    nowMs,
  });
  assert.equal(bfLateStage2.stage, 5);
  assert.equal(bfLateStage2.label, "历史已送达");
  assert.equal(bfLateStage2.tone, "muted");
  assert.equal(bfLateStage2.latencyMs, null);

  // 4. Fresh live message sent 5 seconds ago with empty states stays 发送中
  const freshMsg: CleanMessageView = {
    ...makeBackfill([], { msg_id: "msg_live_fresh_1", created_at_ms: nowMs - 5000, meta: {} }),
  };
  const freshSum = summarizeMessageStage(freshMsg, { hasSubsequentReply: false, nowMs });
  assert.equal(freshSum.stage, 1);
  assert.equal(freshSum.label, "发送中");
  assert.equal(freshSum.tone, "muted");

  // 5. Explicit stage 5 failed is NEVER masked even if a later reply exists
  const failedState: StateTrackEntry = {
    ...lateStage2,
    msg_id: "msg_live_fail_1",
    stage: 5,
    stage_name: "PROCESSED",
    result: "failed",
    note: "投递失败",
    updated_at_ms: nowMs - 4000,
  };
  const failSum = summarizeMessageStage(
    makeBackfill([failedState], { msg_id: "msg_live_fail_1", created_at_ms: nowMs - 6000, meta: {} }),
    { hasSubsequentReply: true, nowMs }
  );
  assert.equal(failSum.stage, 5);
  assert.equal(failSum.label, "处理失败");
  assert.equal(failSum.tone, "danger");
  assert.equal(failSum.latencyMs, 2000);

  // 6. Mid-turn fresh processing message (<2m old) is NOT falsely marked 已回复 by an unrelated reply,
  //    while direct reply or >2m stale processing message resolves cleanly to 已回复
  const stuckProc: StateTrackEntry = {
    ...failedState,
    result: "processing",
    note: "处理中",
    updated_at_ms: nowMs - 15_000,
  };
  const midTurnFresh = summarizeMessageStage(
    makeBackfill([stuckProc], { msg_id: "msg_live_proc_1", created_at_ms: nowMs - 20_000, meta: {} }),
    { hasSubsequentReply: true, hasDirectReply: false, nowMs }
  );
  assert.equal(midTurnFresh.stage, 5);
  assert.equal(midTurnFresh.label, "处理中");
  assert.equal(midTurnFresh.tone, "working");
  assert.equal(midTurnFresh.isLiveTicking, true);

  const directRepliedProc = summarizeMessageStage(
    makeBackfill([stuckProc], { msg_id: "msg_live_proc_1", created_at_ms: nowMs - 20_000, meta: {} }),
    { hasSubsequentReply: true, hasDirectReply: true, nowMs }
  );
  assert.equal(directRepliedProc.stage, 5);
  assert.equal(directRepliedProc.label, "已回复");
  assert.equal(directRepliedProc.tone, "success");
  assert.equal(directRepliedProc.isLiveTicking, false);

  // 7. Aged (>12h) stage 4 & stage 5 processing archive cleanly to 历史已送达 (never spin forever)
  const agedProc = summarizeMessageStage(
    makeBackfill(
      [{ ...stuckProc, updated_at_ms: createdMs + 5000 }],
      { msg_id: "msg_old_proc", created_at_ms: createdMs, meta: {} }
    ),
    { hasSubsequentReply: false, nowMs }
  );
  assert.equal(agedProc.stage, 5);
  assert.equal(agedProc.label, "历史已送达");
  assert.equal(agedProc.tone, "muted");
  assert.equal(agedProc.isLiveTicking, false);

  // 8. Board posts with empty states stay stably 已发布 (never flip from 发送中 to 历史已送达 at 12h)
  const freshBoard = summarizeMessageStage(
    makeBackfill([], { msg_id: "board_post_1", created_at_ms: nowMs - 5000, meta: {} }),
    { isBoard: true, nowMs }
  );
  assert.equal(freshBoard.stage, 5);
  assert.equal(freshBoard.label, "已发布");
  assert.equal(freshBoard.tone, "muted");

  // 9. sanitizeStageLatencyMs rejects >30m for stages 1..3, >6h for stages 4..5, and all backfill stages
  assert.equal(sanitizeStageLatencyMs(2, createdMs, createdMs + 4500), 4500);
  assert.equal(sanitizeStageLatencyMs(2, createdMs, createdMs + 31 * 60 * 1000), null);
  assert.equal(sanitizeStageLatencyMs(2, createdMs, createdMs + 500, { isBackfill: true }), null);
  assert.equal(sanitizeStageLatencyMs(5, createdMs, createdMs + 500, { isBackfill: true }), null);
  assert.equal(sanitizeStageLatencyMs(5, createdMs, createdMs + 45 * 60 * 1000), 45 * 60 * 1000);
  assert.equal(sanitizeStageLatencyMs(5, createdMs, createdMs + 7 * 60 * 60 * 1000), null);
});

test("inferFailedDeliveryStage & formatDeliveryFailureReason localize fetch failed and pinpoint failing stage", () => {
  const nowMs = Date.UTC(2026, 11, 24, 6, 20, 0);
  const baseMsg: CleanMessageView = {
    msg_id: "msg_fetch_fail",
    target_entity: "conv:development:antigravity:test",
    from_peer: "P_dev_catlink_bridge",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: nowMs - 28,
    op: "message",
    recipients: [],
    body: "test body",
    meta: {},
    sender_display: { title: "主人", host: "cloud_app", machine_id: "development" },
    states: [
      {
        msg_id: "msg_fetch_fail",
        target_entity: "conv:development:antigravity:test",
        from_peer: "P_dev_catlink_bridge",
        reporter_peer: "P_dev_catlink_bridge",
        stage: 5,
        stage_name: "PROCESSED",
        ack_seq: 100,
        result: "failed",
        note: "fetch failed",
        meta: {},
        updated_at_ms: nowMs,
      },
    ],
  };

  // 1. Legacy v3.1.5 bridge reports stage=5 failed with no core_message_id and note="fetch failed" -> pinpoint stage 3 (入核)
  const sum = summarizeMessageStage(baseMsg, { nowMs });
  assert.equal(sum.tone, "danger");
  assert.equal(sum.failedStage, 3);
  assert.equal(inferFailedDeliveryStage(baseMsg, baseMsg.states[0]), 3);
  const human = formatDeliveryFailureReason(sum.note, sum.failedStage);
  assert.ok(human && human.includes("连接本机交流核心失败") && human.includes("fetch failed"));

  // 2. Explicit meta.failed_stage overrides heuristics
  const explicitMsg: CleanMessageView = {
    ...baseMsg,
    states: [{ ...baseMsg.states[0], meta: { failed_stage: 4 } }],
  };
  assert.equal(summarizeMessageStage(explicitMsg, { nowMs }).failedStage, 4);

  // 3. Stage < 5 direct failed report (future bridge) reports precise label & failedStage
  const stage3Direct: CleanMessageView = {
    ...baseMsg,
    states: [{ ...baseMsg.states[0], stage: 3, stage_name: "CORE_INGESTED", result: "failed" }],
  };
  const s3Sum = summarizeMessageStage(stage3Direct, { nowMs });
  assert.equal(s3Sum.tone, "danger");
  assert.equal(s3Sum.failedStage, 3);
  assert.equal(s3Sum.label, "入核失败");

  // 4. core_message_id present + failed_before_send -> pinpoint stage 4 (注入)
  const beforeSendMsg: CleanMessageView = {
    ...baseMsg,
    states: [
      {
        ...baseMsg.states[0],
        note: "failed_before_send",
        meta: { core_message_id: "cm_1" },
      },
    ],
  };
  assert.equal(summarizeMessageStage(beforeSendMsg, { nowMs }).failedStage, 4);
  assert.ok(
    formatDeliveryFailureReason("failed_before_send", 4)?.includes("离线或暂不可达")
  );
});
