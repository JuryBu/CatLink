import assert from "node:assert/strict";
import test from "node:test";
import {
  extractDeletedTransferFileIds,
  extractFileFetchErrorCode,
  formatTransferSourceLabel,
  isAuthoritativeOriginErrorCode,
  isDeviceRemoteExplicitlyDisabled,
  isDeviceRemoteReady,
  normalizeTransferItem,
  parseFileFetchErrorHint,
} from "./multiMachineSync.ts";
import {
  groupRemoteDevices,
  normalizeRemoteDeviceCard,
  resolveEffectiveRemoteDevices,
} from "./remotePrefs.ts";

test("normalizeTransferItem preserves v1.7 multi-machine fields and stays backwards-compatible", () => {
  const item = normalizeTransferItem({
    item_id: "f_train_01",
    file_id: "f_train_01",
    kind: "image",
    name: "curve.png",
    bytes: 4096,
    created_at_ms: 1796680000000,
    source_machine: "training",
    source_peer: "P_training_catlink_bridge",
    local_cached: false,
    thumb_url: "/api/v1/files/f_train_01?variant=thumb",
  });
  assert.equal(item.source_machine, "training");
  assert.equal(item.from_machine, "training");
  assert.equal(item.local_cached, false);
  assert.equal(item.has_thumb, true);
  assert.equal(formatTransferSourceLabel(item), "训练机");

  const legacy = normalizeTransferItem({
    item_id: "f_dev_01",
    kind: "file",
    name: "doc.pdf",
    created_at_ms: 1796680000001,
    from_machine: "development",
  });
  assert.equal(legacy.source_machine, "development");
  assert.equal(legacy.local_cached, undefined);
  assert.equal(formatTransferSourceLabel(legacy), "开发机");

  assert.equal(formatTransferSourceLabel({ source_machine: "android" }), "手机");
  assert.equal(formatTransferSourceLabel({ source_peer: "P_owner_android" }), "手机");
});

test("extractDeletedTransferFileIds handles single and batch tombstone payloads", () => {
  assert.deepEqual(extractDeletedTransferFileIds({ file_id: "f_1" }), ["f_1"]);
  assert.deepEqual(
    extractDeletedTransferFileIds({ item_id: "f_2", file_ids: ["f_2", "f_3", " "] }),
    ["f_2", "f_3"]
  );
  assert.deepEqual(extractDeletedTransferFileIds(null), []);
});

test("parseFileFetchErrorHint translates 503 SOURCE_MACHINE_OFFLINE clearly", () => {
  const withMachine = parseFileFetchErrorHint(
    503,
    JSON.stringify({
      ok: false,
      error_code: "SOURCE_MACHINE_OFFLINE",
      source_machine: "training",
    })
  );
  assert.equal(withMachine, "来源设备（训练机）当前离线，上线后可自动拉取");

  const withoutMachine = parseFileFetchErrorHint(
    503,
    JSON.stringify({ ok: false, error_code: "SOURCE_MACHINE_OFFLINE" })
  );
  assert.equal(withoutMachine, "来源设备当前离线，上线后可自动拉取");

  assert.equal(parseFileFetchErrorHint(410, ""), "该文件已超过缓存保留周期或已被清理");
  assert.equal(parseFileFetchErrorHint(404, ""), "文件不存在或已被其他设备清理");
});

