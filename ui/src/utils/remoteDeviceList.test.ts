import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RemoteDeviceCard } from "../api/remoteTypes.ts";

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
import {
  computeWallpaperHydrationSignature,
  countExpectedOtherOnlineMachines,
  deriveDevicesEmptyBannerState,
  mergeRemoteDeviceLists,
  mergeRemoteDeviceWallpapers,
  needsInlineWallpaperHydration,
  normalizeOnlineMachinesKey,
} from "./remoteDeviceList.ts";

function makeDev(overrides: Partial<RemoteDeviceCard> = {}): RemoteDeviceCard {
  return {
    device_id: "dev_training",
    machine_id: "training",
    name: "训练机",
    online: true,
    remote_ready: true,
    apollo_installed: true,
    apollo_running: false,
    wallpaper_etag: "etag_v1",
    wallpaper_b64: null,
    ...overrides,
  };
}

test("mergeRemoteDeviceLists preserves cached wallpaper_b64 when etag matches and drops stale wallpaper on etag change", () => {
  const prev: RemoteDeviceCard[] = [
    makeDev({ device_id: "dev_training", wallpaper_etag: "etag_v1", wallpaper_b64: "UklGR_CACHED_V1" }),
    makeDev({ device_id: "dev_lab", machine_id: "lab", wallpaper_etag: "etag_old", wallpaper_b64: "UklGR_OLD" }),
  ];
  const incoming: RemoteDeviceCard[] = [
    makeDev({ device_id: "dev_training", wallpaper_etag: "etag_v1", wallpaper_b64: null, apollo_running: true }),
    makeDev({ device_id: "dev_lab", machine_id: "lab", wallpaper_etag: "etag_new", wallpaper_b64: null }),
    makeDev({ device_id: "development", machine_id: "development", is_fallback: true }),
  ];

  const merged = mergeRemoteDeviceLists(prev, incoming);
  assert.equal(merged.length, 2, "fallback cards must never enter real remote device list");
  assert.equal(merged[0].wallpaper_b64, "UklGR_CACHED_V1", "matching etag keeps cached wallpaper");
  assert.equal(merged[0].apollo_running, true, "fresher live state must take precedence");
  assert.equal(merged[1].wallpaper_b64, null, "changed etag must drop stale cached wallpaper");
});

test("mergeRemoteDeviceWallpapers only fills wallpaper_b64 without clobbering fresher live status or device set", () => {
  const prev: RemoteDeviceCard[] = [
    makeDev({
      device_id: "dev_training",
      apollo_running: true,
      privacy_active: true,
      wallpaper_etag: "etag_v2",
      wallpaper_b64: null,
    }),
  ];
  const hydrated: RemoteDeviceCard[] = [
    makeDev({
      device_id: "dev_training",
      apollo_running: false,
      privacy_active: false,
      wallpaper_etag: "etag_v2",
      wallpaper_b64: "UklGR_FRESH_V2",
    }),
    makeDev({
      device_id: "dev_removed_peer",
      machine_id: "ghost",
      wallpaper_etag: "etag_g",
      wallpaper_b64: "UklGR_GHOST",
    }),
  ];

  const next = mergeRemoteDeviceWallpapers(prev, hydrated);
  assert.equal(next.length, 1, "must not resurrect removed peers");
  assert.equal(next[0].wallpaper_b64, "UklGR_FRESH_V2");
  assert.equal(next[0].apollo_running, true, "must not downgrade live apollo_running");
  assert.equal(next[0].privacy_active, true, "must not downgrade live privacy_active");

  // Mismatched etag must be ignored
  const staleHydrate = mergeRemoteDeviceWallpapers(next, [
    makeDev({ device_id: "dev_training", wallpaper_etag: "etag_v1", wallpaper_b64: "UklGR_STALE" }),
  ]);
  assert.equal(staleHydrate, next, "mismatched etag returns original reference");
  assert.equal(staleHydrate[0].wallpaper_b64, "UklGR_FRESH_V2");
});

