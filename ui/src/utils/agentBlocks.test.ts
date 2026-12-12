import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  extractAgentBlocksFromMessage,
  extractInlineThinkBlocks,
  formatApprovalFallbackAnswer,
  mergeRawAgentBlocks,
  normalizeAgentBlockUpsertEvent,
  parseAgentBlock,
} from "./agentBlocks.ts";

describe("agentBlocks — universal thinking, tool_call, diff, approval & unknown block layer", () => {
  it("extracts inline <think> tags outside fenced code blocks and supports live unclosed streaming think", () => {
    const raw = "<think>\n先核查端口占用，再看连接池配置。\n</think>\n已查明是端口冲突。\n```xml\n<think>代码里的示例不要抽走</think>\n```";
    const res = extractInlineThinkBlocks(raw, { isStreaming: false });
    assert.equal(res.thinkBlocks.length, 1);
    assert.equal(res.thinkBlocks[0].type, "thinking");
    assert.equal(res.thinkBlocks[0].status, "done");
    assert.match(res.thinkBlocks[0].content, /先核查端口占用/);
    assert.ok(res.body.includes("已查明是端口冲突。"));
    assert.ok(res.body.includes("<think>代码里的示例不要抽走</think>"));

    // Live streaming unclosed <think>
    const streaming = "<think>正在分析构建失败日志";
    const liveRes = extractInlineThinkBlocks(streaming, { isStreaming: true });
    assert.equal(liveRes.thinkBlocks.length, 1);
    assert.equal(liveRes.thinkBlocks[0].status, "running");
    assert.equal(liveRes.thinkBlocks[0].content, "正在分析构建失败日志");
    assert.equal(liveRes.body, "");
  });

  it("normalizes all canonical block types plus shortcuts and safely degrades unknown future tool types", () => {
    const blocks = extractAgentBlocksFromMessage({
      body: "已完成排查",
      meta: {
        thinking: { content: "思考步骤 A -> B", duration_ms: 1850, status: "done" },
        blocks: [
          {
            id: "tc_1",
            type: "tool_call",
            tool_name: "run_shell",
            summary: "pnpm run test:ui",
            status: "done",
            duration_ms: 1200,
            args: { cmd: "pnpm run test:ui" },
            output: "pass 215 / fail 0",
            exit_code: 0,
          },
          {
            id: "df_1",
            type: "diff",
            file_path: "\\\\?\\D:\\repo\\ui\\src\\App.tsx",
            hunks: "@@ -1,2 +1,3 @@\n-old line\n+new line 1\n+new line 2",
          },
          {
            id: "ap_1",
            type: "approval",
            approval_id: "appr_99",
            title: "执行数据库迁移脚本",
            command_or_detail: "node scripts/migrate.mjs --apply",
            risk: "high",
            status: "pending",
          },
          {
            id: "kv_1",
            type: "kv_card",
            title: "构建验证摘要",
            badge: "全绿",
            tone: "ok",
            items: [{ label: "单测", value: "215/215" }],
          },
          {
            id: "future_1",
            type: "browser_dom_snapshot",
            title: "浏览器快照插件",
            summary: "捕获了 3 个元素节点",
            payload: { nodes: 3 },
          },
        ],
      },
    });

    assert.equal(blocks.length, 6);
    assert.equal(blocks[0].type, "thinking");
    assert.equal(blocks[1].type, "tool_call");
    assert.equal(blocks[2].type, "diff");
    if (blocks[2].type === "diff") {
      assert.equal(blocks[2].file_path, "D:\\repo\\ui\\src\\App.tsx");
      assert.equal(blocks[2].additions, 2);
      assert.equal(blocks[2].deletions, 1);
    }
    assert.equal(blocks[3].type, "approval");
    if (blocks[3].type === "approval") {
      assert.equal(blocks[3].risk, "high");
      assert.equal(blocks[3].options.length, 3);
      assert.match(
        formatApprovalFallbackAnswer(blocks[3], "approve_once"),
        /审批决定：允许本次/
      );
    }
    assert.equal(blocks[4].type, "kv_card");
    assert.equal(blocks[5].type, "unknown");
    if (blocks[5].type === "unknown") {
      assert.equal(blocks[5].raw_type, "browser_dom_snapshot");
      assert.equal(blocks[5].title, "浏览器快照插件");
      assert.ok(blocks[5].preview.includes("browser_dom_snapshot"));
    }
  });

  it("merges streaming block deltas (append thinking/tool output & replace running -> done)", () => {
    const step1 = mergeRawAgentBlocks(
      [],
      [
        { id: "think_1", type: "thinking", status: "running", delta: "第一步：" },
        { id: "tool_1", type: "tool_call", tool_name: "grep_search", status: "running", summary: "搜路由" },
      ],
      "append"
    );
    assert.equal(step1.length, 2);
    assert.equal(step1[0].content, "第一步：");

    const step2 = mergeRawAgentBlocks(
      step1,
      [
        { id: "think_1", mode: "append", delta: "检查网关日志", status: "done", duration_ms: 920 },
        { id: "tool_1", mode: "replace", status: "done", output: "命中 4 处", duration_ms: 140, exit_code: 0 },
      ],
      "replace"
    );
    assert.equal(step2.length, 2);
    assert.equal(step2[0].content, "第一步：检查网关日志");
    assert.equal(step2[0].status, "done");
    assert.equal(step2[1].status, "done");
    assert.equal(step2[1].output, "命中 4 处");

    const parsedEvt = normalizeAgentBlockUpsertEvent({
      entity_id: "conv:local:codex:t1",
      msg_id: "m1",
      mode: "append",
      block: { id: "think_1", type: "thinking", delta: "继续推理" },
    });
    assert.ok(parsedEvt);
    assert.equal(parsedEvt!.mode, "append");
    assert.equal(parseAgentBlock({ type: "" }), null);
  });

  it("converges stale running blocks when parent message reaches final or aborted without touching pending approvals", () => {
    const finalBlocks = extractAgentBlocksFromMessage({
      body: "处理完毕",
      meta: {
        stream_status: "final",
        blocks: [
          { id: "th_stale", type: "thinking", status: "running", content: "检查结束" },
          { id: "tc_stale", type: "tool_call", tool_name: "read_file", status: "running" },
          { id: "ap_wait", type: "approval", approval_id: "ap_wait", command_or_detail: "rm -rf dist", status: "pending" },
        ],
      },
    });
    assert.equal(finalBlocks[0].type === "thinking" ? finalBlocks[0].status : "", "done");
    assert.equal(finalBlocks[1].type === "tool_call" ? finalBlocks[1].status : "", "done");
    assert.equal(finalBlocks[2].type === "approval" ? finalBlocks[2].status : "", "pending");

    const abortedBlocks = extractAgentBlocksFromMessage({
      body: "",
      meta: {
        stream_status: "aborted",
        blocks: [{ id: "tc_abort", type: "tool_call", tool_name: "run_shell", status: "running" }],
      },
    });
    assert.equal(abortedBlocks[0].type === "tool_call" ? abortedBlocks[0].status : "", "cancelled");
  });
});
