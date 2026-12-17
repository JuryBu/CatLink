import assert from "node:assert/strict";
import test from "node:test";
import {
  INITIAL_MACHINE_PRESENCE_STATE,
  applyAndroidSnapshotToMachinePresence,
  applyMachinePresenceEvent,
  applyStatusToMachinePresence,
  evaluateTargetAvailability,
  extractEntityMachineId,
  formatMachineDisplayName,
  formatTopBarPresenceLabel,
  isEntityMachineOffline,
  isSocialEntityId,
  resetMachinePresenceOnDisconnect,
  type MachinePresenceState,
} from "./machinePresence.ts";

test("isSocialEntityId detects dm/room/u social entities accurately", () => {
  assert.equal(isSocialEntityId("dm:u_alice:u_bob"), true);
  assert.equal(isSocialEntityId("room:team_alpha"), true);
  assert.equal(isSocialEntityId("u:alice"), true);

  assert.equal(isSocialEntityId("dm:"), false);
  assert.equal(isSocialEntityId("room:"), false);
  assert.equal(isSocialEntityId("u:"), false);
  assert.equal(isSocialEntityId("owner:transfer"), false);
  assert.equal(isSocialEntityId("owner:inbox"), false);
  assert.equal(isSocialEntityId("conv:development:codex:c1"), false);
  assert.equal(isSocialEntityId("board:training:b1"), false);
  assert.equal(isSocialEntityId(""), false);
});

test("extractEntityMachineId handles directed, machine-agnostic, social, and fallback entities", () => {
  assert.equal(extractEntityMachineId("owner:transfer"), null);
  assert.equal(extractEntityMachineId("owner:transfer", { kind: "transfer", machine_id: "development" }), null);
  assert.equal(extractEntityMachineId("owner:inbox"), null);
  assert.equal(extractEntityMachineId("dm:u_1:u_2", { kind: "friend", machine_id: "development" }), null);
  assert.equal(extractEntityMachineId("room:r_1", { kind: "room", machine_id: "training" }), null);
  assert.equal(extractEntityMachineId("u:alice"), null);

  assert.equal(extractEntityMachineId("conv:development:codex:abc-123"), "development");
  assert.equal(extractEntityMachineId("board:training:b_ops"), "training");

  // Fallback to entity.machine_id only for conversation/board and non-android
  assert.equal(
    extractEntityMachineId("legacy-conv-id", { kind: "conversation", machine_id: "development" }),
    "development"
  );
  assert.equal(
    extractEntityMachineId("legacy-board-id", { kind: "board", machine_id: "training" }),
    "training"
  );
  assert.equal(
    extractEntityMachineId("legacy-conv-id", { kind: "conversation", machine_id: "android" }),
    null
  );
  assert.equal(
    extractEntityMachineId("legacy-peer-id", { kind: "peer", machine_id: "development" }),
    null
  );
});

test("legacy gateway without online_machines keeps presence unknown and treats connected targets online", () => {
  const afterLegacyStatus = applyStatusToMachinePresence(INITIAL_MACHINE_PRESENCE_STATE, {
    peer_id: "P_dev",
    machine_id: "development",
    epoch: 1,
    subscribed_entities: [],
    nodes: [],
  });
  assert.equal(afterLegacyStatus.known, false);
  assert.deepEqual(afterLegacyStatus.onlineMachines, []);

  const avail = evaluateTargetAvailability({
    entityId: "owner:transfer",
    connected: true,
    presence: afterLegacyStatus,
  });
  assert.equal(avail.kind, "online");
  assert.equal(avail.canSendOnline, true);
  assert.equal(avail.shouldQueueOutbox, false);

  assert.equal(
    isEntityMachineOffline("conv:development:codex:c1", null, afterLegacyStatus),
    false
  );
  assert.equal(
    formatTopBarPresenceLabel({ connected: true, presence: afterLegacyStatus }),
    "在线"
  );
});

