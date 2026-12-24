import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyLinkMediaKind,
  parseInlineNodes,
  parseLocalFileRef,
  parseMarkdown,
  safeDecodeUriLoose,
  sanitizeSafeHref,
  sanitizeSafeImageSrc,
  sanitizeSafeMarkdownLinkHref,
} from "./markdownParser.ts";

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

test("parseInlineNodes parses inline LaTeX math while protecting currency, env vars, escaped dollars and code", () => {
  // Standard inline $...$ and \(...\)
  const mathNodes = parseInlineNodes(
    "设 $E = mc^2$，概率 \\(P(A|B) = \\frac{P(B|A)P(A)}{P(B)}\\)，乘法 $a * b = c$，复杂度 $O(n \\log n)$。"
  );
  const maths = mathNodes.filter((n) => n.type === "math_inline");
  assert.equal(maths.length, 4);
  if (maths[0].type === "math_inline") assert.equal(maths[0].content, "E = mc^2");
  if (maths[1].type === "math_inline") {
    assert.equal(maths[1].content, "P(A|B) = \\frac{P(B|A)P(A)}{P(B)}");
  }
  if (maths[2].type === "math_inline") assert.equal(maths[2].content, "a * b = c");
  if (maths[3].type === "math_inline") assert.equal(maths[3].content, "O(n \\log n)");

  // Currency values and env vars must NOT trigger math
  const currency = parseInlineNodes("原价 $19.99，折后 $9.99；买咖啡花了 $5，吃午饭花了 $12；环境变量 $PATH 和 $HOME");
  assert.equal(currency.filter((n) => n.type === "math_inline").length, 0);

  // Escaped \$ stays literal dollar and does not pair
  const escaped = parseInlineNodes("价格 \\$10 与公式 $x + 1 = 2$");
  assert.equal(escaped.filter((n) => n.type === "math_inline").length, 1);
  const textPart = escaped
    .filter((n) => n.type === "text")
    .map((n) => n.text)
    .join("");
  assert.ok(textPart.includes("$10"));

  // Inline code isolates dollar signs completely
  const inCode = parseInlineNodes("命令 `echo $HOME $USER` 不受影响");
  assert.equal(inCode.filter((n) => n.type === "math_inline").length, 0);
  assert.equal(inCode.filter((n) => n.type === "code").length, 1);
});

test("parseMarkdown parses display math blocks ($$ and \\[\\]) and tolerates unclosed $$", () => {
  const sample = [
    "下面是梯度下降更新公式：",
    "$$",
    "\\theta_{t+1} = \\theta_t - \\eta \\nabla_{\\theta} L(\\theta_t)",
    "$$",
    "单行块公式：",
    "$$\\int_{-\\infty}^{\\infty} e^{-x^2} dx = \\sqrt{\\pi}$$",
    "\\[",
    "\\mathbf{A} \\mathbf{x} = \\lambda \\mathbf{x}",
    "\\]",
    "结尾段",
  ].join("\n");

  const blocks = parseMarkdown(sample);
  const mathBlocks = blocks.filter((b) => b.type === "math_block");
  assert.equal(mathBlocks.length, 3);
  if (mathBlocks[0].type === "math_block") {
    assert.equal(mathBlocks[0].content, "\\theta_{t+1} = \\theta_t - \\eta \\nabla_{\\theta} L(\\theta_t)");
  }
  if (mathBlocks[1].type === "math_block") {
    assert.equal(mathBlocks[1].content, "\\int_{-\\infty}^{\\infty} e^{-x^2} dx = \\sqrt{\\pi}");
  }
  if (mathBlocks[2].type === "math_block") {
    assert.equal(mathBlocks[2].content, "\\mathbf{A} \\mathbf{x} = \\lambda \\mathbf{x}");
  }

  // Unclosed $$ must fall back safely as paragraph text instead of swallowing the rest of the message
  const unclosed = parseMarkdown("$$\n未闭合段落\n仍然可见");
  assert.equal(unclosed.filter((b) => b.type === "math_block").length, 0);
  assert.equal(unclosed.length, 1);
  assert.equal(unclosed[0].type, "paragraph");
});

