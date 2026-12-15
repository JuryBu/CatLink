import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DirectoryEntity } from "../api/types.ts";
import {
  buildDynamicHostTabs,
  buildScopedWorkspaceOptions,
  groupConversationsIntoFolders,
  makeWorkspaceScopeKey,
  matchesWorkspaceScopeFilter,
  normalizeWorkspaceLabel,
  reorderOrderedKeys,
} from "./conversationFolders.ts";

function makeEntity(partial: Partial<DirectoryEntity> & { entity_id: string; title: string }): DirectoryEntity {
  return {
    kind: "conversation",
    machine_id: "development",
    ...partial,
  };
}

describe("conversationFolders — host-scoped workspaces & folder modes", () => {
  const sampleEntities: DirectoryEntity[] = [
    makeEntity({ entity_id: "owner:transfer", title: "文件传输助手", kind: "transfer" }),
    makeEntity({
      entity_id: "conv:dev:codex:c1",
      title: "Codex 老会话",
      host: "codex",
      workspace: "D:\\Projects\\GregTech Spectrum\\",
      last_message_at_ms: 1000,
    }),
    makeEntity({
      entity_id: "conv:dev:codex:c2",
      title: "Codex 新会话",
      host: "codex",
      workspace: "GregTech Spectrum",
      last_message_at_ms: 5000,
      unread_count: 2,
    }),
    makeEntity({
      entity_id: "conv:dev:antigravity:a1",
      title: "AG 同名项目会话",
      host: "antigravity",
      workspace: "GregTech Spectrum",
      last_message_at_ms: 3000,
    }),
    makeEntity({
      entity_id: "conv:dev:antigravity:a2",
      title: "AG 猫猫连线",
      host: "antigravity",
      workspace: "CatLink",
      last_message_at_ms: 4000,
    }),
    makeEntity({
      entity_id: "board:dev:b1",
      title: "双机总控板",
      kind: "board",
      last_activity_ms: 2000,
    }),
  ];

  it("normalizes full disk workspace paths to clean folder names", () => {
    assert.equal(normalizeWorkspaceLabel({ workspace: "D:\\Projects\\GregTech Spectrum\\" }), "GregTech Spectrum");
    assert.equal(normalizeWorkspaceLabel({ workspace: "/home/demo/CatLink/" }), "CatLink");
    assert.equal(normalizeWorkspaceLabel({ workspace: "CatLink" }), "CatLink");
  });

  it("strictly separates identically named workspaces across Codex and AG hosts", () => {
    const allOpts = buildScopedWorkspaceOptions(sampleEntities, "all", "all");
    const gtOpts = allOpts.filter((o) => o.workspace === "GregTech Spectrum");
    assert.equal(gtOpts.length, 2);
    assert.deepEqual(
      gtOpts.map((o) => o.label),
      ["AG · GregTech Spectrum", "Codex · GregTech Spectrum"]
    );

    // Filtering by host=Codex must NEVER include AG's CatLink workspace
    const codexOpts = buildScopedWorkspaceOptions(sampleEntities, "all", "Codex");
    assert.equal(codexOpts.length, 1);
    assert.equal(codexOpts[0].workspace, "GregTech Spectrum");
    assert.equal(codexOpts[0].count, 2);
    assert.equal(codexOpts[0].label, "GregTech Spectrum");

    // Matching by composite key only hits the selected host
    const codexKey = makeWorkspaceScopeKey("Codex", "GregTech Spectrum");
    assert.equal(matchesWorkspaceScopeFilter(sampleEntities[1], codexKey), true);
    assert.equal(matchesWorkspaceScopeFilter(sampleEntities[3], codexKey), false);
  });

  it("builds dynamic host tabs containing only hosts present in entities", () => {
    const tabs = buildDynamicHostTabs(sampleEntities);
    assert.deepEqual(
      tabs.map((t) => t.id),
      ["all", "AG", "Codex"]
    );
    assert.equal(tabs[0].count, 4);
    assert.equal(tabs[1].count, 2);
    assert.equal(tabs[2].count, 2);
  });

  it("keeps fixed folder order stable while toggling inner recent vs fixed item order", () => {
    const prefs = {
      pinned_entities: [],
      entity_aliases: {},
      resolved_titles: {},
      folder_order: [
        makeWorkspaceScopeKey("Codex", "GregTech Spectrum"),
        makeWorkspaceScopeKey("AG", "CatLink"),
      ],
      folder_item_order: {
        [makeWorkspaceScopeKey("Codex", "GregTech Spectrum")]: [
          "conv:dev:codex:c1",
          "conv:dev:codex:c2",
        ],
      },
    };

    const recentGrouped = groupConversationsIntoFolders(sampleEntities, "folder_recent", prefs, "all");
    assert.equal(recentGrouped.pinnedUtilities.length, 1);
    assert.equal(recentGrouped.pinnedUtilities[0].entity_id, "owner:transfer");
    // Folder order obeys custom folder_order regardless of message timestamps
    assert.equal(recentGrouped.folders[0].key, makeWorkspaceScopeKey("Codex", "GregTech Spectrum"));
    assert.equal(recentGrouped.folders[1].key, makeWorkspaceScopeKey("AG", "CatLink"));
    assert.equal(recentGrouped.folders[0].label, "Codex · GregTech Spectrum");
    assert.equal(recentGrouped.folders[0].unreadTotal, 2);
    // Inside folder_recent, newer c2 (5000) comes before older c1 (1000)
    assert.deepEqual(
      recentGrouped.folders[0].items.map((i) => i.entity_id),
      ["conv:dev:codex:c2", "conv:dev:codex:c1"]
    );

    // Inside folder_fixed, user-configured fixed order c1 -> c2 holds even though c2 is newer
    const fixedGrouped = groupConversationsIntoFolders(sampleEntities, "folder_fixed", prefs, "all");
    assert.deepEqual(
      fixedGrouped.folders[0].items.map((i) => i.entity_id),
      ["conv:dev:codex:c1", "conv:dev:codex:c2"]
    );
  });

  it("reorders keys cleanly for up / down / top operations and preserves hidden filtered keys", () => {
    const keys = ["a", "b", "c"];
    assert.deepEqual(reorderOrderedKeys(keys, undefined, "b", "up"), ["b", "a", "c"]);
    assert.deepEqual(reorderOrderedKeys(keys, undefined, "b", "down"), ["a", "c", "b"]);
    assert.deepEqual(reorderOrderedKeys(keys, undefined, "c", "top"), ["c", "a", "b"]);
    assert.deepEqual(reorderOrderedKeys(keys, undefined, "a", "up"), ["a", "b", "c"]);

    // When only ["a", "c"] are visible under an active filter, hidden "b" stays in place
    assert.deepEqual(reorderOrderedKeys(["a", "c"], ["a", "b", "c"], "c", "up"), ["c", "b", "a"]);
    assert.deepEqual(reorderOrderedKeys(["a", "c"], ["a", "b", "c"], "a", "down"), ["c", "b", "a"]);
  });

  it("splits collapsed folder unread totals into notify vs quiet and excludes muted entities", () => {
    const entitiesWithUnread: DirectoryEntity[] = [
      makeEntity({
        entity_id: "conv:dev:codex:u1",
        title: "正常提醒",
        host: "codex",
        workspace: "CatLink",
        unread_count: 3,
      }),
      makeEntity({
        entity_id: "conv:dev:codex:u2",
        title: "静音不弹窗",
        host: "codex",
        workspace: "CatLink",
        unread_count: 4,
      }),
      makeEntity({
        entity_id: "conv:dev:codex:u3",
        title: "完全屏蔽",
        host: "codex",
        workspace: "CatLink",
        unread_count: 9,
      }),
    ];
    const grouped = groupConversationsIntoFolders(
      entitiesWithUnread,
      "folder_recent",
      {
        pinned_entities: [],
        entity_aliases: {},
        resolved_titles: {},
        entity_notify_modes: {
          "conv:dev:codex:u1": "notify",
          "conv:dev:codex:u2": "quiet",
          "conv:dev:codex:u3": "mute",
        },
      },
      "all",
      new Set(["conv:dev:codex:u3"])
    );
    assert.equal(grouped.folders.length, 1);
    assert.equal(grouped.folders[0].unreadNotifyTotal, 3);
    assert.equal(grouped.folders[0].unreadQuietTotal, 4);
    assert.equal(grouped.folders[0].unreadTotal, 7);
  });

  it("supports toggling merged vs host-split folders (default split) and custom entity folder assignment", () => {
    const legacyNoWs = makeEntity({
      entity_id: "conv:dev:antigravity:legacy1",
      title: "大作业帮助完成对话",
      host: "antigravity",
      last_message_at_ms: 500,
    });
    const list = [...sampleEntities, legacyNoWs];

    // Default (folder_split_by_host omitted / true): AG and Codex stay separate for GregTech Spectrum
    const splitRes = groupConversationsIntoFolders(
      list,
      "folder_recent",
      {
        pinned_entities: [],
        entity_aliases: {},
        resolved_titles: {},
      },
      "all"
    );
    const splitGt = splitRes.folders.filter((f) => f.workspace === "GregTech Spectrum");
    assert.equal(splitGt.length, 2);

    // Merged mode (folder_split_by_host: false): AG + Codex GregTech Spectrum merge into one folder with both hostTags
    const mergedRes = groupConversationsIntoFolders(
      list,
      "folder_recent",
      {
        pinned_entities: [],
        entity_aliases: {},
        resolved_titles: {},
        folder_split_by_host: false,
        custom_entity_folders: {
          "conv:dev:antigravity:legacy1": "CatLink",
        },
      },
      "all"
    );
    const mergedGt = mergedRes.folders.filter((f) => f.workspace === "GregTech Spectrum");
    assert.equal(mergedGt.length, 1);
    assert.equal(mergedGt[0].label, "GregTech Spectrum");
    assert.equal(mergedGt[0].items.length, 3);
    assert.deepEqual(mergedGt[0].hostTags, ["AG", "Codex"]);

    // Legacy unassigned conversation is cleanly moved into CatLink via custom_entity_folders
    const catLinkFolder = mergedRes.folders.find((f) => f.workspace === "CatLink");
    assert.ok(catLinkFolder);
    assert.equal(catLinkFolder!.items.length, 2);
    assert.ok(!mergedRes.folders.some((f) => f.kind === "unassigned"));

    // Merged workspace dropdown options & filter matching
    const mergedOpts = buildScopedWorkspaceOptions(list, "all", "all", false, {
      "conv:dev:antigravity:legacy1": "CatLink",
    });
    const mergedGtOpt = mergedOpts.find((o) => o.workspace === "GregTech Spectrum");
    assert.ok(mergedGtOpt);
    assert.equal(mergedGtOpt!.count, 3);
    assert.equal(matchesWorkspaceScopeFilter(sampleEntities[1], mergedGtOpt!.key), true);
    assert.equal(matchesWorkspaceScopeFilter(sampleEntities[3], mergedGtOpt!.key), true);
  });
});
