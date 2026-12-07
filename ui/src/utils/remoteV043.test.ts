import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_REMOTE_PREFS,
  REMOTE_ALLOWED_IDLE_AUTO_DISCONNECT_MIN,
  REMOTE_BG_AUTO_DISCONNECT_DEFAULT_SEC,
  REMOTE_BG_AUTO_DISCONNECT_MAX_SEC,
  REMOTE_BG_AUTO_DISCONNECT_MIN_SEC,
  REMOTE_WARMUP_MAX_POLL_ATTEMPTS,
  REMOTE_WARMUP_POLL_INTERVAL_MS,
  buildNativeRemoteGesturePrefsPayload,
  findEffectiveRemoteDevice,
  formatRemoteLaunchProgressLabel,
  isRemoteWarmupReady,
  isRemoteWarmupSkipped,
  isUnsupportedWarmupStatus,
  isValidIdleAutoDisconnectMin,
  normalizeRemoteWarmupResponse,
  parseNativeRemoteGesturePrefs,
  resolveEffectiveRemoteDevices,
  sanitizeBgAutoDisconnectSec,
  sanitizeIdleAutoDisconnectMin,
  sanitizeRemotePrefs,
} from "./remotePrefs.ts";

test("DEFAULT_REMOTE_PREFS exposes idle & background auto-disconnect defaults", () => {
  assert.equal(DEFAULT_REMOTE_PREFS.idle_auto_disconnect_min, 15);
  assert.equal(DEFAULT_REMOTE_PREFS.bg_auto_disconnect_sec, 60);
  assert.deepEqual([...REMOTE_ALLOWED_IDLE_AUTO_DISCONNECT_MIN], [0, 5, 10, 15, 30]);
  assert.equal(REMOTE_BG_AUTO_DISCONNECT_MIN_SEC, 30);
  assert.equal(REMOTE_BG_AUTO_DISCONNECT_MAX_SEC, 600);
  assert.equal(REMOTE_BG_AUTO_DISCONNECT_DEFAULT_SEC, 60);
});

test("sanitizeRemotePrefs validates idle_auto_disconnect_min (including 0) and clamps bg_auto_disconnect_sec", () => {
  for (const minutes of [0, 5, 10, 15, 30] as const) {
    const out = sanitizeRemotePrefs({ idle_auto_disconnect_min: minutes });
    assert.equal(out.idle_auto_disconnect_min, minutes);
    assert.equal(isValidIdleAutoDisconnectMin(minutes), true);
  }

  // Invalid / legacy / falsy non-number values must safely default to 15 (never silently turn off as 0)
  for (const invalid of [-5, 1, 7, 15.5, 45, NaN, null, undefined, "", "0", false]) {
    assert.equal(sanitizeIdleAutoDisconnectMin(invalid), 15);
    assert.equal(isValidIdleAutoDisconnectMin(invalid), false);
  }

  assert.equal(sanitizeBgAutoDisconnectSec(10), 30);
  assert.equal(sanitizeBgAutoDisconnectSec(30), 30);
  assert.equal(sanitizeBgAutoDisconnectSec(95.4), 95);
  assert.equal(sanitizeBgAutoDisconnectSec(600), 600);
  assert.equal(sanitizeBgAutoDisconnectSec(1200), 600);
  assert.equal(sanitizeBgAutoDisconnectSec(null), 60);
  assert.equal(sanitizeBgAutoDisconnectSec(undefined), 60);
  assert.equal(sanitizeBgAutoDisconnectSec("120"), 60);

  const combined = sanitizeRemotePrefs({
    idle_auto_disconnect_min: 0,
    bg_auto_disconnect_sec: 120,
  });
  assert.equal(combined.idle_auto_disconnect_min, 0);
  assert.equal(combined.bg_auto_disconnect_sec, 120);
});

test("parseNativeRemoteGesturePrefs & buildNativeRemoteGesturePrefsPayload stay backward-compatible with legacy bridges", () => {
  // Legacy Android bridge omitting idle_auto_disconnect_min
  const legacy = parseNativeRemoteGesturePrefs(
    JSON.stringify({
      touch_mode: "trackpad",
      single_finger_drag_mode: "left_drag",
      updated_at_ms: 1700000100000,
    })
  );
  assert.deepEqual(legacy, {
    touch_mode: "trackpad",
    single_finger_drag_mode: "left_drag",
    updated_at_ms: 1700000100000,
  });
  assert.equal("idle_auto_disconnect_min" in (legacy || {}), false);

  // New Android bridge syncing idle_auto_disconnect_min including 0 (disabled)
  const modernOff = parseNativeRemoteGesturePrefs(
    JSON.stringify({
      idle_auto_disconnect_min: 0,
      updated_at_ms: 1700000200000,
    })
  );
  assert.deepEqual(modernOff, {
    idle_auto_disconnect_min: 0,
    updated_at_ms: 1700000200000,
  });

  // Invalid idle_auto_disconnect_min is ignored rather than corrupting state
  const badOnly = parseNativeRemoteGesturePrefs(
    JSON.stringify({
      idle_auto_disconnect_min: 12,
      updated_at_ms: 1700000300000,
    })
  );
  assert.equal(badOnly, null);

  // Outbound serialization includes idle_auto_disconnect_min when valid
  const payload = buildNativeRemoteGesturePrefsPayload(
    {
      touch_mode: "direct",
      idle_auto_disconnect_min: 30,
      updated_at_ms: 1700000400000,
    },
    1700000999999
  );
  assert.deepEqual(payload, {
    touch_mode: "direct",
    idle_auto_disconnect_min: 30,
    updated_at_ms: 1700000400000,
  });

  const idleOnlyPayload = buildNativeRemoteGesturePrefsPayload(
    { idle_auto_disconnect_min: 0 },
    1700000500000
  );
  assert.deepEqual(idleOnlyPayload, {
    idle_auto_disconnect_min: 0,
    updated_at_ms: 1700000500000,
  });
});