test("parseInlineNodes parses safe markdown images and blocks dangerous image protocols", () => {
  assert.equal(sanitizeSafeImageSrc("https://example.com/pic.png"), "https://example.com/pic.png");
  assert.equal(sanitizeSafeImageSrc("/api/v1/files/f_abc123?variant=thumb"), "/api/v1/files/f_abc123?variant=thumb");
  assert.equal(sanitizeSafeImageSrc("/api/v1/files/../etc/passwd"), null);
  assert.equal(sanitizeSafeImageSrc("/api/v1/files/%2e%2e/secret"), null);
  assert.equal(sanitizeSafeImageSrc("javascript:alert(1)"), null);
  assert.equal(sanitizeSafeImageSrc("data:image/svg+xml,<svg onload=alert(1)>"), null);
  assert.equal(sanitizeSafeImageSrc("file:///C:/secret.png"), null);

  const nodes = parseInlineNodes(
    "看图 ![示例图](https://example.com/demo.png \"演示\") 和 ![恶意](javascript:alert(1)) 以及 ![内图](/api/v1/files/f_01)"
  );
  const imgs = nodes.filter((n) => n.type === "image");
  assert.equal(imgs.length, 2);
  assert.deepEqual(imgs[0], {
    type: "image",
    alt: "示例图",
    src: "https://example.com/demo.png",
  });
  assert.deepEqual(imgs[1], {
    type: "image",
    alt: "内图",
    src: "/api/v1/files/f_01",
  });
  const texts = nodes
    .filter((n) => n.type === "text")
    .map((n) => n.text)
    .join("");
  assert.ok(texts.includes("恶意"));
  assert.ok(!texts.includes("javascript:"));
});

test("parseMarkdown protects tables with pipe/norm formulas, emphasis wrapping math, env vars, and code blocks after unclosed $$", () => {
  // 1. Table with $P(A|B)$ and $\|x\|$ must preserve all columns and LaTeX norm escapes
  const tblBlocks = parseMarkdown([
    "| 公式 | 含义 |",
    "| --- | --- |",
    "| $P(A|B)$ | 条件概率 |",
    "| $\\|x\\|$ | 范数 |",
  ].join("\n"));
  assert.equal(tblBlocks.length, 1);
  assert.equal(tblBlocks[0].type, "table");
  if (tblBlocks[0].type === "table") {
    assert.equal(tblBlocks[0].rows.length, 2);
    assert.deepEqual(tblBlocks[0].rows[0][0], [{ type: "math_inline", content: "P(A|B)" }]);
    assert.deepEqual(tblBlocks[0].rows[0][1], [{ type: "text", text: "条件概率" }]);
    assert.deepEqual(tblBlocks[0].rows[1][0], [{ type: "math_inline", content: "\\|x\\|" }]);
    assert.deepEqual(tblBlocks[0].rows[1][1], [{ type: "text", text: "范数" }]);
  }

  // 2. Never pair $ across inline code spans
  const codeDollar = parseInlineNodes("用 $a+`code`+$b$ 测试");
  assert.ok(codeDollar.some((n) => n.type === "code" && n.text === "code"));
  assert.ok(codeDollar.some((n) => n.type === "math_inline" && n.content === "b"));

  // 3. No false positives on CJK env vars without spaces or punctuated currency before real math
  const envNoSpace = parseInlineNodes("把$HOME和$USER打印出来");
  assert.equal(envNoSpace.filter((n) => n.type === "math_inline").length, 0);

  const curBeforeMath1 = parseInlineNodes("预算 $100-200，变量$x$");
  assert.deepEqual(
    curBeforeMath1.filter((n) => n.type === "math_inline"),
    [{ type: "math_inline", content: "x" }]
  );

  const curBeforeMath2 = parseInlineNodes("原价$10/月，另加公式$a+b$");
  assert.deepEqual(
    curBeforeMath2.filter((n) => n.type === "math_inline"),
    [{ type: "math_inline", content: "a+b" }]
  );

  const engCurBeforeMath = parseInlineNodes("Price is $10 (tax) and formula: $x+1$");
  assert.deepEqual(
    engCurBeforeMath.filter((n) => n.type === "math_inline"),
    [{ type: "math_inline", content: "x+1" }]
  );

  const engCurTightBeforeMath = parseInlineNodes("Price is $10(tax) and formula:$x+1$");
  assert.deepEqual(
    engCurTightBeforeMath.filter((n) => n.type === "math_inline"),
    [{ type: "math_inline", content: "x+1" }]
  );

  // Short single-digit math constant like $0$ or $1$ works
  const shortMath = parseInlineNodes("当 $x = 0$ 时取 $1$");
  assert.equal(shortMath.filter((n) => n.type === "math_inline").length, 2);

  // 4. Italic & bold wrapping math with asterisks never split the inner formula
  const italicMath = parseInlineNodes("*这是 $a*b$ 吗*");
  assert.equal(italicMath.length, 1);
  assert.equal(italicMath[0].type, "italic");
  if (italicMath[0].type === "italic") {
    assert.ok(italicMath[0].children.some((n) => n.type === "math_inline" && n.content === "a*b"));
  }

  const boldMath = parseInlineNodes("**幂运算 $2**n$ 很快**");
  assert.equal(boldMath.length, 1);
  assert.equal(boldMath[0].type, "bold");
  if (boldMath[0].type === "bold") {
    assert.ok(boldMath[0].children.some((n) => n.type === "math_inline" && n.content === "2**n"));
  }

  // 5. Unclosed $$ must not swallow a subsequent fenced code block containing $$
  const unclosedBeforeCode = parseMarkdown("$$ 未闭合说明\n```bash\necho $$\n```");
  assert.equal(unclosedBeforeCode.filter((b) => b.type === "math_block").length, 0);
  const codeBlock = unclosedBeforeCode.find((b) => b.type === "code");
  assert.ok(codeBlock && codeBlock.type === "code");
  if (codeBlock && codeBlock.type === "code") {
    assert.equal(codeBlock.lang, "bash");
    assert.equal(codeBlock.content, "echo $$");
  }
});