test("needsInlineWallpaperHydration only triggers on Android non-LAN for online devices with non-blank etag", () => {
  const missingWp = [makeDev({ wallpaper_etag: "etag_1", wallpaper_b64: null })];
  const alreadyHasWp = [makeDev({ wallpaper_etag: "etag_1", wallpaper_b64: "UklGR_OK" })];
  const offlineMissingWp = [makeDev({ online: false, wallpaper_etag: "etag_1", wallpaper_b64: null })];
  const blankEtag = [makeDev({ wallpaper_etag: "   ", wallpaper_b64: null })];

  assert.equal(needsInlineWallpaperHydration(missingWp, "tauri"), false);
  assert.equal(needsInlineWallpaperHydration(missingWp, "web"), false);
  assert.equal(needsInlineWallpaperHydration(missingWp, "android"), true);
  assert.equal(needsInlineWallpaperHydration(missingWp, "android", { androidLanConnected: true }), false);
  assert.equal(needsInlineWallpaperHydration(missingWp, "android", { androidLanConnected: false }), true);
  assert.equal(needsInlineWallpaperHydration(alreadyHasWp, "android"), false);
  assert.equal(needsInlineWallpaperHydration(offlineMissingWp, "android"), false);
  assert.equal(needsInlineWallpaperHydration(blankEtag, "android"), false);

  assert.equal(computeWallpaperHydrationSignature(missingWp), "dev_training:etag_1");
  assert.equal(computeWallpaperHydrationSignature(alreadyHasWp), "");
  assert.equal(computeWallpaperHydrationSignature(blankEtag), "");

  // Order-insensitive online machines set key
  assert.equal(
    normalizeOnlineMachinesKey(["training", "Development", "training"]),
    normalizeOnlineMachinesKey(["development", "training"])
  );
  assert.equal(normalizeOnlineMachinesKey([]), "");
});

test("countExpectedOtherOnlineMachines excludes local machine on desktop while keeping all on Android", () => {
  assert.equal(
    countExpectedOtherOnlineMachines(["development", "training"], {
      platform: "tauri",
      localMachineId: "development",
    }),
    1
  );
  assert.equal(
    countExpectedOtherOnlineMachines(["development", "DEVELOPMENT"], {
      platform: "tauri",
      localMachineId: "development",
    }),
    0
  );
  assert.equal(
    countExpectedOtherOnlineMachines(["development", "training"], {
      platform: "android",
      localMachineId: "development",
    }),
    2
  );
  assert.equal(
    countExpectedOtherOnlineMachines(undefined, { platform: "tauri", localMachineId: "development" }),
    0
  );
});

test("deriveDevicesEmptyBannerState never shows misleading 0-devices copy during loading, error, or known-online sync", () => {
  const loadingWithPeer = deriveDevicesEmptyBannerState({
    connected: true,
    loading: true,
    loadError: null,
    hasLocalHost: true,
    expectedOtherOnlineCount: 1,
  });
  assert.equal(loadingWithPeer.kind, "loading");
  assert.equal(loadingWithPeer.showRetry, false);
  assert.match(loadingWithPeer.message, /1 台其他在线设备/);

  const errState = deriveDevicesEmptyBannerState({
    connected: true,
    loading: false,
    loadError: "请求超时，请检查网络连接",
    hasLocalHost: true,
    expectedOtherOnlineCount: 1,
  });
  assert.equal(errState.kind, "error");
  assert.equal(errState.showRetry, true);
  assert.match(errState.message, /请求超时/);

  const knownOnlinePending = deriveDevicesEmptyBannerState({
    connected: true,
    loading: false,
    loadError: null,
    hasLocalHost: true,
    expectedOtherOnlineCount: 1,
  });
  assert.equal(knownOnlinePending.kind, "syncing_known_online");
  assert.equal(knownOnlinePending.showRetry, true);

  const disconnected = deriveDevicesEmptyBannerState({
    connected: false,
    loading: false,
    loadError: "stale timeout error",
    hasLocalHost: true,
    expectedOtherOnlineCount: 1,
  });
  assert.equal(disconnected.kind, "disconnected");
  assert.equal(disconnected.showRetry, false);
  assert.match(disconnected.message, /未连接网关/);

  const disconnectedLoading = deriveDevicesEmptyBannerState({
    connected: false,
    loading: true,
    loadError: null,
    hasLocalHost: true,
    expectedOtherOnlineCount: 1,
  });
  assert.equal(disconnectedLoading.kind, "loading");
  assert.doesNotMatch(disconnectedLoading.message, /云阵列已检测到/);

  const unsupported = deriveDevicesEmptyBannerState({
    connected: true,
    supported: false,
    loading: false,
    loadError: null,
    hasLocalHost: true,
    expectedOtherOnlineCount: 1,
  });
  assert.equal(unsupported.kind, "unsupported");
  assert.equal(unsupported.showRetry, false);
  assert.match(unsupported.message, /暂不支持/);

  const genuineEmpty = deriveDevicesEmptyBannerState({
    connected: true,
    loading: false,
    loadError: null,
    hasLocalHost: true,
    expectedOtherOnlineCount: 0,
  });
  assert.equal(genuineEmpty.kind, "empty");
  assert.equal(genuineEmpty.showRetry, false);
  assert.match(genuineEmpty.message, /暂未检测到其他在线设备/);
});

