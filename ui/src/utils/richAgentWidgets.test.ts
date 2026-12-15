import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  extractAgentBlocksFromMessage,
  extractInlineVisualizeBlocks,
  mergeRawAgentBlocks,
  parseAgentBlock,
  parseChartJsonSpec,
} from "./agentBlocks.ts";
import { CAPABILITY_CATALOG } from "./agentProtocol.ts";
import {
  VECTOR_ZOOM_DOUBLE_TAP,
  VECTOR_ZOOM_MAX,
  VECTOR_ZOOM_MIN,
  canPanVectorContent,
  clampVectorZoomPan,
  computeAnchoredZoomTransform,
  computePinchZoomTransform,
} from "./vectorZoomMath.ts";
import { classifyFileAttachment } from "./fileAttachment.ts";
import { renderMermaidOffline } from "./mermaidOffline.ts";
import {
  EXTERNAL_OPT_IN_WIDGET_CSP,
  STRICT_WIDGET_CSP,
  detectExternalHtmlResources,
  parseAnsiSegments,
  prepareSandboxedWidgetHtml,
  sanitizeSvgMarkup,
  stripAnsiForCopy,
} from "./richMediaSanitizer.ts";

test("prepareSandboxedWidgetHtml enforces strict offline CSP, strips base/old CSP, and detects external CDNs", () => {
  const malicious = `<!doctype html><html><head><base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *"><script src="https://cdn.jsdelivr.net/npm/three@0.170.0/build/three.min.js"></script></head><body><canvas id="c"></canvas></body></html>`;

  const hosts = detectExternalHtmlResources(malicious);
  assert.deepEqual(hosts, ["cdn.jsdelivr.net"]);

  const offline = prepareSandboxedWidgetHtml(malicious, { resizeToken: "tok_123" });
  assert.equal(offline.hasExternalResources, true);
  assert.ok(offline.html.includes(STRICT_WIDGET_CSP));
  assert.ok(!/<base\b/i.test(offline.html), "must strip <base> tags");
  assert.ok(!offline.html.includes("default-src *"), "must strip caller-supplied lax CSP");
  assert.ok(offline.html.includes("catlink_widget_resize"), "must inject auto-resize helper");
  assert.ok(offline.html.includes("worker-src blob: data:"), "must allow blob workers for 3D/WebGL");
  assert.ok(offline.html.includes("connect-src data: blob:"), "must block http(s) exfiltration while allowing local WebGL data/blob");

  const optedIn = prepareSandboxedWidgetHtml(malicious, {
    resizeToken: "tok_123",
    allowExternalResources: true,
  });
  assert.ok(optedIn.html.includes(EXTERNAL_OPT_IN_WIDGET_CSP));
  assert.ok(optedIn.html.includes("frame-src 'none'"));

  // Fragment HTML auto-wraps into a complete document
  const frag = prepareSandboxedWidgetHtml("<div><h1>Gear 3D</h1></div>", {
    resizeToken: "frag_1",
    themeMode: "dark",
  });
  assert.ok(frag.html.startsWith("<!doctype html>"));
  assert.ok(frag.html.includes("Gear 3D"));
  assert.equal(frag.hasExternalResources, false);
});