test("dual-source protection: non-authoritative or cloud_5g snapshot never overwrites active lan_ws table", () => {
  const lanState = applyStatusToMachinePresence(
    INITIAL_MACHINE_PRESENCE_STATE,
    {
      online_machines: ["development"],
      online_peers: [{ peer_id: "P_dev", machine_id: "development", is_primary: true }],
    },
    "lan_ws"
  );
  assert.equal(lanState.known, true);
  assert.equal(lanState.source, "lan_ws");
  assert.deepEqual(lanState.onlineMachines, ["development"]);

  // Non-authoritative 5G snapshot while LAN is active must not clobber LAN table
  const afterNonAuth5g = applyAndroidSnapshotToMachinePresence(
    lanState,
    {
      authoritative: false,
      source: "cloud_5g",
      online_machines: [],
      online_peers: [],
      observed_at_ms: 1000,
    },
    true
  );
  assert.strictEqual(afterNonAuth5g, lanState);
  assert.deepEqual(afterNonAuth5g.onlineMachines, ["development"]);

  // Even authoritative cloud_5g snapshot does not overwrite active lan_ws
  const afterAuth5gWhileLan = applyAndroidSnapshotToMachinePresence(
    lanState,
    {
      authoritative: true,
      source: "cloud_5g",
      online_machines: ["training"],
      online_peers: [{ peer_id: "P_train", machine_id: "training", is_primary: false }],
      observed_at_ms: 2000,
    },
    true
  );
  assert.strictEqual(afterAuth5gWhileLan, lanState);

  // Legacy cloud non-authoritative snapshot when LAN is inactive must not mark presence known
  const legacy5g = applyAndroidSnapshotToMachinePresence(
    INITIAL_MACHINE_PRESENCE_STATE,
    {
      authoritative: false,
      source: "cloud_5g",
      online_machines: [],
      online_peers: [],
      observed_at_ms: 2500,
    },
    false
  );
  assert.equal(legacy5g.known, false);

  // After disconnect reset, authoritative 5G takes over cleanly
  const reset = resetMachinePresenceOnDisconnect(lanState);
  assert.equal(reset.known, false);
  assert.equal(reset.source, "unknown");

  const cloud5gState = applyAndroidSnapshotToMachinePresence(
    reset,
    {
      authoritative: true,
      source: "cloud_5g",
      online_machines: ["training"],
      online_peers: [{ peer_id: "P_train", machine_id: "training", is_primary: false }],
      observed_at_ms: 3000,
    },
    false
  );
  assert.equal(cloud5gState.known, true);
  assert.equal(cloud5gState.source, "cloud_5g");
  assert.deepEqual(cloud5gState.onlineMachines, ["training"]);
});

test("applyMachinePresenceEvent handles full snapshots, single-machine deltas, and filters cloud_peer", () => {
  const s1 = applyMachinePresenceEvent(INITIAL_MACHINE_PRESENCE_STATE, {
    source: "cloud_5g",
    online_peers: [
      { peer_id: "P_dev", machine_id: "development", is_primary: true },
      { peer_id: "P_cloud", machine_id: "relay_node", role: "cloud_peer" },
    ],
    observed_at_ms: 100,
  });
  assert.equal(s1.known, true);
  assert.deepEqual(s1.onlineMachines, ["development"]);
  assert.equal(s1.onlinePeers.length, 1);

  const s2 = applyMachinePresenceEvent(s1, {
    source: "cloud_5g",
    machine_id: "training",
    online: true,
    observed_at_ms: 200,
  });
  assert.deepEqual(s2.onlineMachines, ["development", "training"]);

  const s3 = applyMachinePresenceEvent(s2, {
    source: "cloud_5g",
    machine_id: "development",
    online: false,
    observed_at_ms: 300,
  });
  assert.deepEqual(s3.onlineMachines, ["training"]);
  assert.equal(s3.onlinePeers.length, 0);
});