test("CatLinkGatewayClient.fetchRemoteDevices defaults to fast-path without include_wallpaper_b64 and preserves error/abort", async () => {
  ensureExtensionlessTsHook();
  const { CatLinkGatewayClient } = await import("../api/client.ts");
  const origFetch = globalThis.fetch;
  const seenUrls: string[] = [];

  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            devices: [
              {
                device_id: "dev_development",
                machine_id: "development",
                display_name: "开发机",
                online: true,
                uac_service_installed: true,
              },
              {
                device_id: "dev_training",
                machine_id: "training",
                display_name: "训练机",
                online: true,
                uac_service_installed: true,
                wallpaper_etag: "wp_t1",
                ...(url.includes("include_wallpaper_b64=1") ? { wallpaper_thumb_b64: "UklGR_TRAIN" } : {}),
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const client = new CatLinkGatewayClient({
      endpoints: [{ url: "http://127.0.0.1:19800", label: "local" }],
      auth_token: "test_token_123456",
      owner_peer_id: "P_owner",
      muted_entities: [],
      notifications_enabled: true,
    });

    const fast = await client.fetchRemoteDevices();
    assert.equal(fast.ok, true);
    assert.equal(fast.supported, true);
    assert.equal(fast.devices.length, 2);
    assert.equal(seenUrls[0], "http://127.0.0.1:19800/api/v1/remote/devices");
    assert.equal(fast.devices[1].wallpaper_b64, null);

    const refreshed = await client.fetchRemoteDevices(true);
    assert.equal(refreshed.ok, true);
    assert.equal(seenUrls[1], "http://127.0.0.1:19800/api/v1/remote/devices?refresh=1");

    const hydrated = await client.fetchRemoteDevices({ includeWallpaperB64: true });
    assert.equal(hydrated.ok, true);
    assert.equal(seenUrls[2], "http://127.0.0.1:19800/api/v1/remote/devices?include_wallpaper_b64=1");
    assert.equal(hydrated.devices[1].wallpaper_b64, "UklGR_TRAIN");

    const ac = new AbortController();
    ac.abort();
    const aborted = await client.fetchRemoteDevices({ signal: ac.signal });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.aborted, true);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: "TIMEOUT", error_message: "上游超时" }), {
        status: 504,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const failed = await client.fetchRemoteDevices();
    assert.equal(failed.supported, true);
    assert.equal(failed.ok, false);
    assert.match(failed.error || "", /上游超时/);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: "NOT_FOUND", error_message: "not found" }), {
        status: 404,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const unsupported = await client.fetchRemoteDevices();
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.ok, false);

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: "METHOD_NOT_ALLOWED", error_message: "405" }), {
        status: 405,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;
    const unsupported405 = await client.fetchRemoteDevices();
    assert.equal(unsupported405.supported, false);
    assert.equal(unsupported405.ok, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("v0.9.19 lockscreen_rescue and prelogon_rescue_installed propagate cleanly and skip wallpaper fetches", async () => {
  ensureExtensionlessTsHook();
  const { CatLinkGatewayClient } = await import("../api/client.ts");
  const {
    deviceSupportsCurtainPrivacy,
    deviceSupportsVirtualExclusivePrivacy,
    normalizeRemoteDeviceCard,
    resolveEffectivePrivacyPrefMode,
    resolveEffectiveRemoteDevices,
  } = await import("./remotePrefs.ts");
  const { applyStatusToMachinePresence, INITIAL_MACHINE_PRESENCE_STATE } = await import("./machinePresence.ts");
  const { canDeviceOpenTerminal } = await import("./remoteTerminal.ts");
  const origFetch = globalThis.fetch;

  const rescueCard = normalizeRemoteDeviceCard({
    device_id: "dev_training",
    machine_id: "training",
    display_name: "训练机",
    online: true,
    remote_ready: true,
    uac_service_installed: true,
    lockscreen_rescue: true,
    prelogon_rescue_installed: true,
    privacy_modes: ["virtual_exclusive", "capture_exempt_curtain"],
    privacy_active: true,
    privacy_mode: "virtual_exclusive",
    wallpaper_etag: "stale_etag_should_be_ignored",
    wallpaper_url: null,
  });
  assert.equal(rescueCard.lockscreen_rescue, true);
  assert.equal(rescueCard.prelogon_rescue_installed, true);
  // P1-1: lockscreen_rescue forces privacy unsupported & mode "none" even if stale fields arrive
  assert.equal(rescueCard.privacy_supported, false);
  assert.equal(rescueCard.privacy_active, false);
  assert.equal(rescueCard.privacy_mode, "none");
  assert.equal(deviceSupportsVirtualExclusivePrivacy(rescueCard), false);
  assert.equal(deviceSupportsCurtainPrivacy(rescueCard), false);
  assert.equal(resolveEffectivePrivacyPrefMode("auto", rescueCard), "none");
  assert.equal(resolveEffectivePrivacyPrefMode("virtual_exclusive", rescueCard), "none");
  // P1-2: terminal hidden on lockscreen rescue unless explicitly terminal_supported === true
  assert.equal(canDeviceOpenTerminal(rescueCard), false);
  assert.equal(canDeviceOpenTerminal({ ...rescueCard, terminal_supported: true }), true);

  // P1-2: mergeRemoteDeviceLists and mergeRemoteDeviceWallpapers clear & reject stale wallpaper on lockscreen rescue
  const prevNormal = normalizeRemoteDeviceCard({
    device_id: "dev_training",
    machine_id: "training",
    display_name: "训练机",
    online: true,
    wallpaper_etag: "stale_etag_should_be_ignored",
    wallpaper_b64: "OLD_WALLPAPER_B64",
  });
  const mergedToRescue = mergeRemoteDeviceLists([prevNormal], [rescueCard]);
  assert.equal(mergedToRescue[0].wallpaper_b64, null);
  assert.equal(mergedToRescue[0].wallpaper_url, null);
  const afterLateWp = mergeRemoteDeviceWallpapers(mergedToRescue, [prevNormal]);
  assert.equal(afterLateWp[0].wallpaper_b64, null);

  // P1-2: machinePresence preserves OnlineBridgePeer.lockscreen_rescue and fallback cards inherit it
  const presence = applyStatusToMachinePresence(
    INITIAL_MACHINE_PRESENCE_STATE,
    {
      peer_id: "P_dev",
      machine_id: "development",
      epoch: 1,
      subscribed_entities: [],
      nodes: [],
      online_machines: ["development", "training"],
      online_peers: [
        { peer_id: "P_train_rescue", machine_id: "training", lockscreen_rescue: true },
      ],
    },
    "lan_ws"
  );
  const trainingPeer = presence.onlinePeers.find((p) => p.machine_id === "training");
  assert.equal(trainingPeer?.lockscreen_rescue, true);
  const fallbackCards = resolveEffectiveRemoteDevices([], "training", true, presence.onlinePeers);
  assert.equal(fallbackCards[0]?.lockscreen_rescue, true);
  assert.equal(fallbackCards[0]?.privacy_supported, false);

  // Android 5G must NOT attempt inline wallpaper hydration for lockscreen rescue hosts
  assert.equal(needsInlineWallpaperHydration([rescueCard], "android"), false);
  assert.equal(computeWallpaperHydrationSignature([rescueCard]), "");

  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/v1/bootstrap")) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              protocol_version: "1.0",
              bridge_name: "CatLink-Bridge",
              bridge_version: "3.1.11",
              machine_id: "development",
              lockscreen_rescue: false,
              prelogon_rescue_installed: true,
              capabilities: { prelogon_rescue_v1: true },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true, data: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const client = new CatLinkGatewayClient({
      endpoints: [{ url: "http://127.0.0.1:19800", label: "local" }],
      auth_token: "test_token_123456",
      owner_peer_id: "P_owner",
      muted_entities: [],
      notifications_enabled: true,
    });

    assert.equal(client.buildRemoteWallpaperUrl(rescueCard), null);
    const boot = await client.fetchBootstrapCapabilities(true);
    assert.equal(boot.lockscreen_rescue, false);
    assert.equal(boot.prelogon_rescue_installed, true);
    assert.equal(boot.capabilities?.prelogon_rescue_v1, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("fetchBootstrapCapabilities sanitizes v3.1.14 owner_outbound_limits and preserves large_outbound_attachments_v1", async () => {
  ensureExtensionlessTsHook();
  const { CatLinkGatewayClient } = await import("../api/client.ts");
  const origFetch = globalThis.fetch;
  try {
    let payloadToReturn: Record<string, unknown> = {
      protocol_version: "1.0",
      bridge_name: "CatLink-Bridge",
      bridge_version: "3.1.14",
      capabilities: {
        large_outbound_attachments_v1: true,
        origin_rehydrate_v1: true,
      },
      owner_outbound_limits: {
        max_attachments: 32,
        max_single_bytes: 4 * 1024 * 1024 * 1024,
        max_total_bytes: 8 * 1024 * 1024 * 1024,
        direct_origin_threshold_bytes: 64 * 1024 * 1024,
      },
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, data: payloadToReturn }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const client = new CatLinkGatewayClient({
      endpoints: [{ url: "http://127.0.0.1:19800", label: "local" }],
      auth_token: "test_token_123456",
      owner_peer_id: "P_owner",
      muted_entities: [],
      notifications_enabled: true,
    });

    const validBoot = await client.fetchBootstrapCapabilities(true);
    assert.equal(validBoot.capabilities?.large_outbound_attachments_v1, true);
    assert.deepEqual(validBoot.owner_outbound_limits, {
      max_attachments: 32,
      max_single_bytes: 4 * 1024 * 1024 * 1024,
      max_total_bytes: 8 * 1024 * 1024 * 1024,
      direct_origin_threshold_bytes: 64 * 1024 * 1024,
    });

    // Bridge v3.1.14 alias compatibility: max_file_bytes maps to max_single_bytes
    payloadToReturn = {
      protocol_version: "1.0",
      bridge_name: "CatLink-Bridge",
      bridge_version: "3.1.14",
      capabilities: { large_outbound_attachments_v1: true },
      owner_outbound_limits: {
        max_attachments: 32,
        max_file_bytes: 4 * 1024 * 1024 * 1024,
        max_total_bytes: 8 * 1024 * 1024 * 1024,
        direct_origin_threshold_bytes: 64 * 1024 * 1024,
      },
    };
    const aliasBoot = await client.fetchBootstrapCapabilities(true);
    assert.equal(aliasBoot.owner_outbound_limits?.max_single_bytes, 4 * 1024 * 1024 * 1024);

    // Reject fractional (<1), zero, negative, non-finite, and malformed payloads
    payloadToReturn = {
      protocol_version: "1.0",
      bridge_name: "CatLink-Bridge",
      bridge_version: "3.1.14",
      capabilities: { large_outbound_attachments_v1: true },
      owner_outbound_limits: {
        max_attachments: 0.5,
        max_single_bytes: -100,
        max_total_bytes: "8589934592",
        direct_origin_threshold_bytes: 0,
      },
    };
    const invalidBoot = await client.fetchBootstrapCapabilities(true);
    assert.equal(invalidBoot.owner_outbound_limits, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});