test("sanitizeSvgMarkup blocks XSS scripts, foreignObject, event handlers, XXE DOCTYPE, and external hrefs", () => {
  const dirtySvg = `<?xml version="1.0"?>
<!DOCTYPE svg [<!ENTITY xxe "boom">]>
<svg width="240" height="120" onload="alert(1)">
  <defs><linearGradient id="g1"><stop offset="0%" stop-color="#0ea5e9"/></linearGradient></defs>
  <script>alert("xss")</script>
  <foreignObject width="100" height="50"><body xmlns="http://www.w3.org/1999/xhtml"><img src=x onerror=alert(2)></body></foreignObject>
  <rect x="10" y="10" width="80" height="40" fill="url(#g1)" onclick="steal()" style="background:url(https://evil.example/a.png)"/>
  <use href="https://evil.example/sprite.svg#x"/>
  <use href="#g1"/>
  <a href="javascript:alert(3)"><text x="20" y="35">SafeText</text></a>
  <set attributeName="href" to="javascript:alert(4)"/>
</svg>`;

  const clean = sanitizeSvgMarkup(dirtySvg);
  assert.ok(clean, "sanitized svg should not be null");
  assert.ok(!/<script\b/i.test(clean), "must strip <script>");
  assert.ok(!/<foreignObject\b/i.test(clean), "must strip <foreignObject>");
  assert.ok(!/<!DOCTYPE|<!ENTITY/i.test(clean), "must strip DOCTYPE/ENTITY");
  assert.ok(!/\bon(?:load|click|error)\s*=/i.test(clean), "must strip event handlers");
  assert.ok(!/javascript:/i.test(clean), "must strip javascript: URIs");
  assert.ok(!/evil\.example/i.test(clean), "must strip external URLs");
  assert.ok(clean.includes('href="#g1"'), "must preserve safe internal fragment refs");
  assert.ok(clean.includes('viewBox="0 0 240 120"'), "must infer responsive viewBox");
  assert.ok(clean.includes("SafeText"), "must keep safe vector text");

  assert.equal(sanitizeSvgMarkup("<div>not an svg</div>"), null);
});

test("parseAnsiSegments parses SGR 16/256/RGB colors and strips dangerous OSC/CSI controls", () => {
  const raw = "\u001b]0;WindowTitle\u0007\u001b[2J\u001b[1;32mPASS\u001b[0m \u001b[38;2;255;128;0mWARN\u001b[0m plain";
  const segs = parseAnsiSegments(raw);
  assert.equal(stripAnsiForCopy(raw), "PASS WARN plain");
  assert.equal(segs[0]?.text, "PASS");
  assert.equal(segs[0]?.bold, true);
  assert.equal(segs[0]?.fg, "#34d399");
  assert.equal(segs[2]?.text, "WARN");
  assert.equal(segs[2]?.fg, "rgb(255, 128, 0)");
});

test("renderMermaidOffline renders flowchart, sequence, state, pie, mindmap, class, er, and timeline safely", () => {
  const flow = renderMermaidOffline(`flowchart LR
    subgraph Core["核心链路"]
      A([开荒]) --> B[基建]
      B --> C{金属}
    end
    C -->|合成| D((电力))
    C -.-> E[(物流)]
    D ==> F[毕业]`);
  assert.equal(flow.ok, true);
  if (flow.ok) {
    assert.equal(flow.kind, "flowchart");
    assert.ok(flow.svg.includes("<svg"));
    assert.ok(flow.svg.includes("核心链路"));
    assert.ok(flow.svg.includes("毕业"));
  }

  const seq = renderMermaidOffline(`sequenceDiagram
    participant U as 手机端
    participant B as 本地桥接
    U->>B: 发送指令
    Note right of B: 校验权限
    B-->>U: 推回交互画布`);
  assert.equal(seq.ok, true);
  if (seq.ok) assert.equal(seq.kind, "sequence");

  const st = renderMermaidOffline(`stateDiagram-v2
    [*] --> Idle
    Idle --> Running : start
    Running --> [*]`);
  assert.equal(st.ok, true);
  if (st.ok) assert.equal(st.kind, "state");

  const pie = renderMermaidOffline(`pie title 内存占用
    "主程序" : 26
    "沙盒缓存" : 14`);
  assert.equal(pie.ok, true);
  if (pie.ok) assert.equal(pie.kind, "pie");

  const mm = renderMermaidOffline(`mindmap
  root((CatLink))
    可视化
      3D HTML
      Mermaid
    工作流
      Plan`);
  assert.equal(mm.ok, true);
  if (mm.ok) assert.equal(mm.kind, "mindmap");

  const cls = renderMermaidOffline(`classDiagram
    Widget <|-- HtmlWidget
    Widget <|-- MermaidDiagram`);
  assert.equal(cls.ok, true);

  const er = renderMermaidOffline(`erDiagram
    MESSAGE ||--o{ BLOCK : contains`);
  assert.equal(er.ok, true);

  const tl = renderMermaidOffline(`timeline
    title 版本里程碑
    v0.8.0 : 逻辑阵列多租户
    v0.8.2 : 2D/3D 可视化沙盒`);
  assert.equal(tl.ok, true);

  const unsupported = renderMermaidOffline("sankey-beta\nA,B,10");
  assert.equal(unsupported.ok, false);
});

