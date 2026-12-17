import assert from "node:assert/strict";
import test from "node:test";
import type { DirectoryEntity } from "../api/types.ts";
import {
  DIRECTORY_CACHE_MAX_BYTES,
  DIRECTORY_CACHE_STORAGE_KEY,
  loadCachedDirectoryEntities,
  saveCachedDirectoryEntities,
  synthesizeOfflineRequiredEntities,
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