test("sanitizeSafeMarkdownLinkHref and classifyLinkMediaKind handle gateway files, images, videos and block traversal", () => {
  assert.equal(
    sanitizeSafeMarkdownLinkHref("/api/v1/files/f_demo123"),
    "/api/v1/files/f_demo123"
  );
  assert.equal(
    sanitizeSafeMarkdownLinkHref("/api/v1/bundles/b_01/entries/demo.mp4 \"视频\""),
    "/api/v1/bundles/b_01/entries/demo.mp4"
  );
  assert.equal(
    sanitizeSafeMarkdownLinkHref("https://cdn.example.com/media/clip.mp4?v=2"),
    "https://cdn.example.com/media/clip.mp4?v=2"
  );
  // Strict security invariants: traversal, double-encoding, and non-allowlisted protocols stay blocked
  assert.equal(sanitizeSafeMarkdownLinkHref("/api/v1/files/../secret"), null);
  assert.equal(sanitizeSafeMarkdownLinkHref("/api/v1/files/%2e%2e/secret"), null);
  assert.equal(sanitizeSafeMarkdownLinkHref("/api/v1/files/%252e%252e/secret"), null);
  assert.equal(sanitizeSafeMarkdownLinkHref("file:///D:/demo.png"), null);
  assert.equal(sanitizeSafeMarkdownLinkHref("javascript:alert(1)"), null);
  assert.equal(sanitizeSafeMarkdownLinkHref("data:text/html,hi"), null);
  assert.equal(sanitizeSafeMarkdownLinkHref("//evil.example.com/a.mp4"), null);

  // Classify both by URL extension and by link label extension (critical for extensionless /api/v1/files/<id>)
  assert.equal(classifyLinkMediaKind("/api/v1/files/f_img1", "渲染结果.png"), "image");
  assert.equal(classifyLinkMediaKind("/api/v1/files/f_vid1", "实机演示.mp4"), "video");
  assert.equal(classifyLinkMediaKind("/api/v1/files/f_vid2", "capture.webm"), "video");
  assert.equal(classifyLinkMediaKind("/api/v1/files/f_aud1", "voice-1797095600000.webm"), "audio");
  assert.equal(classifyLinkMediaKind("/api/v1/files/f_svg1", "架构图.svg"), "svg");
  assert.equal(classifyLinkMediaKind("/api/v1/files/f_pdf1", "报告.pdf"), "gateway_file");
  assert.equal(classifyLinkMediaKind("https://cdn.example.com/a/b.JPG?w=1080", "点击看图"), "image");
  assert.equal(classifyLinkMediaKind("https://cdn.example.com/v/demo.mov#t=3", "查看视频"), "video");
  assert.equal(classifyLinkMediaKind("https://github.com/JuryBu/CatLink", "CatLink 仓库"), "web");

  const nodes = parseInlineNodes(
    "看 [高清原图.png](/api/v1/files/f_img1) 和 [演示录像.mp4](/api/v1/files/f_vid1) 与 [普通网页](https://example.com/guide)"
  );
  const links = nodes.filter((n) => n.type === "link");
  assert.equal(links.length, 3);
  assert.deepEqual(links[0], { type: "link", label: "高清原图.png", href: "/api/v1/files/f_img1" });
  assert.deepEqual(links[1], { type: "link", label: "演示录像.mp4", href: "/api/v1/files/f_vid1" });
  assert.deepEqual(links[2], { type: "link", label: "普通网页", href: "https://example.com/guide" });
});

