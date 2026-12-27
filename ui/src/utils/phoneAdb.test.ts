import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_ANDROID_ADB_STATE,
  formatAdbAuthTimeoutHint,
  formatAdbCountdown,
  formatAdbMachineLabel,
  formatAdbModeLabel,
  isAdbAuthTimeoutRisk,
  normalizeAdbPairCode,
  normalizeAndroidAdbState,
  summarizePhoneDiagProbe,
} from "./phoneAdb.ts";

test("EMPTY_ANDROID_ADB_STATE exposes clean idle baseline", () => {
  assert.deepEqual(EMPTY_ANDROID_ADB_STATE, {
    status: "idle",
    pending_request: null,
    active_session: null,
    discovery: null,
    last_error: null,
    updated_at_ms: 0,
  });
});

test("normalizeAndroidAdbState safely falls back to idle on empty, invalid, or malformed inputs", () => {
  const invalidInputs: unknown[] = [
    null,
    undefined,
    "",
    "   ",
    "{broken json",
    "null",
    "[]",
    12345,
    true,
    [],
    { status: "bogus" },
  ];

  for (const input of invalidInputs) {
    const normalized = normalizeAndroidAdbState(input);
    assert.deepEqual(normalized, EMPTY_ANDROID_ADB_STATE);
  }
});

test("normalizeAndroidAdbState parses string JSON for pending_approval with port sanitization and relay metadata", () => {
  const rawJson = JSON.stringify({
    status: "pending_approval",
    pending_request: {
      session_id: "adb_sess_01",
      requester_machine: "development",
      purpose: "调试日志抓取与热重载",
      mode: "connect",
      duration_sec: 900,
      requested_at_ms: 1_760_000_000_000,
      expires_at_ms: 1_760_000_900_000,
      relay_node_count: 1,
      relay_nodes: [
        { node_id: "relay-east-1", port: 443, sni: "relay-east.example.net" },
        { node_id: "relay-west-2", port: 70000 },
        { node_id: "   ", port: 443 },
      ],
    },
    discovery: {
      connect_ports: [38475, "5555", 0, -1, 80, 70000, 38475, "bad", 3.14],
      pair_ports: [41234, 443, 65536],
      tcpip_5555_open: true,
      best_connect_port: 38475,
      best_pair_port: 80,
      scanned_at_ms: 1_760_000_000_100,
      has_wifi: true,
      error: "   ",
    },
    last_error: "  上一次建链超时，请重试  ",
    updated_at_ms: 1_760_000_000_200,
  });

  const state = normalizeAndroidAdbState(rawJson);
  assert.equal(state.status, "pending_approval");
  assert.equal(state.active_session, null);
  assert.equal(state.last_error, "上一次建链超时，请重试");
  assert.equal(state.updated_at_ms, 1_760_000_000_200);

  assert.ok(state.pending_request);
  assert.equal(state.pending_request.session_id, "adb_sess_01");
  assert.equal(state.pending_request.requester_machine, "development");
  assert.equal(state.pending_request.purpose, "调试日志抓取与热重载");
  assert.equal(state.pending_request.mode, "connect");
  assert.equal(state.pending_request.duration_sec, 900);
  // relay_node_count must be at least the number of valid relay_nodes
  assert.equal(state.pending_request.relay_node_count, 2);
  assert.deepEqual(state.pending_request.relay_nodes, [
    { node_id: "relay-east-1", port: 443, sni: "relay-east.example.net" },
    { node_id: "relay-west-2" },
  ]);

  assert.ok(state.discovery);
  assert.deepEqual(state.discovery.connect_ports, [38475, 5555]);
  assert.deepEqual(state.discovery.pair_ports, [41234]);
  assert.equal(state.discovery.tcpip_5555_open, true);
  assert.equal(state.discovery.best_connect_port, 38475);
  // Illegal best_pair_port (80) falls back to sanitized pair_ports[0]
  assert.equal(state.discovery.best_pair_port, 41234);
  assert.equal(state.discovery.has_wifi, true);
  assert.equal(state.discovery.error, null);
});

