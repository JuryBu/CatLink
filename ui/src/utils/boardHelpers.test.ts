import assert from "node:assert/strict";
import test from "node:test";
import type {
  BoardMemberInfo,
  BoardPostItem,
  CleanMessageView,
  DirectoryEntity,
} from "../api/types.ts";
import {
  formatBoardFilterModeLabel,
  isOwnerSubscribedToBoard,
  isRawMemberKeyString,
  parseBoardIdentityKey,
  resolveBoardMemberDisplay,
  resolveBoardMentionChip,
  resolveBoardPostAuthor,
  type BoardResolveContext,
} from "./boardHelpers.ts";

const VALID_PNG_DATA_URL_A =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
const VALID_WEBP_DATA_URL_B =
  "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
const OWNER_AVATAR_DATA_URL =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

const DEV_AG_CONV_ID = "7e5d57ad-1111-4222-8333-444455556666";
const DEV_AG_ENTITY_ID = `conv:development:antigravity:${DEV_AG_CONV_ID}`;
const DEV_AG_TUPLE_KEY = `["development","antigravity","desktop","${DEV_AG_CONV_ID}"]`;

const TRAIN_CODEX_CONV_ID = "deadbeef-2222-4333-8444-555566667777";
const TRAIN_CODEX_ENTITY_ID = `conv:training:codex:${TRAIN_CODEX_CONV_ID}`;
const TRAIN_CODEX_TUPLE_KEY = `["training","codex","cli","${TRAIN_CODEX_CONV_ID}"]`;

const DEV_WSF_CONV_ID = "cobalt-meadow-42";
const DEV_WSF_ENTITY_ID = `conv:development:windsurf:${DEV_WSF_CONV_ID}`;
const DEV_WSF_TUPLE_KEY = `["development","windsurf","ide","${DEV_WSF_CONV_ID}"]`;

const OWNER_TUPLE_KEY = '["development","catlink","desktop","owner-catlink"]';

function makeContext(overrides?: {
  entities?: DirectoryEntity[];
  aliases?: Record<string, string>;
  resolvedTitles?: Record<string, string>;
  avatars?: Record<string, string>;
  ownerDisplayName?: string;
  ownerAvatar?: string | null;
  ownerPeerId?: string;
}): BoardResolveContext {
  return {
    entities: overrides?.entities ?? [
      {
        entity_id: DEV_AG_ENTITY_ID,
        title: "交流板前端体验主线",
        kind: "conversation",
        machine_id: "development",
        host: "antigravity",
        conversation_id: DEV_AG_CONV_ID,
        workspace: "catlink-ui",
        online: true,
      },
      {
        entity_id: TRAIN_CODEX_ENTITY_ID,
        title: "训练机后端协议联调",
        alias: "训练机联调搭档",
        kind: "conversation",
        machine_id: "training",
        host: "codex",
        conversation_id: TRAIN_CODEX_CONV_ID,
        workspace: "gateway-core",
      },
    ],
    personalization: {
      entity_aliases: overrides?.aliases ?? {},
      resolved_titles: overrides?.resolvedTitles ?? {},
      entity_avatars: overrides?.avatars ?? {},
      owner_display_name: overrides?.ownerDisplayName ?? "星尘主人",
      owner_avatar_data_url:
        overrides?.ownerAvatar !== undefined ? overrides.ownerAvatar : OWNER_AVATAR_DATA_URL,
    },
    ownerPeerId: overrides?.ownerPeerId ?? "P_owner",
  };
}

