import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateRemoteProfileSync,
  isInternalControlOrStagingLeakMessage,
  partitionDevicesForPlatform,
} from "./profileSyncGuard.ts";
import type { OwnerProfileSyncPayload } from "../api/types.ts";
import type { RemoteDeviceCard } from "../api/remoteTypes.ts";

test("evaluateRemoteProfileSync rejects incomplete staging-check payload and protects local assets", () => {
  const local = {
    profile_updated_at_ms: 1796678615663,
    owner_avatar_data_url: "data:image/webp;base64,UklGRtQfAABXRUJQ",
    entity_avatars: {
      "conv:development:antigravity:a": "data:image/webp;base64,AAAA",
      "conv:development:antigravity:b": "data:image/webp;base64,BBBB",
    },
    entity_aliases: {
      "conv:development:antigravity:a": "交流核心维护对话",
    },
    custom_stickers: [],
  };

  // Synthetic regression sample modeled after an incomplete staging payload
  const stagingPayload = {
    display_name: "staging-check",
    updated_at_ms: 1796692399260,
  } as unknown as OwnerProfileSyncPayload;

  const res = evaluateRemoteProfileSync(local, stagingPayload);
  assert.equal(res.accept, false);
  assert.equal(res.reason, "incomplete_schema");
});

test("evaluateRemoteProfileSync blocks sudden all-zero wipe of rich local assets unless explicit_reset", () => {
  const local = {
    profile_updated_at_ms: 1000,
    owner_avatar_data_url: "data:image/webp;base64,OWNER",
    entity_avatars: {
      "conv:development:antigravity:a": "data:image/webp;base64,AAAA",
    },
    entity_aliases: {
      "conv:development:antigravity:a": "常用对话",
    },
    custom_stickers: [],
  };

  const emptyCanonical: OwnerProfileSyncPayload = {
    version: 2,
    updated_at_ms: 2000,
    owner_display_name: "主人",
    owner_avatar_data_url: undefined,
    entity_aliases: {},
    entity_avatars: {},
    pinned_entities: [],
    my_contact_ids: [],
    custom_stickers: [],
  };

  assert.deepEqual(evaluateRemoteProfileSync(local, emptyCanonical), {
    accept: false,
    reason: "destructive_wipe_guard",
  });

  // Explicit reset or normal partial edit (retaining >= 1 asset) is accepted
  assert.deepEqual(
    evaluateRemoteProfileSync(local, { ...emptyCanonical, explicit_reset: true }),
    { accept: true, reason: "ok" }
  );

  const normalEdit: OwnerProfileSyncPayload = {
    ...emptyCanonical,
    owner_avatar_data_url: "data:image/webp;base64,OWNER",
    entity_aliases: { "conv:development:antigravity:a": "新备注" },
  };
  assert.deepEqual(evaluateRemoteProfileSync(local, normalEdit), {
    accept: true,
    reason: "ok",
  });

  // Slim profile payload when avatars are managed independently via /api/v1/profile/avatars
  const localAvatarsOnly = {
    profile_updated_at_ms: 1000,
    owner_avatar_data_url: null,
    entity_avatars: {
      "conv:development:antigravity:a": "data:image/webp;base64,AAAA",
      "conv:development:antigravity:b": "data:image/webp;base64,BBBB",
    },
    entity_aliases: {},
    custom_stickers: [],
  };
  assert.deepEqual(
    evaluateRemoteProfileSync(
      localAvatarsOnly,
      { ...emptyCanonical, avatars_managed_separately: true },
      { avatarsManagedSeparately: true }
    ),
    { accept: true, reason: "ok" }
  );
});

test("isInternalControlOrStagingLeakMessage blocks catlink_avatar_sync and catlink_thumb_sync frames", () => {
  assert.equal(
    isInternalControlOrStagingLeakMessage({
      op: "catlink_avatar_sync",
      origin_kind: "human_owner",
      body: '{"items":[]}',
      meta: {},
    }),
    true
  );
  assert.equal(
    isInternalControlOrStagingLeakMessage({
      op: "catlink_thumb_sync",
      origin_kind: "human_owner",
      body: '{"file_id":"f_1"}',
      meta: {},
    }),
    true
  );
});

test("isInternalControlOrStagingLeakMessage filters raw device presence JSON & system_control", () => {
  const leakedPresence = {
    origin_kind: "agent_peer",
    from_peer: "P_dev_staging_test",
    from_machine: "development_staging",
    body: '{"device_id":"dev_development_staging","machine_id":"development_staging","apollo_ports":{"https":47984},"relay_nodes":[]}',
    meta: {},
  };
  assert.equal(isInternalControlOrStagingLeakMessage(leakedPresence), true);

  assert.equal(
    isInternalControlOrStagingLeakMessage({
      origin_kind: "human_owner",
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      body: "普通消息，哪怕提到 device_id 也不会误杀",
      meta: {},
    }),
    false
  );

  assert.equal(
    isInternalControlOrStagingLeakMessage({
      origin_kind: "system_control",
      from_peer: "P_dev_catlink_bridge",
      from_machine: "development",
      body: "anything",
      meta: {},
    }),
    true
  );
});

test("partitionDevicesForPlatform hides self on desktop Tauri while keeping all hosts on Android", () => {
  const devCard: RemoteDeviceCard = {
    device_id: "dev_development",
    machine_id: "development",
    peer_id: "P_dev_catlink_bridge",
    name: "开发机 · WORKSTATION-A",
    online: true,
    remote_ready: true,
    apollo_installed: true,
    apollo_running: false,
    displays: [],
  };
  const trainCard: RemoteDeviceCard = {
    device_id: "dev_training",
    machine_id: "training",
    peer_id: "P_training_catlink_bridge",
    name: "训练机 · WORKSTATION-B",
    online: true,
    remote_ready: false,
    apollo_installed: false,
    apollo_running: false,
    displays: [],
  };

  const desktopDev = partitionDevicesForPlatform([devCard, trainCard], {
    platform: "tauri",
    localMachineId: "development",
    localPeerId: "P_dev_catlink_bridge",
  });
  assert.equal(desktopDev.localHost?.device_id, "dev_development");
  assert.deepEqual(desktopDev.remoteTargets.map((d) => d.device_id), ["dev_training"]);

  const desktopTrain = partitionDevicesForPlatform([devCard, trainCard], {
    platform: "tauri",
    localMachineId: "training",
    localPeerId: "P_training_catlink_bridge",
  });
  assert.equal(desktopTrain.localHost?.device_id, "dev_training");
  assert.deepEqual(desktopTrain.remoteTargets.map((d) => d.device_id), ["dev_development"]);

  const android = partitionDevicesForPlatform([devCard, trainCard], {
    platform: "android",
    localMachineId: "development",
    localPeerId: "P_dev_catlink_bridge",
  });
  assert.equal(android.localHost, null);
  assert.deepEqual(android.remoteTargets.map((d) => d.device_id), ["dev_development", "dev_training"]);
});
