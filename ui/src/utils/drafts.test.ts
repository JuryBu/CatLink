import assert from "node:assert/strict";
import test from "node:test";
import {
  formatDraftPreview,
  persistMsgNote,
  sanitizeDraftMap,
  saveCollapsedDoneBanner,
  updateDraftMapEntry,
} from "./drafts.ts";

test("updateDraftMapEntry stores non-empty drafts and removes cleared keys cleanly", () => {
  let map: Record<string, string> = {};
  map = updateDraftMapEntry(map, "conv:1", "hello world");
  assert.equal(map["conv:1"], "hello world");

  map = updateDraftMapEntry(map, "conv:1", (prev) => `${prev}!`);
  assert.equal(map["conv:1"], "hello world!");

  map = updateDraftMapEntry(map, "conv:1", "");
  assert.equal("conv:1" in map, false);
});

test("sanitizeDraftMap drops whitespace-only drafts and caps length", () => {
  const clean = sanitizeDraftMap({
    "conv:empty": "   \n  ",
    "conv:ok": "正在打字一半",
    "conv:long": "a".repeat(9000),
    "": "bad-key",
  });
  assert.equal("conv:empty" in clean, false);
  assert.equal(clean["conv:ok"], "正在打字一半");
  assert.equal(clean["conv:long"].length, 8000);
});

test("formatDraftPreview collapses newlines and extra spaces for conversation list row", () => {
  assert.equal(formatDraftPreview("  第一行\n\n  第二行\t内容  "), "第一行 第二行 内容");
  assert.equal(formatDraftPreview("   \n  "), "");
});

test("persistMsgNote and saveCollapsedDoneBanner keep bounded clean records", () => {
  const n1 = persistMsgNote({}, "m-1", "已核查日志并准备回复");
  assert.equal(n1["m-1"], "已核查日志并准备回复");
  const c1 = saveCollapsedDoneBanner({}, "conv:1", "m-1:done", true);
  assert.equal(c1["conv:1"], "m-1:done");
  const c2 = saveCollapsedDoneBanner(c1, "conv:1", "m-1:done", false);
  assert.equal("conv:1" in c2, false);
});
