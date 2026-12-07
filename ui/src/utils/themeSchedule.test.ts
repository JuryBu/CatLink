import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBytes,
  formatHumanElapsed,
  formatLocalClock,
  mergeMessageStateUpdate,
  resolveThemeBySchedule,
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
