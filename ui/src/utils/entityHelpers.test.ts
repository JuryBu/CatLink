import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PERSONALIZATION, type DirectoryEntity } from "../api/types.ts";
import {
  TRANSFER_ENTITY_ID,
  compareConversationListByRecency,
  getConversationListDisplayTimestamp,
  getDisplayTitle,
  getEffectiveNotifyMode,
  getFriendlyDisplayTitle,
  hostFilterToApiValue,
  isEntityInMyContacts,
  isGenericOrRawTitle,
  isOwnerMessage,
  looksLikeRawConversationId,
  parseEntityCoordinates,
  resolveSafeMessageSenderTitle,
  sanitizeResolvedTitles,
  shouldShowInMainMessages,
} from "./entityHelpers.ts";

test("getDisplayTitle prefers custom alias > live entity alias/title > cached resolved title", () => {
  const ent: DirectoryEntity = {
    entity_id: "conv:development:antigravity:11111111-2222-3333-4444-555555555555",
    conversation_id: "11111111-2222-3333-4444-555555555555",
    title: "11111111-2222-3333-4444-555555555555",
    kind: "conversation",
  };
  assert.equal(
    getDisplayTitle(ent, {
      entity_aliases: {},
      resolved_titles: { [ent.entity_id]: "应用端辅助对话" },
    }),
    "应用端辅助对话"
  );
  assert.equal(
    getDisplayTitle(
      { ...ent, title: "远端节点维护对话" },
      {
        entity_aliases: {},
        resolved_titles: { [ent.entity_id]: "旧缓存标题" },
      }
    ),
    "远端节点维护对话"
  );
  assert.equal(
    getDisplayTitle(ent, {
      entity_aliases: { [ent.entity_id]: "我的猫娘搭档" },
      resolved_titles: { [ent.entity_id]: "应用端辅助对话" },
    }),
    "我的猫娘搭档"
  );
});

test("looksLikeRawConversationId catches UUIDs and WSF raw slugs without false positives on repo names", () => {
  assert.equal(looksLikeRawConversationId("11111111-2222-3333-4444-555555555555"), true);
  assert.equal(looksLikeRawConversationId("elated-shadow", "elated-shadow"), true);
  assert.equal(looksLikeRawConversationId("cloud-relay", "conv-uuid-123"), false);
  assert.equal(looksLikeRawConversationId("memory-store"), false);
});

test("hostFilterToApiValue maps UI abbreviations to backend host names", () => {
  assert.equal(hostFilterToApiValue("AG"), "antigravity");
  assert.equal(hostFilterToApiValue("Codex"), "codex");
  assert.equal(hostFilterToApiValue("WSF"), "windsurf");
  assert.equal(hostFilterToApiValue("CC"), "claude-code");
  assert.equal(hostFilterToApiValue("DSH"), "deepseek-harness");
  assert.equal(hostFilterToApiValue("all"), undefined);
});

test("shouldShowInMainMessages hides idle raw bindings and folds assistant items", () => {
  const idleBinding: DirectoryEntity = {
    entity_id: "conv:development:antigravity:aaaa",
    title: "aaaa",
    kind: "conversation",
    source_kind: "binding",
    last_activity_ms: Date.now(),
  };
  const activeConv: DirectoryEntity = {
    entity_id: "conv:development:antigravity:bbbb",
    title: "活跃对话",
    kind: "conversation",
    last_preview: "你好呀",
  };
  const muted = new Set<string>();
  const chatted = new Set<string>();

  assert.equal(shouldShowInMainMessages(idleBinding, DEFAULT_PERSONALIZATION, chatted, muted), false);
  assert.equal(shouldShowInMainMessages(activeConv, DEFAULT_PERSONALIZATION, chatted, muted), true);

  const foldedPrefs = {
    ...DEFAULT_PERSONALIZATION,
    entity_notify_modes: { [activeConv.entity_id]: "assistant" as const },
  };
  assert.equal(shouldShowInMainMessages(activeConv, foldedPrefs, chatted, muted), false);
  assert.equal(getEffectiveNotifyMode(activeConv.entity_id, foldedPrefs, muted), "assistant");
});

