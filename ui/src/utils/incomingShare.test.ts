import assert from "node:assert/strict";
import test from "node:test";
import type { DirectoryEntity } from "../api/types.ts";
import {
  buildInitialShareComposerText,
  buildShareTargetCandidates,
  isValidIncomingShareUrl,
  normalizeIncomingSharePayload,
} from "./incomingShare.ts";
import { TRANSFER_ENTITY_ID } from "./entityHelpers.ts";

test("isValidIncomingShareUrl allows strictly same-origin shared-inbox URLs and blocks traversal", () => {
  assert.equal(
    isValidIncomingShareUrl("https://appassets.androidplatform.net/shared-inbox/sh_1/f_1"),
    true
  );
  assert.equal(isValidIncomingShareUrl("/shared-inbox/sh_1/f_1"), true);
  assert.equal(isValidIncomingShareUrl("file:///data/data/io.github.jurybu.catlink/config.json"), false);
  assert.equal(isValidIncomingShareUrl("https://evil.example/shared-inbox/sh_1/f_1"), false);
  assert.equal(
    isValidIncomingShareUrl("https://appassets.androidplatform.net/shared-inbox/sh_1/../secret"),
    false
  );
});

test("normalizeIncomingSharePayload validates files, text, and skips malformed or unsafe URLs", () => {
  const parsed = normalizeIncomingSharePayload(
    JSON.stringify({
      batch_id: "sh_abc123",
      created_at_ms: 1797031000000,
      subject: "CatCloud 诊断包",
      text: "附带脱敏运行日志",
      files: [
        {
          id: "f_1",
          name: "catcloud-diag.txt",
          mime_type: "text/plain",
          size_bytes: 4096,
          is_image: false,
          url: "https://appassets.androidplatform.net/shared-inbox/sh_abc123/f_1",
        },
        {
          id: "f_bad",
          name: "bad.txt",
          mime_type: "text/plain",
          size_bytes: 128,
          is_image: false,
          url: "file:///etc/passwd",
        },
      ],
      skipped_reasons: ["测试跳过原因"],
    })
  );

  assert.ok(parsed);
  assert.equal(parsed.batch_id, "sh_abc123");
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].name, "catcloud-diag.txt");
  assert.equal(parsed.skipped_reasons.length, 1);
  assert.equal(buildInitialShareComposerText(parsed), "CatCloud 诊断包\n附带脱敏运行日志");

  // Duplicate subject already inside text is not repeated
  const dedup = normalizeIncomingSharePayload({
    batch_id: "sh_dedup",
    subject: "GitHub",
    text: "GitHub - https://github.com/JuryBu/CatLink",
    files: [],
    skipped_reasons: [],
  });
  assert.ok(dedup);
  assert.equal(buildInitialShareComposerText(dedup), "GitHub - https://github.com/JuryBu/CatLink");

  // Completely empty payload returns null
  assert.equal(
    normalizeIncomingSharePayload({
      batch_id: "sh_empty",
      text: "",
      subject: "",
      files: [],
      skipped_reasons: [],
    }),
    null
  );
});

test("buildShareTargetCandidates pins transfer helper first, excludes inbox, and filters by search query", () => {
  const entities: DirectoryEntity[] = [
    {
      entity_id: "owner:inbox",
      kind: "inbox",
      title: "主人通知收件箱",
      unread_count: 0,
    },
    {
      entity_id: TRANSFER_ENTITY_ID,
      kind: "transfer",
      title: "文件传输助手",
      unread_count: 0,
    },
    {
      entity_id: "conv:development:antigravity:catcloud",
      kind: "conversation",
      machine_id: "development",
      host: "antigravity",
      title: "猫猫云梯核心开发对话",
      last_activity_ms: 2000,
      unread_count: 0,
    },
    {
      entity_id: "board:shared_ops",
      kind: "board",
      machine_id: "development",
      title: "双机日常巡查协同板",
      last_activity_ms: 1000,
      unread_count: 0,
    },
  ];

  const all = buildShareTargetCandidates({
    entities,
    customAliases: {},
    resolvedTitles: {},
    pinnedEntities: [],
    query: "",
  });
  assert.equal(all[0].entity_id, TRANSFER_ENTITY_ID);
  assert.equal(all.some((c) => c.entity_id === "owner:inbox"), false);
  assert.equal(all[1].entity_id, "conv:development:antigravity:catcloud");
  assert.equal(all[2].entity_id, "board:shared_ops");

  const filtered = buildShareTargetCandidates({
    entities,
    customAliases: {},
    resolvedTitles: {},
    pinnedEntities: [],
    query: "云梯",
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].entity_id, "conv:development:antigravity:catcloud");

  // Custom alias overrides display title and supports alias search; newer last_activity_ms sorts earlier
  const extraEntities: DirectoryEntity[] = [
    ...entities,
    {
      entity_id: "conv:mac-studio:claude-code:newer_conv",
      kind: "conversation",
      machine_id: "mac-studio",
      host: "claude-code",
      title: "旧原标题",
      last_activity_ms: 9999,
      unread_count: 0,
    },
  ];
  const withAlias = buildShareTargetCandidates({
    entities: extraEntities,
    customAliases: { "conv:mac-studio:claude-code:newer_conv": "我的自定义备注名" },
    resolvedTitles: {},
    pinnedEntities: [],
    query: "",
  });
  assert.equal(withAlias[0].entity_id, TRANSFER_ENTITY_ID);
  assert.equal(withAlias[1].entity_id, "conv:mac-studio:claude-code:newer_conv");
  assert.equal(withAlias[1].title, "我的自定义备注名");
  assert.ok(withAlias[1].subtitle.includes("mac-studio"));

  const aliasHit = buildShareTargetCandidates({
    entities: extraEntities,
    customAliases: { "conv:mac-studio:claude-code:newer_conv": "我的自定义备注名" },
    resolvedTitles: {},
    pinnedEntities: [],
    query: "自定义备注",
  });
  assert.equal(aliasHit.length, 1);
  assert.equal(aliasHit[0].entity_id, "conv:mac-studio:claude-code:newer_conv");
});
