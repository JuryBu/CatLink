import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CleanMessageView, DirectoryEntity, EntityPresenceState } from "../api/types.ts";
import {
  computeResumeRetryDelayMs,
  formatDeferredAttachmentToast,
  isPageHidden,
  mergeDirectoryEntitiesPreservingFresherRealtime,
  preserveBoardsOnPartialDirectoryGlitch,
  reconcilePresenceWithDirectory,
  resolveConversationListPresence,
  retainCustomPresenceOnDisconnect,
  shouldAbortStaleInFlightRefresh,
  shouldClearPresenceOnHistoryAgentTail,
  shouldClearStaleActivePresenceFromHistory,
  shouldDeferTransientDisconnect,
  shouldSuppressDuplicateConnEmit,
  shouldTriggerAndroidOnlineFallback,
} from "./foregroundSync.ts";

function makeEntity(overrides: Partial<DirectoryEntity> & { entity_id: string }): DirectoryEntity {
  return {
    title: overrides.entity_id,
    kind: "conversation",
    ...overrides,
  };
}

describe("foregroundSync — foreground fast-lane & zombie request defense", () => {
  describe("isPageHidden", () => {
    it("detects hidden visibility state via injected document and degrades safely without DOM", () => {
      assert.equal(isPageHidden({ visibilityState: "hidden" }), true);
      assert.equal(isPageHidden({ visibilityState: "visible" }), false);
      assert.equal(isPageHidden(null), false);
      assert.equal(isPageHidden(), false);
    });
  });

  describe("shouldSuppressDuplicateConnEmit", () => {
    it("suppresses identical connected=true emissions within the dedupe window", () => {
      const prev = { connected: true, detail: "5G 加密直连", atMs: 10_000 };
      assert.equal(
        shouldSuppressDuplicateConnEmit(prev, { connected: true, detail: "5G 加密直连", atMs: 10_000 }),
        true
      );
      assert.equal(
        shouldSuppressDuplicateConnEmit(prev, { connected: true, detail: "5G 加密直连", atMs: 10_350 }),
        true
      );
      assert.equal(
        shouldSuppressDuplicateConnEmit(prev, { connected: true, detail: "5G 加密直连", atMs: 11_999 }),
        true
      );
      // At or past 2000ms boundary -> allowed
      assert.equal(
        shouldSuppressDuplicateConnEmit(prev, { connected: true, detail: "5G 加密直连", atMs: 12_000 }),
        false
      );
      // Custom window
      assert.equal(
        shouldSuppressDuplicateConnEmit(prev, { connected: true, detail: "5G 加密直连", atMs: 10_500 }, 500),
        false
      );
    });

    it("never suppresses initial emits, detail changes, disconnected updates, or state flips", () => {
      assert.equal(
        shouldSuppressDuplicateConnEmit(null, { connected: true, detail: "5G 加密直连", atMs: 10_000 }),
        false
      );
      // Detail changed (e.g. LAN -> 5G)
      assert.equal(
        shouldSuppressDuplicateConnEmit(
          { connected: true, detail: "局域网直连", atMs: 10_000 },
          { connected: true, detail: "5G 加密直连", atMs: 10_100 }
        ),
        false
      );
      // false -> true flip
      assert.equal(
        shouldSuppressDuplicateConnEmit(
          { connected: false, detail: "重连中", atMs: 10_000 },
          { connected: true, detail: "重连中", atMs: 10_050 }
        ),
        false
      );
      // true -> false flip
      assert.equal(
        shouldSuppressDuplicateConnEmit(
          { connected: true, detail: "5G 加密直连", atMs: 10_000 },
          { connected: false, detail: "5G 加密直连", atMs: 10_050 }
        ),
        false
      );
      // false -> false never suppressed
      assert.equal(
        shouldSuppressDuplicateConnEmit(
          { connected: false, detail: "等待网络", atMs: 10_000 },
          { connected: false, detail: "等待网络", atMs: 10_050 }
        ),
        false
      );
    });
  });

  describe("shouldTriggerAndroidOnlineFallback", () => {
    it("blocks JS forceReconnect whenever transport is online, reconnecting, or within native transition grace", () => {
      const now = 50_000;
      assert.equal(
        shouldTriggerAndroidOnlineFallback({ connected: true, nativeState: null, nowMs: now }),
        false
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { connected: true },
          nowMs: now,
        }),
        false
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { lan_connected: true },
          nowMs: now,
        }),
        false
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { cloud_5g_connected: true },
          nowMs: now,
        }),
        false
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { reconnecting: true },
          nowMs: now,
        }),
        false
      );
      // Native transitioned 1500ms ago (< 4500ms grace) -> do not tear down native 5G
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { connected: false, reconnecting: false, last_net_transition_ms: now - 1500 },
          nowMs: now,
        }),
        false
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { connected: false, reconnecting: false, last_net_transition_ms: now - 4499 },
          nowMs: now,
        }),
        false
      );
    });

    it("triggers fallback only when genuinely disconnected and outside native grace window", () => {
      const now = 50_000;
      assert.equal(
        shouldTriggerAndroidOnlineFallback({ connected: false, nativeState: null, nowMs: now }),
        true
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { connected: false, reconnecting: false, last_net_transition_ms: now - 4500 },
          nowMs: now,
        }),
        true
      );
      assert.equal(
        shouldTriggerAndroidOnlineFallback({
          connected: false,
          nativeState: { connected: false, reconnecting: false, last_net_transition_ms: now - 3000 },
          nowMs: now,
          nativeGraceMs: 3000,
        }),
        true
      );
    });
  });

  describe("mergeDirectoryEntitiesPreservingFresherRealtime", () => {
    it("preserves fresher 0ms replayed realtime message metadata when backend directory lags behind", () => {
      const prev: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:ag:chat1",
          title: "研发主线",
          online: false,
          last_preview: "刚刚通过原生缓冲秒刷的新回复！",
          last_message_at_ms: 20_000,
          last_activity_ms: 20_000,
          unread_count: 3,
        }),
      ];
      const incoming: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:ag:chat1",
          title: "研发主线",
          online: true,
          workspace: "CatLink",
          last_preview: "5分钟前的旧消息",
          last_message_at_ms: 15_000,
          last_activity_ms: 16_000,
          unread_count: 1,
        }),
      ];

      const merged = mergeDirectoryEntitiesPreservingFresherRealtime(prev, incoming);
      assert.equal(merged.length, 1);
      assert.equal(merged[0].online, true);
      assert.equal(merged[0].workspace, "CatLink");
      assert.equal(merged[0].last_preview, "刚刚通过原生缓冲秒刷的新回复！");
      assert.equal(merged[0].last_message_at_ms, 20_000);
      assert.equal(merged[0].last_activity_ms, 20_000);
      assert.equal(merged[0].unread_count, 3);
    });

    it("clears unread for actively viewed conversation and keeps owner:transfer unread permanently 0", () => {
      const prev: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:ag:active",
          last_preview: "最新实时回复",
          last_message_at_ms: 30_000,
          last_activity_ms: 30_000,
          unread_count: 2,
        }),
        makeEntity({
          entity_id: "owner:transfer",
          kind: "transfer",
          title: "文件传输助手",
          last_preview: "新传的图片.png",
          last_message_at_ms: 35_000,
          last_activity_ms: 35_000,
          unread_count: 4,
        }),
      ];
      const incoming: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:ag:active",
          last_preview: "旧消息",
          last_message_at_ms: 25_000,
          last_activity_ms: 25_000,
          unread_count: 5,
        }),
        makeEntity({
          entity_id: "owner:transfer",
          kind: "transfer",
          title: "文件传输助手",
          last_preview: "旧文件",
          last_message_at_ms: 20_000,
          last_activity_ms: 20_000,
          unread_count: 2,
        }),
      ];

      const merged = mergeDirectoryEntitiesPreservingFresherRealtime(prev, incoming, {
        activelyViewedEntityId: "conv:dev:ag:active",
      });
      assert.equal(merged[0].last_preview, "最新实时回复");
      assert.equal(merged[0].last_message_at_ms, 30_000);
      assert.equal(merged[0].unread_count, 0);
      assert.equal(merged[1].last_preview, "新传的图片.png");
      assert.equal(merged[1].unread_count, 0);
    });

    it("accepts normal backend overwrites when backend directory is equal or newer (including remote read-clear)", () => {
      const prev: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:codex:c1",
          last_preview: "旧预览",
          last_message_at_ms: 10_000,
          last_activity_ms: 10_000,
          unread_count: 4,
        }),
        makeEntity({
          entity_id: "conv:dev:codex:c2",
          last_preview: "已在电脑端读过",
          last_message_at_ms: 20_000,
          last_activity_ms: 20_000,
          unread_count: 2,
        }),
      ];
      const incoming: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:codex:c1",
          last_preview: "后端最新消息",
          last_message_at_ms: 25_000,
          last_activity_ms: 25_000,
          unread_count: 1,
        }),
        makeEntity({
          entity_id: "conv:dev:codex:c2",
          last_preview: "已在电脑端读过",
          last_message_at_ms: 20_000,
          last_activity_ms: 20_000,
          unread_count: 0,
        }),
        makeEntity({
          entity_id: "conv:dev:codex:c3",
          last_preview: "全新会话",
          last_message_at_ms: 26_000,
          unread_count: 1,
        }),
      ];

      const merged = mergeDirectoryEntitiesPreservingFresherRealtime(prev, incoming);
      assert.equal(merged.length, 3);
      assert.equal(merged[0].last_preview, "后端最新消息");
      assert.equal(merged[0].last_message_at_ms, 25_000);
      assert.equal(merged[0].unread_count, 1);
      assert.equal(merged[1].unread_count, 0);
      assert.equal(merged[2].entity_id, "conv:dev:codex:c3");
      assert.equal(merged[2].unread_count, 1);
    });

    it("preserves fresher realtime message when backend directory has no last_message_at_ms yet", () => {
      const prev: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:ag:fresh",
          last_preview: "首条实时消息",
          last_message_at_ms: 18_000,
          unread_count: 1,
        }),
      ];
      const incoming: DirectoryEntity[] = [
        makeEntity({
          entity_id: "conv:dev:ag:fresh",
          unread_count: 0,
        }),
      ];
      const merged = mergeDirectoryEntitiesPreservingFresherRealtime(prev, incoming);
      assert.equal(merged[0].last_preview, "首条实时消息");
      assert.equal(merged[0].last_message_at_ms, 18_000);
      assert.equal(merged[0].last_activity_ms, 18_000);
      assert.equal(merged[0].unread_count, 1);
    });
    it("preserves adopted or actively viewed historical conversations absent from backend recent-20 directory without resurrecting deleted friends", () => {
      const oldConv = makeEntity({
        entity_id: "conv:development:antigravity:old-math-1114",
        title: "讨论值得做的点子-数学",
        workspace: "水桶理论聊天",
        unread_count: 2,
      });
      const deletedFriend = makeEntity({
        entity_id: "dm:u_owner:u_gone",
        title: "已删好友",
        kind: "friend",
        source_kind: "social_friend",
      });
      const regularRecent = makeEntity({
        entity_id: "conv:development:antigravity:recent-1",
        title: "最近活跃会话",
      });

      const merged = mergeDirectoryEntitiesPreservingFresherRealtime(
        [oldConv, deletedFriend, regularRecent],
        [regularRecent],
        {
          activelyViewedEntityId: oldConv.entity_id,
          preservedEntityIds: new Set([oldConv.entity_id, deletedFriend.entity_id]),
        }
      );

      assert.equal(merged.length, 2);
      const kept = merged.find((e) => e.entity_id === oldConv.entity_id);
      assert.ok(kept, "actively viewed / adopted historical conversation must survive resume directory refresh");
      assert.equal(kept.title, "讨论值得做的点子-数学");
      assert.equal(kept.unread_count, 0, "actively viewed entity clears unread badge");
      assert.equal(
        merged.some((e) => e.entity_id === deletedFriend.entity_id),
        false,
        "social friends must never be resurrected via preservedEntityIds"
      );
    });
  });

  describe("computeResumeRetryDelayMs", () => {
    it("returns 1200ms -> 3000ms -> null backoff plan", () => {
      assert.equal(computeResumeRetryDelayMs(0), 1200);
      assert.equal(computeResumeRetryDelayMs(1), 3000);
      assert.equal(computeResumeRetryDelayMs(2), null);
      assert.equal(computeResumeRetryDelayMs(5), null);
      assert.equal(computeResumeRetryDelayMs(-1), null);
      assert.equal(computeResumeRetryDelayMs(Number.NaN), null);
    });
  });

  describe("shouldAbortStaleInFlightRefresh", () => {
    it("does not abort when no request is in flight or when reason is normal", () => {
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: false,
          startedAtMs: 1_000,
          nowMs: 20_000,
          reason: "resume",
        }),
        false
      );
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 1_000,
          nowMs: 20_000,
          reason: "normal",
          crossedHidden: true,
        }),
        false
      );
    });

    it("preserves fresh foreground requests under threshold and aborts stale or hidden-frozen zombies", () => {
      // Fresh foreground request (< 1000ms) is reused rather than aborted
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 10_400,
          reason: "resume",
        }),
        false
      );
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 10_999,
          reason: "reconnected",
        }),
        false
      );

      // Stale request (>= 1000ms) is aborted for resume / reconnected / force
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 11_000,
          reason: "resume",
        }),
        true
      );
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 12_500,
          reason: "reconnected",
        }),
        true
      );
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 11_500,
          reason: "force",
        }),
        true
      );

      // Request started while hidden or crossing a background freeze is aborted immediately even if young
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 10_150,
          reason: "resume",
          startedWhileHidden: true,
        }),
        true
      );
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 10_200,
          reason: "reconnected",
          crossedHidden: true,
        }),
        true
      );

      // Custom threshold respected
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 12_000,
          reason: "resume",
          staleThresholdMs: 2500,
        }),
        false
      );
      assert.equal(
        shouldAbortStaleInFlightRefresh({
          hasInFlight: true,
          startedAtMs: 10_000,
          nowMs: 12_500,
          reason: "resume",
          staleThresholdMs: 2500,
        }),
        true
      );
    });
  });

  describe("shouldDeferTransientDisconnect & retainCustomPresenceOnDisconnect & formatDeferredAttachmentToast", () => {
    it("defers UI teardown for transient handovers while committing immediate disconnects for stopped/unconfigured states", () => {
      assert.equal(shouldDeferTransientDisconnect("网络切换，正在重连...", true), true);
      assert.equal(shouldDeferTransientDisconnect("社交加密直连 · 电脑重连中", true), true);
      assert.equal(shouldDeferTransientDisconnect("当前无网络连接，恢复后自动重连", true), true);
      assert.equal(shouldDeferTransientDisconnect("网络切换，正在重连...", false), false);
      assert.equal(shouldDeferTransientDisconnect("待配对 · 请粘贴配对串", true), false);
      assert.equal(shouldDeferTransientDisconnect("后台服务已停止", true), false);
    });

    it("retains custom progress notes across disconnects while clearing ephemeral generic heartbeats", () => {
      const next = retainCustomPresenceOnDisconnect({
        "conv:dev:ag:1": {
          phase: "typing",
          text: "收到图片与提问，正在看图",
          updated_at_ms: 10_000,
          custom_note: true,
        },
        "conv:dev:ag:2": {
          phase: "thinking",
          text: "对方正在处理中...",
          updated_at_ms: 10_000,
          custom_note: false,
        },
        "conv:dev:ag:3": {
          phase: "idle",
          updated_at_ms: 10_000,
          custom_note: false,
        },
      });
      assert.deepEqual(Object.keys(next), ["conv:dev:ag:1"]);
      assert.equal(next["conv:dev:ag:1"].text, "收到图片与提问，正在看图");
    });

    it("distinguishes phone network hiccups from genuinely offline desktop machines in attachment deferral toasts", () => {
      assert.equal(
        formatDeferredAttachmentToast({ reason: "network_offline" }),
        "手机网络波动重连中，附件已暂存本地，点击发送将在联网后自动发出"
      );
      assert.equal(
        formatDeferredAttachmentToast({ reason: "transient_network" }),
        "手机网络波动重连中，附件已暂存本地，点击发送将在联网后自动发出"
      );
      assert.equal(
        formatDeferredAttachmentToast({ reason: "target_machine_offline", machineLabel: "开发机" }),
        "开发机暂离线，附件已暂存本地，点击发送将在上线后自动发出"
      );
      assert.equal(
        formatDeferredAttachmentToast({ reason: "all_machines_offline" }),
        "电脑暂离线，附件已暂存本地，点击发送将在上线后自动发出"
      );
    });
  });

  describe("resolveConversationListPresence & reconcilePresenceWithDirectory & shouldClearStaleActivePresenceFromHistory", () => {
    const ownerPeerId = "P_owner";
    const mkMsg = (overrides: Partial<CleanMessageView>): CleanMessageView => ({
      msg_id: overrides.msg_id || "m1",
      target_entity: "conv:dev:ag:1",
      from_peer: overrides.from_peer || ownerPeerId,
      from_machine: "development",
      origin_kind: overrides.origin_kind || "human_owner",
      created_at_ms: overrides.created_at_ms || 10_000,
      op: "chat",
      recipients: [],
      body: overrides.body || "hello",
      meta: {},
      sender_display: { title: "test", host: "ag", machine_id: "development" },
      states: overrides.states || [],
    });

    it("never leaks stale running=true green dot when explicit terminal presence or trailing agent reply exists", () => {
      // Explicit idle/done_no_reply/offline blocks fallback even if directory item still has running: true
      for (const phase of ["idle", "done_no_reply", "offline"] as const) {
        assert.equal(
          resolveConversationListPresence({
            item: { entity_id: "conv:dev:ag:1", running: true },
            rawPresence: { phase, text: "已阅", updated_at_ms: 20_000 },
            cachedMessages: [mkMsg({ origin_kind: "human_owner" })],
            ownerPeerId,
            isTransferOrFriend: false,
          }),
          null
        );
      }

      // Trailing agent reply in cache blocks fallback even if rawPresence is absent and directory item.running is stale true
      assert.equal(
        resolveConversationListPresence({
          item: { entity_id: "conv:dev:ag:1", running: true },
          rawPresence: undefined,
          cachedMessages: [
            mkMsg({ msg_id: "m1", origin_kind: "human_owner", created_at_ms: 10_000 }),
            mkMsg({ msg_id: "m2", origin_kind: "agent_peer", from_peer: "agent_1", created_at_ms: 11_000, body: "已搞定" }),
          ],
          ownerPeerId,
          isTransferOrFriend: false,
        }),
        null
      );

      // Stale local cache (older than directory's new activity) must NOT hide a newly running conversation
      assert.deepEqual(
        resolveConversationListPresence({
          item: { entity_id: "conv:dev:ag:1", running: true, last_activity_ms: 25_000 },
          rawPresence: undefined,
          cachedMessages: [
            mkMsg({ msg_id: "m1", origin_kind: "human_owner", created_at_ms: 10_000 }),
            mkMsg({ msg_id: "m2", origin_kind: "agent_peer", from_peer: "agent_1", created_at_ms: 11_000, body: "上一轮回复" }),
          ],
          ownerPeerId,
          isTransferOrFriend: false,
        }),
        { active: true, text: "正在思考处理中..." }
      );

      // Lagging history snapshot ending on an older agent reply must NOT wipe a fresher active presence
      assert.equal(
        shouldClearPresenceOnHistoryAgentTail({
          messages: [
            mkMsg({ msg_id: "m_old", origin_kind: "agent_peer", from_peer: "agent_1", created_at_ms: 10_000 }),
          ],
          ownerPeerId,
          curPresence: {
            phase: "typing",
            text: "正在逐行检查云端双活状态",
            updated_at_ms: 18_000,
            last_msg_id: "m_new_owner",
            custom_note: true,
          },
        }),
        false
      );
      // Fresh agent reply after the active presence timestamp DOES clear it
      assert.equal(
        shouldClearPresenceOnHistoryAgentTail({
          messages: [
            mkMsg({ msg_id: "m_reply", origin_kind: "agent_peer", from_peer: "agent_1", created_at_ms: 19_000 }),
          ],
          ownerPeerId,
          curPresence: {
            phase: "typing",
            text: "正在逐行检查云端双活状态",
            updated_at_ms: 18_000,
            last_msg_id: "m_new_owner",
            custom_note: true,
          },
        }),
        true
      );

      // Genuine running conversation with no terminal presence and no trailing agent reply shows green indicator
      assert.deepEqual(
        resolveConversationListPresence({
          item: { entity_id: "conv:dev:ag:1", running: true },
          rawPresence: undefined,
          cachedMessages: undefined,
          ownerPeerId,
          isTransferOrFriend: false,
        }),
        { active: true, text: "正在思考处理中..." }
      );
    });

    it("reconciles stale retained custom presence for non-viewed entities when directory proves completion", () => {
      const prevPresence: Record<string, EntityPresenceState> = {
        "conv:dev:ag:done": {
          phase: "typing",
          text: "正在处理旧任务",
          updated_at_ms: 10_000,
          custom_note: true,
        },
        "conv:dev:ag:still_running": {
          phase: "thinking",
          text: "仍在跑测试",
          updated_at_ms: 10_000,
          custom_note: true,
        },
        "conv:dev:ag:viewing": {
          phase: "typing",
          text: "当前正在看的会话",
          updated_at_ms: 10_000,
          custom_note: true,
        },
      };
      const prevEntities = [
        makeEntity({ entity_id: "conv:dev:ag:done", running: true, unread_count: 0, last_message_at_ms: 9_000 }),
        makeEntity({ entity_id: "conv:dev:ag:still_running", running: true, unread_count: 0, last_message_at_ms: 9_000 }),
        makeEntity({ entity_id: "conv:dev:ag:viewing", running: true, unread_count: 0, last_message_at_ms: 9_000 }),
      ];
      const incoming = [
        makeEntity({ entity_id: "conv:dev:ag:done", running: false, unread_count: 1, last_message_at_ms: 12_000 }),
        makeEntity({ entity_id: "conv:dev:ag:still_running", running: true, unread_count: 0, last_message_at_ms: 12_000 }),
        makeEntity({ entity_id: "conv:dev:ag:viewing", running: false, unread_count: 0, last_message_at_ms: 12_000 }),
      ];
      const next = reconcilePresenceWithDirectory(prevPresence, prevEntities, incoming, "conv:dev:ag:viewing");
      assert.equal("conv:dev:ag:done" in next, false);
      assert.equal("conv:dev:ag:still_running" in next, true);
      assert.equal("conv:dev:ag:viewing" in next, true);
    });

    it("clears retained active presence from fetched history once terminal done/failed or expiry is confirmed", () => {
      const activePresence: EntityPresenceState = {
        phase: "typing",
        text: "收到图片，分析中",
        updated_at_ms: 10_000,
        custom_note: true,
      };
      // Terminal done without reply -> clear
      assert.equal(
        shouldClearStaleActivePresenceFromHistory({
          messages: [
            mkMsg({
              origin_kind: "human_owner",
              created_at_ms: 10_000,
              states: [{ msg_id: "m1", target_entity: "conv:dev:ag:1", stage: 5, ack_seq: 2, result: "done", note: "已阅", updated_at_ms: 12_000 }],
            }),
          ],
          ownerPeerId,
          curPresence: activePresence,
          nowMs: 15_000,
        }),
        true
      );
      // Terminal failed -> clear
      assert.equal(
        shouldClearStaleActivePresenceFromHistory({
          messages: [
            mkMsg({
              origin_kind: "human_owner",
              created_at_ms: 10_000,
              states: [{ msg_id: "m1", target_entity: "conv:dev:ag:1", stage: 5, ack_seq: 2, result: "failed", note: "超时", updated_at_ms: 12_000 }],
            }),
          ],
          ownerPeerId,
          curPresence: activePresence,
          nowMs: 15_000,
        }),
        true
      );
      // Still fresh stage 3 (just sent, waiting for stage 4/5) -> keep
      assert.equal(
        shouldClearStaleActivePresenceFromHistory({
          messages: [
            mkMsg({
              origin_kind: "human_owner",
              created_at_ms: 10_000,
              states: [{ msg_id: "m1", target_entity: "conv:dev:ag:1", stage: 3, ack_seq: 1, result: "delivered", updated_at_ms: 10_100 }],
            }),
          ],
          ownerPeerId,
          curPresence: activePresence,
          nowMs: 15_000,
        }),
        false
      );
    });
  });

  describe("preserveBoardsOnPartialDirectoryGlitch", () => {
    it("retains prior boards for a machine whose conversations are still live when its board list transiently drops to 0", () => {
      const prev: DirectoryEntity[] = [
        makeEntity({ entity_id: "conv:development:ag:1", kind: "conversation", machine_id: "development" }),
        makeEntity({ entity_id: "board:development:b1", kind: "board", machine_id: "development", title: "巡查协同板" }),
        makeEntity({ entity_id: "board:development:b2", kind: "board", machine_id: "development", title: "维护交流板" }),
        makeEntity({ entity_id: "board:training:b3", kind: "board", machine_id: "training", title: "训练机已归档板" }),
      ];
      // Simulated backend partial failure: development conversations present, only training board present
      const incoming: DirectoryEntity[] = [
        makeEntity({ entity_id: "conv:development:ag:1", kind: "conversation", machine_id: "development" }),
        makeEntity({ entity_id: "board:training:b3", kind: "board", machine_id: "training", title: "训练机已归档板" }),
      ];

      const guarded = preserveBoardsOnPartialDirectoryGlitch(prev, incoming);
      assert.deepEqual(guarded.preservedMachines, ["development"]);
      assert.equal(guarded.entities.filter((e) => e.kind === "board").length, 3);

      // Force refresh or consecutive confirmation (skipMachines) respects empty incoming honestly
      const forced = preserveBoardsOnPartialDirectoryGlitch(prev, incoming, { forceRefresh: true });
      assert.deepEqual(forced.preservedMachines, []);
      assert.equal(forced.entities.filter((e) => e.kind === "board").length, 1);

      const skipped = preserveBoardsOnPartialDirectoryGlitch(prev, incoming, {
        skipMachines: new Set(["development"]),
      });
      assert.deepEqual(skipped.preservedMachines, []);
      assert.equal(skipped.entities.filter((e) => e.kind === "board").length, 1);
    });
  });
});
