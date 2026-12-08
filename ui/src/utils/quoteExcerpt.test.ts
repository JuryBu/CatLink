import assert from "node:assert/strict";
import test from "node:test";
import type { QuoteExcerptItem } from "../api/types.ts";
import {
  addQuoteExcerptItem,
  extractQuoteExcerptsFromMeta,
  formatQuoteExcerptPreview,
  formatQuoteExcerptsPrefix,
  normalizeQuoteExcerptText,
  stripMatchingQuotePrefixFromBody,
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

test("addQuoteExcerptItem deduplicates same msg_id + normalized text and enforces maxItems=4", () => {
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

  // Fill up to default limit of 4
  list = addQuoteExcerptItem(list, {
    id: "q3",
    msg_id: "msg_3",
    sender_title: "主人",
    text: "第三条摘录",
    is_owner: true,
  });
  list = addQuoteExcerptItem(list, {
    id: "q4",
    msg_id: "msg_4",
    sender_title: "助手甲",
    text: "第四条摘录",
  });
  assert.equal(list.length, 4);

  // 5th item must not exceed limit 4
  const afterFifth = addQuoteExcerptItem(list, {
    id: "q5",
    msg_id: "msg_5",
    sender_title: "助手甲",
    text: "第五条摘录",
  });
  assert.equal(afterFifth.length, 4);
  assert.equal(afterFifth, list);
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
