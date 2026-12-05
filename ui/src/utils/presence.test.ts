import assert from "node:assert/strict";
import test from "node:test";
import type { EntityPresenceState, StateTrackEntry } from "../api/types.ts";
import {
  DONE_BANNER_IDLE_GUARD_MS,
  isGenericPresenceText,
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
    ts_ms: base,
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
    { phase: "typing", text: "正在打包并校验 v0.3.3 资产", updated_at_ms: base + 25_000 },
    base + 25_000
  );
  assert.equal(s3.text, "正在打包并校验 v0.3.3 资产");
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
    ts_ms: base + 5_000,
  };
  const next = reducePresenceFromStateUpdate(active, stage4, base + 5_000);
  assert.equal(next?.text, "正在核查日志并准备回复");
  assert.equal(next?.custom_note, true);
  assert.equal(next?.last_msg_id, "m-2");
});

test("done_no_reply banner survives subsequent idle heartbeat until timeout expires", () => {
  const base = 1_700_000_200_000;
  const doneState = reducePresenceFromStateUpdate(
    undefined,
    {
      msg_id: "m-9",
      target_entity: "conv:dev:ag:1",
      stage: 5,
      result: "done",
      note: "已同步全局 RULES 并校验通过",
      ts_ms: base,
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
});
