import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  deriveLastMessagePreview,
  resolveValidClientCreatedAtMs,
  sanitizeOutgoingMetaContextRefs,
  stripContextRefPreviewItems,
} from "./messagePreview.ts";
import { mergeDirectoryEntitiesPreservingFresherRealtime } from "./foregroundSync.ts";
import type { DirectoryEntity } from "../api/types.ts";

describe("deriveLastMessagePreview & wire sanitization", () => {
  it("prefers explicit preview or non-empty body text", () => {
    assert.equal(deriveLastMessagePreview({ body: "hello" }, "explicit"), "explicit");
    assert.equal(deriveLastMessagePreview({ body: "  你好世界  " }), "你好世界");
  });

  it("derives image, audio extension, sticker, bundle, and has_bundle fallbacks safely", () => {
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        meta: {
          attachments: [{ file_id: "f_1", kind: "image", name: "image.png", mime_type: "image/png" }],
        },
      }),
      "[图片]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "   ",
        meta: {
          attachments: [
            { file_id: "f_1", name: "a.jpg" },
            { file_id: "f_2", name: "b.webp" },
            { file_id: "f_3", name: "c.png" },
          ],
        },
      }),
      "[3 张图片]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        meta: { attachments: [{ file_id: "f_a", name: "memo.m4a" }] },
      }),
      "[语音]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        meta: { attachments: [{ file_id: "f_s", kind: "sticker", name: "cat.webp" }] },
      }),
      "[表情包]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        has_bundle: true,
      }),
      "[附件]"
    );
    // Malformed non-string bundle entry name must not throw
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        bundle_ref: { entries: [{ name: 12345 as unknown as string }] },
      }),
      "[附件]"
    );
    assert.equal(deriveLastMessagePreview({ body: "" }), undefined);
  });

  it("preserves client-derived pure-image preview across directory refreshes with matching timestamp", () => {
    const ts = 1_797_700_000_000;
    const prev: DirectoryEntity[] = [
      {
        entity_id: "owner:transfer",
        kind: "transfer",
        title: "文件传输助手",
        last_preview: "[图片]",
        last_message_at_ms: ts,
        last_activity_ms: ts,
        online: true,
      },
    ];
    const incomingFromRealBridge: DirectoryEntity[] = [
      {
        entity_id: "owner:transfer",
        kind: "transfer",
        title: "文件传输助手",
        last_preview: undefined,
        last_message_at_ms: ts,
        last_activity_ms: ts,
        online: true,
      },
    ];
    const merged = mergeDirectoryEntitiesPreservingFresherRealtime(prev, incomingFromRealBridge, null);
    assert.equal(merged[0]?.last_preview, "[图片]");
  });

  it("strips client-only preview_items from both top-level context_refs and nested meta.context_refs", () => {
    const rawRefs = [
      {
        id: "r1",
        kind: "transfer",
        file_ids: ["f_1"],
        preview_items: [{ id: "p1", kind: "image", text: "secret-memo-preview" }],
      },
    ];
    const stripped = stripContextRefPreviewItems(rawRefs);
    assert.equal(stripped?.length, 1);
    assert.equal("preview_items" in (stripped![0] as Record<string, unknown>), false);

    const cleanedMeta = sanitizeOutgoingMetaContextRefs({
      logical_entity: "owner:transfer",
      context_refs: rawRefs,
    });
    const nested = cleanedMeta?.context_refs as Array<Record<string, unknown>>;
    assert.equal(nested.length, 1);
    assert.equal("preview_items" in nested[0], false);

    const friendMeta = sanitizeOutgoingMetaContextRefs(
      { context_refs: rawRefs, sticker: { id: "s1" } },
      { dropContextRefs: true }
    );
    assert.equal("context_refs" in (friendMeta || {}), false);
    assert.deepEqual(friendMeta?.sticker, { id: "s1" });
  });

  it("validates client_created_at_ms strictly as safe integer within [2020-01-01, now+5m]", () => {
    const now = 1_797_700_000_000;
    const fallback = now - 10_000;
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: now - 3600_000 }, fallback, undefined, now),
      now - 3600_000
    );
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: "1797690000000" }, fallback, undefined, now),
      fallback
    );
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: 1797690000 }, fallback, undefined, now),
      fallback
    );
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: now + 60 * 60 * 1000 }, fallback, undefined, now),
      fallback
    );
    assert.equal(
      resolveValidClientCreatedAtMs({}, fallback, now - 120_000, now),
      now - 120_000
    );
  });

  it("v0.9.7 cloud topology hot-drift contract spans Android 5G, Desktop SQLite, and UI connection sync", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

    const platformSrc = read("ui/src/api/platform.ts");
    assert.match(platformSrc, /manifest_epoch/);
    assert.match(platformSrc, /manifest_signature_hmac/);
    assert.match(platformSrc, /export function reloadAndroidConnectionConfig/);

    const appSrc = read("ui/src/App.tsx");
    assert.match(appSrc, /ev\.type === "connection_config_updated"/);
    assert.match(appSrc, /reloadAndroidConnectionConfig\(\)/);

    const transportSrc = read("android/app/src/main/java/io/github/jurybu/catlink/CloudRelay5gTransport.kt");
    assert.match(transportSrc, /FRAME_TOPOLOGY_UPDATE\s*=\s*0x04/);
    assert.match(transportSrc, /FRAME_DRAIN_NOTICE\s*=\s*0x05/);
    assert.match(transportSrc, /FRAME_PUBLIC_TOPOLOGY_UPDATE\s*=\s*0x54/);
    assert.match(transportSrc, /FRAME_DOMAIN_TOPOLOGY_UPDATE\s*=\s*0x62/);
    assert.match(transportSrc, /fun updateEndpoints\(/);
    assert.doesNotMatch(transportSrc, /WakeLock|PARTIAL_WAKE_LOCK/);

    const reconcilerSrc = read("android/app/src/main/java/io/github/jurybu/catlink/CloudTopologyReconciler.kt");
    assert.match(reconcilerSrc, /CAT-MANIFEST-V1\|/);
    assert.match(reconcilerSrc, /fun computeEndpointDriftDecision\(/);
    assert.match(reconcilerSrc, /private data class RankedActive/);
    assert.doesNotMatch(reconcilerSrc, /WakeLock|PARTIAL_WAKE_LOCK/);

    const wireSrc = read("android/app/src/main/java/io/github/jurybu/catlink/social/SocialWireClient.kt");
    assert.match(wireSrc, /FRAME_TOPOLOGY_UPDATE\s*=\s*0x04/);
    assert.match(wireSrc, /onClusterManifestReceived\(/);

    const socialDbSrc = read("android/app/src/main/java/io/github/jurybu/catlink/social/SocialDatabase.kt");
    assert.match(socialDbSrc, /source != 'friend_card'/);
    assert.match(socialDbSrc, /getMinPublicTopologyEpoch/);

    const configStoreSrc = read("android/app/src/main/java/io/github/jurybu/catlink/RelayConfigStore.kt");
    assert.match(configStoreSrc, /owner_cluster_manifest_authoritative/);
    assert.match(configStoreSrc, /pure_friend_mode_skip/);

    const logicalMgrSrc = read("android/app/src/main/java/io/github/jurybu/catlink/social/LogicalArrayManager.kt");
    assert.match(logicalMgrSrc, /allowUnanchoredTofu:\s*Boolean\s*=\s*false/);
    assert.match(logicalMgrSrc, /db\.upsertRelays\(acceptedRelays,\s*replaceActiveSet\s*=\s*true,\s*source\s*=\s*"home"\)/);
    assert.match(logicalMgrSrc, /RelayPushService\.onExternalCloudTopologySynced\(/);

    const settingsSrc = read("ui/src/components/SettingsPage.tsx");
    assert.match(settingsSrc, /reloadAndroidConnectionConfig/);

    const rustStoreSrc = read("src-tauri/src/social/store.rs");
    assert.match(rustStoreSrc, /pub fn replace_relays\(/);
    assert.match(rustStoreSrc, /DELETE FROM social_relays WHERE source != 'friend_card' AND node_id NOT IN/);
  });
});
