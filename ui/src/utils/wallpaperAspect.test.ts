import assert from "node:assert/strict";
import test from "node:test";
import { computeWallpaperTargetAspect } from "./wallpaperAspect.ts";

test("computeWallpaperTargetAspect matches narrow desktop messages sidebar 1:1", () => {
  // 1920x1040 desktop: sidebar is 310px wide, panel height is 984px => ~0.315
  const aspect1080 = computeWallpaperTargetAspect("messages", 1920, 1040);
  assert.ok(Math.abs(aspect1080 - 310 / 984) < 0.002, `expected ~0.315, got ${aspect1080}`);

  // 1280x800 desktop: sidebar is 310px wide, panel height is 744px => ~0.417
  const aspect1280 = computeWallpaperTargetAspect("messages", 1280, 800);
  assert.ok(Math.abs(aspect1280 - 310 / 744) < 0.002, `expected ~0.417, got ${aspect1280}`);

  // 1024x768 desktop: sidebar is 286px wide, panel height is 712px => ~0.402
  const aspect1024 = computeWallpaperTargetAspect("messages", 1024, 768);
  assert.ok(Math.abs(aspect1024 - 286 / 712) < 0.002, `expected ~0.402, got ${aspect1024}`);
});

test("computeWallpaperTargetAspect computes desktop chat and mobile full-bleed accurately", () => {
  const desktopChat = computeWallpaperTargetAspect("chat", 1920, 1040);
  assert.ok(desktopChat > 1.4 && desktopChat < 1.65, `expected ~1.53, got ${desktopChat}`);

  const mobileList = computeWallpaperTargetAspect("messages", 390, 844);
  assert.ok(Math.abs(mobileList - 390 / 844) < 0.002, `expected ~0.462, got ${mobileList}`);
});