test("multi-machine remote devices preserve remote_ready=false and sort ready hosts first", () => {
  const training = normalizeRemoteDeviceCard({
    device_id: "dev_training",
    machine_id: "training",
    hostname: "TRAIN-GPU",
    online: true,
    remote_ready: false,
    apollo_installed: false,
    apollo_running: false,
  });
  const dev = normalizeRemoteDeviceCard({
    device_id: "dev_development",
    machine_id: "development",
    hostname: "DEV-LAPTOP",
    online: true,
    remote_ready: true,
    apollo_installed: true,
    apollo_running: false,
  });
  const offline = normalizeRemoteDeviceCard({
    device_id: "dev_old",
    machine_id: "lab",
    online: false,
    remote_ready: true,
  });

  assert.equal(training.remote_ready, false);
  assert.equal(isDeviceRemoteReady(training), false);
  assert.equal(isDeviceRemoteReady(dev), true);
  assert.equal(isDeviceRemoteReady(offline), false);

  const grouped = groupRemoteDevices([training, offline, dev]);
  assert.equal(grouped.online.length, 2);
  assert.equal(grouped.online[0].device_id, "dev_development");
  assert.equal(grouped.online[1].device_id, "dev_training");
  assert.equal(grouped.offline.length, 1);

  // Fallback card while /api/v1/remote/devices is syncing or unsupported must NOT be falsely locked as disabled
  const fallbackCards = resolveEffectiveRemoteDevices([], "development", true);
  assert.equal(fallbackCards.length, 1);
  assert.equal(isDeviceRemoteReady(fallbackCards[0]), true);
  assert.equal(isDeviceRemoteExplicitlyDisabled(fallbackCards[0], true), false);
  assert.equal(isDeviceRemoteExplicitlyDisabled(fallbackCards[0], false), false);

  // Offline training host with remote_ready=false stays explicitly disabled
  const offlineTraining = { ...training, online: false };
  assert.equal(isDeviceRemoteExplicitlyDisabled(offlineTraining, false), true);
  assert.equal(isDeviceRemoteReady(offlineTraining), false);

  // Nested + top-level deleted ID extraction & mobile/case-insensitive source label
  assert.deepEqual(
    extractDeletedTransferFileIds({ file_id: "f_top", data: { item_id: "f_nested" } }),
    ["f_top", "f_nested"]
  );
  assert.equal(
    parseFileFetchErrorHint(503, JSON.stringify({ error_code: "SOURCE_MACHINE_OFFLINE", source_machine: "Android" })),
    "来源设备（手机）当前离线，上线后可自动拉取"
  );
});

test("parseFileFetchErrorHint distinguishes v3.1.13 origin rehydration errors before generic HTTP status codes", () => {
  const modifiedBody = JSON.stringify({
    ok: false,
    error_code: "ORIGIN_FILE_MODIFIED",
    source_machine: "development",
  });
  const missingBody = JSON.stringify({
    ok: false,
    error_code: "ORIGIN_FILE_MISSING",
    source_machine: "training",
  });
  const forbiddenBody = JSON.stringify({
    ok: false,
    error_code: "ORIGIN_FILE_FORBIDDEN",
    source_machine: "development",
  });

  assert.equal(extractFileFetchErrorCode(modifiedBody), "ORIGIN_FILE_MODIFIED");
  assert.equal(extractFileFetchErrorCode(missingBody), "ORIGIN_FILE_MISSING");
  assert.equal(extractFileFetchErrorCode(forbiddenBody), "ORIGIN_FILE_FORBIDDEN");
  assert.equal(isAuthoritativeOriginErrorCode("ORIGIN_FILE_MODIFIED"), true);
  assert.equal(isAuthoritativeOriginErrorCode("ORIGIN_FILE_MISSING"), true);
  assert.equal(isAuthoritativeOriginErrorCode("ORIGIN_FILE_FORBIDDEN"), true);
  assert.equal(isAuthoritativeOriginErrorCode("FILE_NOT_FOUND"), false);

  assert.equal(
    parseFileFetchErrorHint(409, modifiedBody),
    "开发机 上的原文件已被修改，为保障安全已拒绝重新拉取"
  );
  assert.equal(
    parseFileFetchErrorHint(404, missingBody),
    "训练机 上的原始文件已被删除或移动，无法重新下载"
  );
  // 403 ORIGIN_FILE_FORBIDDEN must NOT be misclassified as generic auth/token 403
  assert.equal(
    parseFileFetchErrorHint(403, forbiddenBody),
    "开发机 上的原文件受安全策略保护，无法重新拉取"
  );
  assert.equal(
    parseFileFetchErrorHint(403, JSON.stringify({ ok: false, error_code: "FORBIDDEN" })),
    "访问权限不足或连接凭证已变化，请刷新连接后重试"
  );
  // Empty error_code must fall through to data.error_code / error consistently
  assert.equal(
    extractFileFetchErrorCode(JSON.stringify({ error_code: "  ", error: "conflict", data: { error_code: "ORIGIN_FILE_MODIFIED" } })),
    "ORIGIN_FILE_MODIFIED"
  );
  assert.equal(
    parseFileFetchErrorHint(
      409,
      JSON.stringify({ error_code: "", error: "conflict", data: { error_code: "ORIGIN_FILE_MODIFIED" } })
    ),
    "电脑上的原文件已被修改，为保障安全已拒绝重新拉取"
  );
  assert.equal(
    parseFileFetchErrorHint(401, ""),
    "访问认证已过期，请刷新会话后重试"
  );
});