test("parseLocalFileRef and parseInlineNodes safely decode Chinese file:/// paths into inert local_file_ref chips", () => {
  // Partial / malformed percent-encoding degrades safely without throwing or losing text
  assert.equal(safeDecodeUriLoose("%E6%B5%8B%E8%AF%95_%E6%ZZ"), "测试_%E6%ZZ");

  const encodedPng =
    "file:///D:/%E6%9D%86/%E8%AF%95%E6%B8%B2%E5%AE%A1%E5%9B%BE/V10_F548_%E5%8D%8A%E6%96%9C.png";
  const parsed = parseLocalFileRef(encodedPng, "V10_F548_%E5%8D%8A%E6%96%9C.png");
  assert.ok(parsed);
  assert.equal(parsed.decodedPath, "D:/杆/试渲审图/V10_F548_半斜.png");
  assert.equal(parsed.basename, "V10_F548_半斜.png");
  assert.equal(parsed.label, "V10_F548_半斜.png");
  assert.equal(parsed.mediaKind, "image");

  // Must NEVER generate a link node with file: protocol
  const mdNodes = parseInlineNodes(
    `参考 [试渲图](${encodedPng})、![渲染截图](file:///C:/Users/demo/%E6%BC%94%E7%A4%BA.webp) 以及裸路径 file:///D:/%E8%A7%86%E9%A2%91/demo.mp4。`
  );
  assert.equal(
    mdNodes.filter((n) => n.type === "link").length,
    0,
    "file:// links must never become clickable link nodes"
  );
  const localRefs = mdNodes.filter((n) => n.type === "local_file_ref");
  assert.equal(localRefs.length, 3);
  if (localRefs[0].type === "local_file_ref") {
    assert.equal(localRefs[0].label, "试渲图");
    assert.equal(localRefs[0].mediaKind, "image");
    assert.equal(localRefs[0].decodedPath, "D:/杆/试渲审图/V10_F548_半斜.png");
  }
  if (localRefs[1].type === "local_file_ref") {
    assert.equal(localRefs[1].label, "渲染截图");
    assert.equal(localRefs[1].mediaKind, "image");
    assert.equal(localRefs[1].basename, "演示.webp");
  }
  if (localRefs[2].type === "local_file_ref") {
    assert.equal(localRefs[2].label, "demo.mp4");
    assert.equal(localRefs[2].mediaKind, "video");
    assert.equal(localRefs[2].decodedPath, "D:/视频/demo.mp4");
  }
  // Trailing Chinese punctuation stays outside the local_file_ref chip
  const tailText = mdNodes
    .filter((n) => n.type === "text")
    .map((n) => n.text)
    .join("");
  assert.ok(tailText.endsWith("。"));
});

