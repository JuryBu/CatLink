import assert from "node:assert/strict";
import test from "node:test";
import type { CleanMessageView, MessageSearchGroup, MessageSearchHit } from "../api/types.ts";
import {
  buildHighlightSegments,
  formatSearchHitTimestamp,
  matchesAllTokens,
  mergeAndGroupMessageSearchHits,
  searchLocalMessages,
  tokenizeSearchQuery,
  type UnifiedMessageHit,
} from "./messageSearch.ts";

function makeMessage(overrides: Partial<CleanMessageView> & { msg_id: string; target_entity: string }): CleanMessageView {
  return {
    msg_id: overrides.msg_id,
    target_entity: overrides.target_entity,
    from_peer: overrides.from_peer ?? "P_dev_demo_agent",
    from_machine: overrides.from_machine ?? "development",
    origin_kind: overrides.origin_kind ?? "agent_peer",
    created_at_ms: overrides.created_at_ms ?? 1_700_000_000_000,
    local_cursor_seq: overrides.local_cursor_seq ?? null,
    op: overrides.op ?? "chat",
    recipients: overrides.recipients ?? [],
    floor_number: overrides.floor_number ?? null,
    body: overrides.body ?? "",
    meta: overrides.meta ?? {},
    bundle_ref: overrides.bundle_ref ?? null,
    sender_display: overrides.sender_display ?? {
      title: "演示协作窗口",
      host: "antigravity",
      machine_id: "development",
    },
    states: overrides.states ?? [],
  };
}

test("tokenizeSearchQuery trims, lowercases, deduplicates in order and caps at 6 tokens", () => {
  assert.deepEqual(tokenizeSearchQuery(""), []);
  assert.deepEqual(tokenizeSearchQuery("   \t\n  "), []);
  assert.deepEqual(
    tokenizeSearchQuery("  CatLink   猫猫连线  catlink  搜索  "),
    ["catlink", "猫猫连线", "搜索"]
  );
  assert.deepEqual(
    tokenizeSearchQuery("one two THREE four five six seven eight"),
    ["one", "two", "three", "four", "five", "six"]
  );
});

test("matchesAllTokens performs case-insensitive multi-token bilingual matching and resists regex metacharacters", () => {
  const sample = "CatLink 跨机消息搜索 v0.5 (Beta) [OK] C++ a*b+c? 完整支持";
  assert.equal(matchesAllTokens(sample, tokenizeSearchQuery("catlink 搜索 beta")), true);
  assert.equal(matchesAllTokens(sample, tokenizeSearchQuery("CATLINK 不存在词")), false);
  assert.equal(matchesAllTokens(sample, []), false);
  assert.equal(matchesAllTokens("", ["catlink"]), false);

  // Regex metacharacters must be treated literally and never throw
  assert.doesNotThrow(() => {
    assert.equal(matchesAllTokens(sample, tokenizeSearchQuery("c++ (beta) [ok] a*b+c?")), true);
    assert.equal(matchesAllTokens("plain text", tokenizeSearchQuery(".*+?()[]^$|\\")), false);
  });
});

