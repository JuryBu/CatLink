import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITY_CATALOG,
  applyAgentBlockUpsertToList,
  applyMessageDeltaToList,
  applyMessageUpsertToList,
  formatInteractivePromptFallbackAnswer,
  mergeAndFilterSlashCommands,
  normalizeMessageDeltaEvent,
  normalizeRunStateEvent,
  parseInteractivePrompt,
  resolveEffectiveCapabilities,
  runStateToPresence,
} from "./agentProtocol.ts";

describe("agentProtocol — open desktop agent compatibility layer", () => {
  it("merges global gateway capabilities with per-entity overrides cleanly", () => {
    const eff = resolveEffectiveCapabilities(
      { streaming_delta: false, stop_generation: true, communication_core: true },
      { capabilities: { streaming_delta: true, slash_commands: true } }
    );
    assert.equal(eff.streaming_delta, true);
    assert.equal(eff.stop_generation, true);
    assert.equal(eff.slash_commands, true);
    assert.equal(eff.communication_core, true);
  });

  it("streams append/replace deltas into one bubble and guards against stale delta_seq", () => {
    const d1 = normalizeMessageDeltaEvent({
      message_id: "stream_1",
      target_entity: "conv:local:codex:t1",
      mode: "append",
      delta: "你好，",
      delta_seq: 1,
      status: "streaming",
    });
    assert.ok(d1);

    const step1 = applyMessageDeltaToList([], d1!);
    assert.equal(step1.applied, true);
    assert.equal(step1.nextList.length, 1);
    assert.equal(step1.nextList[0].body, "你好，");

    // Duplicate/out-of-order seq=1 must be ignored
    const dup = applyMessageDeltaToList(step1.nextList, d1!);
    assert.equal(dup.applied, false);
    assert.equal(dup.nextList[0].body, "你好，");

    // Seq=2 appends cleanly
    const d2 = normalizeMessageDeltaEvent({
      msg_id: "stream_1",
      entity_id: "conv:local:codex:t1",
      mode: "append",
      delta: "世界！",
      delta_seq: 2,
      status: "final",
    })!;
    const step2 = applyMessageDeltaToList(step1.nextList, d2);
    assert.equal(step2.applied, true);
    assert.equal(step2.nextList[0].body, "你好，世界！");
    assert.equal(step2.nextList[0].meta.stream_status, "final");

    // Upsert updates existing bubble without duplication
    const upserted = applyMessageUpsertToList(step2.nextList, {
      ...step2.nextList[0],
      body: "你好，世界！（最终校对版）",
    });
    assert.equal(upserted.length, 1);
    assert.equal(upserted[0].body, "你好，世界！（最终校对版）");
  });

  it("maps conversation_run_state into presence cleanly", () => {
    const ev = normalizeRunStateEvent({
      entity_id: "conv:local:codex:t1",
      phase: "tool_running",
      detail: "正在运行 pytest",
      can_stop: true,
    });
    assert.ok(ev);
    const presence = runStateToPresence(ev!);
    assert.equal(presence.phase, "thinking");
    assert.equal(presence.text, "正在运行 pytest");
  });

  it("parses interactive prompts and formats fallback answers accurately", () => {
    const prompt = parseInteractivePrompt({
      prompt_id: "q_1",
      question: "默认列表视图怎么选？",
      multi_select: false,
      options: [
        { id: "timeline", label: "保持时间流", recommended: true },
        { id: "folder", label: "按文件夹分组" },
      ],
    });
    assert.ok(prompt);
    assert.equal(prompt!.options.length, 2);
    assert.equal(
      formatInteractivePromptFallbackAnswer(prompt!, ["timeline"], "以后可随时切换"),
      "选择：保持时间流\n补充：以后可随时切换"
    );
  });

  it("merges remote, custom, and host builtin slash commands with dedup and prefix search", () => {
    const list = mergeAndFilterSlashCommands({
      hostTag: "Codex",
      remoteCommands: [
        { command: "/plan", label: "/plan", description: "远端自定义规划", category: "host" },
        { command: "my-skill", label: "/my-skill", description: "自定义技能", category: "skill" },
      ],
      query: "sk",
    });
    assert.equal(list.length, 1);
    assert.equal(list[0].command, "/my-skill");
  });

  it("exposes all 26 protocol capabilities including logical array v3, social v2, structured_blocks, rich_visualizations & v3.1.13-v3.1.14 storage/large-outbound and guards terminal deltas against replay/resurrection", () => {
    assert.equal(CAPABILITY_CATALOG.length, 26);
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "boards"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "structured_blocks"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "rich_visualizations"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "p2p_friends"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "direct_relay_v2"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "mixed_rooms_reserved"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "friend_context_refs"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "logical_array_v3"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "tenant_isolation_v3"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "domain_admin_console"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "array_access_pass_v3"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "remote_relay_tenant_tickets"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "origin_rehydrate_v1"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "selective_clear_uploads_v1"));
    assert.ok(CAPABILITY_CATALOG.some((c) => c.key === "large_outbound_attachments_v1"));

    const dFinal = normalizeMessageDeltaEvent({
      message_id: "stream_term",
      target_entity: "conv:local:codex:t1",
      mode: "append",
      delta: "最终答案",
      delta_seq: 1,
      status: "final",
    })!;
    const first = applyMessageDeltaToList([], dFinal);
    assert.equal(first.applied, true);
    assert.equal(first.nextList[0].body, "最终答案");

    // Late streaming chunk with higher seq must NOT resurrect terminal state
    const lateStreaming = normalizeMessageDeltaEvent({
      message_id: "stream_term",
      target_entity: "conv:local:codex:t1",
      mode: "append",
      delta: "迟到碎片",
      delta_seq: 2,
      status: "streaming",
    })!;
    const blocked = applyMessageDeltaToList(first.nextList, lateStreaming);
    assert.equal(blocked.applied, false);
    assert.equal(blocked.nextList[0].body, "最终答案");
    assert.equal(blocked.nextList[0].meta.stream_status, "final");

    // Duplicate final append without seq must NOT double-concatenate
    const dupFinalNoSeq = normalizeMessageDeltaEvent({
      message_id: "stream_term",
      target_entity: "conv:local:codex:t1",
      mode: "append",
      delta: "最终答案",
      status: "final",
    })!;
    const noDouble = applyMessageDeltaToList(first.nextList, dupFinalNoSeq);
    assert.equal(noDouble.applied, false);
    assert.equal(noDouble.nextList[0].body, "最终答案");
  });

  it("streams structured blocks via delta.meta.block_deltas and standalone agent_block_upsert", () => {
    const d1 = normalizeMessageDeltaEvent({
      msg_id: "m_blk_stream",
      entity_id: "conv:local:codex:t1",
      mode: "append",
      delta: "",
      delta_seq: 1,
      status: "streaming",
      meta: {
        block_deltas: [
          { id: "think_1", type: "thinking", status: "running", delta: "第一步检查端口。" },
        ],
      },
    })!;
    const r1 = applyMessageDeltaToList([], d1);
    assert.equal(r1.applied, true);
    assert.equal(Array.isArray(r1.nextList[0].meta.blocks), true);
    assert.equal((r1.nextList[0].meta.blocks as Array<Record<string, unknown>>)[0].content, "第一步检查端口。");

    const r2 = applyAgentBlockUpsertToList(r1.nextList, {
      entity_id: "conv:local:codex:t1",
      msg_id: "m_blk_stream",
      mode: "append",
      block: { id: "think_1", type: "thinking", status: "done", delta: "第二步运行验证。", duration_ms: 920 },
    });
    const blocksAfter = r2[0].meta.blocks as Array<Record<string, unknown>>;
    assert.equal(blocksAfter.length, 1);
    assert.equal(blocksAfter[0].content, "第一步检查端口。第二步运行验证。");
    assert.equal(blocksAfter[0].status, "done");
    assert.equal(blocksAfter[0].duration_ms, 920);
  });
});
