import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_PERSONALIZATION, type DirectoryEntity } from "../api/types.ts";
import {
  TRANSFER_ENTITY_ID,
  getDisplayTitle,
  getEffectiveNotifyMode,
  hostFilterToApiValue,
  isEntityInMyContacts,
  looksLikeRawConversationId,
  parseEntityCoordinates,
  shouldShowInMainMessages,
} from "./entityHelpers.ts";

test("getDisplayTitle prefers custom alias > resolved title > entity alias > raw title", () => {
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
