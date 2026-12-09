import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConnectionProfile } from "../api/types.ts";
import { formatMachineName, normalizeMachineIdKey } from "./entityHelpers.ts";
import { formatTransferSourceLabel } from "./multiMachineSync.ts";
import { parseCatLinkPairingInput } from "./pairing.ts";
import {
  DEFAULT_REMOTE_PREFS,
  deviceSupportsCurtainPrivacy,
  deviceSupportsVirtualExclusivePrivacy,
  formatRemoteMachineLabel,
  formatRemotePrivacyModeLabel,
  formatRemotePrivacyWarning,
  isCriticalPrivacyAlert,
  isKnownPrivacyWarningCode,
  resolveRemotePrivacyStateWarning,
  normalizeRemoteDeviceCard,
  normalizeRemotePrepareResponse,
  normalizeRemotePrivacyMode,
  normalizeRemotePrivacyPrefMode,
  resolveEffectivePrivacyPrefMode,
  sanitizeRemotePrefs,
} from "./remotePrefs.ts";

let tsExtensionHookRegistered = false;

function ensureExtensionlessTsHook(): void {
  if (tsExtensionHookRegistered) return;
  tsExtensionHookRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith("file:")
        ) {
          const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
          for (const ext of [".ts", ".tsx"]) {
            if (fs.existsSync(base + ext)) {
              return { url: pathToFileURL(base + ext).href, shortCircuit: true };
            }
          }
        }
        throw err;
      }
    },
  });
}

