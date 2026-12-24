import assert from "node:assert/strict";
import test from "node:test";
import type { QuoteExcerptItem } from "../api/types.ts";
import {
  DEFAULT_QUOTE_EXCERPT_MAX_ITEMS,
  addQuoteExcerptItem,
  extractQuoteExcerptsFromMeta,
  formatQuoteExcerptPreview,
  formatQuoteExcerptsPrefix,
  normalizeQuoteExcerptText,
  stripMatchingQuotePrefixFromBody,
  updateQuoteExcerptComment,
} from "./quoteExcerpt.ts";

test("normalizeQuoteExcerptText trims whitespace, collapses excess blank lines, and truncates safely", () => {
  assert.equal(normalizeQuoteExcerptText("   \n\t  \r\n "), "");
  assert.equal(
    normalizeQuoteExcerptText("  第一行   有很多空格 \r\n\r\n\r\n\r\n   第二行\t内容  \n\n"),
    "第一行 有很多空格\n\n第二行 内容"
  );

  const longText = "测试片段内容".repeat(100);
  const truncated = normalizeQuoteExcerptText(longText, 20);
  assert.equal(Array.from(truncated).length, 20);
  assert.equal(truncated.endsWith("…"), true);

  // Emoji surrogate pairs must never be split when truncating
  const emojiText = "😺😸😻😽🐱🐾";
  const emojiTrunc = normalizeQuoteExcerptText(emojiText, 4);
  assert.equal(emojiTrunc, "😺😸😻…");
});

test("addQuoteExcerptItem deduplicates same msg_id + normalized text and enforces maxItems=12", () => {
  assert.equal(DEFAULT_QUOTE_EXCERPT_MAX_ITEMS, 12);
  let list: QuoteExcerptItem[] = [];
  list = addQuoteExcerptItem(list, {
    id: "q1",
    msg_id: "msg_1",
    sender_title: "助手甲",
    text: "  第一段   文字  ",
    is_owner: false,
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].text, "第一段 文字");

  // Duplicate with different spacing must be ignored
  const afterDup = addQuoteExcerptItem(list, {
    msg_id: "msg_1",
    sender_title: "助手甲",
    text: "第一段\t文字\n",
  });
  assert.equal(afterDup, list);

  // Same text from another message is allowed
  list = addQuoteExcerptItem(list, {
    id: "q2",
    msg_id: "msg_2",
    sender_title: "助手乙",
    text: "第一段 文字",
  });
  assert.equal(list.length, 2);

  // Blank or invalid items are ignored
  assert.equal(
    addQuoteExcerptItem(list, { msg_id: "msg_3", sender_title: "助手", text: "   \n " }),
    list
  );
  assert.equal(
    addQuoteExcerptItem(list, { msg_id: "", sender_title: "助手", text: "有效内容" }),
    list
  );

  // Fill up to default limit of 12
  for (let i = 3; i <= 12; i += 1) {
    list = addQuoteExcerptItem(list, {
      id: `q${i}`,
      msg_id: `msg_${i}`,
      sender_title: i % 2 === 0 ? "助手甲" : "主人",
      text: `第 ${i} 条摘录`,
      is_owner: i % 2 === 1,
    });
  }
  assert.equal(list.length, 12);

  // 13th item must not exceed default limit 12
  const afterThirteenth = addQuoteExcerptItem(list, {
    id: "q13",
    msg_id: "msg_13",
    sender_title: "助手甲",
    text: "第十三条摘录",
  });
  assert.equal(afterThirteenth.length, 12);
  assert.equal(afterThirteenth, list);
});

test("formatQuoteExcerptsPrefix formats single, multi-line, and multiple excerpts cleanly", () => {
  assert.equal(formatQuoteExcerptsPrefix([]), "");

  const single: QuoteExcerptItem[] = [
    {
      id: "q1",
      msg_id: "m1",
      sender_title: "研发搭档",
      text: "接口返回码需要保持幂等",
    },
  ];
  assert.equal(
    formatQuoteExcerptsPrefix(single),
    "> 引用 研发搭档（片段）：接口返回码需要保持幂等"
  );

  const multi: QuoteExcerptItem[] = [
    {
      id: "q1",
      msg_id: "m1",
      sender_title: "研发搭档",
      text: "第一行说明\n\n第二行补充",
    },
    {
      id: "q2",
      msg_id: "m2",
      sender_title: "主人",
      text: "这里按低延迟方案走",
      is_owner: true,
    },
  ];
  assert.equal(
    formatQuoteExcerptsPrefix(multi),
    [
      "> 引用 研发搭档（片段）：第一行说明",
      ">",
      "> 第二行补充",
      "> 引用 主人（片段）：这里按低延迟方案走",
    ].join("\n")
  );
});