test("isEntityInMyContacts respects shared_contact, chatted auto-join and explicit removal", () => {
  const shared: DirectoryEntity = {
    entity_id: "conv:development:codex:shared1",
    title: "维护对话",
    kind: "conversation",
    source_kind: "shared_contact",
  };
  const chatted = new Set<string>();
  assert.equal(isEntityInMyContacts(shared, DEFAULT_PERSONALIZATION, chatted), true);
  assert.equal(
    isEntityInMyContacts(
      shared,
      { ...DEFAULT_PERSONALIZATION, removed_contact_ids: [shared.entity_id] },
      chatted
    ),
    false
  );
});

test("owner:transfer stays pinned in main messages and excluded from regular contacts", () => {
  const transfer: DirectoryEntity = {
    entity_id: TRANSFER_ENTITY_ID,
    title: "文件传输助手",
    kind: "transfer",
    source_kind: "transfer",
    pinned: true,
  };
  const muted = new Set<string>();
  const chatted = new Set<string>();
  assert.equal(shouldShowInMainMessages(transfer, DEFAULT_PERSONALIZATION, chatted, muted), true);
  assert.equal(isEntityInMyContacts(transfer, DEFAULT_PERSONALIZATION, chatted), false);
});

test("parseEntityCoordinates extracts missing machine/host/conversation_id from canonical entity_id", () => {
  const fromConv = parseEntityCoordinates({
    entity_id: "conv:training:codex:019f9173-ac3f-7b53-b838-abcdef123456",
  });
  assert.equal(fromConv.machine_id, "training");
  assert.equal(fromConv.host, "codex");
  assert.equal(fromConv.conversation_id, "019f9173-ac3f-7b53-b838-abcdef123456");

  const fromBoard = parseEntityCoordinates({
    entity_id: "board:development:b-2c5314f6a39d4792",
  });
  assert.equal(fromBoard.machine_id, "development");
  assert.equal(fromBoard.board_id, "b-2c5314f6a39d4792");
  assert.equal(fromBoard.conversation_id, "b-2c5314f6a39d4792");
});

test("isGenericOrRawTitle detects placeholders, bare host names and raw IDs without blocking real titles", () => {
  const genericCases = [
    "",
    "   ",
    "主人",
    "unknown",
    "UNKNOWN",
    "未知",
    "system",
    "agent",
    "assistant",
    "member",
    "成员",
    "bridge",
    "antigravity",
    "Antigravity",
    "AG",
    "codex",
    "Codex",
    "windsurf",
    "WSF",
    "devin",
    "claude-code",
    "claude",
    "CC",
    "deepseek-harness",
    "DSH",
    "QQ",
    "11111111-2222-3333-4444-555555555555",
    "conv:development:antigravity:11111111-2222-3333-4444-555555555555",
    "Antigravity 会话 (a1b2c3d4)",
    "Codex 会话 (f9e8d7c6)",
    "Windsurf 会话 (syntheti)",
    "Antigravity · demo-workspace (1234abcd)",
    "DSH · demo-workspace (session-)",
    "训练机 AG · a1b2c3d4",
  ];
  for (const sample of genericCases) {
    assert.equal(isGenericOrRawTitle(sample), true, `expected generic/raw: ${sample}`);
  }
  assert.equal(isGenericOrRawTitle("elated-shadow", "elated-shadow"), true);

  const realTitles = [
    "[开发机系统巡查] 底座健康检查",
    "Antigravity 规则维护主线",
    "开发机 Codex 协作窗口",
    "日常只读验收（14:00–14:25）",
    "受限恢复旧启动入口 (Restore-OldEntry.ps1)",
    "cloud-relay",
    "memory-store",
    "前端交互打磨",
    "catlink",
    "CatLink",
  ];
  for (const sample of realTitles) {
    assert.equal(isGenericOrRawTitle(sample, "conv-uuid-123"), false, `expected real title: ${sample}`);
  }
});

