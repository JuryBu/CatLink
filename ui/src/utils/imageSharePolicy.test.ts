import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalImageUrlKey,
  extractSourceMachineFromUrl,
  isGatewayOriginalAssetUrl,
  isSocialMediaDirectUrl,
  orderClipboardImageCandidates,
  resolveImageOriginalActionPlan,
  resolveImageSourceOfflineHint,
  stripThumbVariantFromUrl,
} from "./imageSharePolicy.ts";

test("stripThumbVariantFromUrl removes ?variant=thumb while keeping token, source_machine, and hash", () => {
  assert.equal(
    stripThumbVariantFromUrl("http://127.0.0.1:42369/api/v1/files/f_abc123?variant=thumb&token=tok_1"),
    "http://127.0.0.1:42369/api/v1/files/f_abc123?token=tok_1"
  );
  assert.equal(
    stripThumbVariantFromUrl("http://127.0.0.1:42369/api/v1/files/f_abc123?token=tok_1&variant=THUMB#p1"),
    "http://127.0.0.1:42369/api/v1/files/f_abc123?token=tok_1#p1"
  );
  assert.equal(
    stripThumbVariantFromUrl("/api/v1/files/f_abc123?variant=thumb"),
    "/api/v1/files/f_abc123"
  );
  assert.equal(
    stripThumbVariantFromUrl("data:image/png;base64,AAAA"),
    "data:image/png;base64,AAAA"
  );
  assert.equal(
    stripThumbVariantFromUrl("blob:https://appassets.androidplatform.net/1234"),
    "blob:https://appassets.androidplatform.net/1234"
  );
});

test("long-press bubble image on Android online NEVER hijacks bubble thumbnail blob or falls back to thumb cache", () => {
  const plan = resolveImageOriginalActionPlan({
    src: {
      // Chat bubble renders a thumbnail blob:, while rawUrl points to the lossless original
      url: "blob:https://appassets.androidplatform.net/thumb-blob-1",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_hd_photo_01?token=tok_1",
      name: "photo.jpg",
    },
    isAndroid: true,
    isConnected: true,
    sourceOfflineHint: null,
    hasNativeCachedOriginal: false,
  });

  assert.equal(plan.originalUrl, "http://127.0.0.1:42369/api/v1/files/f_hd_photo_01?token=tok_1");
  assert.equal(plan.useDirectUrlOnly, false);
  assert.equal(plan.canUseDisplayBlobAsOriginal, false);
  assert.equal(plan.canCheckOfflineOriginalCache, true);
  assert.equal(plan.allowThumbFallback, false);
  assert.equal(plan.thumbFallbackNotice, "");
});

test("Android native persistent original cache takes top priority (zero-copy, >16 MiB safe, works offline)", () => {
  const plan = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/thumb-blob-2",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_big_raw_25mb?token=tok_1",
      name: "poster_25mb.png",
    },
    isAndroid: true,
    isConnected: false,
    sourceOfflineHint: "开发机离线，上线后可查看",
    hasNativeCachedOriginal: true,
  });

  assert.equal(plan.useDirectUrlOnly, true);
  assert.equal(plan.allowThumbFallback, false);
  assert.equal(plan.originalUrl, "http://127.0.0.1:42369/api/v1/files/f_big_raw_25mb?token=tok_1");
});

test("lightbox upgraded original blob IS allowed for zero-traffic instant share, while un-upgraded lightbox thumbnail is NOT", () => {
  const upgraded = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/orig-blob-ok",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_hd_photo_02?token=tok_1",
      name: "hd.png",
      isOriginalBlob: true,
    },
    isAndroid: true,
    isConnected: true,
  });
  assert.equal(upgraded.canUseDisplayBlobAsOriginal, true);
  assert.equal(upgraded.allowThumbFallback, false);

  const loadingThumb = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/thumb-still-loading",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_hd_photo_02?token=tok_1",
      name: "hd.png",
      isOriginalBlob: false,
    },
    isAndroid: true,
    isConnected: true,
  });
  assert.equal(loadingThumb.canUseDisplayBlobAsOriginal, false);
  assert.equal(loadingThumb.allowThumbFallback, false);
});

test("offline or confirmed evicted original allows honest thumbnail fallback only when no native original is cached", () => {
  const offlinePlan = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/thumb-3",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_offline_01?token=tok_1",
      name: "offline.jpg",
    },
    isAndroid: true,
    isConnected: true,
    sourceOfflineHint: "开发机离线，上线后可查看",
    hasNativeCachedOriginal: false,
  });
  assert.equal(offlinePlan.allowThumbFallback, true);
  assert.match(offlinePlan.thumbFallbackNotice, /开发机离线/);
  assert.equal(offlinePlan.canCheckOfflineOriginalCache, true);

  const evictedPlan = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/thumb-4",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_evicted_01?token=tok_1",
      name: "old.jpg",
      originalUnavailableHint: "电脑原图已回收",
    },
    isAndroid: true,
    isConnected: true,
    hasNativeCachedOriginal: false,
  });
  assert.equal(evictedPlan.allowThumbFallback, true);
  assert.match(evictedPlan.thumbFallbackNotice, /电脑原图已回收/);
});

