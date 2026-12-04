import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBytes,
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
});

test("formatBytes formats readable units", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(18432), "18.0 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.00 MB");
});