test("parseMarkdown supports hr, table <br>, exact math integers/tuples, relative figure cards, task lists, nested indent, and blockquote display $$", () => {
  const sample = [
    "#### 第四级标题",
    "---",
    "精确结果 **$336$** 与 **$1400$**，混算实根 $4,2$；价格仍守住 $19.99 与 $1,000。",
    "",
    "| 项目 | 见证页 |",
    "| --- | --- |",
    "| **一、主题**<br>（5 页） | `P1-08-p001`<br/>`P1-13-p020` |",
    "",
    "- [x] 已完成任务",
    "  - [ ] 缩进待办子项",
    "",
    "![图 3 · 架构总览](../05_charts/fig03_arch.png)",
    "",
    "> $$E_f(x) = e^x$$",
  ].join("\n");

  const blocks = parseMarkdown(sample);
  assert.equal(blocks[0].type, "heading");
  if (blocks[0].type === "heading") assert.equal(blocks[0].level, 4);
  assert.equal(blocks[1].type, "hr");

  // Exact integer & root-tuple math rendered while prices remain text
  assert.equal(blocks[2].type, "paragraph");
  if (blocks[2].type === "paragraph") {
    const collectMath = (nodes: typeof blocks[2]["children"]): string[] =>
      nodes.flatMap((n) =>
        n.type === "math_inline"
          ? [n.content]
          : "children" in n && Array.isArray(n.children)
            ? collectMath(n.children)
            : []
      );
    assert.deepEqual(collectMath(blocks[2].children), ["336", "1400", "4,2"]);
  }

  // Table cell <br> & <br/> converted cleanly into br nodes
  const tbl = blocks.find((b) => b.type === "table");
  assert.ok(tbl && tbl.type === "table");
  if (tbl && tbl.type === "table") {
    assert.ok(tbl.rows[0][0].some((n) => n.type === "br"));
    assert.ok(tbl.rows[0][1].some((n) => n.type === "br"));
  }

  // Task list & indentation metadata
  const list = blocks.find((b) => b.type === "list");
  assert.ok(list && list.type === "list");
  if (list && list.type === "list") {
    assert.deepEqual(list.itemMeta, [
      { indent: 0, checked: true },
      { indent: 1, checked: false },
    ]);
  }

  // Relative image path becomes inert local_file_ref card (never executable href)
  const figPara = blocks.find(
    (b) => b.type === "paragraph" && b.children.some((n) => n.type === "local_file_ref")
  );
  assert.ok(figPara && figPara.type === "paragraph");
  if (figPara && figPara.type === "paragraph") {
    const ref = figPara.children.find((n) => n.type === "local_file_ref");
    assert.ok(ref && ref.type === "local_file_ref");
    if (ref && ref.type === "local_file_ref") {
      assert.equal(ref.label, "图 3 · 架构总览");
      assert.equal(ref.decodedPath, "../05_charts/fig03_arch.png");
      assert.equal(ref.basename, "fig03_arch.png");
      assert.equal(ref.mediaKind, "image");
      assert.equal(ref.rawHref, "");
    }
  }

  // Standalone $$ inside blockquote carries display: true
  const bq = blocks.find((b) => b.type === "blockquote");
  assert.ok(bq && bq.type === "blockquote");
  if (bq && bq.type === "blockquote") {
    const m = bq.children.find((n) => n.type === "math_inline");
    assert.ok(m && m.type === "math_inline" && m.display === true && m.content === "E_f(x) = e^x");
  }

  // CommonMark multi-backtick inline code spans inside tables never swallow adjacent cells or formulas
  const multiTickTable = parseMarkdown([
    "| 记号 | 说明 | 见证 |",
    "| --- | --- | --- |",
    "| `` `~` ``（数学式记 $\\sim$） | 略去 $\\frac{1}{2\\pi i}$ | `P2-09-p027` |",
  ].join("\n"));
  assert.equal(multiTickTable.length, 1);
  assert.equal(multiTickTable[0].type, "table");
  if (multiTickTable[0].type === "table") {
    assert.equal(multiTickTable[0].rows[0].length, 3);
    assert.ok(multiTickTable[0].rows[0][0].some((n) => n.type === "code" && n.text === "`~`"));
    assert.ok(multiTickTable[0].rows[0][0].some((n) => n.type === "math_inline" && n.content === "\\sim"));
    assert.ok(multiTickTable[0].rows[0][1].some((n) => n.type === "math_inline" && n.content === "\\frac{1}{2\\pi i}"));
    assert.ok(multiTickTable[0].rows[0][2].some((n) => n.type === "code" && n.text === "P2-09-p027"));
  }

  // In-document #anchor links produce inert anchor_link nodes without exposing href protocols
  const anchorNodes = parseInlineNodes("跳转到 [第一章](#第一章-差分基础概念) 与 [恶意](#a b)");
  const anchorLink = anchorNodes.find((n) => n.type === "anchor_link");
  assert.deepEqual(anchorLink, {
    type: "anchor_link",
    label: "第一章",
    anchor: "第一章-差分基础概念",
  });

  // Security & ReDoS regression guards from adversarial audit
  const encodedBadImg = parseInlineNodes(
    "![坏图](data%3atext/html,<script>alert(1)</script>) ![坏JS](javascript%3a//alert(1)) ![坏协议](%2f%2fevil.com/a.png)"
  );
  assert.equal(encodedBadImg.filter((n) => n.type === "local_file_ref").length, 0);
  assert.equal(encodedBadImg.filter((n) => n.type === "image").length, 0);

  // Heading/table inline $$ must NOT be promoted to display: true (only blockquote standalone $$ may)
  const headingMath = parseMarkdown("## $$E=mc^2$$");
  assert.equal(headingMath[0].type, "heading");
  if (headingMath[0].type === "heading") {
    const hm = headingMath[0].children.find((n) => n.type === "math_inline");
    assert.ok(hm && hm.type === "math_inline" && !hm.display);
  }

  // Worst-case linear-time guard: 50k trailing spaces on HR + adversarial ** / $ / unmatched ticks finish fast
  const t0 = performance.now();
  parseMarkdown("***" + " ".repeat(50_000) + "x");
  parseInlineNodes("**a ".repeat(400) + "$10,".repeat(400));
  let tickTail = "";
  for (let k = 1; k <= 120; k++) tickTail += "`".repeat(k) + "a ";
  parseInlineNodes("**a ".repeat(300) + tickTail);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `Adversarial ReDoS/complexity guard exceeded 250ms: ${elapsedMs.toFixed(1)}ms`);
});
