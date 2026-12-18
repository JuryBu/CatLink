import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView } from "../api/types.ts";
import {
  computeScrollTopForQuoteBand,
  findQuoteFallbackMessageId,
  findTextSpanInNormalizedSegments,
  mergeClientRectsByLine,
} from "./quoteHighlight.ts";

test("findTextSpanInNormalizedSegments matches across inline code, strong, and list nodes with ellipsis", () => {
  const segments = [
    "1. 选 A（推荐，锁死图源常数）：用与 ",
    "11_Hydrogen",
    " 同一套 59 张纯 2D 图，但 ",
    "Helium",
    " 必须亲自重跑 Step 1/4/7 全部六维机检。",
    "2. 直接用 ",
    "git archive <复发前全绿 commit>",
    " 导出完整几万行真实生产代码到独立沙盒，最后用后来真实案例验证。",
  ];

  const m1 = findTextSpanInNormalizedSegments(
    segments,
    "选 A（推荐，锁死图源常数）：用与 11_Hydrogen 同一套 59 张纯 2D 图，但 Helium 必须亲自重跑 Step 1/4/7 全部六维机检。"
  );
  assert.ok(m1);
  assert.equal(m1.startNodeIndex, 0);
  assert.equal(segments[0].slice(m1.startOffset, m1.startOffset + 3), "选 A");
  assert.equal(m1.endNodeIndex, 4);
  assert.equal(m1.endOffset, segments[4].length);

  // Truncated quote with trailing ellipsis ("..." or "…")
  const m2 = findTextSpanInNormalizedSegments(
    segments,
    "直接用 git archive <复发前全绿 commit> 导出完整几万行真实生产代码到独立沙盒，最后用后来..."
  );
  assert.ok(m2);
  assert.equal(m2.startNodeIndex, 5);
  assert.equal(segments[5].slice(m2.startOffset), "直接用 ");
  assert.equal(m2.endNodeIndex, 7);
  assert.equal(segments[7].slice(0, m2.endOffset), " 导出完整几万行真实生产代码到独立沙盒，最后用后来");
});

test("findTextSpanInNormalizedSegments tolerates newline differences and punctuation width", () => {
  const segments = [
    "第一段核心原则：",
    "保持笨蛋式、简单、清晰。",
    "第二段补充细节（含移动端适配）！",
  ];
  const m = findTextSpanInNormalizedSegments(
    segments,
    "第一段核心原则:\n保持笨蛋式、简单、清晰。\n\n第二段补充细节(含移动端适配)!"
  );
  assert.ok(m);
  assert.equal(m.startNodeIndex, 0);
  assert.equal(m.startOffset, 0);
  assert.equal(m.endNodeIndex, 2);
  assert.equal(m.endOffset, segments[2].length);
});

test("findTextSpanInNormalizedSegments falls back to head+tail anchor when middle differs slightly", () => {
  const segments = [
    "长方案说明：前面这段保持完全一致的内容用于定位开头，中间有 [自动替换图标] 占位差异，结尾保持清晰可读即可收官。",
  ];
  const m = findTextSpanInNormalizedSegments(
    segments,
    "前面这段保持完全一致的内容用于定位开头，中间被略去，结尾保持清晰可读即可收官。"
  );
  assert.ok(m);
  assert.equal(m.startNodeIndex, 0);
  assert.equal(segments[0].slice(m.startOffset, m.endOffset), "前面这段保持完全一致的内容用于定位开头，中间有 [自动替换图标] 占位差异，结尾保持清晰可读即可收官。");
});

test("findTextSpanInNormalizedSegments handles emoji surrogate pairs without splitting UTF-16 code units", () => {
  const segments = ["前言 ", "🚀 启动极轻热更", " 完成"];
  const m = findTextSpanInNormalizedSegments(segments, "🚀 启动极轻热更");
  assert.ok(m);
  assert.equal(m.startNodeIndex, 1);
  assert.equal(m.startOffset, 0);
  assert.equal(m.endNodeIndex, 1);
  assert.equal(m.endOffset, segments[1].length);
});