test("social dm:* and room:* bypass onlineMachines completely even when all PCs are offline", () => {
  const allPcsOffline: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: [],
    onlinePeers: [],
    updatedAtMs: 5000,
  };

  // Android native direct social mode: online purely via socialConnected even when connected=false & 0 PCs
  const dmOnline = evaluateTargetAvailability({
    entityId: "dm:u_alice:u_bob",
    connected: false,
    socialConnected: true,
    isAndroidNativeSocial: true,
    presence: allPcsOffline,
  });
  assert.equal(dmOnline.kind, "online");
  assert.equal(dmOnline.canSendOnline, true);
  assert.equal(dmOnline.shouldQueueOutbox, false);

  const roomOnline = evaluateTargetAvailability({
    entityId: "room:r_friends",
    connected: false,
    socialConnected: true,
    isAndroidNativeSocial: true,
    presence: allPcsOffline,
  });
  assert.equal(roomOnline.kind, "online");
  assert.equal(roomOnline.canSendOnline, true);
  assert.equal(roomOnline.shouldQueueOutbox, false);

  // Android native social disconnected: network_offline even if PCs are online
  const dmOffline = evaluateTargetAvailability({
    entityId: "dm:u_alice:u_bob",
    connected: true,
    socialConnected: false,
    isAndroidNativeSocial: true,
    presence: {
      known: true,
      source: "lan_ws",
      onlineMachines: ["development", "training"],
      onlinePeers: [],
      updatedAtMs: 5001,
    },
  });
  assert.equal(dmOffline.kind, "network_offline");
  assert.equal(dmOffline.canSendOnline, false);
  assert.equal(dmOffline.shouldQueueOutbox, false);

  assert.equal(isEntityMachineOffline("dm:u_alice:u_bob", null, allPcsOffline), false);
  assert.equal(isEntityMachineOffline("room:r_friends", null, allPcsOffline), false);
});

