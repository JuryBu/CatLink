import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CleanMessageView } from "../api/types.ts";
import {
  MAX_CACHED_ATTACHMENTS_PER_MESSAGE,
  MAX_CACHED_BODY_CHARS,
  MAX_CACHED_HISTORY_ENTITIES,
  MAX_CACHED_HISTORY_TOTAL_CHARS,
  MAX_CACHED_MESSAGES_PER_ENTITY,
  MESSAGE_HISTORY_CACHE_STORAGE_KEY,
  clearCachedMessagesHistory,
  compactMessageForHistoryCache,
  formatHistoryLoadErrorMessage,
  isCacheableHistoryEntityId,
  loadCachedMessagesForScope,
  mergeCachedMessagesIntoState,
  saveCachedMessagesForEntity,
  type MinimalStorage,
} from "./messageHistoryCache.ts";

function createMemStorage(): MinimalStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function makeMsg(
  id: string,
  entity: string,
  ts: number,
  body = "hello",
  meta: Record<string, unknown> = {}
): CleanMessageView {
  return {
    msg_id: id,
    target_entity: entity,
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: ts,
    local_cursor_seq: ts,
    op: "message",
    recipients: [entity],
    body,
    meta,
    sender_display: {
      title: "主人",
      host: "owner",
      machine_id: "development",
    },
    states: [],
  };
}