test("findTextSpanInNormalizedSegments returns null on empty or completely unrelated text", () => {
  assert.equal(findTextSpanInNormalizedSegments(["hello world"], ""), null);
  assert.equal(findTextSpanInNormalizedSegments(["hello world"], "完全无关的一段陌生文字"), null);
});

test("mergeClientRectsByLine merges same-line inline spans and clamps strictly inside root width", () => {
  const rects = mergeClientRectsByLine(
    [
      // Giant wrapper box enclosing both lines (should be dropped)
      { left: 100, top: 200, right: 360, bottom: 264, width: 260, height: 64 },
      // Line 1: text + inline code + text
      { left: 100, top: 202, right: 160, bottom: 222, width: 60, height: 20 },
      { left: 162, top: 201, right: 240, bottom: 223, width: 78, height: 22 },
      { left: 242, top: 202, right: 358, bottom: 222, width: 116, height: 20 },
      // Line 2: slightly overflowing right edge -> must clamp to rootWidth=260
      { left: 100, top: 230, right: 390, bottom: 250, width: 290, height: 20 },
    ],
    { left: 100, top: 200, width: 260, height: 80 }
  );

  assert.equal(rects.length, 2);
  assert.equal(rects[0].left, 0);
  assert.equal(rects[0].width, 260);
  assert.ok(rects[1].left >= 0);
  assert.ok(rects[1].left + rects[1].width <= 260);
});

test("computeScrollTopForQuoteBand centers normal excerpt and aligns tall excerpt top below header", () => {
  // Normal 60px excerpt deep in a long 3000px scroll container
  const topNormal = computeScrollTopForQuoteBand({
    containerTop: 0,
    containerHeight: 800,
    containerScrollTop: 1500,
    containerScrollHeight: 3000,
    bandTopViewport: -400, // absTop = 1100
    bandBottomViewport: -340, // absBottom = 1160
  });
  // bandCenter = 1130; usable = 800 - 82 - 104 = 614; desired = 1130 - (82 + 614 * 0.44) = 777.84 -> 778
  assert.equal(topNormal, 778);

  // Very tall 700px excerpt -> align top right below floating header (absTop - 100)
  const topTall = computeScrollTopForQuoteBand({
    containerTop: 0,
    containerHeight: 800,
    containerScrollTop: 1000,
    containerScrollHeight: 3000,
    bandTopViewport: -200, // absTop = 800
    bandBottomViewport: 500, // absBottom = 1500
  });
  assert.equal(topTall, 700);
});

test("findQuoteFallbackMessageId finds nearest preceding message matching annotation text", () => {
  const mk = (id: string, body: string): CleanMessageView => ({
    msg_id: id,
    target_entity: "conv:development:antigravity:test",
    sender_peer: "p1",
    sender_label: "助手",
    body,
    created_at_ms: 1,
    states: [],
  });
  const list = [
    mk("m1", "更早的一条消息提到过 选 A（推荐）方案"),
    mk(
      "m2",
      "5. **可选加试（抓真 0-day）**：另派 1 路独立对抗审查直接审现役 `HEAD` 隔离副本。\n6. 选 A（推荐，锁死图源常数）：用同一套图做严格九步机检。"
    ),
    mk("m3", "批注回复本身"),
  ];
  assert.equal(
    findQuoteFallbackMessageId(list, "m3", "选 A（推荐，锁死图源常数）：用同一套图..."),
    "m2"
  );
  assert.equal(
    findQuoteFallbackMessageId(
      list,
      "m3",
      "可选加试（抓真 0-day）：另派 1 路独立对抗审查直接审现役 HEAD 隔离副本"
    ),
    "m2"
  );
  assert.equal(findQuoteFallbackMessageId(list, "m3", "根本不存在的段落"), null);
});
