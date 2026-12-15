import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView, DirectoryEntity } from "../api/types.ts";
import {
  buildInAppForwardPayloadFromFile,
  buildInAppForwardPayloadFromMessage,
  buildInitialShareComposerText,
  buildShareTargetCandidates,
  extractGatewayFileIdFromUrl,
  extractSafeGatewayRelativePath,
  isValidIncomingShareUrl,
  normalizeIncomingSharePayload,
  pickDefaultShareTargetEntityId,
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

test("v0.5.13 gateway path extraction, forward payload normalization, and file_id parsing block traversal and strip tokens", () => {
  assert.equal(
    extractSafeGatewayRelativePath("http://127.0.0.1:19800/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7?token=secret123"),
    "/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7"
  );
  assert.equal(
    extractGatewayFileIdFromUrl("https://198.51.100.42:19843/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7?token=secret&variant=thumb"),
    "f_mxk8jgln_accbc65a9b94d1a7"
  );
  assert.equal(
    extractSafeGatewayRelativePath("http://127.0.0.1:19800/api/v1/bundles/b_123/entries/sandbox.md?token=secret"),
    "/api/v1/bundles/b_123/entries/sandbox.md"
  );
  assert.equal(extractSafeGatewayRelativePath("/api/v1/files/../../etc/passwd"), null);
  assert.equal(extractSafeGatewayRelativePath("file:///data/data/io.github.jurybu.catlink/a.txt"), null);

  assert.equal(isValidIncomingShareUrl("/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7"), true);
  assert.equal(isValidIncomingShareUrl("/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7?token=leak"), false);
  assert.equal(isValidIncomingShareUrl("javascript:alert(1)"), false);

  const normalizedForward = normalizeIncomingSharePayload({
    batch_id: "fw_native_1",
    mode: "forward",
    text: "",
    subject: "",
    files: [
      {
        id: "f_1",
        name: "sandbox.md",
        mime_type: "text/markdown",
        size_bytes: 12048,
        is_image: false,
        url: "/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7",
        file_id: "f_mxk8jgln_accbc65a9b94d1a7",
        source_url: "/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7",
      },
    ],
    skipped_reasons: [],
  });
  assert.ok(normalizedForward);
  assert.equal(normalizedForward.mode, "forward");
  assert.equal(normalizedForward.files.length, 1);
  assert.equal(normalizedForward.files[0].file_id, "f_mxk8jgln_accbc65a9b94d1a7");
  assert.equal(normalizedForward.files[0].source_url, "/api/v1/files/f_mxk8jgln_accbc65a9b94d1a7");
});

test("v0.5.13 buildInAppForwardPayloadFromFile and FromMessage preserve file_id, bundle entries, and default target skips source entity", () => {
  const filePayload = buildInAppForwardPayloadFromFile({
    name: "sandbox.md",
    bytes: 4096,
    url: "http://127.0.0.1:19800/api/v1/files/f_sandbox_123456?token=tok",
    sourceEntityId: "conv:development:antigravity:a",
  });
  assert.ok(filePayload);
  assert.equal(filePayload.mode, "forward");
  assert.equal(filePayload.source_entity_id, "conv:development:antigravity:a");
  assert.equal(filePayload.files[0].file_id, "f_sandbox_123456");
  assert.equal(filePayload.files[0].source_url, "/api/v1/files/f_sandbox_123456");
  assert.equal(filePayload.files[0].mime_type, "text/markdown");
  assert.equal(filePayload.files[0].source_scope, "uploads");

  const msg: CleanMessageView = {
    msg_id: "m_fwd_1",
    target_entity: TRANSFER_ENTITY_ID,
    from_peer: "P_owner",
    from_machine: "development",
    origin_kind: "human_owner",
    created_at_ms: 1797040000000,
    op: "msg",
    recipients: [],
    body: "这是一条带附件与bundle的测试消息",
    meta: {
      attachments: [
        {
          file_id: "f_doc_123456",
          name: "report.md",
          bytes: 2048,
          mime_type: "text/markdown",
        },
      ],
    },
    bundle_ref: {
      bundle_id: "bnd_999",
      total_bytes: 512,
      entries: [{ name: "notes.txt", raw_bytes: 512, mime: "text/plain" }],
    },
    sender_display: { title: "主人", host: "owner", machine_id: "development" },
    states: [],
  };

  const msgPayload = buildInAppForwardPayloadFromMessage({
    message: msg,
    sourceEntityId: TRANSFER_ENTITY_ID,
  });
  assert.ok(msgPayload);
  assert.equal(msgPayload.mode, "forward");
  assert.equal(msgPayload.text, "这是一条带附件与bundle的测试消息");
  assert.equal(msgPayload.files.length, 2);
  assert.equal(msgPayload.files[0].file_id, "f_doc_123456");
  assert.equal(msgPayload.files[0].source_scope, "transfer");
  assert.equal(msgPayload.files[1].source_url, "/api/v1/bundles/bnd_999/entries/notes.txt");

  const candidates = buildShareTargetCandidates({
    entities: [
      {
        entity_id: TRANSFER_ENTITY_ID,
        kind: "transfer",
        title: "文件传输助手",
        unread_count: 0,
      },
      {
        entity_id: "conv:development:antigravity:a",
        kind: "conversation",
        machine_id: "development",
        host: "antigravity",
        title: "目标对话A",
        last_activity_ms: 2000,
        unread_count: 0,
      },
    ],
    customAliases: {},
    resolvedTitles: {},
    pinnedEntities: [],
    query: "",
  });

  // Forwarding from transfer helper skips transfer and defaults to conversation A
  assert.equal(
    pickDefaultShareTargetEntityId({
      candidates,
      mode: "forward",
      defaultTargetEntityId: TRANSFER_ENTITY_ID,
      sourceEntityId: TRANSFER_ENTITY_ID,
    }),
    "conv:development:antigravity:a"
  );
  // Forwarding from conversation A defaults to transfer helper (first non-source candidate)
  assert.equal(
    pickDefaultShareTargetEntityId({
      candidates,
      mode: "forward",
      defaultTargetEntityId: "conv:development:antigravity:a",
      sourceEntityId: "conv:development:antigravity:a",
    }),
    TRANSFER_ENTITY_ID
  );
});

test("buildShareTargetCandidates includes active social friends, excludes blocked friends, and allows social media URLs", () => {
  const candidates = buildShareTargetCandidates({
    entities: [
      {
        entity_id: "dm:u_11111111111111111111:u_22222222222222222222",
        kind: "friend",
        peer_uid: "u_22222222222222222222",
        title: "小明",
        online: true,
        blocked: false,
        unread_count: 0,
      },
      {
        entity_id: "dm:u_11111111111111111111:u_33333333333333333333",
        kind: "friend",
        peer_uid: "u_33333333333333333333",
        title: "拉黑的人",
        online: false,
        blocked: true,
        unread_count: 0,
      },
      {
        entity_id: "conv:development:antigravity:a",
        kind: "conversation",
        machine_id: "development",
        host: "antigravity",
        title: "AI 对话",
        unread_count: 0,
      },
    ],
    customAliases: {},
    resolvedTitles: {},
    pinnedEntities: [],
    query: "",
  });

  const friendCand = candidates.find((c) => c.kind === "friend");
  assert.ok(friendCand, "active friend must be listed in share/forward targets");
  assert.equal(friendCand.title, "小明");
  assert.ok(friendCand.subtitle.includes("真人好友"));
  assert.equal(
    candidates.some((c) => c.title === "拉黑的人"),
    false,
    "blocked friend must be excluded from share/forward targets"
  );
  assert.equal(isValidIncomingShareUrl("/api/v1/social/media/bnd_test_01"), true);
  assert.equal(isValidIncomingShareUrl("https://appassets.androidplatform.net/social-media/bnd_test_01"), true);
});
