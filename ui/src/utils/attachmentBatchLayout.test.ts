import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_VISIBLE_FILE_LIST_COUNT,
  DEFAULT_VISIBLE_IMAGE_GRID_COUNT,
  DEFAULT_VISIBLE_VOICE_LIST_COUNT,
  sliceAttachmentBatch,
  summarizeHiddenAttachmentProgress,
} from "./attachmentBatchLayout.ts";

test("sliceAttachmentBatch keeps everyday 1..6 files and 1..9 images fully visible without collapse controls", () => {
  const sixFiles = Array.from({ length: DEFAULT_VISIBLE_FILE_LIST_COUNT }, (_, i) => ({
    key: `f_${i}`,
    bytes: 1_000_000,
  }));
  const res6 = sliceAttachmentBatch(sixFiles, DEFAULT_VISIBLE_FILE_LIST_COUNT, false);
  assert.equal(res6.collapsible, false);
  assert.equal(res6.visible.length, 6);
  assert.equal(res6.hiddenCount, 0);
  assert.equal(res6.totalBytes, 6_000_000);
  assert.equal(res6.hiddenBytes, 0);

  const nineImgs = Array.from({ length: DEFAULT_VISIBLE_IMAGE_GRID_COUNT }, (_, i) => ({
    key: `img_${i}`,
    bytes: 250_000,
  }));
  const res9 = sliceAttachmentBatch(nineImgs, DEFAULT_VISIBLE_IMAGE_GRID_COUNT, false);
  assert.equal(res9.collapsible, false);
  assert.equal(res9.visible.length, 9);
  assert.equal(res9.hiddenCount, 0);
});

test("sliceAttachmentBatch cleanly collapses 9..32 item bundles and expands on demand with exact totals", () => {
  const bundle = Array.from({ length: 12 }, (_, i) => ({
    key: `item_${i + 1}`,
    bytes: i === 0 ? 120_000_000 : i === 1 ? 72_000_000 : 10_000_000,
  }));

  const collapsed = sliceAttachmentBatch(bundle, DEFAULT_VISIBLE_FILE_LIST_COUNT, false);
  assert.equal(collapsed.collapsible, true);
  assert.equal(collapsed.visible.length, 6);
  assert.equal(collapsed.hiddenCount, 6);
  assert.equal(collapsed.totalCount, 12);
  assert.equal(collapsed.totalBytes, 120_000_000 + 72_000_000 + 10 * 10_000_000);
  assert.equal(collapsed.hiddenBytes, 6 * 10_000_000);

  const expanded = sliceAttachmentBatch(bundle, DEFAULT_VISIBLE_FILE_LIST_COUNT, true);
  assert.equal(expanded.collapsible, true);
  assert.equal(expanded.visible.length, 12);
  assert.equal(expanded.hiddenCount, 0);
  assert.equal(expanded.hiddenBytes, 0);
  assert.equal(expanded.totalBytes, collapsed.totalBytes);

  // Voice list threshold & 32-image grid boundary
  const thirtyTwoImgs = Array.from({ length: 32 }, (_, i) => ({
    key: `p_${i}`,
    bytes: i % 2 === 0 ? 500_000 : Number.NaN,
  }));
  const collapsedImgs = sliceAttachmentBatch(thirtyTwoImgs, DEFAULT_VISIBLE_IMAGE_GRID_COUNT, false);
  assert.equal(collapsedImgs.visible.length, 9);
  assert.equal(collapsedImgs.hiddenCount, 23);
  assert.equal(collapsedImgs.totalBytes, 16 * 500_000);

  assert.equal(DEFAULT_VISIBLE_VOICE_LIST_COUNT, 6);
});

test("summarizeHiddenAttachmentProgress surfaces downloading and failed items behind a collapsed toggle", () => {
  const bundle = Array.from({ length: 10 }, (_, i) => ({ key: `k_${i + 1}`, bytes: 1024 }));
  const progress = {
    k_1: { phase: "downloading", percent: 40 }, // visible — must NOT be counted as hidden
    k_7: { phase: "downloading", percent: 25 },
    k_8: { phase: "error", message: "原文件已修改" },
    k_10: { phase: "downloading", percent: 80 },
  };
  assert.deepEqual(
    summarizeHiddenAttachmentProgress(bundle, DEFAULT_VISIBLE_FILE_LIST_COUNT, false, progress),
    { downloadingCount: 2, errorCount: 1 }
  );
  // Expanded or within threshold -> 0 hidden states
  assert.deepEqual(
    summarizeHiddenAttachmentProgress(bundle, DEFAULT_VISIBLE_FILE_LIST_COUNT, true, progress),
    { downloadingCount: 0, errorCount: 0 }
  );
  assert.deepEqual(
    summarizeHiddenAttachmentProgress(bundle.slice(0, 6), DEFAULT_VISIBLE_FILE_LIST_COUNT, false, progress),
    { downloadingCount: 0, errorCount: 0 }
  );
});
