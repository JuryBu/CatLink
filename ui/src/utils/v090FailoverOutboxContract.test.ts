import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..", "..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

test("v0.9.0 contract: version numbers and min_android_version_code align cleanly across repo", () => {
  const pkg = JSON.parse(readRepoFile("package.json")) as { version: string };
  const tauriConf = JSON.parse(readRepoFile("src-tauri/tauri.conf.json")) as { version: string };
  const cargoToml = readRepoFile("Cargo.toml");
  const gradle = readRepoFile("android/app/build.gradle.kts");
  const otaCompat = JSON.parse(readRepoFile("scripts/ota-compat.json")) as {
    min_android_version_code: number;
    min_desktop_version: string;
  };
  const updater = readRepoFile("ui/src/utils/updater.ts");

  const expectedVer = pkg.version;
  assert.match(expectedVer, /^\d+\.\d+\.\d+$/);
  assert.equal(tauriConf.version, expectedVer);
  assert.match(cargoToml, new RegExp(`version\\s*=\\s*"${expectedVer.replace(/\./g, "\\.")}"`));
  const vcMatch = /versionCode\s*=\s*(\d+)/.exec(gradle);
  assert.ok(vcMatch, "Android versionCode must be present");
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 53, `Android versionCode (${versionCode}) must be >= 53`);
  assert.match(gradle, new RegExp(`versionName\\s*=\\s*"${expectedVer.replace(/\./g, "\\.")}"`));
  assert.ok(
    otaCompat.min_android_version_code >= 53 && otaCompat.min_android_version_code <= versionCode,
    `min_android_version_code (${otaCompat.min_android_version_code}) must stay in [53, ${versionCode}]`
  );
  assert.equal(otaCompat.min_desktop_version, expectedVer);
  assert.match(updater, new RegExp(`APP_FALLBACK_VERSION\\s*=\\s*"${expectedVer.replace(/\./g, "\\.")}"`));
});

test("v0.9.0 Android security & zero-WakeLock contract across new native router and outbox vault", () => {
  const androidSrcDir = path.join(REPO_ROOT, "android", "app", "src", "main");
  const manifest = readRepoFile("android/app/src/main/AndroidManifest.xml");
  assert.doesNotMatch(manifest, /WAKE_LOCK/i, "AndroidManifest must stay 0 WAKE_LOCK");

  const pinnedTls = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/PinnedTlsClient.kt");
  const mainAct = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/MainActivity.kt");
  const vault = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/NativeOutboxFileVault.kt");
  const router = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/RelayBridgeRouter.kt");
  const cloud5g = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/CloudRelay5gTransport.kt");
  const shareMgr = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/IncomingShareManager.kt");

  for (const [name, src] of [
    ["PinnedTlsClient.kt", pinnedTls],
    ["MainActivity.kt", mainAct],
    ["NativeOutboxFileVault.kt", vault],
    ["RelayBridgeRouter.kt", router],
    ["CloudRelay5gTransport.kt", cloud5g],
    ["IncomingShareManager.kt", shareMgr],
  ] as const) {
    assert.doesNotMatch(src, /PowerManager\.WakeLock|newWakeLock/i, `${name} must not acquire WakeLock`);
  }

  // Fail-Closed localBridgeSecret & Origin verification
  assert.match(pinnedTls, /X-CatLink-Local-Secret/i);
  assert.match(pinnedTls, /X-CatLink-Target-Machine/i);
  assert.match(pinnedTls, /X-CatLink-Handled-Machine/i);
  assert.match(pinnedTls, /\/_local\/outbox\/files/);
  assert.match(pinnedTls, /\/_local\/outbox\/upload\//);

  // Dual-branch WebViewAssetLoader registration for /outbox-vault/
  assert.match(mainAct, /OUTBOX_VAULT_ASSET_PATH_PREFIX\s*=\s*"\/outbox-vault\/"/);
  const outboxVaultRefs = mainAct.match(/OUTBOX_VAULT_ASSET_PATH_PREFIX/g) || [];
  assert.ok(
    outboxVaultRefs.length >= 3,
    `Expected OUTBOX_VAULT_ASSET_PATH_PREFIX declared and registered in both OTA and bundled WebViewAssetLoader branches, found ${outboxVaultRefs.length}`
  );

  // All 6 required @JavascriptInterface methods exist and align with platform.ts
  const platformTs = readRepoFile("ui/src/api/platform.ts");
  for (const fn of [
    "getLocalBridgeSecret",
    "getOnlineMachinesJson",
    "adoptIncomingShareToOutboxVault",
    "deleteOutboxVaultFile",
    "reconcileOutboxVault",
    "getOutboxVaultStatsJson",
  ]) {
    assert.match(mainAct, new RegExp(`fun\\s+${fn}\\s*\\(`), `MainActivity missing @JavascriptInterface ${fn}`);
    assert.match(platformTs, new RegExp(`\\b${fn}\\b`), `platform.ts missing bridge call ${fn}`);
  }

  // Allowed move root guard & R2 security hardening contracts
  assert.match(vault, /allowedMoveRoot/);
  assert.match(vault, /canonicalPath/);
  assert.match(vault, /SAFE_RFC_MIME_RE/);
  assert.match(mainAct, /sanitizeOutboxVaultResponseMime/);
  assert.match(mainAct, /default-src 'none'; sandbox/);
  assert.match(shareMgr, /adoptBatchFilesToOutboxVault/);
  assert.match(shareMgr, /PARTIAL_FILES_MISSING/);
  const pushSvc = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/RelayPushService.kt");
  assert.match(pushSvc, /!lanWsConnected/);
  assert.match(pushSvc, /optCleanJsonString/);
  assert.ok(fs.existsSync(androidSrcDir));
});

test("v0.9.0 UI honest offline & ShareTargetModal non-locking contract", () => {
  const shareModal = readRepoFile("ui/src/components/ShareTargetModal.tsx");
  const chatView = readRepoFile("ui/src/components/ChatView.tsx");
  const agentGuide = readRepoFile("docs/AGENT_GUIDE.md");

  assert.match(shareModal, /AbortController/);
  assert.match(shareModal, /finally\s*\{/);
  assert.match(shareModal, /onEnqueueOfflineShare/);
  assert.match(shareModal, /暂存待发/);

  // Transfer helper should not hardcode a fake online dot in ChatView
  assert.match(chatView, /OutboxBubbleList/);
  assert.match(chatView, /onEnqueueOfflineVoice/);
  assert.match(chatView, /capture="environment"/);
  assert.match(chatView, /拍照片/);

  const mainAct = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/MainActivity.kt");
  const filePaths = readRepoFile("android/app/src/main/res/xml/file_paths.xml");
  assert.match(mainAct, /ActivityResultContracts\.TakePicture/);
  assert.match(mainAct, /isCaptureEnabled/);
  assert.match(filePaths, /camera_captures/);

  // Public agent guide documents v0.9.0 sticky headers and multi-machine failover
  assert.match(agentGuide, /X-CatLink-Target-Machine/);
  assert.match(agentGuide, /X-CatLink-Handled-Machine/);
  assert.match(agentGuide, /machine_presence/);
});