test("stripMatchingQuotePrefixFromBody removes matching prefix without touching unrelated body text", () => {
  const items: QuoteExcerptItem[] = [
    {
      id: "q1",
      msg_id: "m1",
      sender_title: "测试助手",
      text: "这一段需要重点复核\n包含两行",
    },
    {
      id: "q2",
      msg_id: "m2",
      sender_title: "主人",
      text: "顺便检查边界条件",
      is_owner: true,
    },
  ];
  const prefix = formatQuoteExcerptsPrefix(items);

  // Exact match (excerpt-only message) -> empty body
  assert.equal(stripMatchingQuotePrefixFromBody(prefix, items), "");

  // Prefix + blank line + user reply -> clean user reply
  assert.equal(
    stripMatchingQuotePrefixFromBody(`${prefix}\n\n好的，按这两条一起改`, items),
    "好的，按这两条一起改"
  );

  // Prefix + CRLF + user reply containing its own blockquote -> preserves user blockquote
  assert.equal(
    stripMatchingQuotePrefixFromBody(`${prefix.replace(/\n/g, "\r\n")}\r\n\r\n> 用户自己的引用\r\n正文`, items),
    "> 用户自己的引用\n正文"
  );

  // Unrelated manual blockquote must stay intact
  const manualBody = "> 手写普通引用内容\n\n正常正文";
  assert.equal(stripMatchingQuotePrefixFromBody(manualBody, items), manualBody);

  // Combined whole-message replyTarget + partial excerpt from another message
  const combinedBody = `> 回复 主人：我上一条说的话\n${prefix}\n\n同意这个方案`;
  assert.equal(
    stripMatchingQuotePrefixFromBody(combinedBody, items, { stripLeadingFullReplyLine: true }),
    "同意这个方案"
  );
  assert.equal(
    stripMatchingQuotePrefixFromBody(combinedBody, items, { stripLeadingFullReplyLine: false }),
    "> 回复 主人：我上一条说的话\n\n同意这个方案"
  );
});

test("extractQuoteExcerptsFromMeta validates, deduplicates, and ignores malformed entries", () => {
  assert.deepEqual(extractQuoteExcerptsFromMeta(undefined), []);
  assert.deepEqual(extractQuoteExcerptsFromMeta({ quote_excerpts: "invalid" }), []);

  const parsed = extractQuoteExcerptsFromMeta({
    quote_excerpts: [
      null,
      { msg_id: "", text: "missing id" },
      { msg_id: "m1", text: "   \n  " },
      {
        id: "qe_1",
        msg_id: "m1",
        sender_title: "  搭档A  ",
        text: "  核心结论   如下 ",
        is_owner: false,
      },
      // Duplicate normalized content on same msg_id
      {
        id: "qe_dup",
        msg_id: "m1",
        sender_title: "搭档A",
        text: "核心结论 如下",
      },
      // Missing id & sender_title should get clean defaults
      {
        msg_id: "m2",
        text: "第二条有效片段",
        is_owner: true,
      },
    ],
  });

  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0], {
    id: "qe_1",
    msg_id: "m1",
    sender_title: "搭档A",
    text: "核心结论 如下",
    is_owner: false,
  });
  assert.equal(parsed[1].msg_id, "m2");
  assert.equal(parsed[1].sender_title, "消息");
  assert.equal(parsed[1].text, "第二条有效片段");
  assert.equal(parsed[1].is_owner, true);
  assert.ok(parsed[1].id.length > 0);
});

test("formatQuoteExcerptPreview creates compact single-line previews", () => {
  assert.equal(formatQuoteExcerptPreview("短文本", 14), "短文本");
  assert.equal(
    formatQuoteExcerptPreview("这是一段超过十四个字符的局部选中文本示例", 14),
    "这是一段超过十四个字符的局部…"
  );
  assert.equal(formatQuoteExcerptPreview("第一行\n\n第二行", 14), "第一行 第二行");
});

test("burst merge strips individual quote prefixes and re-prepends unified excerpts cleanly", () => {
  const q1: QuoteExcerptItem = {
    id: "q1",
    msg_id: "m1",
    sender_title: "助手甲",
    text: "第一段重点",
  };
  const q2: QuoteExcerptItem = {
    id: "q2",
    msg_id: "m2",
    sender_title: "助手乙",
    text: "第二段补充",
  };
  const body1 = `${formatQuoteExcerptsPrefix([q1])}\n\n先看第一点`;
  const body2 = `${formatQuoteExcerptsPrefix([q2])}\n\n再补充第二点`;

  let mergedQuotes: QuoteExcerptItem[] = [];
  for (const q of [q1, q2, q1]) {
    mergedQuotes = addQuoteExcerptItem(mergedQuotes, q, 4);
  }
  assert.equal(mergedQuotes.length, 2);

  const plain1 = stripMatchingQuotePrefixFromBody(body1, [q1]).trim();
  const plain2 = stripMatchingQuotePrefixFromBody(body2, [q2]).trim();
  const mergedBody = `${formatQuoteExcerptsPrefix(mergedQuotes)}\n\n${plain1}\n${plain2}`;
  assert.equal(
    stripMatchingQuotePrefixFromBody(mergedBody, mergedQuotes),
    "先看第一点\n再补充第二点"
  );
});