describe("messageHistoryCache", () => {
  it("strictly refuses to cache human friend/room E2EE entities", () => {
    assert.equal(isCacheableHistoryEntityId("dm:u_a:u_b"), false);
    assert.equal(isCacheableHistoryEntityId("DM:u_a:u_b"), false);
    assert.equal(isCacheableHistoryEntityId("room:r_123"), false);
    assert.equal(isCacheableHistoryEntityId("ROOM:r_123"), false);
    assert.equal(isCacheableHistoryEntityId("u_123456"), false);
    assert.equal(isCacheableHistoryEntityId("U_123456"), false);
    assert.equal(isCacheableHistoryEntityId("u:peer_abc"), false);
    assert.equal(isCacheableHistoryEntityId("U:peer_abc"), false);
    assert.equal(isCacheableHistoryEntityId(""), false);
    assert.equal(isCacheableHistoryEntityId("conv:development:antigravity:abc"), true);
    assert.equal(isCacheableHistoryEntityId("board:development:main"), true);
    assert.equal(isCacheableHistoryEntityId("owner:transfer"), true);

    const store = createMemStorage();
    assert.equal(
      saveCachedMessagesForEntity(
        "dom:dom_1:u_owner",
        "dm:u_a:u_b",
        [makeMsg("m1", "dm:u_a:u_b", 1000, "top secret friend chat")],
        store
      ),
      false
    );
    assert.equal(store.getItem(MESSAGE_HISTORY_CACHE_STORAGE_KEY), null);
  });

  it("isolates cached messages strictly by scope and clears cleanly", () => {
    const store = createMemStorage();
    const eid = "conv:development:antigravity:astro";
    const ok = saveCachedMessagesForEntity(
      "dom:dom_a:u_1",
      eid,
      [makeMsg("m1", eid, 1000, "第一条问题"), makeMsg("m2", eid, 2000, "收到解答")],
      store,
      5000
    );
    assert.equal(ok, true);

    const loadedSame = loadCachedMessagesForScope("dom:dom_a:u_1", store);
    assert.deepEqual(
      loadedSame[eid]?.map((m) => m.msg_id),
      ["m1", "m2"]
    );

    // Different account/domain scope MUST NOT read prior account's cache
    const loadedOther = loadCachedMessagesForScope("dom:dom_b:u_2", store);
    assert.deepEqual(loadedOther, {});

    clearCachedMessagesHistory(store);
    assert.deepEqual(loadCachedMessagesForScope("dom:dom_a:u_1", store), {});

    // Saving an empty array deletes that entity entry so deleted transfer items never resurrect
    saveCachedMessagesForEntity("dom:dom_a:u_1", "owner:transfer", [makeMsg("t1", "owner:transfer", 1000)], store, 6000);
    assert.equal(loadCachedMessagesForScope("dom:dom_a:u_1", store)["owner:transfer"]?.length, 1);
    saveCachedMessagesForEntity("dom:dom_a:u_1", "owner:transfer", [], store, 7000);
    assert.equal(loadCachedMessagesForScope("dom:dom_a:u_1", store)["owner:transfer"], undefined);
  });

  it("recovers gracefully when localStorage throws QuotaExceededError by persisting minimal current entity", () => {
    const map = new Map<string, string>();
    let firstWrite = true;
    const quotaStore: MinimalStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (firstWrite) {
          firstWrite = false;
          throw new Error("QuotaExceededError");
        }
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    };
    const eid = "conv:development:ag:quota";
    const ok = saveCachedMessagesForEntity("dom:q:u1", eid, [makeMsg("q1", eid, 1000, "saved")], quotaStore, 1000);
    assert.equal(ok, true);
    assert.equal(loadCachedMessagesForScope("dom:q:u1", quotaStore)[eid]?.[0]?.msg_id, "q1");
  });

  it("trims oversized bodies, strips heavy meta blocks, and caps per-entity & LRU size", () => {
    const store = createMemStorage();
    const hugeBody = "A".repeat(MAX_CACHED_BODY_CHARS + 500);
    const compacted = compactMessageForHistoryCache(
      makeMsg("m_big", "conv:development:ag:1", 1000, hugeBody, {
        client_created_at_ms: 999,
        attachments: [{ file_id: "f1", name: "photo.jpg", bytes: 12345, mime_type: "image/jpeg" }],
        blocks: [{ type: "html_widget", html: "<div>" + "X".repeat(50000) + "</div>" }],
        preview_items: [{ id: "p1", text: "client-only" }],
      })
    );
    assert.equal(compacted.body.length, MAX_CACHED_BODY_CHARS + 1);
    assert.equal(compacted.body.endsWith("…"), true);
    assert.equal(compacted.meta.client_created_at_ms, 999);
    assert.equal(Array.isArray(compacted.meta.attachments), true);
    assert.equal(compacted.meta.blocks, undefined);
    assert.equal(compacted.meta.preview_items, undefined);

    // Per-entity cap keeps newest 25
    const many = Array.from({ length: 40 }, (_, i) =>
      makeMsg(`m_${i}`, "conv:development:ag:cap", 1000 + i, `msg ${i}`)
    );
    saveCachedMessagesForEntity("dom:d1:u1", "conv:development:ag:cap", many, store, 1000);
    const loadedCap = loadCachedMessagesForScope("dom:d1:u1", store)["conv:development:ag:cap"];
    assert.equal(loadedCap?.length, MAX_CACHED_MESSAGES_PER_ENTITY);
    assert.equal(loadedCap?.[0]?.msg_id, "m_15");
    assert.equal(loadedCap?.[loadedCap.length - 1]?.msg_id, "m_39");

    // LRU entity cap & total byte cap
    const store2 = createMemStorage();
    for (let i = 0; i < MAX_CACHED_HISTORY_ENTITIES + 6; i++) {
      const eid = `conv:development:ag:e${i}`;
      const list = Array.from({ length: 10 }, (_, j) =>
        makeMsg(`m_${i}_${j}`, eid, 1000 + j, "X".repeat(800))
      );
      saveCachedMessagesForEntity("dom:d1:u1", eid, list, store2, 10_000 + i);
    }
    const raw = store2.getItem(MESSAGE_HISTORY_CACHE_STORAGE_KEY) || "";
    assert.ok(raw.length <= MAX_CACHED_HISTORY_TOTAL_CHARS);
    const loadedAll = loadCachedMessagesForScope("dom:d1:u1", store2);
    assert.ok(Object.keys(loadedAll).length <= MAX_CACHED_HISTORY_ENTITIES);
    assert.ok(loadedAll[`conv:development:ag:e${MAX_CACHED_HISTORY_ENTITIES + 5}`]);
  });

  it("merges cached history without clobbering newer in-memory realtime messages", () => {
    const eid = "conv:development:ag:merge";
    const prev = {
      [eid]: [makeMsg("m2", eid, 2000, "fresh live message")],
    };
    const cached = {
      [eid]: [makeMsg("m1", eid, 1000, "older cached"), makeMsg("m2", eid, 2000, "stale copy")],
    };
    const merged = mergeCachedMessagesIntoState(prev, cached);
    assert.deepEqual(
      merged[eid].map((m) => m.msg_id),
      ["m1", "m2"]
    );
    assert.equal(merged[eid][1].body, "fresh live message");
  });

  it("preserves compact reply_preview metadata across offline history snapshots", () => {
    const store = createMemStorage();
    const eid = "conv:development:ag:reply_cache";
    const msg = {
      ...makeMsg("m_reply", eid, 2000, "回复一条更早的消息"),
      in_reply_to: "m_ancient_001",
      meta: {
        reply_preview: {
          msg_id: "m_ancient_001",
          sender: "主人",
          excerpt: "很久之前我自己发的消息",
          is_owner: true,
        },
      },
    };
    saveCachedMessagesForEntity("dom:d1:u1", eid, [msg], store, 3000);
    const loaded = loadCachedMessagesForScope("dom:d1:u1", store);
    assert.equal(loaded[eid]?.[0]?.in_reply_to, "m_ancient_001");
    assert.deepEqual(loaded[eid]?.[0]?.meta?.reply_preview, {
      msg_id: "m_ancient_001",
      sender: "主人",
      excerpt: "很久之前我自己发的消息",
      is_owner: true,
    });
  });

  it("formats clear Chinese recovery messages for timeout, offline, 502 proxy, and auth errors", () => {
    assert.match(
      formatHistoryLoadErrorMessage(new Error("5G RPC GET /api/v1/messages 超时 (15000ms)")),
      /超时/
    );
    assert.match(
      formatHistoryLoadErrorMessage(
        new Error("CLOUD_5G_RPC_FAILED: 5G RPC GET /api/v1/messages 超时 (15000ms)")
      ),
      /超时/
    );
    assert.match(
      formatHistoryLoadErrorMessage(new Error("HTTP 503 SOURCE_MACHINE_OFFLINE")),
      /未连接到目标电脑/
    );
    assert.match(formatHistoryLoadErrorMessage(new Error("HTTP 401 Unauthorized")), /凭证已失效/);
    assert.match(formatHistoryLoadErrorMessage(new Error("TypeError: Failed to fetch")), /波动/);
  });

  it("retains up to 32 attachments per message in offline history snapshots (aligned with v3.1.14 large outbound)", () => {
    assert.equal(MAX_CACHED_ATTACHMENTS_PER_MESSAGE, 32);
    const store = createMemStorage();
    const eid = "conv:development:ag:media_bundle";
    const attachments = Array.from({ length: 36 }, (_, idx) => ({
      file_id: `f_pack_${idx + 1}`,
      name: idx === 0 ? "demo_60fps_video.mp4" : idx === 1 ? "demo_master_48k.wav" : `stem_${idx + 1}.flac`,
      bytes: idx === 0 ? 120_000_000 : idx === 1 ? 72_000_000 : 12_000_000,
      mime_type: idx === 0 ? "video/mp4" : "audio/wav",
      source_machine: "development",
    }));
    const msg = makeMsg("m_pack", eid, 4000, "32 件套媒体交付包", { attachments });
    assert.equal(saveCachedMessagesForEntity("dom:d1:u1", eid, [msg], store, 5000), true);

    const loaded = loadCachedMessagesForScope("dom:d1:u1", store);
    const restoredAtts = (loaded[eid]?.[0]?.meta?.attachments as Array<{ file_id: string; bytes: number }>) || [];
    assert.equal(restoredAtts.length, 32);
    assert.equal(restoredAtts[0]?.file_id, "f_pack_1");
    assert.equal(restoredAtts[0]?.bytes, 120_000_000);
    assert.equal(restoredAtts[31]?.file_id, "f_pack_32");
  });
});