test("parseBoardIdentityKey parses JSON tuples, canonical conv IDs, objects, and owner sentinels", () => {
  assert.deepEqual(parseBoardIdentityKey(DEV_AG_TUPLE_KEY), {
    machine_id: "development",
    host: "antigravity",
    surface: "desktop",
    conversation_id: DEV_AG_CONV_ID,
    entity_id: DEV_AG_ENTITY_ID,
    is_owner: false,
  });

  assert.deepEqual(parseBoardIdentityKey(TRAIN_CODEX_ENTITY_ID), {
    machine_id: "training",
    host: "codex",
    conversation_id: TRAIN_CODEX_CONV_ID,
    entity_id: TRAIN_CODEX_ENTITY_ID,
    is_owner: false,
  });

  assert.deepEqual(
    parseBoardIdentityKey({
      machine_id: "development",
      host: "windsurf",
      surface: "ide",
      conversation_id: DEV_WSF_CONV_ID,
    }),
    {
      machine_id: "development",
      host: "windsurf",
      surface: "ide",
      conversation_id: DEV_WSF_CONV_ID,
      entity_id: DEV_WSF_ENTITY_ID,
      is_owner: false,
    }
  );

  // Owner formats
  const ownerTuple = parseBoardIdentityKey(OWNER_TUPLE_KEY);
  assert.equal(ownerTuple?.is_owner, true);
  assert.equal(ownerTuple?.host, "catlink");
  assert.equal(ownerTuple?.conversation_id, "owner-catlink");

  assert.equal(parseBoardIdentityKey("P_owner")?.is_owner, true);
  assert.equal(parseBoardIdentityKey("owner-catlink")?.is_owner, true);
  assert.equal(parseBoardIdentityKey("owner:inbox")?.is_owner, true);
  assert.equal(parseBoardIdentityKey("catlink 会话 (owner-ca)")?.is_owner, true);
  assert.equal(
    parseBoardIdentityKey({ host: "catlink", conversation_id: "owner-catlink" })?.is_owner,
    true
  );
  assert.equal(
    parseBoardIdentityKey({ machine_id: "training", conversation_id: "owner-catlink" })?.is_owner,
    true
  );

  // Invalid / plain text
  assert.equal(parseBoardIdentityKey(null), null);
  assert.equal(parseBoardIdentityKey(undefined), null);
  assert.equal(parseBoardIdentityKey("   "), null);
  assert.equal(parseBoardIdentityKey("常规中文群名称"), null);
});

test("isRawMemberKeyString catches raw tuples, conv IDs, and synthetic catlink placeholders without false positives", () => {
  assert.equal(isRawMemberKeyString(DEV_AG_TUPLE_KEY), true);
  assert.equal(isRawMemberKeyString(OWNER_TUPLE_KEY), true);
  assert.equal(isRawMemberKeyString(DEV_AG_ENTITY_ID), true);
  assert.equal(isRawMemberKeyString("catlink 会话 (owner-ca)"), true);
  assert.equal(isRawMemberKeyString("owner-catlink"), true);
  assert.equal(isRawMemberKeyString("P_owner"), true);

  assert.equal(isRawMemberKeyString(""), false);
  assert.equal(isRawMemberKeyString(null), false);
  assert.equal(isRawMemberKeyString("[双机协作] 交流板联调"), false);
  assert.equal(isRawMemberKeyString("CatLink"), false);
  assert.equal(isRawMemberKeyString("前端打磨主线"), false);
});

