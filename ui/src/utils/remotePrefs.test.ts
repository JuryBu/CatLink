import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_REMOTE_PREFS,
  estimateBandwidthMbPerMin,
  formatBitrateMbps,
  groupRemoteDevices,
  mapTransportForGateway,
  normalizeRemoteDeviceCard,
  normalizeRemotePrepareResponse,
  resolveEffectiveBitrateKbps,
  sanitizeRemotePrefs,
} from "./remotePrefs.ts";

test("sanitizeRemotePrefs clamps invalid values and unlocks 120/144fps + 80Mbps custom bitrate", () => {
  const valid = sanitizeRemotePrefs({
    fps: 144,
    quality_preset: "custom",
    custom_bitrate_kbps: 65_000,
    display_mode: "virtual_20_9",
    rail_dock: "left",
  });
  assert.equal(valid.fps, 144);
  assert.equal(valid.custom_bitrate_kbps, 65_000);
  assert.equal(valid.display_mode, "virtual_20_9");
  assert.equal(valid.rail_dock, "left");

  const clamped = sanitizeRemotePrefs({
    fps: 999 as unknown as 120,
    custom_bitrate_kbps: 200_000,
    custom_width: 100,
    custom_height: 100,
  });
  assert.equal(clamped.fps, DEFAULT_REMOTE_PREFS.fps);
  assert.equal(clamped.custom_bitrate_kbps, 80_000);
  assert.equal(clamped.custom_width, 640);
  assert.equal(clamped.custom_height, 480);
});

test("sanitizeRemotePrefs preserves and validates gesture & auto-keyboard preferences", () => {
  assert.equal(DEFAULT_REMOTE_PREFS.single_finger_drag_mode, "pan_screen");
  assert.equal(DEFAULT_REMOTE_PREFS.double_tap_drag_mode, "left_hold_drag");
  assert.equal(DEFAULT_REMOTE_PREFS.auto_keyboard_on_input, true);
  assert.equal(DEFAULT_REMOTE_PREFS.long_press_drag_enabled, true);

  const customized = sanitizeRemotePrefs({
    touch_mode: "trackpad",
    single_finger_drag_mode: "left_drag",
    double_tap_drag_mode: "off",
    auto_keyboard_on_input: false,
    long_press_drag_enabled: false,
    transport_pref: "relay_443",
  });
  assert.equal(customized.touch_mode, "trackpad");
  assert.equal(customized.single_finger_drag_mode, "left_drag");
  assert.equal(customized.double_tap_drag_mode, "off");
  assert.equal(customized.auto_keyboard_on_input, false);
  assert.equal(customized.long_press_drag_enabled, false);
  assert.equal(customized.transport_pref, "relay_443");

  const moveCursor = sanitizeRemotePrefs({
    single_finger_drag_mode: "move_cursor",
    double_tap_drag_mode: "left_hold_drag",
  });
  assert.equal(moveCursor.single_finger_drag_mode, "move_cursor");
  assert.equal(moveCursor.double_tap_drag_mode, "left_hold_drag");

  // Invalid / legacy missing values fall back safely to defaults
  const fallback = sanitizeRemotePrefs({
    single_finger_drag_mode: "invalid_mode" as unknown as "pan_screen",
    double_tap_drag_mode: "right_drag" as unknown as "left_hold_drag",
    auto_keyboard_on_input: "yes" as unknown as boolean,
    long_press_drag_enabled: 0 as unknown as boolean,
  });
  assert.equal(fallback.single_finger_drag_mode, "pan_screen");
  assert.equal(fallback.double_tap_drag_mode, "left_hold_drag");
  assert.equal(fallback.auto_keyboard_on_input, true);
  assert.equal(fallback.long_press_drag_enabled, true);

  const legacyEmpty = sanitizeRemotePrefs({});
  assert.equal(legacyEmpty.single_finger_drag_mode, "pan_screen");
  assert.equal(legacyEmpty.double_tap_drag_mode, "left_hold_drag");
  assert.equal(legacyEmpty.auto_keyboard_on_input, true);
  assert.equal(legacyEmpty.long_press_drag_enabled, true);
});

