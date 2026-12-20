import assert from "node:assert/strict";
import test from "node:test";
import type { DirectoryEntity } from "../api/types.ts";
import {
  ADOPTED_ENTITIES_STORAGE_KEY,
  DIRECTORY_CACHE_MAX_BYTES,
  DIRECTORY_CACHE_STORAGE_KEY,
  collectPreservedEntityIds,
  loadAdoptedEntities,
  loadCachedDirectoryEntities,
  removeAdoptedEntity,
  saveCachedDirectoryEntities,
  synthesizeOfflineRequiredEntities,
  upsertAdoptedEntity,
  type MinimalStorageLike,
} from "./directoryCache.ts";

function createMockStorage(): MinimalStorageLike & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.get(key) ?? null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
    dump() {
      return Object.fromEntries(map.entries());
    },
  };
}

test("saveCachedDirectoryEntities stores only compact fields and loads cleanly", () => {
  const storage = createMockStorage();
  const entities: DirectoryEntity[] = [
    {
      entity_id: "owner:transfer",
      title: "文件传输助手",
      kind: "transfer",
      last_preview: "report.pdf",
      last_message_at_ms: 1_700_000_000_000,
      pinned: true,
      note: "跨设备文件传输",
      members: [{ title: "should-not-persist" }],
      meta: { huge_blob: "x".repeat(4000) },
    },
    {
      entity_id: "conv:development:codex:sess_01",
      title: "后端接口联调",
      kind: "conversation",
      machine_id: "development",
      host: "codex",
      workspace: "catlink",
      origin_surface: "cli",
      last_preview: "已完成压测",
      last_message_at_ms: 1_700_000_001_000,
      muted: true,
      archived: false,
    },
  ];

  saveCachedDirectoryEntities(entities, storage);
  const raw = storage.getItem(DIRECTORY_CACHE_STORAGE_KEY);
  assert.ok(raw, "should persist under catlink.directory_cache.v1");
  assert.equal(raw.includes("huge_blob"), false, "must strip non-compact meta field");
  assert.equal(raw.includes("should-not-persist"), false, "must strip members field");

  const loaded = loadCachedDirectoryEntities(storage);
  assert.equal(loaded.length, 2);
  const transfer = loaded.find((e) => e.entity_id === "owner:transfer");
  const conv = loaded.find((e) => e.entity_id === "conv:development:codex:sess_01");
  assert.ok(transfer);
  assert.equal(transfer.pinned, true);
  assert.equal(transfer.note, "跨设备文件传输");
  assert.ok(conv);
  assert.equal(conv.machine_id, "development");
  assert.equal(conv.host, "codex");
  assert.equal(conv.workspace, "catlink");
  assert.equal(conv.muted, true);
  assert.equal(conv.origin_surface, "cli");
  assert.equal(conv.conversation_id, "sess_01");
});

test("saveCachedDirectoryEntities enforces 256 KB ceiling by retaining priority and most recent entities", () => {
  const storage = createMockStorage();
  const entities: DirectoryEntity[] = [
    {
      entity_id: "owner:transfer",
      title: "文件传输助手",
      kind: "transfer",
      last_message_at_ms: 10,
    },
    {
      entity_id: "conv:development:codex:pinned_old",
      title: "置顶会话",
      kind: "conversation",
      machine_id: "development",
      pinned: true,
      last_message_at_ms: 20,
    },
  ];

  // Add 1,500 conversations with generous previews to exceed 256 KB easily
  for (let i = 0; i < 1500; i += 1) {
    entities.push({
      entity_id: `conv:development:codex:item_${String(i).padStart(4, "0")}`,
      title: `任务会话 ${i} - 自动化回归排查与联调记录`,
      kind: "conversation",
      machine_id: "development",
      host: "codex",
      workspace: "workspace-catlink-main",
      last_preview: `这是第 ${i} 条对话的最近消息摘要，包含足够的中文内容以验证 256KB 截断上限`,
      last_message_at_ms: 10_000 + i,
    });
  }

  saveCachedDirectoryEntities(entities, storage);
  const raw = storage.getItem(DIRECTORY_CACHE_STORAGE_KEY);
  assert.ok(raw);
  const bytes = new TextEncoder().encode(raw).byteLength;
  assert.ok(
    bytes <= DIRECTORY_CACHE_MAX_BYTES,
    `expected cached bytes (${bytes}) <= ${DIRECTORY_CACHE_MAX_BYTES}`
  );

  const loaded = loadCachedDirectoryEntities(storage);
  assert.ok(loaded.length > 0 && loaded.length < entities.length);
  assert.ok(loaded.some((e) => e.entity_id === "owner:transfer"), "owner:transfer must survive truncation");
  assert.ok(
    loaded.some((e) => e.entity_id === "conv:development:codex:pinned_old"),
    "pinned entity must survive truncation"
  );
  assert.ok(
    loaded.some((e) => e.entity_id === "conv:development:codex:item_1499"),
    "newest conversation must survive truncation"
  );
  assert.equal(
    loaded.some((e) => e.entity_id === "conv:development:codex:item_0000"),
    false,
    "oldest unpinned conversation should be evicted"
  );
});

