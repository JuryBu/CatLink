import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_OLDER_IMAGES_MIN_AGE_MS,
  MAX_CLEAR_UPLOADS_MIN_AGE_MS,
  buildClearBackendCacheRequest,
} from "./storageBudget.ts";

test("buildClearBackendCacheRequest fails closed for older_images on legacy bridges without selective_clear_uploads_v1", () => {
  const blocked = buildClearBackendCacheRequest({
    clearUploadsMode: "older_images",
    minAgeMs: DEFAULT_OLDER_IMAGES_MIN_AGE_MS,
    supportsSelectiveClearUploads: false,
  });
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) {
    assert.match(blocked.reason, /v3\.1\.13/);
  }

  const blockedUnknown = buildClearBackendCacheRequest({
    clearUploadsMode: "older_images",
  });
  assert.equal(blockedUnknown.allowed, false);
});

test("buildClearBackendCacheRequest emits safe older_images payload without legacy clear_uploads=true", () => {
  const plan = buildClearBackendCacheRequest({
    clearUploadsMode: "older_images",
    minAgeMs: DEFAULT_OLDER_IMAGES_MIN_AGE_MS,
    supportsSelectiveClearUploads: true,
  });
  assert.equal(plan.allowed, true);
  if (plan.allowed) {
    assert.equal(plan.mode, "older_images");
    assert.deepEqual(plan.body, {
      clear_uploads_mode: "older_images",
      min_age_ms: DEFAULT_OLDER_IMAGES_MIN_AGE_MS,
    });
    assert.equal("clear_uploads" in plan.body, false);
  }

  // Clamps out-of-range minAgeMs safely to [0, 365d]
  const clampedLow = buildClearBackendCacheRequest({
    clearUploadsMode: "older_images",
    minAgeMs: -500,
    supportsSelectiveClearUploads: true,
  });
  assert.equal(clampedLow.allowed, true);
  if (clampedLow.allowed) {
    assert.equal(clampedLow.body.min_age_ms, 0);
  }

  const clampedHigh = buildClearBackendCacheRequest({
    clearUploadsMode: "older_images",
    minAgeMs: MAX_CLEAR_UPLOADS_MIN_AGE_MS * 5,
    supportsSelectiveClearUploads: true,
  });
  assert.equal(clampedHigh.allowed, true);
  if (clampedHigh.allowed) {
    assert.equal(clampedHigh.body.min_age_ms, MAX_CLEAR_UPLOADS_MIN_AGE_MS);
  }
});

test("buildClearBackendCacheRequest preserves backward compatibility for all_uploads and none", () => {
  const wipeAll = buildClearBackendCacheRequest({
    clearUploadsMode: "all_uploads",
    supportsSelectiveClearUploads: false,
  });
  assert.equal(wipeAll.allowed, true);
  if (wipeAll.allowed) {
    assert.deepEqual(wipeAll.body, {
      clear_uploads: true,
      clear_uploads_mode: "all_uploads",
    });
  }

  const legacyAll = buildClearBackendCacheRequest({ clearUploads: true });
  assert.equal(legacyAll.allowed, true);
  if (legacyAll.allowed) {
    assert.equal(legacyAll.mode, "all_uploads");
    assert.equal(legacyAll.body.clear_uploads, true);
  }

  const tempOnly = buildClearBackendCacheRequest({ clearUploadsMode: "none" });
  assert.equal(tempOnly.allowed, true);
  if (tempOnly.allowed) {
    assert.deepEqual(tempOnly.body, {});
  }
});
