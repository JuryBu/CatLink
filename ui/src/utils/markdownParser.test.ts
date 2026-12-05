import assert from "node:assert/strict";
import test from "node:test";
import { parseInlineNodes, parseMarkdown, sanitizeSafeHref } from "./markdownParser.ts";

test("sanitizeSafeHref allows only http/https and blocks dangerous protocols", () => {
  assert.equal(sanitizeSafeHref("https://example.com/path?a=1"), "https://example.com/path?a=1");
  assert.equal(sanitizeSafeHref("http://example.com"), "http://example.com");
  assert.equal(sanitizeSafeHref("javascript:alert(1)"), null);
  assert.equal(sanitizeSafeHref("JAVASCRIPT:alert(1)"), null);
  assert.equal(sanitizeSafeHref("java\nscript:alert(1)"), null);
  assert.equal(sanitizeSafeHref("data:text/html,<script>alert(1)</script>"), null);
  assert.equal(sanitizeSafeHref("vbscript:msgbox(1)"), null);
  assert.equal(sanitizeSafeHref("file:///etc/passwd"), null);
});

test("parseInlineNodes blocks XSS protocols in markdown links and keeps safe links", () => {
  const nodes = parseInlineNodes(
    "点 [安全](https://example.com/docs) 与 [恶意JS](javascript:alert(1)) 与 [恶意Data](data:text/html;base64,abc)"
  );
  const links = nodes.filter((n) => n.type === "link");
  assert.equal(links.length, 1);
  assert.deepEqual(links[0], {
    type: "link",
    label: "安全",
    href: "https://example.com/docs",
  });
  const combinedText = nodes
    .filter((n) => n.type === "text")
    .map((n) => n.text)
    .join("");
  assert.ok(combinedText.includes("恶意JS"));
  assert.ok(combinedText.includes("恶意Data"));
  assert.ok(!combinedText.includes("javascript:"));
});

test("parseInlineNodes supports ~~strike~~ without harming single tilde ~", () => {
  // Single tilde must never trigger strikethrough even when two appear in the same paragraph
  const singleTilde = parseInlineNodes("预计耗时 100~200ms，好呀~ 晚安~");
  assert.equal(singleTilde.length, 1);
  assert.deepEqual(singleTilde[0], {
    type: "text",
    text: "预计耗时 100~200ms，好呀~ 晚安~",
  });

  // Double tilde triggers strikethrough cleanly
  const doubleTilde = parseInlineNodes("旧方案 ~~已废弃~~，新方案 1.0x~3.5x");
  assert.deepEqual(doubleTilde, [
    { type: "text", text: "旧方案 " },
    { type: "strike", children: [{ type: "text", text: "已废弃" }] },
    { type: "text", text: "，新方案 1.0x~3.5x" },
  ]);
});

test("parseInlineNodes parses code, bold, italic, bare URLs without harming math asterisks", () => {
  const nodes = parseInlineNodes(
    "支持 `const x = 1`、**加粗**、*斜体*，乘法 2 * 3 * 4 保留，直链 https://example.com/a_(b)。"
  );
  assert.ok(nodes.some((n) => n.type === "code" && n.text === "const x = 1"));
  assert.ok(nodes.some((n) => n.type === "bold"));
  assert.ok(nodes.some((n) => n.type === "italic"));
  const link = nodes.find((n) => n.type === "link");
  assert.deepEqual(link, {
    type: "link",
    label: "https://example.com/a_(b)",
    href: "https://example.com/a_(b)",
  });
  const allText = nodes
    .filter((n) => n.type === "text")
    .map((n) => n.text)
    .join("");
  assert.ok(allText.includes("2 * 3 * 4"));
  assert.ok(allText.endsWith("。"));
});

test("parseMarkdown handles headings, paragraphs with soft line breaks, code blocks, quotes, lists and tables", () => {
  const sample = [
    "# 一级标题",
    "## 二级标题",
    "### 三级标题",
    "",
    "第一行软换行",
    "第二行仍在同段",
    "",
    "> 引用第一行",
    "> 引用第二行含 **重点**",
    "",
    "- 无序项 A",
    "* 无序项 B",
    "",
    "2. 有序第一条",
    "3. 有序第二条",
    "",
    "```ts",
    "const greet = (name: string) => `hi ${name}`;",
    "```",
    "",
    "| 项目 | 状态 | 耗时 |",
    "| :--- | :---: | ---: |",
    "| 局域网 | **在线** | `12ms` |",
    "| 云节点 | 备用 | 45ms |",
  ].join("\n");

  const blocks = parseMarkdown(sample);
  assert.equal(blocks[0].type, "heading");
  if (blocks[0].type === "heading") assert.equal(blocks[0].level, 1);
  assert.equal(blocks[1].type, "heading");
  if (blocks[1].type === "heading") assert.equal(blocks[1].level, 2);
  assert.equal(blocks[2].type, "heading");
  if (blocks[2].type === "heading") assert.equal(blocks[2].level, 3);

  // Paragraph with soft break
  assert.equal(blocks[3].type, "paragraph");
  if (blocks[3].type === "paragraph") {
    assert.ok(blocks[3].children.some((n) => n.type === "br"));
  }

  // Blockquote
  assert.equal(blocks[4].type, "blockquote");
  if (blocks[4].type === "blockquote") {
    assert.ok(blocks[4].children.some((n) => n.type === "br"));
    assert.ok(blocks[4].children.some((n) => n.type === "bold"));
  }

  // Unordered list
  assert.equal(blocks[5].type, "list");
  if (blocks[5].type === "list") {
    assert.equal(blocks[5].ordered, false);
    assert.equal(blocks[5].items.length, 2);
  }

  // Ordered list
  assert.equal(blocks[6].type, "list");
  if (blocks[6].type === "list") {
    assert.equal(blocks[6].ordered, true);
    assert.equal(blocks[6].start, 2);
    assert.equal(blocks[6].items.length, 2);
  }

  // Fenced code block
  assert.equal(blocks[7].type, "code");
  if (blocks[7].type === "code") {
    assert.equal(blocks[7].lang, "ts");
    assert.equal(blocks[7].content, "const greet = (name: string) => `hi ${name}`;");
  }

  // Table
  assert.equal(blocks[8].type, "table");
  if (blocks[8].type === "table") {
    assert.equal(blocks[8].headers.length, 3);
    assert.deepEqual(blocks[8].alignments, ["left", "center", "right"]);
    assert.equal(blocks[8].rows.length, 2);
  }
});

test("parseMarkdown safely tolerates unclosed code fences without dropping content", () => {
  const blocks = parseMarkdown("前文\n```bash\necho hello\necho world");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(blocks[1].type, "code");
  if (blocks[1].type === "code") {
    assert.equal(blocks[1].lang, "bash");
    assert.equal(blocks[1].content, "echo hello\necho world");
  }
});