test("sanitizeResolvedTitles strips polluted host/placeholder/raw entries and preserves valid titles", () => {
  const dirty: Record<string, string> = {
    "conv:development:antigravity:11111111-2222-3333-4444-555555555555": "antigravity",
    "conv:development:codex:22222222-3333-4444-5555-666666666666": "Codex",
    "conv:development:windsurf:elated-shadow": "elated-shadow",
    "conv:training:antigravity:33333333-4444-5555-6666-777777777777": "  unknown ",
    "conv:development:antigravity:44444444-5555-6666-7777-888888888888": " [开发机系统巡查] 联调 ",
  };
  const clean = sanitizeResolvedTitles(dirty);
  assert.deepEqual(clean, {
    "conv:development:antigravity:44444444-5555-6666-7777-888888888888": "[开发机系统巡查] 联调",
  });
  assert.deepEqual(sanitizeResolvedTitles(undefined), {});

  // Caps resolved_titles map at MAX_RESOLVED_TITLES (400) keeping the most recent entries
  const oversized: Record<string, string> = {};
  for (let i = 0; i < 450; i++) {
    oversized[`conv:development:antigravity:conv-${i}`] = `对话标题 ${i}`;
  }
  const bounded = sanitizeResolvedTitles(oversized);
  assert.equal(Object.keys(bounded).length, 400);
  assert.equal("conv:development:antigravity:conv-0" in bounded, false);
  assert.equal(bounded["conv:development:antigravity:conv-449"], "对话标题 449");
});

test("getDisplayTitle and getFriendlyDisplayTitle ignore generic/raw fields and recover or fall back cleanly", () => {
  const pollutedReal: DirectoryEntity = {
    entity_id: "conv:development:antigravity:11111111-2222-3333-4444-555555555555",
    conversation_id: "11111111-2222-3333-4444-555555555555",
    machine_id: "development",
    host: "antigravity",
    alias: "ag",
    title: "[开发机系统巡查] 巡检主线",
    kind: "conversation",
  };
  const pollutedPrefs = {
    entity_aliases: {},
    resolved_titles: {
      [pollutedReal.entity_id]: "antigravity",
    },
  };
  assert.equal(getDisplayTitle(pollutedReal, pollutedPrefs), "[开发机系统巡查] 巡检主线");
  assert.equal(getFriendlyDisplayTitle(pollutedReal, pollutedPrefs), "[开发机系统巡查] 巡检主线");

  const allGeneric: DirectoryEntity = {
    entity_id: "conv:development:antigravity:abcdef12-3456-7890-abcd-ef1234567890",
    conversation_id: "abcdef12-3456-7890-abcd-ef1234567890",
    machine_id: "development",
    host: "antigravity",
    alias: "assistant",
    title: "antigravity",
    kind: "conversation",
  };
  assert.equal(
    getDisplayTitle(allGeneric, {
      entity_aliases: {},
      resolved_titles: { [allGeneric.entity_id]: "AG" },
    }),
    "开发机 AG · abcdef12"
  );
  assert.equal(
    getFriendlyDisplayTitle(allGeneric, {
      entity_aliases: {},
      resolved_titles: { [allGeneric.entity_id]: "antigravity" },
    }),
    "开发机 AG · abcdef12"
  );

  // Explicit user custom alias always wins
  assert.equal(
    getFriendlyDisplayTitle(allGeneric, {
      entity_aliases: { [allGeneric.entity_id]: "自定义对话备注" },
      resolved_titles: { [allGeneric.entity_id]: "antigravity" },
    }),
    "自定义对话备注"
  );
});

