import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CleanMessageView } from "../api/types.ts";
import {
  cleanNativeConversationTitle,
  deduplicateHybridMessages,
  parseNativeAgentMessage,
} from "./nativeAgentFormat.ts";
import { isOwnerMessage } from "./entityHelpers.ts";

function makeMsg(partial: Partial<CleanMessageView> & { msg_id: string; body: string }): CleanMessageView {
  return {
    target_entity: "conv:dev:codex:t1",
    from_peer: "P_agent",
    from_machine: "development",
    origin_kind: "agent_peer",
    created_at_ms: 1000,
    op: "chat",
    recipients: [],
    meta: {},
    sender_display: { title: "Codex", host: "codex", machine_id: "development" },
    states: [],
    ...partial,
  };
}

describe("nativeAgentFormat — five-host cleanup, Codex annotations & hybrid dedup", () => {
  it("renders Codex native <response-annotations> into clean quote + comment cards without English boilerplate", () => {
    const raw = [
      "Response annotations:",
      "Each item contains text selected from an earlier Codex response and may include a user comment. Treat items as Annotation 1, Annotation 2, and so on in array order. For every annotation you address, include :codex-annotation{index=\"N\" id=\"ID\"}. Do not use unstructured annotation labels.",
      "<response-annotations>",
      JSON.stringify([
        {
          id: "4a830000-b56b-4ba7-8fcf-c22b56b0d797",
          text: "最后就会陷入一种状态，为了不浪费建造机器的材料，需要先把制造这些材料的机器全部造出来。",
          annotation: "甚至发电也是相同逻辑 因为我同时是设计者",
          source: { messageId: "msg_0874", turnId: "01a26c0c" },
        },
      ]),
      "</response-annotations>",
      "",
      "请顺着这个方向重新平衡配方。",
    ].join("\n");

    const parsed = parseNativeAgentMessage(raw);
    assert.equal(parsed.transformed, true);
    assert.equal(parsed.hadParseFallback, false);
    assert.equal(parsed.annotations.length, 1);
    assert.match(parsed.annotations[0].quote, /为了不浪费建造机器的材料/);
    assert.equal(parsed.annotations[0].comment, "甚至发电也是相同逻辑 因为我同时是设计者");
    assert.equal(parsed.body, "请顺着这个方向重新平衡配方。");
    assert.ok(!parsed.body.includes("Response annotations:"));
    assert.ok(!parsed.body.includes("codex-annotation"));
  });

  it("falls back safely without swallowing text when <response-annotations> JSON is truncated", () => {
    const truncated = "Response annotations:\n<response-annotations>\n[{\"id\":\"1\",\"text\":\"broken\n</response-annotations>";
    const parsed = parseNativeAgentMessage(truncated);
    assert.equal(parsed.hadParseFallback, true);
    assert.ok(parsed.body.includes("broken"));
  });

  it("extracts Codex file context headers into chips and leaves real request clean", () => {
    const raw = [
      "# Files pasted by the user:",
      "## design.md: D:\\example-project\\design.md",
      "## config.json: D:\\example-project\\config.json",
      "",
      "# My request for Codex:",
      "帮我检查一下物理引擎冲突的原因。",
    ].join("\n");

    const parsed = parseNativeAgentMessage(raw);
    assert.equal(parsed.transformed, true);
    assert.equal(parsed.contextChips.length, 2);
    assert.equal(parsed.contextChips[0].name, "design.md");
    assert.equal(parsed.body, "帮我检查一下物理引擎冲突的原因。");
  });

  it("never swallows surrounding prose or fenced code examples discussing tags", () => {
    const midTag = "我们刚修复了 <USER_REQUEST>示例内容</USER_REQUEST> 解包逻辑，接下来请测试性能。";
    const res1 = parseNativeAgentMessage(midTag);
    assert.equal(res1.body, midTag);

    const fenced = "协议示例：\n```xml\n<response-annotations>[{\"text\":\"a\",\"annotation\":\"b\"}]</response-annotations>\n```\n说明完。";
    const res2 = parseNativeAgentMessage(fenced);
    assert.equal(res2.annotations.length, 0);
    assert.ok(res2.body.includes("协议示例："));
    assert.ok(res2.body.includes("说明完。"));

    const midComm = "文档中的锚点示例：\n[COMMUNICATION_CORE message_id=11111111-2222-3333-4444-555555555555]\n正文继续";
    const res3 = parseNativeAgentMessage(midComm);
    assert.equal(res3.commCoreEnvelope, null);
    assert.ok(res3.body.includes("文档中的锚点示例："));
  });

  it("peels stacked system XML blocks and unwraps Antigravity USER_REQUEST + @[Quote]", () => {
    const raw = [
      "<environment_context>os=win11</environment_context>",
      "<permissions instructions>sandbox=workspace</permissions instructions>",
      "<USER_REQUEST>",
      "@[Quote] 这个方案我很满意",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "@[Quote] is a [Text Block]:",
      "默认保持时间流 + 一键切换文件夹树分组",
      "</ADDITIONAL_METADATA>",
    ].join("\n");

    const parsed = parseNativeAgentMessage(raw);
    assert.equal(parsed.transformed, true);
    assert.equal(parsed.collapsedBlocks.length, 2);
    assert.equal(parsed.annotations.length, 1);
    assert.equal(parsed.annotations[0].quote, "默认保持时间流 + 一键切换文件夹树分组");
    assert.equal(parsed.body, "这个方案我很满意");
  });

  it("cleans noisy Codex pasted-file titles (multi-line & single-line) while leaving normal titles intact", () => {
    assert.equal(
      cleanNativeConversationTitle('# Files pasted by the user: ## "# design.md"'),
      "文件：design.md"
    );
    assert.equal(
      cleanNativeConversationTitle(
        "# Files pasted by the user: design.md ## My request: 排查工作区同文件夹混淆"
      ),
      "排查工作区同文件夹混淆"
    );
    assert.equal(
      cleanNativeConversationTitle("\\\\?\\D:\\example-workspace"),
      "D:\\example-workspace"
    );
    assert.equal(cleanNativeConversationTitle("前端核心开发对话"), "前端核心开发对话");
  });

  it("deduplicates hybrid communication-core + native stream messages preferring structured bubbles", () => {
    const sharedCommId = "11111111-2222-3333-4444-555555555555";
    const structured = makeMsg({
      msg_id: "m_catlink_1",
      body: "请帮我查一下日志",
      origin_kind: "human_owner",
      source: "communication_core",
      created_at_ms: 1000,
      meta: { comm_core_message_id: sharedCommId },
      states: [
        {
          msg_id: "m_catlink_1",
          target_entity: "conv:dev:codex:t1",
          from_peer: "P_owner",
          reporter_peer: "P_bridge",
          stage: 5,
          stage_name: "done",
          ack_seq: 1,
          result: "done",
          note: null,
          meta: {},
          updated_at_ms: 1200,
        },
      ],
    });
    const rawNativeCopy = makeMsg({
      msg_id: "m_native_copy",
      created_at_ms: 1005,
      body: [
        "主人在猫猫连线（CatLink）中的来信，由交流核心转送。",
        "来源机器：development；界面：bridge；来源类型：human_message；渠道：catlink",
        `[COMMUNICATION_CORE message_id=${sharedCommId} delivery_id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee]`,
        "",
        "请帮我查一下日志",
      ].join("\n"),
    });
    const agentReply = makeMsg({
      msg_id: "m_native_reply",
      created_at_ms: 2000,
      body: "查到了，是端口被占用。",
    });

    const merged = deduplicateHybridMessages([rawNativeCopy, structured, agentReply]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].msg_id, "m_catlink_1");
    assert.equal(merged[1].msg_id, "m_native_reply");
    assert.ok(merged[0].meta?.comm_core_envelope, "preserves envelope provenance metadata on deduplicated winner");
  });

  it("never misclassifies agent_message or external_event communication-core forwards as owner messages", () => {
    const forwardedFromAgent = makeMsg({
      msg_id: "m_fwd_agent",
      from_peer: "P_owner",
      origin_kind: "human_owner",
      body: [
        "这条消息来自「antigravity」代理对话「peer-1」，由交流核心转送。",
        "来源机器：development；界面：desktop；来源类型：agent_message；渠道：antigravity",
        "[COMMUNICATION_CORE message_id=22222222-3333-4444-5555-666666666666 delivery_id=77777777-8888-9999-aaaa-bbbbbbbbbbbb]",
        "",
        "搭档已修完",
      ].join("\n"),
    });
    assert.equal(isOwnerMessage(forwardedFromAgent, "P_owner"), false);

    const externalEvent = makeMsg({
      msg_id: "m_ext_evt",
      from_peer: "P_owner",
      origin_kind: "external_event",
      body: "定时巡检触发通知",
    });
    assert.equal(isOwnerMessage(externalEvent, "P_owner"), false);
  });
});
