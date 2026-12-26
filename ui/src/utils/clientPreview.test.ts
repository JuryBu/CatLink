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
import {
  getDisplayTitle,
  isGenericOrRawTitle,
  sanitizeResolvedTitles,
} from "./entityHelpers.ts";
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

  it("v0.9.8 blackhole cloud failover, history 4-state guard, local cache isolation, and honest outbox status contract", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

    const trackerSrc = read("android/app/src/main/java/io/github/jurybu/catlink/CloudNodeHealthTracker.kt");
    assert.match(trackerSrc, /fun invalidateConnection\(/);
    assert.match(trackerSrc, /fun onCloudDirectFrameSuccess\(/);
    assert.match(trackerSrc, /fun recordCloudDirectFrameTimeout\(/);
    assert.match(trackerSrc, /fun recordRpcTimeout\(/);
    assert.match(trackerSrc, /fun evaluateEmptyCloudFailover\(/);
    assert.match(trackerSrc, /fun pickPreferredEndpointIndex\(/);
    assert.match(trackerSrc, /fun isManualReconnectReason\(/);
    assert.match(trackerSrc, /fun isLocalNetworkUnreachableError\(/);
    assert.doesNotMatch(trackerSrc, /WakeLock|PARTIAL_WAKE_LOCK/);
    assert.doesNotMatch(trackerSrc, /\bandroid\./);

    const trackerTestSrc = read("android/app/src/test/java/io/github/jurybu/catlink/CloudNodeHealthTrackerTest.kt");
    assert.match(trackerTestSrc, /asymmetricBlackhole_consecutiveRpcTimeoutsSwitchImmediatelyFromDegradedCloud/);
    assert.match(trackerTestSrc, /cloudDirectFrameSuccess_neverResetsRpcTimeoutCounterAndImportBundleTripsImmediately/);
    assert.match(trackerTestSrc, /invalidateConnection_blocksStaleTimeoutFromKillingNewCloudHandshake/);
    assert.match(trackerTestSrc, /directCloudFrameTimeout_switchesOnFirstTimeoutAndPreventsPingPongWhenAllQuarantined/);
    assert.match(trackerTestSrc, /emptyCloudProbe_switchesOnceToFindLivePcAndStaysQuietWhenAllCloudsEmpty/);
    assert.match(trackerTestSrc, /manualReasonDetection_andNetworkChangeEndpointSelection/);

    const transportSrc = read("android/app/src/main/java/io/github/jurybu/catlink/CloudRelay5gTransport.kt");
    assert.match(transportSrc, /BUNDLE_UPLOAD_INIT_TIMEOUT_MS\s*=\s*15_000L/);
    assert.match(transportSrc, /MULTI_PEER_FALLBACK_HOP_TIMEOUT_MS\s*=\s*7_000L/);
    assert.match(transportSrc, /EMPTY_CLOUD_PROBE_DELAY_MS\s*=\s*3_500L/);
    assert.match(transportSrc, /private val healthTracker = CloudNodeHealthTracker\(\)/);
    assert.match(transportSrc, /healthTracker\.invalidateConnection\(/);
    assert.match(transportSrc, /healthTracker\.onCloudDirectFrameSuccess\(/);
    assert.match(transportSrc, /CloudNodeHealthTracker\.isManualReconnectReason\(/);
    assert.match(transportSrc, /fun probeEmptyCloudIfForegroundEligible\(/);
    assert.match(transportSrc, /handleCloudDirectFrameTimeout\(/);
    assert.match(transportSrc, /handleRpcTimeout\(/);
    assert.match(transportSrc, /scheduleEmptyCloudProbe\(/);
    assert.doesNotMatch(transportSrc, /WakeLock|PARTIAL_WAKE_LOCK/);

    const pushSvcSrc = read("android/app/src/main/java/io/github/jurybu/catlink/RelayPushService.kt");
    assert.match(pushSvcSrc, /probeEmptyCloudIfForegroundEligible\(\)/);
    assert.match(pushSvcSrc, /showCloudSwitchHint/);
    assert.doesNotMatch(pushSvcSrc, /WakeLock|PARTIAL_WAKE_LOCK/);

    const chatViewSrc = read("ui/src/components/ChatView.tsx");
    assert.match(chatViewSrc, /data-testid="history-load-error-card"/);
    assert.match(chatViewSrc, /data-testid="history-switch-cloud-btn"/);
    assert.match(chatViewSrc, /历史记录完整保存在电脑本地，不会丢失/);
    assert.match(chatViewSrc, /data-testid="history-loading-pill"/);
    assert.match(chatViewSrc, /targetAvailability\.kind === "all_machines_offline"/);

    const outboxListSrc = read("ui/src/components/OutboxBubbleList.tsx");
    assert.match(outboxListSrc, /targetMachineOffline\?: boolean/);
    assert.match(outboxListSrc, /connected && targetMachineOffline === false/);
    assert.match(outboxListSrc, /STALE_OFFLINE_REASON_RE/);

    const appSrc = read("ui/src/App.tsx");
    assert.match(appSrc, /historyLoadStateByEntity/);
    assert.match(appSrc, /historyLoadSeqByEntityRef/);
    assert.match(appSrc, /setEntityHistoryLoadState/);
    assert.match(appSrc, /loadCachedMessagesForScope\(/);
    assert.match(appSrc, /saveCachedMessagesForEntity\(/);
    assert.match(appSrc, /clearCachedMessagesHistory\(/);
    assert.match(appSrc, /onSwitchCloudReconnect/);
    assert.match(appSrc, /data-testid="social-toast"/);
  });

  it("keeps desktop cross-origin upload headers strictly inside Bridge CORS allowlist and avoids online false-offline outbox copy", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

    const bridgeCorsAllowed = new Set([
      "authorization",
      "content-type",
      "x-filename",
      "x-file-name",
      "x-mime-type",
      "x-catlink-scope",
      "x-catlink-target-machine",
      "x-clipboard-origin",
      "x-clipboard-sha256",
      "x-part-sha256",
      "range",
    ]);

    const clientSrc = read("ui/src/api/client.ts");
    // Single-shot upload must gate X-CatLink-Client-Upload-Id strictly to Android local proxy
    // so Desktop (http://tauri.localhost -> http://127.0.0.1:19800) never fails CORS preflight.
    assert.match(
      clientSrc,
      /const isAndroidRuntime = detectPlatform\(\) === "android";[\s\S]{0,1200}\.\.\.\(isAndroidRuntime \? \{ "X-CatLink-Client-Upload-Id": clientUploadId \} : \{\}\)/
    );
    assert.doesNotMatch(
      clientSrc,
      /^\s*"X-CatLink-Client-Upload-Id"\s*:/m,
      "X-CatLink-Client-Upload-Id must never be sent unconditionally on cross-origin desktop requests"
    );

    // Every unconditional custom X-* request header literal in client.ts must belong to Bridge's CORS allowlist.
    const headerPropRe = /^\s*"(X-[A-Za-z0-9-]+)"\s*:/gm;
    for (const m of clientSrc.matchAll(headerPropRe)) {
      const hdr = m[1].toLowerCase();
      assert.ok(
        bridgeCorsAllowed.has(hdr),
        `Unconditional header "${m[1]}" in ui/src/api/client.ts is not in CatLink-Bridge Access-Control-Allow-Headers`
      );
    }

    // OutboxBubbleList must not claim "等待网络恢复" or "网络波动" when both transport and target machine are confirmed online.
    const outboxListSrc = read("ui/src/components/OutboxBubbleList.tsx");
    assert.match(
      outboxListSrc,
      /if \(connected && targetMachineOffline === false\) \{[\s\S]{0,220}if \(reason && NETWORK_RETRY_REASON_RE\.test\(reason\)\) \{[\s\S]{0,120}上传中断，点击重试立即同步/
    );
    assert.match(
      outboxListSrc,
      /isUncertain[\s\S]{0,120}connected && targetMachineOffline === false[\s\S]{0,120}发送结果待确认，点击重试立即核实/
    );
  });

  it("rejects internal Bridge peer IDs (e.g. P_dev_catlink_bridge) and preserves cached title/workspace during offline failover", () => {
    const convId = "01a2aad4-5bbd-7202-a7dc-04bce220e3d7";
    const entityId = `conv:development:codex:${convId}`;

    // 1. Internal bridge/peer/channel IDs must be treated as raw/generic while real titles mentioning CatLink stay valid
    assert.equal(isGenericOrRawTitle("P_dev_catlink_bridge", convId), true);
    assert.equal(isGenericOrRawTitle("P_training_catlink_bridge", convId), true);
    assert.equal(isGenericOrRawTitle("P_owner", convId), true);
    assert.equal(isGenericOrRawTitle("L_catlink_owner_sync", convId), true);
    assert.equal(isGenericOrRawTitle("catlink_af31fad9-d65e-4cc5-b577-b393ce17fb03", convId), true);
    assert.equal(isGenericOrRawTitle("2Piano主线对话", convId), false);
    assert.equal(isGenericOrRawTitle("CatLink 开发讨论", convId), false);

    // 2. sanitizeResolvedTitles purges already-poisoned P_dev_catlink_bridge entries
    const cleaned = sanitizeResolvedTitles({
      [entityId]: "P_dev_catlink_bridge",
      "conv:development:antigravity:7a128ef8-0f1b-41a2-8e18-ee19a56f29c4": "2Piano项目开发与扒谱",
    });
    assert.equal(cleaned[entityId], undefined);
    assert.equal(
      cleaned["conv:development:antigravity:7a128ef8-0f1b-41a2-8e18-ee19a56f29c4"],
      "2Piano项目开发与扒谱"
    );

    // 3. getDisplayTitle ignores incoming P_dev_catlink_bridge and falls back to cached real title
    assert.equal(
      getDisplayTitle(
        {
          entity_id: entityId,
          title: "P_dev_catlink_bridge",
          machine_id: "development",
          host: "codex",
          conversation_id: convId,
        },
        {
          entity_aliases: {},
          resolved_titles: { [entityId]: "2Piano主线对话" },
        }
      ),
      "2Piano主线对话"
    );

    // 4. When dev PC goes offline and training PC serves a degraded ring_summary stub,
    //    cached title, workspace, surface, alias/group/note, and source_kind are all preserved.
    const prevOnline: DirectoryEntity[] = [
      {
        entity_id: entityId,
        title: "2Piano主线对话",
        kind: "conversation",
        machine_id: "development",
        host: "codex",
        conversation_id: convId,
        workspace: "2Piano",
        surface: "desktop",
        alias: "2Piano主线",
        group: "常用项目",
        source_kind: "recent_live",
        last_message_at_ms: 1_798_176_324_412,
        last_preview: "旧消息",
      },
    ];
    const incomingDegradedFailover: DirectoryEntity[] = [
      {
        entity_id: entityId,
        title: "P_dev_catlink_bridge",
        kind: "conversation",
        machine_id: "development",
        host: "codex",
        conversation_id: convId,
        source_kind: "binding",
        last_message_at_ms: 1_798_176_500_000,
        last_preview: "新消息摘要",
      },
    ];
    const mergedOffline = mergeDirectoryEntitiesPreservingFresherRealtime(
      prevOnline,
      incomingDegradedFailover
    );
    assert.equal(mergedOffline.length, 1);
    assert.equal(mergedOffline[0].title, "2Piano主线对话");
    assert.equal(mergedOffline[0].workspace, "2Piano");
    assert.equal(mergedOffline[0].surface, "desktop");
    assert.equal(mergedOffline[0].alias, "2Piano主线");
    assert.equal(mergedOffline[0].group, "常用项目");
    assert.equal(mergedOffline[0].source_kind, "recent_live");
    assert.equal(mergedOffline[0].last_preview, "新消息摘要");

    // 5. Online authoritative rename / alias clear still takes effect normally
    const incomingAuthoritativeRename: DirectoryEntity[] = [
      {
        entity_id: entityId,
        title: "2Piano新标题",
        kind: "conversation",
        machine_id: "development",
        host: "codex",
        conversation_id: convId,
        workspace: "2Piano",
        source_kind: "recent_live",
        last_message_at_ms: 1_798_176_600_000,
      },
    ];
    const mergedOnline = mergeDirectoryEntitiesPreservingFresherRealtime(
      prevOnline,
      incomingAuthoritativeRename
    );
    assert.equal(mergedOnline[0].title, "2Piano新标题");
    assert.equal(mergedOnline[0].alias, undefined);
  });

  it("bounds desktop local single-upload timeout so small files fail fast when local bridge hangs", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const clientSrc = fs.readFileSync(path.join(repoRoot, "ui/src/api/client.ts"), "utf8");
    assert.match(clientSrc, /export function computeSingleUploadTimeoutMs/);
    assert.match(clientSrc, /isDesktopLocalLoopback/);
    assert.match(clientSrc, /本机后台网关超时无响应/);
    // Verify fast-fail constants for desktop loopback <= 4 MiB (20s) and <= 16 MiB (45s)
    assert.match(clientSrc, /if \(safeBytes <= 4 \* MiB\) return 20_000;/);
    assert.match(clientSrc, /if \(safeBytes <= 16 \* MiB\) return 45_000;/);
  });
});
