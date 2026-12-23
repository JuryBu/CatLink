import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_DRAFT_CHARS,
  formatDraftPreview,
  persistMsgNote,
  sanitizeDraftMap,
  saveCollapsedDoneBanner,
  updateDraftMapEntry,
  updateDraftMapEntryWithInfo,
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

test("sanitizeDraftMap drops whitespace-only drafts and caps length at MAX_DRAFT_CHARS (64000)", () => {
  const clean = sanitizeDraftMap({
    "conv:empty": "   \n  ",
    "conv:ok": "正在打字一半",
    "conv:medium": "m".repeat(12000),
    "conv:long": "a".repeat(MAX_DRAFT_CHARS + 5000),
    "": "bad-key",
  });
  assert.equal("conv:empty" in clean, false);
  assert.equal(clean["conv:ok"], "正在打字一半");
  assert.equal(clean["conv:medium"].length, 12000);
  assert.equal(clean["conv:long"].length, MAX_DRAFT_CHARS);
});

test("updateDraftMapEntryWithInfo reports truncation cleanly when exceeding MAX_DRAFT_CHARS", () => {
  const okRes = updateDraftMapEntryWithInfo({}, "conv:1", "短文本");
  assert.equal(okRes.truncated, false);
  assert.equal(okRes.nextMap["conv:1"], "短文本");

  const overRes = updateDraftMapEntryWithInfo({}, "conv:1", "x".repeat(MAX_DRAFT_CHARS + 123));
  assert.equal(overRes.truncated, true);
  assert.equal(overRes.nextMap["conv:1"].length, MAX_DRAFT_CHARS);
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