test("friend E2EE social media and inline stickers bypass plaintext caches and never downgrade", () => {
  assert.equal(isSocialMediaDirectUrl("https://appassets.androidplatform.net/social-media/m_1"), true);
  assert.equal(isSocialMediaDirectUrl("/api/v1/social/media/m_1"), true);
  assert.equal(isGatewayOriginalAssetUrl("http://127.0.0.1:42369/api/v1/files/f_1"), true);

  const socialPlan = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/social-preview",
      rawUrl: "https://appassets.androidplatform.net/social-media/m_friend_1",
      name: "friend.jpg",
    },
    isAndroid: true,
    isConnected: false,
  });
  assert.equal(socialPlan.useDirectUrlOnly, true);
  assert.equal(socialPlan.canCheckOfflineOriginalCache, false);
  assert.equal(socialPlan.allowThumbFallback, false);

  const stickerPlan = resolveImageOriginalActionPlan({
    src: {
      url: "data:image/webp;base64,UklGRh4AAABXRUJQ",
      rawUrl: "data:image/webp;base64,UklGRh4AAABXRUJQ",
      name: "sticker.webp",
    },
    isAndroid: true,
    isConnected: true,
  });
  assert.equal(stickerPlan.useDirectUrlOnly, true);
});

test("accidental ?variant=thumb in rawUrl is stripped before sharing or copying", () => {
  const plan = resolveImageOriginalActionPlan({
    src: {
      url: "blob:https://appassets.androidplatform.net/thumb-5",
      rawUrl: "http://127.0.0.1:42369/api/v1/files/f_mistake?variant=thumb&token=tok_2",
      name: "pic.png",
    },
    isAndroid: true,
    isConnected: true,
  });
  assert.equal(plan.originalUrl, "http://127.0.0.1:42369/api/v1/files/f_mistake?token=tok_2");

  const clipCandidates = orderClipboardImageCandidates(
    "blob:http://localhost/bubble-thumb",
    "http://127.0.0.1:19800/api/v1/files/f_clip?variant=thumb&token=tok_3"
  );
  assert.deepEqual(clipCandidates, [
    "http://127.0.0.1:19800/api/v1/files/f_clip?token=tok_3",
    "blob:http://localhost/bubble-thumb",
  ]);

  // Single-arg ?variant=thumb url also prioritizes lossless stripped URL before thumb fallback
  assert.deepEqual(
    orderClipboardImageCandidates(
      "http://127.0.0.1:19800/api/v1/files/f_only?variant=thumb&token=tok_4"
    ),
    [
      "http://127.0.0.1:19800/api/v1/files/f_only?token=tok_4",
      "http://127.0.0.1:19800/api/v1/files/f_only?variant=thumb&token=tok_4",
    ]
  );
});

test("resolveImageSourceOfflineHint respects per-image ?source_machine over conversation entity machine", () => {
  const presence = {
    known: true,
    onlineMachines: ["training"],
    source: "lan_ws" as const,
  };
  const machineNames = { development: "开发机", training: "训练机" };

  // Online training image viewed inside an offline development board/conversation must NOT downgrade
  assert.equal(
    extractSourceMachineFromUrl(
      "http://127.0.0.1:42369/api/v1/files/f_train_1?token=t&source_machine=training"
    ),
    "training"
  );
  assert.equal(
    resolveImageSourceOfflineHint({
      targetUrl: "http://127.0.0.1:42369/api/v1/files/f_train_1?token=t&source_machine=training",
      fallbackEntityOfflineHint: "开发机离线，上线后可查看",
      machinePresence: presence,
      machineNames,
    }),
    null
  );

  // Offline development image viewed inside online owner:transfer MUST report development offline
  assert.equal(
    resolveImageSourceOfflineHint({
      targetUrl: "http://127.0.0.1:42369/api/v1/files/f_dev_1?token=t&source_machine=development",
      fallbackEntityOfflineHint: null,
      machinePresence: presence,
      machineNames,
    }),
    "开发机离线，上线后可查看"
  );

  // Canonical key strips volatile host/port/token/variant
  assert.equal(
    canonicalImageUrlKey(
      "http://127.0.0.1:42369/api/v1/files/f_evict_9?token=tok_a&variant=thumb&source_machine=dev"
    ),
    "/api/v1/files/f_evict_9"
  );
});