test("normalizeAndroidAdbState normalizes active session, pair mode, and heals mismatched status", () => {
  const active = normalizeAndroidAdbState({
    status: "active",
    pending_request: null,
    active_session: {
      session_id: "adb_live_99",
      requester_machine: "dev-macbook",
      purpose: "首次无线配对",
      mode: "PAIR",
      adb_port: 39111,
      adb_pair_port: 42888,
      relay_node_id: "relay-edge-3",
      connected_at_ms: 1_760_000_100_000,
      expires_at_ms: 1_760_001_000_000,
    },
    discovery: {
      connect_ports: [],
      pair_ports: [],
      tcpip_5555_open: true,
      best_connect_port: null,
      best_pair_port: null,
      scanned_at_ms: 1_760_000_100_000,
      has_wifi: false,
    },
    updated_at_ms: 1_760_000_100_500,
  });

  assert.equal(active.status, "active");
  assert.ok(active.active_session);
  assert.equal(active.active_session.mode, "pair");
  assert.equal(active.active_session.adb_port, 39111);
  assert.equal(active.active_session.adb_pair_port, 42888);
  assert.equal(active.active_session.relay_node_id, "relay-edge-3");
  // When tcpip_5555_open is true and best_connect_port is absent, fall back to 5555
  assert.equal(active.discovery?.best_connect_port, 5555);
  assert.equal(active.discovery?.has_wifi, false);

  // Mismatched status without active_session must safely heal to idle
  const brokenActive = normalizeAndroidAdbState({
    status: "active",
    active_session: { session_id: "" },
  });
  assert.equal(brokenActive.status, "idle");
  assert.equal(brokenActive.active_session, null);

  // Mismatched connecting status without pending_request heals to idle
  const brokenConnecting = normalizeAndroidAdbState({
    status: "connecting",
    pending_request: null,
  });
  assert.equal(brokenConnecting.status, "idle");
});

test("formatAdbCountdown formats negative, zero, sub-hour, and over-hour durations accurately", () => {
  assert.equal(formatAdbCountdown(-5_000), "00:00");
  assert.equal(formatAdbCountdown(-1), "00:00");
  assert.equal(formatAdbCountdown(0), "00:00");
  assert.equal(formatAdbCountdown(Number.NaN), "00:00");
  assert.equal(formatAdbCountdown(Number.POSITIVE_INFINITY), "00:00");
  assert.equal(formatAdbCountdown(500), "00:01");
  assert.equal(formatAdbCountdown(59_000), "00:59");
  assert.equal(formatAdbCountdown(898_000), "14:58");
  assert.equal(formatAdbCountdown(900_000), "15:00");
  assert.equal(formatAdbCountdown(3_599_000), "59:59");
  assert.equal(formatAdbCountdown(3_600_000), "1:00:00");
  assert.equal(formatAdbCountdown(3_661_000), "1:01:01");
});

test("formatAdbModeLabel translates pair and defaults everything else to connect label", () => {
  assert.equal(formatAdbModeLabel("pair"), "无线配对授权");
  assert.equal(formatAdbModeLabel("  PAIR "), "无线配对授权");
  assert.equal(formatAdbModeLabel("connect"), "无线调试连接");
  assert.equal(formatAdbModeLabel(""), "无线调试连接");
  assert.equal(formatAdbModeLabel(null), "无线调试连接");
  assert.equal(formatAdbModeLabel(undefined), "无线调试连接");
  assert.equal(formatAdbModeLabel("unknown"), "无线调试连接");
});