async function withStubbedFetch<T>(
  stub: typeof globalThis.fetch,
  fn: () => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function createTestProfile(): ConnectionProfile {
  return {
    auth_token: "tok_unit_test_privacy",
    endpoints: [{ url: "http://127.0.0.1:18999", label: "unit-test" }],
    selected_endpoint_index: 0,
  };
}

test("normalizeMachineIdKey matches development/training strictly without swallowing new machine IDs", () => {
  assert.equal(normalizeMachineIdKey("development"), "development");
  assert.equal(normalizeMachineIdKey("Development"), "development");
  assert.equal(normalizeMachineIdKey("  DEVELOPMENT "), "development");
  assert.equal(normalizeMachineIdKey("training"), "training");
  assert.equal(normalizeMachineIdKey("Training"), "training");
  assert.equal(normalizeMachineIdKey("  TRAINING "), "training");

  // New machines containing "dev" or "train" substrings must stay distinct
  assert.equal(normalizeMachineIdKey("dev-mac"), "dev-mac");
  assert.equal(normalizeMachineIdKey("dev_box"), "dev_box");
  assert.equal(normalizeMachineIdKey("dev-lab"), "dev-lab");
  assert.equal(normalizeMachineIdKey("train-gpu-2"), "train-gpu-2");
  assert.equal(normalizeMachineIdKey("mac-studio"), "mac-studio");
  assert.equal(normalizeMachineIdKey("macbook-m4"), "macbook-m4");

  assert.equal(normalizeMachineIdKey(""), "");
  assert.equal(normalizeMachineIdKey("   "), "");
  assert.equal(normalizeMachineIdKey(undefined), "");
});

test("formatMachineName and formatRemoteMachineLabel prefer displayName and fall back strictly", () => {
  assert.equal(formatMachineName("development", "主力工作站"), "主力工作站");
  assert.equal(formatMachineName("macbook-m4", "随身笔记本"), "随身笔记本");
  assert.equal(formatMachineName("development", "   "), "开发机");
  assert.equal(formatMachineName("Development"), "开发机");
  assert.equal(formatMachineName("training"), "训练机");
  assert.equal(formatMachineName("Training"), "训练机");

  assert.equal(formatMachineName("dev-mac"), "dev-mac");
  assert.equal(formatMachineName("train-gpu-2"), "train-gpu-2");
  assert.equal(formatMachineName("mac-studio"), "mac-studio");
  assert.equal(formatMachineName(""), "本机");
  assert.equal(formatMachineName(undefined), "本机");

  assert.equal(formatRemoteMachineLabel("development", "自定义主力机"), "自定义主力机");
  assert.equal(formatRemoteMachineLabel("development"), "开发机");
  assert.equal(formatRemoteMachineLabel("training"), "训练机");
  assert.equal(formatRemoteMachineLabel("dev-mac"), "dev-mac");
  assert.equal(formatRemoteMachineLabel("train-gpu-2"), "train-gpu-2");
  assert.equal(formatRemoteMachineLabel(""), "未连接");
});

test("formatTransferSourceLabel preserves distinct bridge peers and machine IDs without fuzzy collapse", () => {
  assert.equal(formatTransferSourceLabel({ source_peer: "P_catlink_bridge_dev-mac" }), "dev-mac");
  assert.equal(
    formatTransferSourceLabel({ source_peer: "P_catlink_bridge_train-gpu-2" }),
    "train-gpu-2"
  );
  assert.equal(formatTransferSourceLabel({ source_peer: "P_catlink_bridge_mac-studio" }), "mac-studio");
  assert.equal(formatTransferSourceLabel({ source_machine: "dev-mac" }), "dev-mac");
  assert.equal(formatTransferSourceLabel({ source_machine: "train-gpu-2" }), "train-gpu-2");

  // Standard canonical machine IDs & peers still resolve to friendly labels
  assert.equal(formatTransferSourceLabel({ source_peer: "P_catlink_bridge_development" }), "开发机");
  assert.equal(formatTransferSourceLabel({ source_peer: "P_catlink_bridge_training" }), "训练机");
  assert.equal(formatTransferSourceLabel({ source_machine: "development" }), "开发机");
  assert.equal(formatTransferSourceLabel({ source_machine: "training" }), "训练机");
  assert.equal(formatTransferSourceLabel({ source_peer: "P_owner_android" }), "手机");
});

test("normalizeRemoteDeviceCard parses display_name and dual-track privacy fields accurately", () => {
  const card = normalizeRemoteDeviceCard({
    device_id: "dev_mac_01",
    machine_id: "dev-mac",
    hostname: "MAC-STUDIO",
    display_name: "主力剪辑机",
    online: true,
    apollo_installed: true,
    apollo_running: true,
    sudovda_installed: true,
    privacy_supported: true,
    privacy_modes: ["virtual_exclusive", "capture_exempt_curtain", "none", "invalid", "virtual_exclusive"],
    privacy_active: true,
    privacy_mode: "virtual_exclusive",
    privacy_warning: "  实体显示器检测到意外复亮，请检查连接  ",
  });

  assert.equal(card.machine_id, "dev-mac");
  assert.equal(card.display_name, "主力剪辑机");
  assert.equal(card.name, "主力剪辑机 · MAC-STUDIO");
  assert.equal(card.privacy_supported, true);
  assert.deepEqual(card.privacy_modes, ["virtual_exclusive", "capture_exempt_curtain"]);
  assert.equal(card.privacy_active, true);
  assert.equal(card.privacy_mode, "virtual_exclusive");
  assert.equal(card.privacy_warning, "实体显示器检测到意外复亮，请检查连接");

  // When privacy_supported is omitted, derive from privacy_modes; preserve non-canonical machine_id as-is
  const derivedSupported = normalizeRemoteDeviceCard({
    device_id: "dev_lab_02",
    machine_id: "train-gpu-2",
    online: true,
    privacy_modes: ["capture_exempt_curtain"],
    privacy_active: false,
    privacy_mode: "unknown_mode",
    privacy_warning: "   ",
  });
  assert.equal(derivedSupported.name, "train-gpu-2");
  assert.equal(derivedSupported.display_name, undefined);
  assert.equal(derivedSupported.privacy_supported, true);
  assert.deepEqual(derivedSupported.privacy_modes, ["capture_exempt_curtain"]);
  assert.equal(derivedSupported.privacy_active, false);
  assert.equal(derivedSupported.privacy_mode, "none");
  assert.equal(derivedSupported.privacy_warning, null);

  const unsupported = normalizeRemoteDeviceCard({
    device_id: "dev_linux_03",
    machine_id: "dev_box",
    online: true,
    privacy_modes: [],
  });
  assert.equal(unsupported.name, "dev_box");
  assert.equal(unsupported.privacy_supported, false);
  assert.deepEqual(unsupported.privacy_modes, []);
  assert.equal(unsupported.privacy_active, false);
  assert.equal(unsupported.privacy_mode, "none");
  assert.equal(unsupported.privacy_warning, null);
});

test("sanitizeRemotePrefs and privacy helpers normalize and format privacy_mode safely", () => {
  assert.equal(DEFAULT_REMOTE_PREFS.privacy_mode, "none");

  assert.equal(sanitizeRemotePrefs({}).privacy_mode, "none");
  assert.equal(sanitizeRemotePrefs({ privacy_mode: "auto" }).privacy_mode, "auto");
  assert.equal(
    sanitizeRemotePrefs({ privacy_mode: "virtual_exclusive" }).privacy_mode,
    "virtual_exclusive"
  );
  assert.equal(
    sanitizeRemotePrefs({ privacy_mode: "capture_exempt_curtain" }).privacy_mode,
    "capture_exempt_curtain"
  );
  assert.equal(
    sanitizeRemotePrefs({ privacy_mode: "invalid_mode" as unknown as "none" }).privacy_mode,
    "none"
  );

  assert.equal(normalizeRemotePrivacyMode("virtual_exclusive"), "virtual_exclusive");
  assert.equal(normalizeRemotePrivacyMode("capture_exempt_curtain"), "capture_exempt_curtain");
  assert.equal(normalizeRemotePrivacyMode("auto"), "none");
  assert.equal(normalizeRemotePrivacyMode(undefined), "none");

  assert.equal(normalizeRemotePrivacyPrefMode("auto"), "auto");
  assert.equal(normalizeRemotePrivacyPrefMode("virtual_exclusive"), "virtual_exclusive");
  assert.equal(normalizeRemotePrivacyPrefMode("capture_exempt_curtain"), "capture_exempt_curtain");
  assert.equal(normalizeRemotePrivacyPrefMode("none"), "none");
  assert.equal(normalizeRemotePrivacyPrefMode("bogus"), "none");

  assert.equal(formatRemotePrivacyModeLabel("auto"), "自动优选黑屏");
  assert.equal(formatRemotePrivacyModeLabel("virtual_exclusive"), "硬件真熄屏");
  assert.equal(formatRemotePrivacyModeLabel("capture_exempt_curtain"), "纯黑幕布");
  assert.equal(formatRemotePrivacyModeLabel("none"), "关闭");
  assert.equal(formatRemotePrivacyModeLabel(undefined), "关闭");
});

test("parseCatLinkPairingInput uses multi-cloud fallback label without legacy dual-cloud wording", () => {
  const parsed = parseCatLinkPairingInput(
    JSON.stringify({
      auth_token: "tok_multi_cloud_1",
      cloud_nodes: [
        {
          cert_sha256: "a".repeat(64),
          endpoints: [{ host: "198.51.100.25", port: 443 }],
        },
      ],
    })
  );
  assert.equal(parsed.endpoints.length, 1);
  assert.equal(parsed.endpoints[0].label, "云阵列443");
  assert.equal(parsed.endpoints[0].label?.includes("双云"), false);
});

test("resolveEffectivePrivacyPrefMode preserves virtual_exclusive on SudoVDA hosts and downgrades safely elsewhere", () => {
  const sudoVdaViaModes = {
    privacy_supported: true,
    privacy_modes: ["virtual_exclusive", "capture_exempt_curtain"] as Array<
      "virtual_exclusive" | "capture_exempt_curtain"
    >,
    sudovda_installed: false,
  };
  const sudoVdaViaFlag = {
    privacy_supported: true,
    privacy_modes: [],
    sudovda_installed: true,
  };
  const curtainOnlyHost = {
    privacy_supported: true,
    privacy_modes: ["capture_exempt_curtain"] as Array<"capture_exempt_curtain">,
    sudovda_installed: false,
  };
  const noSudoVdaDefaultHost = {
    privacy_supported: true,
    sudovda_installed: false,
  };
  const virtualOnlyHost = {
    privacy_supported: true,
    privacy_modes: ["virtual_exclusive"] as Array<"virtual_exclusive">,
    sudovda_installed: true,
  };
  const unsupportedHost = {
    privacy_supported: false,
    privacy_modes: ["virtual_exclusive", "capture_exempt_curtain"] as Array<
      "virtual_exclusive" | "capture_exempt_curtain"
    >,
    sudovda_installed: true,
  };

  assert.equal(deviceSupportsVirtualExclusivePrivacy(sudoVdaViaModes), true);
  assert.equal(deviceSupportsVirtualExclusivePrivacy(sudoVdaViaFlag), true);
  assert.equal(deviceSupportsVirtualExclusivePrivacy(curtainOnlyHost), false);
  assert.equal(deviceSupportsVirtualExclusivePrivacy(noSudoVdaDefaultHost), false);
  assert.equal(deviceSupportsVirtualExclusivePrivacy(unsupportedHost), false);

  assert.equal(deviceSupportsCurtainPrivacy(curtainOnlyHost), true);
  assert.equal(deviceSupportsCurtainPrivacy(noSudoVdaDefaultHost), true);
  assert.equal(deviceSupportsCurtainPrivacy(virtualOnlyHost), false);
  assert.equal(deviceSupportsCurtainPrivacy(unsupportedHost), false);

  // SudoVDA host keeps virtual_exclusive
  assert.equal(resolveEffectivePrivacyPrefMode("virtual_exclusive", sudoVdaViaModes), "virtual_exclusive");
  assert.equal(resolveEffectivePrivacyPrefMode("virtual_exclusive", sudoVdaViaFlag), "virtual_exclusive");
  assert.equal(resolveEffectivePrivacyPrefMode("auto", sudoVdaViaModes), "auto");

  // Non-SudoVDA host automatically downgrades virtual_exclusive to capture_exempt_curtain
  assert.equal(
    resolveEffectivePrivacyPrefMode("virtual_exclusive", curtainOnlyHost),
    "capture_exempt_curtain"
  );
  assert.equal(
    resolveEffectivePrivacyPrefMode("virtual_exclusive", noSudoVdaDefaultHost),
    "capture_exempt_curtain"
  );

  // Virtual-only host downgrades curtain preference to virtual_exclusive
  assert.equal(
    resolveEffectivePrivacyPrefMode("capture_exempt_curtain", virtualOnlyHost),
    "virtual_exclusive"
  );

  // Unsupported or missing device always forces "none"
  assert.equal(resolveEffectivePrivacyPrefMode("virtual_exclusive", unsupportedHost), "none");
  assert.equal(resolveEffectivePrivacyPrefMode("capture_exempt_curtain", unsupportedHost), "none");
  assert.equal(resolveEffectivePrivacyPrefMode("auto", unsupportedHost), "none");
  assert.equal(resolveEffectivePrivacyPrefMode("virtual_exclusive", null), "none");
  assert.equal(resolveEffectivePrivacyPrefMode("none", sudoVdaViaModes), "none");
});

test("formatRemotePrivacyWarning and isCriticalPrivacyAlert translate English codes and classify criticality", () => {
  const criticalCodes = [
    "physical_display_active",
    "escaped_by_hotkey",
    "watchdog_timeout",
    "curtain_exited",
    "curtain_failed",
    "privacy_lost",
  ] as const;

  for (const code of criticalCodes) {
    const formatted = formatRemotePrivacyWarning(code);
    assert.ok(formatted, `${code} must produce a non-empty Chinese warning`);
    assert.notEqual(formatted, code, `${code} must not leak raw English code`);
    assert.equal(formatted.includes(code), false, `${code} must be fully translated`);
    assert.equal(isCriticalPrivacyAlert(code), true, `${code} must be classified as critical`);
    assert.equal(
      isCriticalPrivacyAlert(`  ${code.toUpperCase()}  `),
      true,
      `case/whitespace variant of ${code} must be critical`
    );
    assert.equal(
      isCriticalPrivacyAlert(formatted),
      true,
      `translated Chinese warning for ${code} must remain critical`
    );
  }

  // privacy_lost=true must trigger fallback Chinese warning and critical severity even with empty raw warning
  const lostFallback = formatRemotePrivacyWarning(null, true);
  assert.ok(lostFallback && lostFallback.includes("复亮"));
  assert.equal(isCriticalPrivacyAlert(null, true), true);
  assert.equal(isCriticalPrivacyAlert("   ", true), true);

  // Non-critical warnings stay non-critical (yellow downgrade notice)
  const sudoVdaMsg = formatRemotePrivacyWarning("sudovda_required");
  assert.ok(sudoVdaMsg && sudoVdaMsg.includes("SudoVDA"));
  assert.equal(isCriticalPrivacyAlert("sudovda_required"), false);
  assert.equal(isCriticalPrivacyAlert(sudoVdaMsg), false);

  const benignDowngrade = "目标电脑未安装虚拟显示器驱动，已自动降级为纯黑幕布";
  assert.equal(formatRemotePrivacyWarning(benignDowngrade), benignDowngrade);
  assert.equal(isCriticalPrivacyAlert(benignDowngrade), false);

  // Empty inputs produce null / false
  assert.equal(formatRemotePrivacyWarning(null), null);
  assert.equal(formatRemotePrivacyWarning("   "), null);
  assert.equal(isCriticalPrivacyAlert(null), false);
  assert.equal(isCriticalPrivacyAlert("   "), false);
});

test("normalizeRemotePrepareResponse parses recommended_app_name and translates privacy_warning codes", () => {
  const withCode = normalizeRemotePrepareResponse({
    session_id: "sess_privacy_1",
    ticket: "tkt_1",
    device_id: "dev_win_1",
    host_name: "WORKSTATION",
    paired: true,
    display_mode: "primary",
    width: 1920,
    height: 1080,
    fps: 120,
    bitrate_kbps: 30_000,
    privacy_active: true,
    privacy_mode: "virtual_exclusive",
    privacy_warning: "physical_display_active",
    recommended_app_name: "  Desktop (Virtual Privacy)  ",
  });

  assert.equal(withCode.recommended_app_name, "Desktop (Virtual Privacy)");
  assert.equal(withCode.privacy_active, true);
  assert.equal(withCode.privacy_mode, "virtual_exclusive");
  assert.ok(withCode.privacy_warning && withCode.privacy_warning.includes("复亮"));
  assert.equal(withCode.privacy_warning?.includes("physical_display_active"), false);
  assert.equal(isCriticalPrivacyAlert(withCode.privacy_warning), true);

  // Fallback warning alias + blank recommended_app_name normalization
  const withAlias = normalizeRemotePrepareResponse({
    session_id: "sess_privacy_2",
    ticket: "tkt_2",
    device_id: "dev_win_2",
    host_name: "LAPTOP",
    paired: true,
    privacy_active: true,
    privacy_mode: "capture_exempt_curtain",
    warning: "escaped_by_hotkey",
    recommended_app_name: "   ",
  });

  assert.equal(withAlias.recommended_app_name, null);
  assert.equal(withAlias.privacy_mode, "capture_exempt_curtain");
  assert.ok(withAlias.privacy_warning && withAlias.privacy_warning.includes("逃生热键"));
  assert.equal(withAlias.privacy_warning?.includes("escaped_by_hotkey"), false);
  assert.equal(isCriticalPrivacyAlert(withAlias.privacy_warning), true);

  const withoutExtras = normalizeRemotePrepareResponse({
    session_id: "sess_privacy_3",
    ticket: "tkt_3",
    device_id: "dev_win_3",
    host_name: "HOST3",
    paired: true,
  });
  assert.equal(withoutExtras.recommended_app_name, null);
  assert.equal(withoutExtras.privacy_warning, null);
});

test("CatLinkGatewayClient.toggleRemotePrivacy handles unsupported, 404 error codes, and warning aliases accurately", async () => {
  ensureExtensionlessTsHook();
  const { CatLinkGatewayClient } = await import("../api/client.ts");
  const client = new CatLinkGatewayClient(createTestProfile());

  // 1. HTTP 200 { ok: true, data: { supported: false } } must NOT return false-positive ok: true
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            supported: false,
            device_id: "dev_old_1",
            message: "该主机未开启隐私黑屏能力",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.toggleRemotePrivacy({
        device_id: "dev_old_1",
        enabled: true,
        mode: "capture_exempt_curtain",
      });
      assert.equal(res.ok, false);
      assert.equal(res.supported, false);
      assert.equal(res.privacy_active, false);
      assert.equal(res.privacy_mode, "none");
      assert.equal(res.error, "该主机未开启隐私黑屏能力");
    }
  );

  // 1b. HTTP 200 { ok: true, data: { privacy_supported: false } } also returns ok: false, supported: false
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: { privacy_supported: false },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.toggleRemotePrivacy({
        device_id: "dev_linux_1",
        enabled: true,
        mode: "capture_exempt_curtain",
      });
      assert.equal(res.ok, false);
      assert.equal(res.supported, false);
      assert.equal(res.privacy_active, false);
      assert.equal(res.privacy_mode, "none");
    }
  );

  // 2. HTTP 404 DEVICE_NOT_FOUND must keep supported: true (target offline/missing, NOT old gateway)
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: "DEVICE_NOT_FOUND",
          error_message: "Unknown remote device: dev_gone",
        }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.toggleRemotePrivacy({
        device_id: "dev_gone",
        enabled: true,
        mode: "capture_exempt_curtain",
      });
      assert.equal(res.ok, false);
      assert.equal(res.supported, true);
      assert.equal(res.privacy_active, false);
      assert.equal(res.privacy_mode, "none");
      assert.match(res.error || "", /Unknown remote device/);
    }
  );

  // 3. HTTP 404 generic NOT_FOUND must return supported: false
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: "NOT_FOUND",
          error_message: "Not Found",
        }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.toggleRemotePrivacy({
        device_id: "dev_legacy",
        enabled: true,
        mode: "capture_exempt_curtain",
      });
      assert.equal(res.ok, false);
      assert.equal(res.supported, false);
      assert.equal(res.privacy_active, false);
      assert.equal(res.privacy_mode, "none");
      assert.ok(res.error && res.error.includes("尚未升级"));
    }
  );

  // 4. HTTP 200 with warning alias translates English code to Chinese and sends expected request payload
  let capturedBody: Record<string, unknown> | null = null;
  await withStubbedFetch(
    async (_input, init) => {
      capturedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            device_id: "dev_curtain_1",
            privacy_active: true,
            privacy_mode: "capture_exempt_curtain",
            warning: "watchdog_timeout",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    async () => {
      const res = await client.toggleRemotePrivacy({
        device_id: "dev_curtain_1",
        enabled: true,
        mode: "capture_exempt_curtain",
      });
      assert.deepEqual(capturedBody, {
        enabled: true,
        device_id: "dev_curtain_1",
        mode: "capture_exempt_curtain",
      });
      assert.equal(res.ok, true);
      assert.equal(res.supported, true);
      assert.equal(res.privacy_active, true);
      assert.equal(res.privacy_mode, "capture_exempt_curtain");
      assert.ok(res.privacy_warning && res.privacy_warning.includes("心跳超时"));
      assert.equal(res.privacy_warning?.includes("watchdog_timeout"), false);
      assert.equal(isCriticalPrivacyAlert(res.privacy_warning), true);
    }
  );

  // 5. HTTP 200 with nested ok: false returns ok: false, supported: true
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            ok: false,
            error_message: "curtain window init failed",
            privacy_active: false,
            privacy_mode: "none",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.toggleRemotePrivacy({
        device_id: "dev_curtain_1",
        enabled: false,
        mode: "none",
      });
      assert.equal(res.ok, false);
      assert.equal(res.supported, true);
      assert.equal(res.error, "curtain window init failed");
    }
  );
});

