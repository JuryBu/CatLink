import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  chunkArray,
  computeLocalAvatarFingerprint,
  planAvatarManifestReconcile,
  type LocalAvatarSyncMetaMap,
  type RemoteAvatarManifestEntry,
} from "./avatarSyncManager.ts";

describe("avatarSyncManager — incremental avatar diff & offline migration", () => {
  it("migrates locally-saved 65th+ avatar absent on server without clobbering synced avatars", () => {
    const av1 = "data:image/webp;base64,UklGRkAAAABXRUJQVlA4";
    const av65 = "data:image/webp;base64,UklGRlAAAABXRUJQVlA4NEW65";
    const localAvatars = {
      "conv:dev:ag:1": av1,
      "conv:dev:ag:65": av65,
    };
    const localMeta: LocalAvatarSyncMetaMap = {
      "conv:dev:ag:1": {
        updated_at_ms: 1_000,
        local_digest: computeLocalAvatarFingerprint(av1),
        remote_sha256: "sha_1",
      },
    };
    const remoteManifest: Record<string, RemoteAvatarManifestEntry> = {
      "conv:dev:ag:1": { sha256: "sha_1", bytes: 100, updated_at_ms: 1_000, deleted: false },
      "conv:dev:ag:remote_only": { sha256: "sha_remote", bytes: 120, updated_at_ms: 2_000, deleted: false },
    };

    const plan = planAvatarManifestReconcile({
      localAvatars,
      localMeta,
      remoteManifest,
      fallbackLocalTimestampMs: 1_500,
    });

    assert.deepEqual(plan.toPullKeys, ["conv:dev:ag:remote_only"]);
    assert.deepEqual(plan.toPushUpserts, [
      { entity_id: "conv:dev:ag:65", data_url: av65, updated_at_ms: 1_500 },
    ]);
    assert.deepEqual(plan.toPushDeletes, []);
    assert.deepEqual(plan.toApplyLocalDeletes, []);
  });

  it("respects remote LWW tombstones while letting newer local edits win", () => {
    const avOld = "data:image/webp;base64,OLD";
    const avNew = "data:image/webp;base64,NEW_LOCAL_EDIT";
    const localAvatars = {
      "conv:dev:ag:deleted_remotely": avOld,
      "conv:dev:ag:edited_locally": avNew,
    };
    const localMeta: LocalAvatarSyncMetaMap = {
      "conv:dev:ag:deleted_remotely": {
        updated_at_ms: 1_000,
        local_digest: computeLocalAvatarFingerprint(avOld),
        remote_sha256: "sha_old",
      },
      "conv:dev:ag:edited_locally": {
        updated_at_ms: 5_000,
        local_digest: computeLocalAvatarFingerprint(avNew),
        dirty: true,
      },
      "conv:dev:ag:deleted_locally": {
        updated_at_ms: 4_000,
        dirty: true,
        deleted: true,
      },
    };
    const remoteManifest: Record<string, RemoteAvatarManifestEntry> = {
      "conv:dev:ag:deleted_remotely": { sha256: "", bytes: 0, updated_at_ms: 2_000, deleted: true },
      "conv:dev:ag:edited_locally": { sha256: "sha_old2", bytes: 90, updated_at_ms: 3_000, deleted: false },
      "conv:dev:ag:deleted_locally": { sha256: "sha_del", bytes: 80, updated_at_ms: 2_500, deleted: false },
    };

    const plan = planAvatarManifestReconcile({
      localAvatars,
      localMeta,
      remoteManifest,
      fallbackLocalTimestampMs: 1_000,
    });

    assert.deepEqual(plan.toApplyLocalDeletes, [{ entity_id: "conv:dev:ag:deleted_remotely", updated_at_ms: 2_000 }]);
    assert.deepEqual(plan.toPushUpserts, [
      { entity_id: "conv:dev:ag:edited_locally", data_url: avNew, updated_at_ms: 5_000 },
    ]);
    assert.deepEqual(plan.toPushDeletes, [{ entity_id: "conv:dev:ag:deleted_locally", updated_at_ms: 4_000 }]);
    assert.deepEqual(plan.toPullKeys, []);
  });

  it("first-time upgrade without localMeta migrates local-only 65th avatar without resurrecting remote tombstones or clobbering server avatars", () => {
    const av1 = "data:image/webp;base64,OLD_LOCAL_1";
    const avDel = "data:image/webp;base64,DELETED_ON_PC";
    const av65 = "data:image/webp;base64,NEW_65_LOCAL_ONLY";
    const plan = planAvatarManifestReconcile({
      localAvatars: {
        "conv:dev:ag:1": av1,
        "conv:dev:ag:deleted": avDel,
        "conv:dev:ag:65": av65,
      },
      localMeta: {},
      remoteManifest: {
        "conv:dev:ag:1": { sha256: "sha_pc_newer", bytes: 120, updated_at_ms: 2_000, deleted: false },
        "conv:dev:ag:deleted": { sha256: "", bytes: 0, updated_at_ms: 2_000, deleted: true },
      },
      // Even when coarse global profile_updated_at_ms is newer (3_000), must not resurrect or clobber existing server records
      fallbackLocalTimestampMs: 3_000,
    });
    assert.deepEqual(plan.toPushUpserts, [
      { entity_id: "conv:dev:ag:65", data_url: av65, updated_at_ms: 3_000 },
    ]);
    assert.deepEqual(plan.toApplyLocalDeletes, [
      { entity_id: "conv:dev:ag:deleted", updated_at_ms: 2_000 },
    ]);
    assert.deepEqual(plan.toPullKeys, ["conv:dev:ag:1"]);
  });

  it("chunks 70 keys strictly into batches <= 24 for safe 5G RPC transport", () => {
    const keys = Array.from({ length: 70 }, (_, i) => `conv:dev:ag:${i}`);
    const batches = chunkArray(keys, 24);
    assert.equal(batches.length, 3);
    assert.deepEqual(
      batches.map((b) => b.length),
      [24, 24, 22]
    );
  });
});