test("buildHighlightSegments crops long text around first match, merges adjacent highlights and never drops chars", () => {
  const prefix = "这是一段用于测试长消息前后文智能截断功能的引导文字，用来确保目标关键词出现在正文较靠后的位置以便验证窗口偏移";
  const keyword = "CatLink搜索引擎";
  const suffix = "已经完成本地与远端融合检索联调，并且所有边缘用例都已经通过自动化单元测试验证完毕。";
  const longText = `${prefix}\n\n   ${keyword}   ${suffix}`;

  const segments = buildHighlightSegments(longText, "catlink搜索引擎 融合", 64);
  const joined = segments.map((s) => s.text).join("");

  // Must start and end with ellipsis because keyword sits deep in the middle
  assert.equal(joined.startsWith("…"), true);
  assert.equal(joined.endsWith("…"), true);
  assert.ok(joined.length <= 64, `expected snippet length <= 64, got ${joined.length}`);

  // First matched keyword must be visible and highlighted
  const highlightedTexts = segments.filter((s) => s.highlight).map((s) => s.text.toLowerCase());
  assert.ok(highlightedTexts.includes("catlink搜索引擎"), `expected keyword highlight in ${JSON.stringify(segments)}`);

  // Roughly ~18 chars of leading context before first match (after leading "…")
  const firstMatchIdx = joined.toLowerCase().indexOf("catlink搜索引擎");
  assert.ok(firstMatchIdx >= 10 && firstMatchIdx <= 22, `unexpected match offset ${firstMatchIdx} in "${joined}"`);

  // Adjacent/overlapping tokens merge cleanly into a single highlighted span without losing characters
  const mergedSegs = buildHighlightSegments("Hello CatLinkWorld!", "cat link catlink", 88);
  assert.equal(mergedSegs.map((s) => s.text).join(""), "Hello CatLinkWorld!");
  assert.deepEqual(mergedSegs, [
    { text: "Hello ", highlight: false },
    { text: "CatLink", highlight: true },
    { text: "World!", highlight: false },
  ]);

  // Special regex chars, HTML tags and empty query never throw or inject HTML
  assert.doesNotThrow(() => {
    const special = buildHighlightSegments("<script>a.*+?()[]</script>", ".*+?()[]", 88);
    assert.equal(special.map((s) => s.text).join(""), "<script>a.*+?()[]</script>");
    assert.equal(special.some((s) => s.highlight && s.text === ".*+?()[]"), true);

    assert.deepEqual(buildHighlightSegments("   ", "abc"), []);
    assert.deepEqual(buildHighlightSegments("正常文本\n第二行", ""), [
      { text: "正常文本 第二行", highlight: false },
    ]);
  });

  // Surrogate pair (emoji) boundary safety when cropping
  const emojiLong = `${"🐱".repeat(30)}关键词在这里${"🎉".repeat(30)}`;
  const emojiSegs = buildHighlightSegments(emojiLong, "关键词", 24);
  const emojiJoined = emojiSegs.map((s) => s.text).join("");
  assert.equal(emojiJoined.includes("关键词"), true);
  // Ensure no lone UTF-16 surrogates remain
  for (let i = 0; i < emojiJoined.length; i++) {
    const code = emojiJoined.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = emojiJoined.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "unpaired high surrogate detected");
      i += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), "unpaired low surrogate detected");
    }
  }
});

