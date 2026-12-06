import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_REMOTE_PREFS,
  estimateBandwidthMbPerMin,
  groupRemoteDevices,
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
  });
  assert.equal(clamped.fps, DEFAULT_REMOTE_PREFS.fps);
  assert.equal(clamped.custom_bitrate_kbps, 80_000);
  assert.equal(clamped.custom_width, 640);
});

test("resolveEffectiveBitrateKbps protects 5G TCP 443 relay ceiling while allowing full LAN bitrate", () => {
  const rawPrefs = sanitizeRemotePrefs({ quality_preset: "custom", custom_bitrate_kbps: 60_000 });
  assert.equal(resolveEffectiveBitrateKbps(rawPrefs, "lan"), 60_000);
  assert.equal(resolveEffectiveBitrateKbps(rawPrefs, "p2p"), 25_000);
  assert.equal(resolveEffectiveBitrateKbps(rawPrefs, "relay_443"), 20_000);

  const autoPrefs = sanitizeRemotePrefs({ quality_preset: "auto" });
  assert.equal(resolveEffectiveBitrateKbps(autoPrefs, "relay_443"), 10_000);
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