test("resolveBoardMemberDisplay enforces exact naming priority, custom avatars, and owner identity", () => {
  const memberWithOldName: BoardMemberInfo = {
    member_key: DEV_AG_TUPLE_KEY,
    title: DEV_AG_TUPLE_KEY,
    display_name: "板成员旧昵称",
    role: "coordinator",
    filter_mode: "mute",
    delivery_mode: "next_model_boundary",
    subscription_state: "active",
    joined_at: "2026-12-01T10:00:00Z",
  };

  // Priority 1: Owner custom alias wins over live entity title & board member name
  const ctxWithAlias = makeContext({
    aliases: { [DEV_AG_ENTITY_ID]: "我的头号猫娘备注" },
    resolvedTitles: { [DEV_AG_ENTITY_ID]: "本地缓存旧标题" },
    avatars: { [DEV_AG_ENTITY_ID]: VALID_PNG_DATA_URL_A },
  });
  const actor1 = resolveBoardMemberDisplay(memberWithOldName, ctxWithAlias);
  assert.equal(actor1.displayName, "我的头号猫娘备注");
  assert.equal(actor1.entityId, DEV_AG_ENTITY_ID);
  assert.equal(actor1.avatarDataUrl, VALID_PNG_DATA_URL_A);
  assert.equal(actor1.isOwner, false);
  assert.equal(actor1.canJumpDirect, true);
  assert.equal(actor1.filterMode, "mute");
  assert.equal(actor1.workspace, "catlink-ui");

  // Priority 2: Live directory entity title overrides board member old name
  const ctxNoAlias = makeContext({
    resolvedTitles: { [DEV_AG_ENTITY_ID]: "本地缓存旧标题" },
    avatars: { [DEV_AG_ENTITY_ID]: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
  });
  const actor2 = resolveBoardMemberDisplay(memberWithOldName, ctxNoAlias);
  assert.equal(actor2.displayName, "交流板前端体验主线");
  // Unsafe SVG data URL must be stripped to null
  assert.equal(actor2.avatarDataUrl, null);

  // Priority 2 prefers matchedEntity.alias over matchedEntity.title when valid
  const codexActor = resolveBoardMemberDisplay(
    {
      member_key: TRAIN_CODEX_TUPLE_KEY,
      title: "Codex",
      display_name: "板内旧名",
    },
    ctxNoAlias
  );
  assert.equal(codexActor.displayName, "训练机联调搭档");
  assert.equal(codexActor.entityId, TRAIN_CODEX_ENTITY_ID);

  // Priority 3: Board member display_name/alias/title when directory entity is absent or raw
  const ctxRawEntity = makeContext({
    entities: [
      {
        entity_id: DEV_WSF_ENTITY_ID,
        title: DEV_WSF_CONV_ID,
        kind: "conversation",
        machine_id: "development",
        host: "windsurf",
        conversation_id: DEV_WSF_CONV_ID,
      },
    ],
    resolvedTitles: { [DEV_WSF_ENTITY_ID]: "缓存兜底名" },
  });
  const actor3 = resolveBoardMemberDisplay(
    {
      member_key: DEV_WSF_TUPLE_KEY,
      display_name: "文档巡查助手",
      title: DEV_WSF_TUPLE_KEY,
    },
    ctxRawEntity
  );
  assert.equal(actor3.displayName, "文档巡查助手");

  // Priority 4: Locally cached resolved_titles when board member name is raw JSON / generic placeholder
  const actor4 = resolveBoardMemberDisplay(
    {
      member_key: DEV_WSF_TUPLE_KEY,
      display_name: DEV_WSF_TUPLE_KEY,
      alias: "windsurf",
      title: "Windsurf 会话 (cobalt-m)",
    },
    ctxRawEntity
  );
  assert.equal(actor4.displayName, "缓存兜底名");

  // Priority 5: Friendly short fallback name (e.g. "开发机 AG · 7e5d57ad") when all sources are raw/empty
  const emptyCtx = makeContext({ entities: [], aliases: {}, resolvedTitles: {} });
  const actor5 = resolveBoardMemberDisplay(
    {
      member_key: DEV_AG_TUPLE_KEY,
      title: DEV_AG_TUPLE_KEY,
      display_name: "antigravity",
    },
    emptyCtx
  );
  assert.equal(actor5.displayName, "开发机 AG · 7e5d57ad");
  assert.equal(actor5.canJumpDirect, true);

  // Owner member never leaks "catlink 会话 (owner-ca)" and cannot jump direct
  const ownerActor = resolveBoardMemberDisplay(
    {
      member_key: OWNER_TUPLE_KEY,
      title: "catlink 会话 (owner-ca)",
      display_name: "catlink 会话 (owner-ca)",
      host: "catlink",
      conversation_id: "owner-catlink",
    },
    ctxWithAlias
  );
  assert.equal(ownerActor.isOwner, true);
  assert.equal(ownerActor.displayName, "星尘主人");
  assert.equal(ownerActor.avatarDataUrl, OWNER_AVATAR_DATA_URL);
  assert.equal(ownerActor.canJumpDirect, false);
});

test("resolveBoardPostAuthor handles CleanMessageView, BoardPostItem, owner placeholders, and departed authors", () => {
  const boardMembers: BoardMemberInfo[] = [
    {
      member_key: DEV_AG_TUPLE_KEY,
      title: "旧板内标题",
      role: "member",
      filter_mode: "mute",
    },
    {
      member_key: OWNER_TUPLE_KEY,
      title: "catlink 会话 (owner-ca)",
      role: "owner",
    },
  ];
  const ctx = makeContext({
    aliases: {
      [DEV_AG_ENTITY_ID]: "开发机头号助手",
      [TRAIN_CODEX_ENTITY_ID]: "已退板的老伙计",
    },
    avatars: {
      [DEV_AG_ENTITY_ID]: VALID_PNG_DATA_URL_A,
      [TRAIN_CODEX_ENTITY_ID]: VALID_WEBP_DATA_URL_B,
    },
  });

  // 1. CleanMessageView with meta.author_key JSON tuple and bridge from_peer
  const cleanMsg: CleanMessageView = {
    msg_id: "msg-board-1",
    target_entity: "board:development:b-demo0001",
    from_peer: "P_dev_catlink_bridge",
    from_machine: "development",
    origin_kind: "agent_peer",
    created_at_ms: 1700000000000,
    op: "board_post",
    recipients: [],
    body: "已提交新版方案",
    meta: {
      author_key: DEV_AG_TUPLE_KEY,
    },
    sender_display: {
      title: DEV_AG_TUPLE_KEY,
      host: "antigravity",
      machine_id: "development",
    },
    states: [],
  };
  const authorFromMsg = resolveBoardPostAuthor(cleanMsg, boardMembers, ctx);
  assert.equal(authorFromMsg.isOwner, false);
  assert.equal(authorFromMsg.displayName, "开发机头号助手");
  assert.equal(authorFromMsg.avatarDataUrl, VALID_PNG_DATA_URL_A);
  assert.equal(authorFromMsg.entityId, DEV_AG_ENTITY_ID);
  assert.equal(authorFromMsg.canJumpDirect, true);
  assert.ok(authorFromMsg.member);

  // 2. BoardPostItem from a departed author NOT in boardMembers, with raw JSON tuple author_title
  const departedPost: BoardPostItem = {
    seq: 9,
    floor: 9,
    post_id: "post-departed-9",
    author_title: TRAIN_CODEX_TUPLE_KEY,
    author_key: TRAIN_CODEX_TUPLE_KEY,
    body: "这是退板前留下的结论",
  };
  const departedAuthor = resolveBoardPostAuthor(departedPost, boardMembers, ctx);
  assert.equal(departedAuthor.isOwner, false);
  assert.equal(departedAuthor.displayName, "已退板的老伙计");
  assert.equal(departedAuthor.avatarDataUrl, VALID_WEBP_DATA_URL_B);
  assert.equal(departedAuthor.entityId, TRAIN_CODEX_ENTITY_ID);
  assert.equal(departedAuthor.member, undefined);
  assert.equal(departedAuthor.canJumpDirect, true);

  // 3. Departed author with NO directory entity & NO alias still never leaks raw JSON array
  const unindexedPost: BoardPostItem = {
    seq: 10,
    author_title: '["training","codex","cli","aabbccdd-0000-4000-8000-000000000001"]',
    body: "孤立历史楼层",
  };
  const fallbackAuthor = resolveBoardPostAuthor(unindexedPost, boardMembers, ctx);
  assert.equal(fallbackAuthor.displayName, "训练机 Codex · aabbccdd");
  assert.equal(fallbackAuthor.displayName.startsWith("["), false);

  // 4. Owner post with synthetic "catlink 会话 (owner-ca)" title
  const ownerPost: BoardPostItem = {
    seq: 11,
    author_title: "catlink 会话 (owner-ca)",
    author: {
      machine_id: "development",
      host: "catlink",
      surface: "desktop",
      conversation_id: "owner-catlink",
    },
    body: "收到，按这个来！",
  };
  const ownerAuthor = resolveBoardPostAuthor(ownerPost, boardMembers, ctx);
  assert.equal(ownerAuthor.isOwner, true);
  assert.equal(ownerAuthor.displayName, "星尘主人");
  assert.equal(ownerAuthor.avatarDataUrl, OWNER_AVATAR_DATA_URL);
  assert.equal(ownerAuthor.canJumpDirect, false);

  // 5. CleanMessageView with origin_kind="human_owner" always resolves as owner
  const ownerCleanMsg: Partial<CleanMessageView> = {
    origin_kind: "human_owner",
    from_peer: "P_owner",
    sender_display: {
      title: "catlink 会话 (owner-ca)",
      host: "catlink",
      machine_id: "development",
    },
    meta: {},
  };
  const ownerMsgActor = resolveBoardPostAuthor(ownerCleanMsg, boardMembers, ctx);
  assert.equal(ownerMsgActor.isOwner, true);
  assert.equal(ownerMsgActor.displayName, "星尘主人");

  // 6. CleanMessageView with meta.author object & host shorthand ("ag" -> "antigravity")
  const shorthandMsg: Partial<CleanMessageView> = {
    origin_kind: "agent_peer",
    from_peer: "P_owner",
    meta: {
      author: {
        machine_id: "development",
        host: "ag",
        conversation_id: DEV_AG_CONV_ID,
      },
    },
    sender_display: {
      title: "AG",
      host: "ag",
      machine_id: "development",
    },
  };
  const shorthandActor = resolveBoardPostAuthor(shorthandMsg, boardMembers, ctx);
  assert.equal(shorthandActor.isOwner, false);
  assert.equal(shorthandActor.displayName, "开发机头号助手");
  assert.equal(shorthandActor.entityId, DEV_AG_ENTITY_ID);
});

test("resolveBoardMentionChip translates @all, JSON tuples, conv IDs, owner tokens, and Chinese aliases", () => {
  const boardMembers: BoardMemberInfo[] = [
    {
      member_key: DEV_AG_TUPLE_KEY,
      alias: "前端搭档",
      title: "交流板前端体验主线",
    },
    {
      member_key: OWNER_TUPLE_KEY,
      title: "catlink 会话 (owner-ca)",
    },
  ];
  const ctx = makeContext({
    aliases: { [DEV_AG_ENTITY_ID]: "自定义前端备注" },
    avatars: {
      [DEV_AG_ENTITY_ID]: VALID_PNG_DATA_URL_A,
      [TRAIN_CODEX_ENTITY_ID]: VALID_WEBP_DATA_URL_B,
    },
  });

  // @all variants
  for (const token of ["all", "@all", "ALL", "所有人", "@所有人"]) {
    const chip = resolveBoardMentionChip(token, boardMembers, ctx);
    assert.equal(chip.isAll, true);
    assert.equal(chip.isOwner, false);
    assert.equal(chip.label, "所有人");
    assert.equal(chip.avatarDataUrl, null);
  }

  // Raw JSON tuple mention -> resolved alias + avatar (never raw JSON)
  const tupleChip = resolveBoardMentionChip(DEV_AG_TUPLE_KEY, boardMembers, ctx);
  assert.equal(tupleChip.isAll, false);
  assert.equal(tupleChip.isOwner, false);
  assert.equal(tupleChip.label, "自定义前端备注");
  assert.equal(tupleChip.entityId, DEV_AG_ENTITY_ID);
  assert.equal(tupleChip.avatarDataUrl, VALID_PNG_DATA_URL_A);

  // Canonical conv:... mention for non-member directory entity
  const convChip = resolveBoardMentionChip(TRAIN_CODEX_ENTITY_ID, boardMembers, ctx);
  assert.equal(convChip.label, "训练机联调搭档");
  assert.equal(convChip.entityId, TRAIN_CODEX_ENTITY_ID);
  assert.equal(convChip.avatarDataUrl, VALID_WEBP_DATA_URL_B);

  // Chinese alias mention matching board member
  const aliasChip = resolveBoardMentionChip("@前端搭档", boardMembers, ctx);
  assert.equal(aliasChip.label, "自定义前端备注");
  assert.equal(aliasChip.entityId, DEV_AG_ENTITY_ID);
  assert.equal(aliasChip.avatarDataUrl, VALID_PNG_DATA_URL_A);

  // Owner JSON tuple mention
  const ownerChip = resolveBoardMentionChip(OWNER_TUPLE_KEY, boardMembers, ctx);
  assert.equal(ownerChip.isOwner, true);
  assert.equal(ownerChip.isAll, false);
  assert.equal(ownerChip.label, "星尘主人");
  assert.equal(ownerChip.avatarDataUrl, OWNER_AVATAR_DATA_URL);

  // Truncated/malformed raw tuple must never leak verbatim onto chip
  const brokenTuple = '["development","antigravity","desktop","trunc';
  const brokenChip = resolveBoardMentionChip(brokenTuple, boardMembers, ctx);
  assert.equal(brokenChip.label.startsWith("["), false);
});

test("formatBoardFilterModeLabel maps mute, only, all and delivery fallbacks to clear Chinese badges", () => {
  assert.deepEqual(formatBoardFilterModeLabel("mute"), {
    label: "仅 @ 穿透",
    tone: "muted",
  });
  assert.deepEqual(formatBoardFilterModeLabel("only"), {
    label: "关注特定成员",
    tone: "selective",
  });
  assert.deepEqual(formatBoardFilterModeLabel("all"), {
    label: "全帖提醒",
    tone: "active",
  });
  assert.deepEqual(formatBoardFilterModeLabel(undefined, "quiet"), {
    label: "仅 @ 穿透",
    tone: "muted",
  });
  assert.deepEqual(formatBoardFilterModeLabel(undefined, undefined), {
    label: "全帖提醒",
    tone: "active",
  });
});

test("isOwnerSubscribedToBoard respects explicit flags, owner-catlink member presence, and legacy default", () => {
  const baseBoard: DirectoryEntity = {
    entity_id: "board:development:b-demo1001",
    title: "测试交流板",
    kind: "board",
    machine_id: "development",
    board_id: "b-demo1001",
  };

  // Explicit false flags win (including Bridge v1.7.4+ null subscription_state & is_member=false)
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, subscribed: false }), false);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, joined: false }), false);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, owner_subscribed: false }), false);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, is_member: false }), false);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, subscription_state: null }), false);
  assert.equal(
    isOwnerSubscribedToBoard({ ...baseBoard, subscription_state: "unsubscribed" }),
    false
  );

  // Explicit true flag wins (including subscription_state="active" & is_member=true)
  assert.equal(
    isOwnerSubscribedToBoard({ ...baseBoard, owner_subscribed: true }, [
      { member_key: DEV_AG_TUPLE_KEY, title: "助手" },
    ]),
    true
  );
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, is_member: true }), true);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, subscription_state: "active" }), true);

  // Roster containing owner-catlink -> subscribed
  const withOwner: BoardMemberInfo[] = [
    { member_key: DEV_AG_TUPLE_KEY, title: "助手" },
    { member_key: OWNER_TUPLE_KEY, title: "catlink 会话 (owner-ca)" },
  ];
  assert.equal(isOwnerSubscribedToBoard(baseBoard, withOwner), true);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, members: withOwner }), true);

  // Non-empty roster without owner -> spectating (not subscribed)
  const agentsOnly: BoardMemberInfo[] = [
    { member_key: DEV_AG_TUPLE_KEY, title: "助手甲" },
    { member_key: TRAIN_CODEX_TUPLE_KEY, title: "助手乙" },
  ];
  assert.equal(isOwnerSubscribedToBoard(baseBoard, agentsOnly), false);
  assert.equal(isOwnerSubscribedToBoard({ ...baseBoard, members: agentsOnly }), false);

  // Unknown flags & no roster -> default true for legacy gateway compatibility
  assert.equal(isOwnerSubscribedToBoard(baseBoard), true);
  assert.equal(isOwnerSubscribedToBoard(baseBoard, []), true);
});