test("searchLocalMessages scans body, quotes, attachment names, bundle entries and sticker labels with entityIdFilter", () => {
  const entityAlpha = "conv:development:antigravity:demo-conv-alpha";
  const entityBeta = "conv:training:codex:demo-conv-beta";

  const messagesByEntity: Record<string, CleanMessageView[]> = {
    [entityAlpha]: [
      makeMessage({
        msg_id: "msg-empty",
        target_entity: entityAlpha,
        body: "   ",
        created_at_ms: 1_700_000_005_000,
      }),
      makeMessage({
        msg_id: "msg-body",
        target_entity: entityAlpha,
        origin_kind: "human_owner",
        from_peer: "P_owner",
        body: "帮我检查一下 ReleaseChecklist 进度",
        created_at_ms: 1_700_000_001_000,
        local_cursor_seq: 11,
      }),
      makeMessage({
        msg_id: "msg-att",
        target_entity: entityAlpha,
        body: "",
        meta: {
          attachments: [
            {
              file_id: "file-demo-1",
              name: "Architecture_Spec_v2.pdf",
              bytes: 2048,
              kind: "file",
            },
          ],
        },
        created_at_ms: 1_700_000_003_000,
        local_cursor_seq: 13,
      }),
      makeMessage({
        msg_id: "msg-bundle",
        target_entity: entityAlpha,
        body: "打包好的构建产物",
        bundle_ref: {
          bundle_id: "bundle-demo-1",
          total_bytes: 4096,
          entries: [{ name: "release-manifest-2026.json", raw_bytes: 1024 }],
        },
        created_at_ms: 1_700_000_004_000,
        local_cursor_seq: 14,
      }),
      makeMessage({
        msg_id: "msg-sticker",
        target_entity: entityAlpha,
        body: "",
        meta: {
          sticker: {
            label: "猫猫比心加油",
            data_url: "data:image/png;base64,AAAA",
          },
        },
        created_at_ms: 1_700_000_002_000,
        local_cursor_seq: 12,
      }),
      makeMessage({
        msg_id: "msg-quote",
        target_entity: entityAlpha,
        body: "收到，我这就修",
        meta: {
          quote_excerpts: [
            {
              id: "qe-1",
              msg_id: "msg-prev",
              sender_title: "前端助手",
              text: "窄侧栏 overflowX 必须保持为零",
            },
          ],
        },
        created_at_ms: 1_700_000_006_000,
        local_cursor_seq: 16,
      }),
    ],
    [entityBeta]: [
      makeMessage({
        msg_id: "msg-beta-1",
        target_entity: entityBeta,
        body: "训练机侧 release-manifest 校验完成",
        sender_display: {
          title: "训练机联调对话",
          host: "codex",
          machine_id: "training",
        },
        created_at_ms: 1_700_000_010_000,
        local_cursor_seq: 5,
      }),
    ],
  };

  // Attachment filename hit (body empty)
  const attHits = searchLocalMessages({
    query: "architecture_spec pdf",
    messagesByEntity,
    ownerPeerId: "P_owner",
    ownerDisplayName: "主人",
  });
  assert.equal(attHits.length, 1);
  assert.equal(attHits[0].msg_id, "msg-att");
  assert.equal(attHits[0].snippet.includes("Architecture_Spec_v2.pdf"), true);

  // Sticker label hit
  const stickerHits = searchLocalMessages({
    query: "比心 加油",
    messagesByEntity,
  });
  assert.equal(stickerHits.length, 1);
  assert.equal(stickerHits[0].msg_id, "msg-sticker");
  assert.equal(stickerHits[0].snippet.includes("猫猫比心加油"), true);

  // Quote excerpt hit (combined with body token)
  const quoteHits = searchLocalMessages({
    query: "overflowx 收到",
    messagesByEntity,
  });
  assert.equal(quoteHits.length, 1);
  assert.equal(quoteHits[0].msg_id, "msg-quote");

  // Bundle entry hit + cross-entity reverse chronological sort
  const releaseHits = searchLocalMessages({
    query: "release-manifest",
    messagesByEntity,
  });
  assert.equal(releaseHits.length, 2);
  assert.equal(releaseHits[0].msg_id, "msg-beta-1");
  assert.equal(releaseHits[1].msg_id, "msg-bundle");

  // Scoped single-entity filter excludes other conversations
  const scopedHits = searchLocalMessages({
    query: "release-manifest",
    messagesByEntity,
    entityIdFilter: entityAlpha,
  });
  assert.equal(scopedHits.length, 1);
  assert.equal(scopedHits[0].entity_id, entityAlpha);
  assert.equal(scopedHits[0].msg_id, "msg-bundle");

  // Owner attribution uses ownerDisplayName
  const ownerHits = searchLocalMessages({
    query: "releasechecklist",
    messagesByEntity,
    ownerPeerId: "P_owner",
    ownerDisplayName: "测试主人",
  });
  assert.equal(ownerHits.length, 1);
  assert.equal(ownerHits[0].is_owner, true);
  assert.equal(ownerHits[0].sender_title, "测试主人");

  // Empty query returns empty list
  assert.deepEqual(searchLocalMessages({ query: "   ", messagesByEntity }), []);
});

