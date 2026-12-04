import assert from "node:assert/strict";
import test from "node:test";
import { parseMessageBlocks } from "./markdownLite.ts";

test("parseMessageBlocks parses code fences, bold, inline code and safe links", () => {
  const input = [
    "这是 **加粗** 和 `code_1` 以及 [文档](https://example.com/doc)",
    "",
    "```ts",
    "const x = 42;",
    "```",
  ].join("\n");

  const blocks = parseMessageBlocks(input);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "paragraph");
  if (blocks[0].type === "paragraph") {
    assert.ok(blocks[0].runs.some((r) => r.type === "bold" && r.text === "加粗"));
    assert.ok(blocks[0].runs.some((r) => r.type === "code" && r.text === "code_1"));
    assert.ok(blocks[0].runs.some((r) => r.type === "link" && r.href === "https://example.com/doc"));
  }
  assert.equal(blocks[1].type, "code");
  if (blocks[1].type === "code") {
    assert.equal(blocks[1].lang, "ts");
    assert.equal(blocks[1].content, "const x = 42;");
  }
});

test("parseMessageBlocks refuses javascript: protocol links", () => {
  const blocks = parseMessageBlocks("[click](javascript:alert(1))");
  assert.equal(blocks.length, 1);
  if (blocks[0].type === "paragraph") {
    assert.ok(!blocks[0].runs.some((r) => r.type === "link"));
  }
});