test("loadCachedDirectoryEntities returns empty array safely on malformed JSON", () => {
  const storage = createMockStorage();
  storage.setItem(DIRECTORY_CACHE_STORAGE_KEY, "{broken-json");
  assert.deepEqual(loadCachedDirectoryEntities(storage), []);
});

test("synthesizeOfflineRequiredEntities always guarantees owner:transfer and missing outbox targets without overwriting real entities", () => {
  // Cold start offline with empty entities and non-pure-social mode
  const coldStart = synthesizeOfflineRequiredEntities([], [], false);
  assert.equal(coldStart.length, 1);
  assert.equal(coldStart[0].entity_id, "owner:transfer");
  assert.equal(coldStart[0].title, "文件传输助手");
  assert.equal(coldStart[0].kind, "transfer");

  // Pure social mode with no outbox items does not synthesize owner:transfer
  const pureSocial = synthesizeOfflineRequiredEntities([], [], true);
  assert.equal(pureSocial.length, 0);

  // Existing real entity must not be overwritten, while missing outbox targets are synthesized
  const existing: DirectoryEntity[] = [
    {
      entity_id: "owner:transfer",
      title: "文件传输助手",
      kind: "transfer",
      last_preview: "真实历史记录",
      unread_count: 2,
    },
    {
      entity_id: "conv:development:codex:existing_1",
      title: "真实存在的对话",
      kind: "conversation",
      machine_id: "development",
      last_preview: "旧消息",
    },
  ];

  const merged = synthesizeOfflineRequiredEntities(
    existing,
    [
      {
        targetEntityId: "conv:development:codex:existing_1",
        targetKind: "conversation",
        targetMachineId: "development",
        targetTitleSnapshot: "不应覆盖的快照标题",
        createdAtMs: 5000,
        body: "待发消息",
      },
      {
        targetEntityId: "conv:development:codex:missing_1",
        targetKind: "conversation",
        targetMachineId: "development",
        targetTitleSnapshot: "架构评审窗口",
        createdAtMs: 4000,
        body: "第一条待发",
      },
      {
        targetEntityId: "conv:development:codex:missing_1",
        targetKind: "conversation",
        targetMachineId: "development",
        targetTitleSnapshot: "架构评审窗口",
        createdAtMs: 6000,
        body: "第二条更新的待发",
      },
      {
        targetEntityId: "board:training:b_nightly",
        targetKind: "board",
        targetMachineId: "training",
        createdAtMs: 7000,
        body: "晚间构建汇总",
      },
    ],
    false
  );

  // Existing real entities preserved untouched
  const realTransfer = merged.find((e) => e.entity_id === "owner:transfer");
  assert.equal(realTransfer?.last_preview, "真实历史记录");
  assert.equal(realTransfer?.unread_count, 2);

  const realConv = merged.find((e) => e.entity_id === "conv:development:codex:existing_1");
  assert.equal(realConv?.title, "真实存在的对话");
  assert.equal(realConv?.last_preview, "旧消息");

  // Missing outbox targets synthesized cleanly (deduplicated per targetEntityId)
  const missingConvs = merged.filter((e) => e.entity_id === "conv:development:codex:missing_1");
  assert.equal(missingConvs.length, 1);
  assert.equal(missingConvs[0].title, "架构评审窗口");
  assert.equal(missingConvs[0].machine_id, "development");
  assert.equal(missingConvs[0].last_message_at_ms, 6000);
  assert.equal(missingConvs[0].last_preview, "[待发] 第二条更新的待发");

  const missingBoard = merged.find((e) => e.entity_id === "board:training:b_nightly");
  assert.ok(missingBoard);
  assert.equal(missingBoard.kind, "board");
  assert.equal(missingBoard.machine_id, "training");
  assert.equal(missingBoard.board_id, "b_nightly");
  assert.equal(missingBoard.last_preview, "[待发] 晚间构建汇总");
});