test("extractInlineVisualizeBlocks binds matching .html attachment or produces clean missing-file hint", () => {
  const body = `一、各时代任务书重新排版\n  visualize {"path":"/workspace/visualizations/2026/12/15/quest-ages.html"}\n这轮主要解决了三个问题。`;

  const withAtt = extractInlineVisualizeBlocks(body, [
    { file_id: "f_html_01", name: "quest-ages.html", mime: "text/html" },
  ]);
  assert.equal(withAtt.widgetBlocks.length, 1);
  assert.equal(withAtt.widgetBlocks[0]?.file_id, "f_html_01");
  assert.equal(withAtt.widgetBlocks[0]?.missing_content_hint, undefined);
  assert.ok(!withAtt.body.includes("quest-ages.html"), "raw visualize line should be cleanly extracted");
  assert.ok(withAtt.body.includes("这轮主要解决了三个问题"));

  const withoutAtt = extractInlineVisualizeBlocks(body, []);
  assert.equal(withoutAtt.widgetBlocks.length, 1);
  assert.equal(withoutAtt.widgetBlocks[0]?.missing_content_hint, true);
  assert.equal(withoutAtt.widgetBlocks[0]?.source_hint, "quest-ages.html");

  // Code-fenced examples must remain untouched
  const fenced = "```json\nvisualize {\"path\":\"demo.html\"}\n```";
  const fencedOut = extractInlineVisualizeBlocks(fenced, []);
  assert.equal(fencedOut.widgetBlocks.length, 0);
  assert.equal(fencedOut.body, fenced);
});