test("mergeAndGroupMessageSearchHits deduplicates remote/local by entity+msg, keeps fuller body and respects remoteGroups.count", () => {
  const entityAlpha = "conv:development:antigravity:demo-conv-alpha";
  const entityBoard = "board:development:b-demo-release";
  const entityRemoteOnly = "conv:training:codex:demo-conv-gamma";

  const remoteHits: MessageSearchHit[] = [
    {
      msg_id: "msg-dup-1",
      entity_id: entityAlpha,
      body: "简短摘要：搜索功能",
      snippet: "简短摘要：搜索功能",
      sender_title: "开发机主线",
      origin_kind: "agent_peer",
      created_at_ms: 1_700_000_020_000,
      local_cursor_seq: 42,
    },
    {
      msg_id: "msg-remote-2",
      entity_id: entityAlpha,
      body: "远端历史库里更早的一条搜索功能记录",
      origin_kind: "human_owner",
      created_at_ms: 1_700_000_010_000,
      local_cursor_seq: 18,
    },
    {
      msg_id: "msg-board-1",
      entity_id: entityBoard,
      body: "交流板 #15 同步了全局搜索功能接口规范",
      sender_title: "协作助手",
      origin_kind: "agent_peer",
      created_at_ms: 1_700_000_050_000,
      floor_number: 15,
    },
  ];

  const remoteGroups: MessageSearchGroup[] = [
    {
      entity_id: entityAlpha,
      count: 35,
      latest_at_ms: 1_700_000_020_000,
      latest_msg_id: "msg-dup-1",
      latest_snippet: "简短摘要：搜索功能",
    },
    {
      entity_id: entityBoard,
      count: 1,
      latest_at_ms: 1_700_000_050_000,
      latest_msg_id: "msg-board-1",
    },
    {
      entity_id: entityRemoteOnly,
      count: 4,
      latest_at_ms: 1_700_000_030_000,
      latest_msg_id: "msg-gamma-99",
      latest_snippet: "训练机仅返回分组摘要的搜索功能命中",
    },
  ];

  const localHits: UnifiedMessageHit[] = [
    {
      msg_id: "msg-dup-1",
      entity_id: entityAlpha,
      body: "这是本地内存中保存的更完整正文：搜索功能已经完成了前后端联调、模糊匹配与高亮定位。",
      snippet: "这是本地内存中保存的更完整正文：搜索功能已经完成了前后端联调、模糊匹配与高亮定位。",
      sender_title: "开发机主线",
      is_owner: false,
      created_at_ms: 1_700_000_020_000,
      local_cursor_seq: null,
      source: "local",
    },
    {
      msg_id: "msg-local-only",
      entity_id: entityAlpha,
      body: "刚刚本地发出的最新搜索功能消息",
      snippet: "刚刚本地发出的最新搜索功能消息",
      sender_title: "测试主人",
      is_owner: true,
      created_at_ms: 1_700_000_060_000,
      local_cursor_seq: 48,
      source: "local",
    },
  ];

  const merged = mergeAndGroupMessageSearchHits({
    query: "搜索功能",
    remoteHits,
    remoteGroups,
    localHits,
    ownerDisplayName: "测试主人",
  });

  // Groups ordered by latest_at_ms descending:
  // entityAlpha (60s from local latest) > entityBoard (50s) > entityRemoteOnly (30s)
  assert.deepEqual(
    merged.groups.map((g) => g.entity_id),
    [entityAlpha, entityBoard, entityRemoteOnly]
  );

  // Alpha group keeps 3 deduplicated hits in desc order, while count reflects Math.max(35, 3) = 35
  const alphaGroup = merged.groups[0];
  assert.equal(alphaGroup.count, 35);
  assert.equal(alphaGroup.hits.length, 3);
  assert.deepEqual(
    alphaGroup.hits.map((h) => h.msg_id),
    ["msg-local-only", "msg-dup-1", "msg-remote-2"]
  );

  // Duplicate hit kept fuller local body while inheriting remote local_cursor_seq = 42
  const dedupedHit = alphaGroup.hits[1];
  assert.equal(dedupedHit.body.includes("更完整正文"), true);
  assert.equal(dedupedHit.local_cursor_seq, 42);

  // Remote owner hit uses ownerDisplayName
  assert.equal(alphaGroup.hits[2].is_owner, true);
  assert.equal(alphaGroup.hits[2].sender_title, "测试主人");

  // Remote-only summary group is preserved
  const gammaGroup = merged.groups[2];
  assert.equal(gammaGroup.count, 4);
  assert.equal(gammaGroup.latest_hit.msg_id, "msg-gamma-99");
  assert.equal(gammaGroup.latest_hit.snippet.includes("搜索功能"), true);

  // Total hits sums group counts accurately (35 + 1 + 4 = 40)
  assert.equal(merged.totalHits, 40);
});

test("formatSearchHitTimestamp renders clean relative dates for today, yesterday, same year and older year", () => {
  const now = new Date(2026, 11, 9, 15, 30, 0).getTime();
  const today = new Date(2026, 11, 9, 9, 5, 0).getTime();
  const yesterday = new Date(2026, 11, 8, 21, 45, 0).getTime();
  const earlierThisYear = new Date(2026, 4, 3, 8, 12, 0).getTime();
  const lastYear = new Date(2025, 10, 19, 19, 0, 0).getTime();

  assert.equal(formatSearchHitTimestamp(today, { nowMs: now }), "09:05");
  assert.equal(formatSearchHitTimestamp(yesterday, { nowMs: now, compact: true }), "昨天");
  assert.equal(formatSearchHitTimestamp(yesterday, { nowMs: now, compact: false }), "昨天 21:45");
  assert.equal(formatSearchHitTimestamp(earlierThisYear, { nowMs: now, compact: true }), "5/3");
  assert.equal(formatSearchHitTimestamp(earlierThisYear, { nowMs: now, compact: false }), "5/3 08:12");
  assert.equal(formatSearchHitTimestamp(lastYear, { nowMs: now, compact: true }), "2025/11/19");
  assert.equal(formatSearchHitTimestamp(0, { nowMs: now }), "");
});