test("adopted historical entities persist across reloads, respect removal, and survive directory refresh", () => {
  const storage = createMockStorage();
  const oldConv: DirectoryEntity = {
    entity_id: "conv:development:antigravity:old-math-1114",
    conversation_id: "old-math-1114",
    title: "讨论值得做的点子-数学",
    kind: "conversation",
    machine_id: "development",
    host: "antigravity",
    workspace: "水桶理论聊天",
    last_activity_ms: 1_763_100_000_000,
    source_kind: "recent_live",
  };
  const friendConv: DirectoryEntity = {
    entity_id: "dm:u_a:u_b",
    title: "真人好友",
    kind: "friend",
    source_kind: "social_friend",
  };

  let adopted = upsertAdoptedEntity([], oldConv, storage);
  adopted = upsertAdoptedEntity(adopted, friendConv, storage);
  assert.equal(adopted.length, 1, "friend entities must not be stored in adopted_entities");
  assert.ok(storage.getItem(ADOPTED_ENTITIES_STORAGE_KEY));

  const reloaded = loadAdoptedEntities(storage);
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].entity_id, oldConv.entity_id);
  assert.equal(reloaded[0].title, "讨论值得做的点子-数学");
  assert.equal(reloaded[0].workspace, "水桶理论聊天");
  assert.equal(reloaded[0].last_activity_ms, 1_763_100_000_000);

  const preserved = collectPreservedEntityIds({
    selectedEntityId: oldConv.entity_id,
    adoptedEntities: reloaded,
    personalization: {
      my_contact_ids: ["conv:development:codex:synced-contact"],
      removed_contact_ids: ["conv:development:codex:removed-old"],
      pinned_entities: ["dm:u_a:u_b"],
      entity_avatars: { "conv:development:antigravity:custom-av": "data:image/webp;base64,AAA" },
      entity_aliases: {},
      entity_wallpapers: {},
      resolved_titles: {},
    },
  });
  assert.equal(preserved.has(oldConv.entity_id), true);
  assert.equal(preserved.has("conv:development:codex:synced-contact"), true);
  assert.equal(preserved.has("conv:development:antigravity:custom-av"), true);
  assert.equal(preserved.has("conv:development:codex:removed-old"), false);
  assert.equal(preserved.has("dm:u_a:u_b"), false, "friends are managed exclusively by social controller");

  const synthesized = synthesizeOfflineRequiredEntities([], [], false, {
    adoptedEntities: reloaded,
    personalization: {
      my_contact_ids: ["conv:development:codex:synced-contact"],
      removed_contact_ids: [],
      resolved_titles: { "conv:development:codex:synced-contact": "跨端同步的老对话" },
    },
  });
  assert.ok(synthesized.some((e) => e.entity_id === oldConv.entity_id && e.title === "讨论值得做的点子-数学"));
  assert.ok(
    synthesized.some(
      (e) => e.entity_id === "conv:development:codex:synced-contact" && e.title === "跨端同步的老对话"
    )
  );

  const afterRemove = removeAdoptedEntity(reloaded, oldConv.entity_id, storage);
  assert.equal(afterRemove.length, 0);
  assert.equal(loadAdoptedEntities(storage).length, 0);
});