test("per-excerpt annotations format cleanly, strip without duplicating body, and roundtrip via meta", () => {
  let list: QuoteExcerptItem[] = [
    { id: "qa1", msg_id: "m1", sender_title: "搭档", text: "方案 A：扫码直接加好友" },
    { id: "qa2", msg_id: "m1", sender_title: "搭档", text: "方案 B：以后单独做混合群" },
  ];
  list = updateQuoteExcerptComment(list, "qa1", "这个直接扫码加就行");
  list = updateQuoteExcerptComment(list, "qa2", "同意，不过第一天要把架构预留好");
  assert.equal(list[0].comment, "这个直接扫码加就行");
  assert.equal(list[1].comment, "同意，不过第一天要把架构预留好");

  const prefix = formatQuoteExcerptsPrefix(list);
  assert.equal(
    prefix,
    [
      "> 引用 搭档（片段）：方案 A：扫码直接加好友",
      "批注：这个直接扫码加就行",
      "",
      "> 引用 搭档（片段）：方案 B：以后单独做混合群",
      "批注：同意，不过第一天要把架构预留好",
    ].join("\n")
  );

  // Strips cleanly both when body has trailing general note and when comment-only
  assert.equal(stripMatchingQuotePrefixFromBody(prefix, list), "");
  assert.equal(
    stripMatchingQuotePrefixFromBody(`${prefix}\n\n整体按这两条推进`, list),
    "整体按这两条推进"
  );

  // Roundtrip via extractQuoteExcerptsFromMeta preserves comments
  const parsed = extractQuoteExcerptsFromMeta({ quote_excerpts: list });
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].comment, "这个直接扫码加就行");
  assert.equal(parsed[1].comment, "同意，不过第一天要把架构预留好");

  // Clearing comment removes optional field
  const cleared = updateQuoteExcerptComment(list, "qa1", "   ");
  assert.equal("comment" in cleared[0], false);
});

test("v0.6.3 contract: inline math keeps baseline alignment and Android manifest/bridge wires native voice recorder", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const root = path.resolve(import.meta.dirname, "../../..");

  // 1. Inline math CSS must NOT use inline-block + overflow-x: auto (which shifts baseline upward)
  const themeCss = fs.readFileSync(path.join(root, "ui/src/styles/theme.css"), "utf8");
  const inlineMathBlock = /\.catlink-math-inline\s*\{[\s\S]*?\}/.exec(themeCss)?.[0] || "";
  assert.ok(inlineMathBlock.includes("display: inline;"), "inline math must stay display: inline");
  assert.equal(/overflow-x\s*:\s*auto/i.test(inlineMathBlock), false, "inline math must not use overflow-x: auto");

  // 2. AndroidManifest declares RECORD_AUDIO + MODIFY_AUDIO_SETTINGS and zero WAKE_LOCK
  const manifest = fs.readFileSync(path.join(root, "android/app/src/main/AndroidManifest.xml"), "utf8");
  assert.ok(manifest.includes("android.permission.RECORD_AUDIO"));
  assert.ok(manifest.includes("android.permission.MODIFY_AUDIO_SETTINGS"));
  assert.equal(manifest.includes("WAKE_LOCK"), false);

  // 3. NativeVoiceRecorder + MainActivity bridge + deterministic release on onStop/onDestroy
  const voiceKt = fs.readFileSync(
    path.join(root, "android/app/src/main/java/io/github/jurybu/catlink/voice/NativeVoiceRecorder.kt"),
    "utf8"
  );
  assert.ok(voiceKt.includes("MediaRecorder.AudioSource.MIC"));
  assert.ok(voiceKt.includes("deleteQuietly(out)"));
  const mainKt = fs.readFileSync(
    path.join(root, "android/app/src/main/java/io/github/jurybu/catlink/MainActivity.kt"),
    "utf8"
  );
  assert.ok(mainKt.includes("fun startNativeVoiceRecording()"));
  assert.ok(mainKt.includes("fun stopNativeVoiceRecording()"));
  assert.ok(mainKt.includes("nativeVoiceRecorder.cancel()"));
});