test("formatAdbMachineLabel matches development/training strictly without swallowing custom IDs", () => {
  assert.equal(formatAdbMachineLabel("development"), "开发机");
  assert.equal(formatAdbMachineLabel("Development"), "开发机");
  assert.equal(formatAdbMachineLabel("  DEVELOPMENT "), "开发机");
  assert.equal(formatAdbMachineLabel("training"), "训练机");
  assert.equal(formatAdbMachineLabel("Training"), "训练机");
  assert.equal(formatAdbMachineLabel("  TRAINING "), "训练机");

  // Strict matching: IDs containing "dev" or "train" substrings must remain untouched
  assert.equal(formatAdbMachineLabel("dev-macbook"), "dev-macbook");
  assert.equal(formatAdbMachineLabel("dev_workstation"), "dev_workstation");
  assert.equal(formatAdbMachineLabel("train-gpu-2"), "train-gpu-2");
  assert.equal(formatAdbMachineLabel("training-cluster-a"), "training-cluster-a");
  assert.equal(formatAdbMachineLabel("mac-studio"), "mac-studio");

  assert.equal(formatAdbMachineLabel(""), "未知设备");
  assert.equal(formatAdbMachineLabel("   "), "未知设备");
  assert.equal(formatAdbMachineLabel(null), "未知设备");
  assert.equal(formatAdbMachineLabel(undefined), "未知设备");
});

test("summarizePhoneDiagProbe summarizes full probe payloads cleanly without hardcoded dual-cloud text", () => {
  const summary = summarizePhoneDiagProbe({
    collected_at_ms: 1_760_000_555_123,
    network: {
      transports: ["wifi", "vpn"],
      validated: true,
      proxy: { host: "127.0.0.1", port: 7890 },
    },
    dns_probes: [
      { host: "relay-a.example.net", ok: true, latency_ms: 18 },
      { host: "relay-b.example.net", ok: true, latency_ms: 26 },
    ],
    cloud_array: {
      active_node_id: "relay-node-alpha",
      nodes: [
        { node_id: "relay-node-alpha", reachable: true, latency_ms: 34 },
        { node_id: "relay-node-beta", reachable: true, latency_ms: 52 },
        { node_id: "relay-node-gamma", reachable: false, latency_ms: 0 },
      ],
    },
    power: {
      battery_pct: 84,
      charging: true,
      ignoring_battery_optimizations: true,
    },
    adb: {
      connect_ports: [38475],
      pair_ports: [41234],
      tcpip_5555_open: true,
      best_connect_port: 38475,
      best_pair_port: 41234,
    },
  });

  assert.equal(summary.transportLabel, "Wi-Fi");
  assert.equal(summary.hasVpn, true);
  assert.equal(summary.proxyLabel, "127.0.0.1:7890");
  assert.equal(summary.dnsSummary, "2/2 成功 · 均耗 22ms");
  assert.equal(summary.cloudSummary, "云阵列 2/3 节点可达 · 当前 relay-node-alpha · 最低 34ms");
  assert.equal(summary.cloudSummary.includes("双云"), false);
  assert.equal(summary.batteryLabel, "电量 84% · 充电中 · 已豁免省电优化");
  assert.equal(summary.adbPortsLabel, "连接 :38475, :5555(待命) · 配对 :41234");
  assert.equal(summary.collectedAtMs, 1_760_000_555_123);
});