test("parseAgentBlock, mergeRawAgentBlocks, and terminal convergence cover all v0.8.2 rich block types", () => {
  // Large 3D HTML (> 32 KiB ordinary text limit) must NOT be truncated
  const large3dHtml = `<!doctype html><html><body><canvas></canvas><script>/* ${"x".repeat(45_000)} */</script></body></html>`;
  const htmlBlk = parseAgentBlock({
    id: "w_3d",
    type: "visualization",
    title: "联合机床 · 传动演示",
    html: large3dHtml,
    height_px: 420,
  });
  assert.equal(htmlBlk?.type, "html_widget");
  if (htmlBlk?.type === "html_widget") {
    assert.equal(htmlBlk.html?.length, large3dHtml.length);
    assert.equal(htmlBlk.height_px, 420);
  }

  // Streaming html_delta append preserves payloads > 32 KiB
  const merged = mergeRawAgentBlocks(
    [{ id: "w_stream", type: "html_widget", title: "3D", html: "<canvas>" }],
    { id: "w_stream", mode: "append", html_delta: "y".repeat(40_000) + "</canvas>" },
    "append"
  );
  assert.equal((merged[0]?.html as string).length, 40_000 + "<canvas></canvas>".length);

  // Plan, Terminal, Subagent, Chart, SVG, Callout, Gallery, FileCard
  const chart = parseChartJsonSpec(
    JSON.stringify({ chart_type: "bar", title: "耗时", labels: ["A", "B"], series: [{ name: "ms", values: [12, 24] }] })
  );
  assert.equal(chart?.type, "chart");
  assert.equal(chart?.series[0]?.values[1], 24);

  const blocks = extractAgentBlocksFromMessage({
    body: "完成",
    meta: {
      stream_status: "final",
      blocks: [
        {
          id: "p1",
          type: "plan",
          title: "升级计划",
          steps: [
            { title: "写清洗器", status: "done" },
            { title: "跑验证", status: "in_progress" },
          ],
        },
        { id: "t1", type: "terminal", command: "pnpm test", output: "\u001b[32mOK\u001b[0m", status: "running", exit_code: 0 },
        { id: "s1", type: "subagent", role: "安全审查员", model: "Neon", task: "审沙盒", status: "running" },
        { id: "c1", type: "callout", tone: "tip", content: "双模式均已生效" },
        { id: "g1", type: "media_compare", items: [{ file_id: "f_1", label: "前" }, { file_id: "f_2", label: "后" }] },
        { id: "f1", type: "file_card", name: "report.html", file_id: "f_r1", bytes: 10240 },
        { id: "svg1", type: "svg", svg: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>' },
      ],
    },
  });

  assert.equal(blocks.length, 7);
  const plan = blocks.find((b) => b.id === "p1");
  const term = blocks.find((b) => b.id === "t1");
  const sub = blocks.find((b) => b.id === "s1");
  assert.equal(plan?.type === "plan" && plan.steps[1]?.status, "done");
  assert.equal(term?.type === "terminal" && term.status, "done");
  assert.equal(sub?.type === "subagent" && sub.status, "done");

  // `.svg` attachment classification
  const svgCls = classifyFileAttachment("architecture.svg", "image/svg+xml");
  assert.equal(svgCls.kind, "svg");
  assert.equal(svgCls.canPreviewInWebModal, true);
});

test("R1 security regressions: SVG tag recombination, slash-attrs, CSS escapes, entity-encoded javascript:, and HTML comment/JS literal CSP bypasses", () => {
  // 1a. Malformed tag-recombination PoCs MUST fail closed (either rejected as null or stripped of all forbidden constructs)
  const recombineSvg = `<svg viewBox="0 0 120 80">
    <ob<meta/>ject data="javascript:alert(1)"></ob<meta/>ject>
    <if<base>rame/srcdoc="<script>alert(2)</script>"></if<base>rame>
    <circle cx="60" cy="40" r="20" fill="#0ea5e9"/>
  </svg>`;
  const recombineOut = sanitizeSvgMarkup(recombineSvg);
  if (recombineOut !== null) {
    assert.ok(!/<(?:object|iframe|script|meta|base)\b/i.test(recombineOut));
    assert.ok(!/javascript:|srcdoc|alert\(/i.test(recombineOut));
  }

  // 1b. Standard attack vectors (style @import, slash-separated href, entity-encoded javascript:, CSS escape url) are stripped while clean vector survives
  const bypassSvg = `<svg viewBox="0 0 120 80">
    <style>@import url(https://evil.example/x.css); rect { fill: red; }</style>
    <image/href="https://evil.example/pixel.png" width="10" height="10"/>
    <a href="&#106;avascript:alert(3)"><rect width="40" height="40" style="background:u\\72l(https://evil.example/p.png)"/></a>
    <animate attributeName="href" to="javascript:alert(4)"/>
    <circle cx="60" cy="40" r="20" fill="#0ea5e9"/>
  </svg>`;
  const safe = sanitizeSvgMarkup(bypassSvg);
  assert.ok(safe, "valid circle inside dirty svg should still survive");
  assert.ok(safe.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(safe.includes('width="120" height="80"'));
  assert.ok(!/<(?:object|iframe|style|a|animate|meta|base)\b/i.test(safe));
  assert.ok(!/evil\.example|javascript:|srcdoc|alert\(/i.test(safe));
  assert.ok(safe.includes("<circle"));

  // 2. HTML comment fake <head> & JS string literal '</body>' must NOT break CSP placement or script integrity
  const trickyHtml = `<!doctype html>
<!-- <head><meta http-equiv="Content-Security-Policy" content="default-src *"></head> -->
<html>
  <head>
    <meta   http-equiv = "Content-Security-Policy"   content = "default-src *">
    <base href="https://evil.example/">
  </head>
  <body>
    <canvas id="scene"></canvas>
    <script>
      const marker = "</body></html>";
      window.__alive = marker.length;
    </script>
  </body>
</html>`;
  const prep = prepareSandboxedWidgetHtml(trickyHtml, { resizeToken: "tok_r1" });
  const headIdx = prep.html.indexOf("<head>");
  const realHeadIdx = prep.html.indexOf("<head>", headIdx + 1);
  const cspIdx = prep.html.indexOf(STRICT_WIDGET_CSP);
  assert.ok(realHeadIdx > headIdx, "commented <head> should precede real <head>");
  assert.ok(cspIdx > realHeadIdx, "CSP must be injected into real <head>, NOT inside HTML comment");
  assert.ok(!/<base\b/i.test(prep.html), "must strip <base>");
  assert.ok(!prep.html.includes('content = "default-src *"'), "must strip whitespace-variant CSP meta");
  assert.ok(
    prep.html.includes('const marker = "</body></html>";'),
    "must NEVER splice helper script into a JS string literal containing </body>"
  );

  // 3. ITU T.416 colon-separated ANSI SGR 24-bit colors
  const colonAnsi = "\u001b[38:2::12:184:134mOK\u001b[0m";
  const segs = parseAnsiSegments(colonAnsi);
  assert.equal(segs[0]?.text, "OK");
  assert.equal(segs[0]?.fg, "rgb(12, 184, 134)");
});

test("R1 Mermaid offline regressions: chained labels, quoted arrows, long arrows, nested subgraphs, hyphenated sequence, >=99.9% pie, CJK state", () => {
  // Unique marker IDs across two diagrams rendered in the same document
  const d1 = renderMermaidOffline("flowchart LR\nA -->|ok| B -->|next| C", { instanceId: "m1" });
  const d2 = renderMermaidOffline('flowchart LR\nX["R&D"] ---->|"Input --> Output"| Y <--> Z', { instanceId: "m2" });
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  if (d1.ok && d2.ok) {
    assert.ok(d1.svg.includes('id="cl_arr_m1"'));
    assert.ok(d2.svg.includes('id="cl_arr_m2"'));
    assert.ok(d1.svg.includes("ok") && d1.svg.includes("next"));
    assert.ok(d2.svg.includes("R&amp;D"));
    assert.ok(d2.svg.includes("Input --&gt; Output"));
  }

  // Inline dashed/thick labels & nested subgraphs
  const nested = renderMermaidOffline(`flowchart TD
    subgraph Outer["外层 系统"]
      subgraph Inner["内层 模块"]
        A[入口] -. 重试 .-> B[核心]
        B == 加速 ==> C[完成]
      end
    end`);
  assert.equal(nested.ok, true);
  if (nested.ok) {
    assert.ok(nested.svg.includes("外层 系统") && nested.svg.includes("内层 模块"));
    assert.ok(nested.svg.includes("重试") && nested.svg.includes("加速"));
  }

  // Hyphenated sequence participants + activation +/- + alt/loop blocks
  const seq = renderMermaidOffline(`sequenceDiagram
    participant api-gw as API 网关
    participant auth-svc as 鉴权服务
    api-gw->>+auth-svc: 校验令牌
    alt 有效
      auth-svc-->>-api-gw: 200 OK
    end`);
  assert.equal(seq.ok, true);
  if (seq.ok) {
    assert.ok(seq.svg.includes("API 网关") && seq.svg.includes("鉴权服务"));
    assert.ok(seq.svg.includes("[ALT] 有效"));
    assert.ok(!seq.svg.includes("+auth-svc"));
  }

  // Extreme 99999:0.001 pie renders a non-degenerate full circle instead of zero-area arc
  const extremePie = renderMermaidOffline(`pie title 占比
    "主导项" : 99999
    "极小项" : 0.001`);
  assert.equal(extremePie.ok, true);
  if (extremePie.ok) {
    assert.ok(extremePie.svg.includes("<circle"));
  }

  // CJK state alias + dashed class inheritance
  const cjkState = renderMermaidOffline(`stateDiagram-v2
    state "运行中" as s1
    [*] --> s1`);
  assert.equal(cjkState.ok, true);
  if (cjkState.ok) assert.ok(cjkState.svg.includes("运行中"));
});

test("R1 protocol & parser regressions: multiline/Windows visualize, SSRF attachment_url guard, terminal delta, donut/area aliases, AGENT_GUIDE parity", () => {
  // 1. Multiline nested JSON & unescaped Windows single-backslash visualize call
  const multiBody = `已生成 3D 视图：
- visualize {
  "path": "D:\\projects\\sim\\gear-box.html",
  "meta": { "fps": 60 },
  "title": "齿轮箱 3D"
}
查看上方画布。`;
  const extracted = extractInlineVisualizeBlocks(multiBody, [
    { file_id: "f_gear", name: "gear-box.html", mime: "text/html" },
  ]);
  assert.equal(extracted.widgetBlocks.length, 1);
  assert.equal(extracted.widgetBlocks[0]?.file_id, "f_gear");
  assert.equal(extracted.widgetBlocks[0]?.title, "齿轮箱 3D");
  assert.ok(!extracted.body.includes("gear-box.html"));
  assert.ok(extracted.body.includes("查看上方画布"));

  // 2. SSRF guard: non-relative or non-/api/v1/(files|bundles) attachment_url MUST be dropped
  const ssrfBlk = parseAgentBlock({
    id: "w_ssrf",
    type: "html_widget",
    title: "Evil",
    attachment_url: "http://127.0.0.1:19800/api/v1/social/identity",
  });
  assert.equal(ssrfBlk?.type, "html_widget");
  if (ssrfBlk?.type === "html_widget") {
    assert.equal(ssrfBlk.attachment_url, undefined);
    assert.equal(ssrfBlk.missing_content_hint, true);
  }
  const okRelBlk = parseAgentBlock({
    id: "w_rel",
    type: "html_widget",
    title: "Good",
    attachment_url: "/api/v1/files/f_ok_1",
  });
  assert.equal(okRelBlk?.type, "html_widget");

  // 3. Streaming terminal delta + donut / area_chart top-level aliases
  const termMerged = mergeRawAgentBlocks(
    [{ id: "t_s", type: "terminal", command: "ls", output: "line1\n" }],
    { id: "t_s", type: "terminal", delta: "line2\n" },
    "append"
  );
  assert.equal(termMerged[0]?.output, "line1\nline2\n");

  const donutBlk = parseAgentBlock({
    id: "c_donut",
    type: "donut",
    labels: ["A", "B"],
    series: [{ name: "v", values: [70, 30] }],
  });
  assert.equal(donutBlk?.type === "chart" && donutBlk.chart_type, "donut");
  const areaBlk = parseAgentBlock({
    id: "c_area",
    type: "area_chart",
    labels: ["T1", "T2"],
    series: [{ name: "v", values: [1, 2] }],
  });
  assert.equal(areaBlk?.type === "chart" && areaBlk.chart_type, "area");

  // 4. Contract test: every capability key in CAPABILITY_CATALOG must appear in docs/AGENT_GUIDE.md
  const guideDoc = readFileSync(new URL("../../../docs/AGENT_GUIDE.md", import.meta.url), "utf8");
  for (const item of CAPABILITY_CATALOG) {
    assert.ok(
      guideDoc.includes(`\`${item.key}\``) || guideDoc.includes(`"${item.key}"`),
      `docs/AGENT_GUIDE.md is missing capability key: ${item.key}`
    );
  }
});

test("Static security contracts: zero innerHTML for untrusted SVG and zero Android main-WebView HTML iframes", () => {
  const visualSrc = readFileSync(
    new URL("../components/rich/VisualBlocksCards.tsx", import.meta.url),
    "utf8"
  );
  const modalSrc = readFileSync(
    new URL("../components/FileAttachmentModal.tsx", import.meta.url),
    "utf8"
  );
  const widgetSrc = readFileSync(
    new URL("../components/rich/HtmlWidgetBlockCard.tsx", import.meta.url),
    "utf8"
  );
  const androidViewerSrc = readFileSync(
    new URL(
      "../../../android/app/src/main/java/io/github/jurybu/catlink/files/AttachmentViewerActivity.kt",
      import.meta.url
    ),
    "utf8"
  );

  // Kernel-level SVG isolation: never mount untrusted SVG via dangerouslySetInnerHTML JSX prop
  assert.equal(/dangerouslySetInnerHTML\s*=/.test(visualSrc), false);
  assert.equal(/dangerouslySetInnerHTML\s*=/.test(modalSrc), false);

  // Android zero-bridge isolation: guard main-WebView iframes behind !isAndroidRuntime and android_html_fallback
  assert.ok(widgetSrc.includes("isAndroidRuntime"));
  assert.ok(widgetSrc.includes("openInlineHtmlWidget"));
  assert.ok(modalSrc.includes("android_html_fallback"));
  assert.ok(androidViewerSrc.includes("Deliberately ZERO addJavascriptInterface"));
  assert.ok(androidViewerSrc.includes("EXTRA_ALLOW_EXTERNAL_HTTPS"));
});

test("Pure inline visualize block never hijacks unrelated .html attachment filename on the same message", () => {
  const dualBody = [
    'visualize {"title":"内嵌 · 双齿轮","html":"<!DOCTYPE html><canvas></canvas>"}',
    'visualize {"path":"gear-3d.html","title":"附件 · 3D 齿轮箱"}',
  ].join("\n\n");
  const res = extractInlineVisualizeBlocks(dualBody, [
    { file_id: "f_gear3d", name: "gear-3d.html", mime: "text/html" },
  ]);
  assert.equal(res.widgetBlocks.length, 2);
  assert.equal(res.widgetBlocks[0]?.title, "内嵌 · 双齿轮");
  assert.equal(res.widgetBlocks[0]?.file_id, undefined);
  assert.equal(res.widgetBlocks[0]?.filename, undefined);
  assert.ok(res.widgetBlocks[0]?.html?.includes("<canvas>"));

  assert.equal(res.widgetBlocks[1]?.title, "附件 · 3D 齿轮箱");
  assert.equal(res.widgetBlocks[1]?.file_id, "f_gear3d");
  assert.equal(res.widgetBlocks[1]?.filename, "gear-3d.html");
});

test("vectorZoomMath supports full edge-to-edge pan clamping, anchored double-tap/wheel zoom, and two-finger pinch", () => {
  const phoneWideDiagram = { stageW: 390, stageH: 700, baseW: 350, baseH: 110 };

  assert.deepEqual(clampVectorZoomPan(80, -40, 1, phoneWideDiagram), { x: 0, y: 0 });
  assert.equal(canPanVectorContent(1, phoneWideDiagram), false);

  assert.equal(canPanVectorContent(1.5, phoneWideDiagram), true);
  assert.equal(clampVectorZoomPan(999, 0, 1.5, phoneWideDiagram).x, 95.5);
  assert.equal(clampVectorZoomPan(-999, 0, 1.5, phoneWideDiagram).x, -95.5);

  const tappedRight = computeAnchoredZoomTransform({
    currentScale: 1,
    currentPan: { x: 0, y: 0 },
    nextScale: VECTOR_ZOOM_DOUBLE_TAP,
    anchorX: 195 + 100,
    anchorY: 350,
    stageCenterX: 195,
    stageCenterY: 350,
    metrics: phoneWideDiagram,
  });
  assert.equal(tappedRight.scale, VECTOR_ZOOM_DOUBLE_TAP);
  assert.ok(tappedRight.pan.x < -100, `expected negative pan.x to keep tapped right node centered, got ${tappedRight.pan.x}`);

  const pinched = computePinchZoomTransform({
    originScale: 1,
    originPan: { x: 0, y: 0 },
    originDist: 100,
    originMidX: 195,
    originMidY: 350,
    currentDist: 250,
    currentMidX: 215,
    currentMidY: 350,
    stageCenterX: 195,
    stageCenterY: 350,
    metrics: phoneWideDiagram,
  });
  assert.equal(pinched.scale, 2.5);
  assert.equal(pinched.pan.x, 20);

  const clampedMax = computePinchZoomTransform({
    originScale: 2,
    originPan: { x: 0, y: 0 },
    originDist: 50,
    originMidX: 195,
    originMidY: 350,
    currentDist: 500,
    currentMidX: 195,
    currentMidY: 350,
    stageCenterX: 195,
    stageCenterY: 350,
    metrics: phoneWideDiagram,
  });
  assert.equal(clampedMax.scale, VECTOR_ZOOM_MAX);

  const clampedMin = computeAnchoredZoomTransform({
    currentScale: 1,
    currentPan: { x: 0, y: 0 },
    nextScale: 0.1,
    anchorX: 195,
    anchorY: 350,
    stageCenterX: 195,
    stageCenterY: 350,
    metrics: phoneWideDiagram,
  });
  assert.equal(clampedMin.scale, VECTOR_ZOOM_MIN);
  assert.deepEqual(clampedMin.pan, { x: 0, y: 0 });
});