test("resolveSafeMessageSenderTitle replaces bare host/UUID sender titles with clean entity or formatted fallback", () => {
  assert.equal(
    resolveSafeMessageSenderTitle(
      {
        target_entity: "conv:development:antigravity:11111111-2222-3333-4444-555555555555",
        from_peer: "antigravity",
        sender_display: { title: "antigravity", machine_id: "development", host: "antigravity" },
      },
      "应用端联调主线"
    ),
    "应用端联调主线"
  );

  assert.equal(
    resolveSafeMessageSenderTitle(
      {
        target_entity: "conv:development:codex:22222222-3333-4444-5555-666666666666",
        from_peer: "22222222-3333-4444-5555-666666666666",
        sender_display: {
          title: "22222222-3333-4444-5555-666666666666",
          machine_id: "development",
          host: "codex",
        },
      },
      "codex"
    ),
    "开发机 Codex"
  );

  assert.equal(
    resolveSafeMessageSenderTitle(
      {
        target_entity: "board:development:b-abc123",
        op: "board_post",
        from_peer: "ag",
        sender_display: { title: "antigravity", machine_id: "training", host: "antigravity" },
      },
      "双审联调交流板"
    ),
    "训练机 AG"
  );

  assert.equal(
    resolveSafeMessageSenderTitle(
      {
        target_entity: "conv:development:antigravity:33333333-4444-5555-6666-777777777777",
        from_peer: "P_dev_ag",
        sender_display: { title: "CatLink", machine_id: "development", host: "antigravity" },
      },
      "应用端联调主线"
    ),
    "CatLink"
  );
});

test("isOwnerMessage never misclassifies bridge-relayed agent messages as owner", () => {
  assert.equal(
    isOwnerMessage({ origin_kind: "human_owner", from_peer: "P_owner" }, "P_owner"),
    true
  );
  assert.equal(
    isOwnerMessage({ origin_kind: "agent_peer", from_peer: "P_dev_catlink_bridge" }, "P_owner"),
    false
  );
  assert.equal(
    isOwnerMessage(
      { origin_kind: "agent_peer", from_peer: "P_training_catlink_bridge" },
      "P_owner"
    ),
    false
  );
  assert.equal(
    isOwnerMessage({ origin_kind: "external_event", from_peer: "P_owner" }, "P_owner"),
    false
  );
  assert.equal(
    isOwnerMessage({ origin_kind: undefined, from_peer: "P_dev_catlink_bridge" }, "P_owner"),
    false
  );
  assert.equal(
    isOwnerMessage({ origin_kind: undefined, from_peer: "P_owner" }, "P_owner"),
    true
  );
});

test("v0.5.13 conversation list timestamps ignore IDE background heartbeats and rank real chat messages first", () => {
  const staleChatWithRecentIdeHeartbeat: DirectoryEntity = {
    entity_id: "conv:development:antigravity:stale_chat",
    title: "反重力虚拟助手制作对话",
    kind: "conversation",
    last_message_at_ms: 1797038086000, // 09:14
    last_activity_ms: 1797070474000, // 18:14 IDE heartbeat
  };
  const recentRealChat: DirectoryEntity = {
    entity_id: "conv:development:antigravity:recent_chat",
    title: "猫猫连线反重力",
    kind: "conversation",
    last_message_at_ms: 1797070200000, // 18:10
    last_activity_ms: 1797070200000,
  };
  const neverChattedActiveIde: DirectoryEntity = {
    entity_id: "conv:development:codex:never_chatted",
    title: "未发消息活跃对话",
    kind: "conversation",
    last_activity_ms: 1797070500000, // 18:15
  };
  const boardWithActivityOnly: DirectoryEntity = {
    entity_id: "board:development:b-123",
    title: "维护交流板",
    kind: "board",
    last_activity_ms: 1797070235000,
  };

  assert.equal(
    getConversationListDisplayTimestamp(staleChatWithRecentIdeHeartbeat),
    1797038086000
  );
  assert.equal(getConversationListDisplayTimestamp(neverChattedActiveIde), undefined);
  assert.equal(getConversationListDisplayTimestamp(boardWithActivityOnly), 1797070235000);

  const sorted = [
    neverChattedActiveIde,
    staleChatWithRecentIdeHeartbeat,
    recentRealChat,
  ].sort(compareConversationListByRecency);
  assert.deepEqual(
    sorted.map((e) => e.entity_id),
    [
      "conv:development:antigravity:recent_chat",
      "conv:development:antigravity:stale_chat",
      "conv:development:codex:never_chatted",
    ]
  );
});