test("summarizePhoneDiagProbe handles partial, variant, and missing probe objects safely", () => {
  const emptySummary = summarizePhoneDiagProbe(null);
  assert.equal(emptySummary.transportLabel, "未知网络");
  assert.equal(emptySummary.hasVpn, false);
  assert.equal(emptySummary.proxyLabel, "未采集");
  assert.equal(emptySummary.dnsSummary, "未探测");
  assert.equal(emptySummary.cloudSummary, "云阵列状态未采集");
  assert.equal(emptySummary.batteryLabel, "电源信息未采集");
  assert.equal(emptySummary.adbPortsLabel, "未探测 ADB 端口");
  assert.equal(emptySummary.collectedAtMs, null);

  const partialSummary = summarizePhoneDiagProbe({
    network: {
      transport: "cellular",
      cellular_generation: "5G",
      validated: false,
      proxy: "none",
    },
    dns_probes: {
      "node1.example.net": { ok: true, rtt_ms: 40 },
      "node2.example.net": { ok: false, error: "timeout" },
    },
    cloud_array: [
      { node_id: "node-1", connected: true, rtt_ms: 61 },
    ],
    power: {
      level: 19,
      ignoring_battery_optimizations: false,
      power_save_mode: true,
    },
    adb: {
      connect_ports: [80, 0],
      tcpip_5555_open: false,
      error: "无线调试未开启",
    },
  });

  assert.equal(partialSummary.transportLabel, "蜂窝网络 (5G)（未验证外网）");
  assert.equal(partialSummary.hasVpn, false);
  assert.equal(partialSummary.proxyLabel, "直连（无系统代理）");
  assert.equal(partialSummary.dnsSummary, "1/2 成功（1 项失败）· 均耗 40ms");
  assert.equal(partialSummary.cloudSummary, "云阵列 1/1 节点可达 · 当前 node-1 · 最低 61ms");
  assert.equal(partialSummary.batteryLabel, "电量 19% · 未豁免省电优化 · 省电模式开启");
  assert.equal(partialSummary.adbPortsLabel, "未检测到端口（无线调试未开启）");
  assert.equal(partialSummary.collectedAtMs, null);

  // Corrupted field shapes must never throw
  const corruptedSummary = summarizePhoneDiagProbe({
    network: "bad_type",
    dns_probes: 123,
    cloud_array: "not_an_array",
    power: [],
    adb: null,
    collected_at_ms: "not_a_number",
  });
  assert.equal(corruptedSummary.transportLabel, "未知网络");
  assert.equal(corruptedSummary.hasVpn, false);
  assert.equal(corruptedSummary.dnsSummary, "未探测");
  assert.equal(corruptedSummary.cloudSummary, "云阵列状态未采集");
  assert.equal(corruptedSummary.batteryLabel, "电源信息未采集");
  assert.equal(corruptedSummary.adbPortsLabel, "未探测 ADB 端口");
  assert.equal(corruptedSummary.collectedAtMs, null);
});

test("summarizePhoneDiagProbe matches exact Kotlin PhoneDiagnosticProbe output schema 1:1", () => {
  const kotlinOutput = {
    collected_at_ms: 1_765_000_999_000,
    request_id: "pdiag_kotlin_golden",
    from_machine: "development",
    network: {
      has_wifi: false,
      has_cellular: true,
      has_vpn: true,
      validated: true,
      metered: true,
      active_transports: ["cellular", "vpn", "ethernet"],
      dns_servers: ["223.5.5.5"],
      proxy_host: "127.0.0.1",
      proxy_port: 7897,
    },
    dns_probes: [
      { host: "dns.alidns.com", ok: true, ips: ["223.5.5.5"], latency_ms: 18 },
      { host: "github.com", ok: true, ips: ["20.205.243.166"], latency_ms: 42 },
    ],
    cloud_array: {
      active_mode: "cloud_5g",
      lan_connected: false,
      cloud_5g_connected: true,
      endpoints_count: 2,
      node_probes: [
        { node_id: "cloud-node-a", label: "Node A", reachable: true, rtt_ms: 29 },
        { node_id: "cloud-node-b", label: "Node B", reachable: true, rtt_ms: 35 },
      ],
    },
    power: {
      ignoring_battery_optimizations: true,
      background_keep_alive: false,
    },
    adb: {
      connect_ports: [38475],
      pair_ports: [],
      tcpip_5555_open: true,
      best_connect_port: 38475,
      best_pair_port: null,
    },
  };
  const summary = summarizePhoneDiagProbe(kotlinOutput);
  assert.equal(summary.transportLabel, "蜂窝网络 + 以太网");
  assert.equal(summary.hasVpn, true);
  assert.equal(summary.proxyLabel, "127.0.0.1:7897");
  assert.equal(summary.dnsSummary, "2/2 成功 · 均耗 30ms");
  assert.equal(summary.cloudSummary, "云阵列 2/2 节点可达 · 最低 29ms");
  assert.equal(summary.batteryLabel, "已豁免省电优化 · 省电划卡即退");
  assert.equal(summary.adbPortsLabel, "连接 :38475, :5555(待命)");
  assert.equal(summary.collectedAtMs, 1_765_000_999_000);
});