test("formatRemoteLaunchProgressLabel outputs staged progress copy by elapsed seconds", () => {
  assert.equal(formatRemoteLaunchProgressLabel(0), "正在连接电脑网关...");
  assert.equal(formatRemoteLaunchProgressLabel(1.9), "正在连接电脑网关...");
  assert.equal(formatRemoteLaunchProgressLabel(2), "正在唤醒电脑高刷引擎 (2s)...");
  assert.equal(formatRemoteLaunchProgressLabel(7), "正在唤醒电脑高刷引擎 (7s)...");
  assert.equal(formatRemoteLaunchProgressLabel(8), "首次冷启约需 10~15 秒，请稍候 (8s)...");
  assert.equal(formatRemoteLaunchProgressLabel(14), "首次冷启约需 10~15 秒，请稍候 (14s)...");
});

test("warmup response normalization and unsupported HTTP status detection", () => {
  const flatReady = normalizeRemoteWarmupResponse({ apollo_running: true, launching: false });
  assert.deepEqual(flatReady, {
    ok: true,
    supported: true,
    apollo_running: true,
    launching: false,
    cancelled: false,
  });

  const nestedLaunching = normalizeRemoteWarmupResponse({
    apollo: { running: false, launching: true },
  });
  assert.deepEqual(nestedLaunching, {
    ok: true,
    supported: true,
    apollo_running: false,
    launching: true,
    cancelled: false,
  });

  const cancelledRes = normalizeRemoteWarmupResponse({}, true);
  assert.equal(cancelledRes.ok, true);
  assert.equal(cancelledRes.supported, true);
  assert.equal(cancelledRes.cancelled, true);

  assert.equal(isUnsupportedWarmupStatus(404), true);
  assert.equal(isUnsupportedWarmupStatus(405), true);
  assert.equal(isUnsupportedWarmupStatus(501), true);
  assert.equal(isUnsupportedWarmupStatus(500), false);
  assert.equal(isUnsupportedWarmupStatus(404, "Unknown remote device", "DEVICE_NOT_FOUND"), false);
  assert.equal(isUnsupportedWarmupStatus(404, "DEVICE_NOT_FOUND"), false);
  assert.equal(isUnsupportedWarmupStatus(undefined, "HTTP 404"), true);
  assert.equal(isUnsupportedWarmupStatus(undefined, "METHOD_NOT_ALLOWED"), true);
  assert.equal(isUnsupportedWarmupStatus(undefined, "NOT_IMPLEMENTED"), true);
  assert.equal(isUnsupportedWarmupStatus(undefined, "请求超时，请检查网络连接"), false);

  // Bridge runtime-20e9c42 contract checks: not installed / launching / already_running / warmed
  const notInstalled = normalizeRemoteWarmupResponse({
    warmed: false,
    reason: "apollo_not_installed",
    apollo_installed: false,
    apollo_running: false,
  });
  assert.equal(isRemoteWarmupSkipped(notInstalled), true);
  assert.equal(isRemoteWarmupReady(notInstalled), false);

  const launchingMidway = normalizeRemoteWarmupResponse({
    warmed: true,
    already_running: false,
    launching: true,
    apollo_running: true,
  });
  assert.equal(isRemoteWarmupSkipped(launchingMidway), false);
  assert.equal(isRemoteWarmupReady(launchingMidway), false);

  const alreadyReady = normalizeRemoteWarmupResponse({
    warmed: true,
    already_running: true,
    launching: false,
  });
  assert.equal(isRemoteWarmupReady(alreadyReady), true);

  // Poll budget covers >=24s to outlast ~13.2s cold Apollo startup
  assert.ok(
    REMOTE_WARMUP_MAX_POLL_ATTEMPTS * REMOTE_WARMUP_POLL_INTERVAL_MS >= 24_000,
    "Warmup poll budget must cover >= 24s"
  );

  // Unified fallback device source alignment
  const fallbackList = resolveEffectiveRemoteDevices([], "development", true);
  assert.equal(fallbackList.length, 1);
  assert.equal(fallbackList[0].is_fallback, true);
  assert.equal(findEffectiveRemoteDevice(fallbackList, "development")?.device_id, "development");
});

test("MessageBubble pure sticker layout detaches hover label cleanly without clipping or covering footer", () => {
  const bubblePath = path.resolve(
    import.meta.dirname,
    "../components/MessageBubble.tsx"
  );
  const src = fs.readFileSync(bubblePath, "utf8");

  assert.ok(
    src.includes("const isPureSticker =") && src.includes("!repliedMessage"),
    "Pure sticker mode must exclude replied messages so quoted blocks retain bubble chrome"
  );
  assert.ok(
    src.includes("min-w-0 overflow-hidden"),
    "Quoted reply block must guard against long unbroken text widening the flex column"
  );
  assert.ok(
    src.includes('flex flex-col ${isOut ? "items-end" : "items-start"} px-1 py-0.5'),
    "Pure sticker outer wrapper must align strictly with flex-col items-end/items-start"
  );
  assert.ok(
    src.includes("absolute z-20 bottom-full") &&
      src.includes("max-w-[min(200px,70vw)] truncate whitespace-nowrap"),
    "Sticker hover label must float upward without covering footer or overflowing narrow screens"
  );
  assert.equal(
    src.includes("float-right clear-both"),
    false,
    "Fragile float-right clear-both must be removed from pure sticker footer"
  );
});