test("evaluateTargetAvailability covers failover, all-offline, target-offline, and network-offline", () => {
  const machineNames = { development: "开发机", training: "训练机", lab: "实验室节点" };

  // 1. Network disconnected
  const netOff = evaluateTargetAvailability({
    entityId: "owner:transfer",
    connected: false,
    presence: INITIAL_MACHINE_PRESENCE_STATE,
    machineNames,
  });
  assert.equal(netOff.kind, "network_offline");
  assert.equal(netOff.shouldQueueOutbox, true);
  assert.equal(netOff.subtitle, "未连网 · 发送将自动暂存");

  // 2. Both machines online -> transfer uses primary + multi-machine subtitle
  const bothOnline: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: ["training", "development"],
    onlinePeers: [
      { peer_id: "P_train", machine_id: "training", is_primary: false },
      { peer_id: "P_dev", machine_id: "development", is_primary: true },
    ],
    updatedAtMs: 1000,
  };
  const transferDual = evaluateTargetAvailability({
    entityId: "owner:transfer",
    connected: true,
    presence: bothOnline,
    machineNames,
  });
  assert.equal(transferDual.kind, "online");
  assert.equal(transferDual.activeMachine, "development");
  assert.equal(transferDual.subtitle, "手机↔电脑实时同步");

  // 3. Primary offline, training secondary online -> failover_online
  const failoverPresence: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: ["training"],
    onlinePeers: [{ peer_id: "P_train", machine_id: "training", is_primary: false }],
    updatedAtMs: 2000,
  };
  const transferFailover = evaluateTargetAvailability({
    entityId: "owner:transfer",
    connected: true,
    presence: failoverPresence,
    machineNames,
  });
  assert.equal(transferFailover.kind, "failover_online");
  assert.equal(transferFailover.canSendOnline, true);
  assert.equal(transferFailover.activeMachine, "training");
  assert.equal(transferFailover.subtitle, "经 训练机 实时同步");
  assert.equal(isEntityMachineOffline("owner:transfer", null, failoverPresence), false);

  // 4. Directed conv on offline development machine while training is online -> target_machine_offline
  const directedOff = evaluateTargetAvailability({
    entityId: "conv:development:codex:c1",
    connected: true,
    presence: failoverPresence,
    machineNames,
  });
  assert.equal(directedOff.kind, "target_machine_offline");
  assert.equal(directedOff.canSendOnline, false);
  assert.equal(directedOff.shouldQueueOutbox, true);
  assert.equal(directedOff.targetMachine, "development");
  assert.equal(directedOff.subtitle, "开发机 离线 · 发送将自动暂存");
  assert.equal(directedOff.dotTone, "offline");
  assert.equal(isEntityMachineOffline("conv:development:codex:c1", null, failoverPresence), true);
  assert.equal(isEntityMachineOffline("conv:training:codex:c2", null, failoverPresence), false);

  // 5. Custom machine display name
  assert.equal(formatMachineDisplayName("lab", machineNames), "实验室节点");
  assert.equal(formatMachineDisplayName("development"), "开发机");
  assert.equal(formatMachineDisplayName("training"), "训练机");
  assert.equal(formatMachineDisplayName("custom-box"), "custom-box");
  const customOff = evaluateTargetAvailability({
    entityId: "board:lab:b_main",
    connected: true,
    presence: failoverPresence,
    machineNames,
  });
  assert.equal(customOff.subtitle, "实验室节点 离线 · 发送将自动暂存");

  // 6. All machines offline -> transfer returns warn dotTone and all_machines_offline
  const allOff: MachinePresenceState = {
    known: true,
    source: "cloud_5g",
    onlineMachines: [],
    onlinePeers: [],
    updatedAtMs: 3000,
  };
  const transferAllOff = evaluateTargetAvailability({
    entityId: "owner:transfer",
    connected: true,
    presence: allOff,
    machineNames,
  });
  assert.equal(transferAllOff.kind, "all_machines_offline");
  assert.equal(transferAllOff.canSendOnline, false);
  assert.equal(transferAllOff.shouldQueueOutbox, true);
  assert.equal(transferAllOff.subtitle, "电脑均离线 · 发送将自动暂存");
  assert.equal(transferAllOff.dotTone, "warn");
  assert.equal(isEntityMachineOffline("owner:transfer", null, allOff), false);
  assert.equal(isEntityMachineOffline("owner:inbox", null, allOff), false);
});

test("formatTopBarPresenceLabel outputs concise 360px-safe capsules", () => {
  assert.equal(
    formatTopBarPresenceLabel({ connected: false, presence: INITIAL_MACHINE_PRESENCE_STATE }),
    "未连网"
  );
  assert.equal(
    formatTopBarPresenceLabel({ connected: true, presence: INITIAL_MACHINE_PRESENCE_STATE }),
    "在线"
  );
  assert.equal(
    formatTopBarPresenceLabel({
      connected: true,
      presence: { known: true, source: "cloud_5g", onlineMachines: [], onlinePeers: [], updatedAtMs: 1 },
    }),
    "电脑离线"
  );
  assert.equal(
    formatTopBarPresenceLabel({
      connected: true,
      presence: {
        known: true,
        source: "cloud_5g",
        onlineMachines: ["training"],
        onlinePeers: [],
        updatedAtMs: 1,
      },
    }),
    "1台在线"
  );
  assert.equal(
    formatTopBarPresenceLabel({
      connected: true,
      presence: {
        known: true,
        source: "cloud_5g",
        onlineMachines: ["development", "training"],
        onlinePeers: [],
        updatedAtMs: 1,
      },
    }),
    "2台在线"
  );
  assert.equal(
    formatTopBarPresenceLabel({
      connected: false,
      socialConnected: true,
      pureSocialMode: true,
      presence: INITIAL_MACHINE_PRESENCE_STATE,
    }),
    "在线"
  );
});