test("v0.9.25 wireless ADB pair code, timeout risk hints, pair_assist_active & key_expired_need_pair", () => {
  assert.equal(normalizeAdbPairCode("123456"), "123456");
  assert.equal(normalizeAdbPairCode(" 045-890 "), "045890");
  assert.equal(normalizeAdbPairCode("12345"), null);
  assert.equal(normalizeAdbPairCode("1234567"), null);
  assert.equal(normalizeAdbPairCode("abc123"), null);

  assert.equal(isAdbAuthTimeoutRisk(null), false);
  assert.equal(
    isAdbAuthTimeoutRisk({
      connect_ports: [],
      pair_ports: [],
      tcpip_5555_open: false,
      best_connect_port: null,
      best_pair_port: null,
      scanned_at_ms: 1,
      has_wifi: true,
      adb_auth_timeout_ms: 0,
    }),
    false
  );
  const riskDiscovery = {
    connect_ports: [38361],
    pair_ports: [],
    tcpip_5555_open: false,
    best_connect_port: 38361,
    best_pair_port: null,
    scanned_at_ms: 1,
    has_wifi: true,
    adb_auth_timeout_ms: 604_800_000,
  };
  assert.equal(isAdbAuthTimeoutRisk(riskDiscovery), true);
  assert.ok(formatAdbAuthTimeoutHint(riskDiscovery)?.includes("7 天"));
  assert.ok(formatAdbAuthTimeoutHint(riskDiscovery)?.includes("停用 adb 授权超时功能"));

  const expiredActive = normalizeAndroidAdbState({
    status: "active",
    active_session: {
      session_id: "adb_exp_1",
      requester_machine: "development",
      purpose: "test",
      mode: "connect",
      adb_port: 38361,
      adb_pair_port: null,
      relay_node_id: "aliyun-sh-1",
      connected_at_ms: 1_765_000_000_000,
      expires_at_ms: 1_765_000_900_000,
      auto_connected: false,
      key_expired_need_pair: true,
      status_hint: "旧无线调试授权已过期",
    },
    discovery: riskDiscovery,
    pair_assist_active: true,
    updated_at_ms: 1_765_000_000_100,
  });
  assert.equal(expiredActive.status, "active");
  assert.equal(expiredActive.active_session?.key_expired_need_pair, true);
  assert.equal(expiredActive.active_session?.auto_connected, false);
  assert.equal(expiredActive.discovery?.adb_auth_timeout_ms, 604_800_000);
  // pair_assist_active only stays true in pending_approval
  assert.equal(expiredActive.pair_assist_active, undefined);

  const pendingAssist = normalizeAndroidAdbState({
    status: "pending_approval",
    pending_request: {
      session_id: "adb_pair_2",
      requester_machine: "development",
      purpose: "re-pair",
      mode: "pair",
      duration_sec: 900,
      requested_at_ms: 1_765_000_000_000,
      expires_at_ms: 1_765_000_180_000,
      relay_node_count: 1,
      relay_nodes: [{ node_id: "aliyun-sh-1" }],
    },
    pair_assist_active: true,
    updated_at_ms: 1_765_000_000_200,
  });
  assert.equal(pendingAssist.pair_assist_active, true);
});
