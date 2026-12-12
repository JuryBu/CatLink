import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  FOREGROUND_SOUND_MAX_AGE_MS,
  shouldPlayForegroundMessageSound,
} from "./soundEffects.ts";

test("shouldPlayForegroundMessageSound allows fresh messages when visible and enabled", () => {
  const nowMs = 1_797_080_500_000;
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: true,
      messageCreatedAtMs: nowMs - 1_200,
      nowMs,
    }),
    true
  );
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: true,
      messageCreatedAtMs: nowMs - FOREGROUND_SOUND_MAX_AGE_MS,
      nowMs,
    }),
    true
  );
});

test("shouldPlayForegroundMessageSound suppresses stale background-queued messages on unlock", () => {
  const nowMs = 1_797_080_500_000;
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: true,
      messageCreatedAtMs: nowMs - FOREGROUND_SOUND_MAX_AGE_MS - 1,
      nowMs,
    }),
    false
  );
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: true,
      messageCreatedAtMs: nowMs - 12 * 60_000,
      nowMs,
    }),
    false
  );
});

test("shouldPlayForegroundMessageSound respects visibility, sound toggle, and missing timestamp fallback", () => {
  const nowMs = 1_797_080_500_000;
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: false,
      messageCreatedAtMs: nowMs - 500,
      nowMs,
    }),
    false
  );
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: false,
      documentVisible: true,
      messageCreatedAtMs: nowMs - 500,
      nowMs,
    }),
    false
  );
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: true,
      systemAudioSilenced: true,
      messageCreatedAtMs: nowMs - 200,
      nowMs,
    }),
    false
  );
  assert.equal(
    shouldPlayForegroundMessageSound({
      soundEnabled: true,
      documentVisible: true,
      systemAudioSilenced: false,
      messageCreatedAtMs: undefined,
      nowMs,
    }),
    true
  );
});

test("v0.5.15 Android notification channel stability, anti-unlock-chime-burst, and zero-WakeLock contract", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..", "..", "..");
  const keepXml = fs.readFileSync(
    path.join(repoRoot, "android", "app", "src", "main", "res", "raw", "keep.xml"),
    "utf8"
  );
  assert.match(keepXml, /@raw\/catlink_ding_classic/);
  assert.match(keepXml, /@raw\/catlink_bubble/);
  assert.match(keepXml, /@raw\/catlink_chime/);

  const helpersKt = fs.readFileSync(
    path.join(repoRoot, "android", "app", "src", "main", "java", "io", "github", "jurybu", "catlink", "CatLinkNativeHelpers.kt"),
    "utf8"
  );
  assert.match(helpersKt, /CHANNEL_MESSAGES_CHIME\s*=\s*"catlink_msg_v3_chime"/);
  assert.match(helpersKt, /android\.resource:\/\/\$cleanPkg\/raw\/\$cleanRaw/);
  assert.match(helpersKt, /isScreenInteractive: Boolean = true/);
  assert.match(helpersKt, /isKeyguardLocked: Boolean = false/);

  const pushSvcKt = fs.readFileSync(
    path.join(repoRoot, "android", "app", "src", "main", "java", "io", "github", "jurybu", "catlink", "RelayPushService.kt"),
    "utf8"
  );
  assert.match(pushSvcKt, /LEGACY_V2_CHANNELS/);
  assert.match(pushSvcKt, /CATEGORY_MESSAGE/);
  assert.match(pushSvcKt, /nextDynamicNotificationId/);
  assert.match(pushSvcKt, /EXTRA_NOTIF_ENTITY_ID/);
  assert.match(pushSvcKt, /isSystemNotificationAudioSilenced/);
  assert.doesNotMatch(pushSvcKt, /WakeLock/);

  const appTsx = fs.readFileSync(
    path.join(repoRoot, "ui", "src", "App.tsx"),
    "utf8"
  );
  assert.match(appTsx, /systemAudioSilenced:\s*isAndroidSystemNotificationSilenced\(\)/);

  const manifestXml = fs.readFileSync(
    path.join(repoRoot, "android", "app", "src", "main", "AndroidManifest.xml"),
    "utf8"
  );
  assert.doesNotMatch(manifestXml, /WAKE_LOCK/);
});