test("resolveEffectiveBitrateKbps protects 5G TCP 443 relay ceiling while allowing full LAN bitrate", () => {
  const rawPrefs = sanitizeRemotePrefs({ quality_preset: "custom", custom_bitrate_kbps: 60_000 });
  assert.equal(resolveEffectiveBitrateKbps(rawPrefs, "lan"), 60_000);
  assert.equal(resolveEffectiveBitrateKbps(rawPrefs, "p2p"), 25_000);
  assert.equal(resolveEffectiveBitrateKbps(rawPrefs, "relay_443"), 20_000);

  const autoPrefs = sanitizeRemotePrefs({ quality_preset: "auto" });
  assert.equal(resolveEffectiveBitrateKbps(autoPrefs, "relay_443"), 10_000);

  const smoothPrefs = sanitizeRemotePrefs({ quality_preset: "smooth_2m" });
  assert.equal(smoothPrefs.quality_preset, "smooth_2m");
  assert.equal(resolveEffectiveBitrateKbps(smoothPrefs, "relay_443"), 2_000);
  assert.equal(resolveEffectiveBitrateKbps(smoothPrefs, "lan"), 2_000);

  const lowCustom = sanitizeRemotePrefs({ quality_preset: "custom", custom_bitrate_kbps: 1_500 });
  assert.equal(lowCustom.custom_bitrate_kbps, 1_500);
  assert.equal(resolveEffectiveBitrateKbps(lowCustom, "relay_443"), 1_500);
  assert.equal(formatBitrateMbps(1_000), "1");
  assert.equal(formatBitrateMbps(1_500), "1.5");
  assert.equal(formatBitrateMbps(2_000), "2");
  assert.equal(formatBitrateMbps(45_000), "45");

  assert.equal(estimateBandwidthMbPerMin(8_000), 59);
  assert.equal(estimateBandwidthMbPerMin(30_000), 220);
});

test("groupRemoteDevices splits online and offline hosts cleanly", () => {
  const grouped = groupRemoteDevices([
    { device_id: "b", machine_id: "training", name: "训练机", online: false },
    { device_id: "a", machine_id: "development", name: "开发机", online: true },
  ]);
  assert.equal(grouped.online.length, 1);
  assert.equal(grouped.online[0].device_id, "a");
  assert.equal(grouped.offline.length, 1);
  assert.equal(grouped.offline[0].device_id, "b");
});

test("normalizeRemoteDeviceCard and normalizeRemotePrepareResponse align with Bridge v1.6 schema", () => {
  const card = normalizeRemoteDeviceCard({
    device_id: "dev_development",
    machine_id: "development",
    hostname: "DEV-HOST",
    os: "Windows 10.0.26100",
    online: true,
    apollo_installed: true,
    apollo_running: false,
    apollo_ports: { http: 47989, https: 47984 },
    gpus: ["AMD Radeon(TM) Graphics", "NVIDIA GeForce RTX Desktop GPU"],
    gpu_encoders: ["amf", "nvenc"],
    displays: [{ id: "\\\\.\\DISPLAY1", name: "Primary", primary: true, width: 2560, height: 1600, refresh_hz: 120 }],
    lan_ips: ["198.51.100.18"],
    active_sessions: [{ session_id: "rsess_1", created_at_ms: 1700000000000 }],
    wallpaper_etag: "abc123",
    wallpaper_url: "/api/v1/remote/devices/dev_development/wallpaper",
    wallpaper_thumb_b64: "UklGRg==",
  });
  assert.equal(card.name, "开发机 · DEV-HOST");
  assert.equal(card.apollo_http_port, 47989);
  assert.equal(card.apollo_https_port, 47984);
  assert.equal(card.lan_hosts?.[0], "198.51.100.18");
  assert.equal(card.active_session?.session_id, "rsess_1");
  assert.equal(card.wallpaper_b64, "UklGRg==");
  assert.ok(card.gpu_name?.includes("RTX Desktop"));

  assert.equal(mapTransportForGateway("relay_443"), "relay");
  assert.equal(mapTransportForGateway("p2p"), "relay");

  const prep = normalizeRemotePrepareResponse({
    session_id: "rsess_abc",
    device_id: "dev_development",
    ticket: "tok.sig",
    display_mode: "primary",
    width: 2560,
    height: 1600,
    fps: 120,
    bitrate_kbps: 30_000,
    apollo: { installed: true, running: true, ports: { http: 47989, https: 47984 } },
    pairing: { paired: true, auto_paired: true },
    relay_tunnel: { spawned: true, node_id: "relay-node-1", port: 443, sni: "catremote-v1.internal" },
    endpoints: {
      lan: [{ host: "198.51.100.18", ports: { http: 47989, https: 47984 } }],
      relay: {
        sni: "catremote-v1.internal",
        nodes: [
          {
            node_id: "relay-node-1",
            host: "203.0.113.10",
            port: 443,
            sni: "catremote-v1.internal",
            cert_sha256: "a".repeat(64),
          },
        ],
      },
    },
  });
  assert.equal(prep.paired, true);
  assert.equal(prep.pin_accepted, true);
  assert.equal(prep.lan_endpoints?.[0]?.host, "198.51.100.18");
  assert.equal(prep.lan_endpoints?.[0]?.https_port, 47984);
  assert.equal(prep.relay_endpoints?.[0]?.host, "203.0.113.10");
  assert.equal(prep.relay_endpoints?.[0]?.sni, "catremote-v1.internal");
  assert.equal(prep.relay_endpoints?.[0]?.cert_sha256, "a".repeat(64));
  assert.equal(prep.relay_tunnel?.spawned, true);
  assert.equal(prep.relay_tunnel?.node_id, "relay-node-1");
});