test("resolveRemotePrivacyStateWarning suppresses benign lifecycle reasons and translates genuine alerts", () => {
  const benignReasons = [
    "session_stopped",
    "session_pruned",
    "idle_reclaimed",
    "warmup_reclaimed",
    "disabled",
    "manual_disable",
    "manual_enable",
    "session_prepare",
    "session_prepare_none",
    "enabled_virtual_exclusive",
    "enabled_curtain",
    "physical_display_dark",
  ];
  for (const reason of benignReasons) {
    assert.equal(
      resolveRemotePrivacyStateWarning({
        privacy_lost: false,
        privacy_warning: null,
        warning: null,
        reason,
      }),
      null,
      `Benign reason "${reason}" must never trigger a privacy downgrade banner`
    );
    assert.equal(isKnownPrivacyWarningCode(reason), false);
  }

  // Genuine alert codes in reason still surface friendly Chinese warnings
  const physicalLit = resolveRemotePrivacyStateWarning({
    privacy_lost: true,
    reason: "physical_display_active",
  });
  assert.ok(physicalLit && physicalLit.includes("物理屏已意外复亮"));

  const hotkey = resolveRemotePrivacyStateWarning({
    privacy_lost: false,
    reason: "escaped_by_hotkey",
  });
  assert.ok(hotkey && hotkey.includes("逃生热键"));

  const reconnect = resolveRemotePrivacyStateWarning({
    privacy_lost: false,
    reason: "reconnect_required",
  });
  assert.ok(reconnect && reconnect.includes("重新进入桌面"));

  // privacy_lost=true with empty reason falls back to default alert
  const lostFallback = resolveRemotePrivacyStateWarning({
    privacy_lost: true,
    reason: null,
  });
  assert.ok(lostFallback && lostFallback.includes("物理屏已意外复亮"));

  // Explicit warning always wins over benign reason
  const explicitWarn = resolveRemotePrivacyStateWarning({
    privacy_lost: false,
    privacy_warning: "curtain_failed",
    reason: "session_prepare",
  });
  assert.ok(explicitWarn && explicitWarn.includes("未能创建纯黑幕布"));
});
