import assert from "node:assert/strict";
import test from "node:test";
import {
  formatChatDateDivider,
  formatFullTimestamp,
  formatMessageBubbleTime,
  formatRelativeTimeSmart,
  formatSyncDateTime,
  getLocalDayKey,
} from "./dateFormat.ts";

function localTs(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0
): number {
  return new Date(year, month - 1, day, hour, minute, second).getTime();
}

test("formatChatDateDivider distinguishes today, yesterday, same year, and 2026->2027 rollover", () => {
  const now2026 = localTs(2026, 12, 9, 8, 20);
  assert.equal(formatChatDateDivider(localTs(2026, 12, 9, 0, 5), now2026), "今天");
  assert.equal(formatChatDateDivider(localTs(2026, 12, 8, 23, 55), now2026), "昨天");
  assert.equal(formatChatDateDivider(localTs(2026, 12, 5, 11, 53), now2026), "12月5日");
  assert.equal(formatChatDateDivider(localTs(2025, 12, 5, 11, 53), now2026), "2025年12月5日");

  const now2027 = localTs(2027, 1, 1, 9, 0);
  assert.equal(formatChatDateDivider(localTs(2027, 1, 1, 0, 10), now2027), "今天");
  assert.equal(formatChatDateDivider(localTs(2026, 12, 31, 22, 30), now2027), "昨天");
  assert.equal(formatChatDateDivider(localTs(2026, 12, 30, 11, 53), now2027), "2026年12月30日");
  assert.equal(formatChatDateDivider(localTs(2026, 12, 5, 11, 53), now2027), "2026年12月5日");
});

test("formatMessageBubbleTime includes date for prior days and year across years", () => {
  const now2026 = localTs(2026, 12, 9, 8, 20);
  assert.equal(formatMessageBubbleTime(localTs(2026, 12, 9, 8, 5), now2026), "08:05");
  assert.equal(formatMessageBubbleTime(localTs(2026, 12, 8, 19, 40), now2026), "昨天 19:40");
  assert.equal(formatMessageBubbleTime(localTs(2026, 12, 5, 11, 53), now2026), "12/5 11:53");

  const now2027 = localTs(2027, 1, 2, 10, 0);
  assert.equal(
    formatMessageBubbleTime(localTs(2026, 12, 31, 23, 59), now2027),
    "2026/12/31 23:59"
  );
  assert.equal(
    formatMessageBubbleTime(localTs(2026, 12, 5, 11, 53), now2027),
    "2026/12/5 11:53"
  );
});

test("formatRelativeTimeSmart includes explicit year across year boundary and handles slight future skew", () => {
  const now2026 = localTs(2026, 12, 9, 8, 20);
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 9, 8, 19, 30), now2026), "刚刚");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 9, 8, 21, 0), now2026), "刚刚");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 9, 7, 50), now2026), "30m");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 9, 3, 0), now2026), "5h");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 8, 22, 0), now2026), "昨天");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 5, 11, 53), now2026), "12/5");

  const now2027 = localTs(2027, 1, 1, 10, 0);
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 31, 18, 0), now2027), "昨天");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 30, 18, 0), now2027), "2026/12/30");
  assert.equal(formatRelativeTimeSmart(localTs(2026, 12, 8, 12, 0), now2027), "2026/12/8");
});

test("formatSyncDateTime includes 4-digit year once crossing into a new year", () => {
  const now2026 = localTs(2026, 12, 9, 8, 20);
  assert.equal(formatSyncDateTime(localTs(2026, 12, 9, 8, 12), now2026), "12-09 08:12");

  const now2027 = localTs(2027, 1, 1, 8, 20);
  assert.equal(formatSyncDateTime(localTs(2026, 12, 9, 8, 12), now2027), "2026-12-09 08:12");
  assert.equal(formatSyncDateTime(localTs(2027, 1, 1, 8, 12), now2027), "01-01 08:12");
});

test("getLocalDayKey and formatFullTimestamp handle valid and invalid inputs safely", () => {
  const ts = localTs(2026, 12, 5, 11, 53);
  assert.equal(getLocalDayKey(ts), "2026-12-05");
  assert.equal(formatFullTimestamp(ts), "2026-12-05 11:53");
  assert.equal(getLocalDayKey(0), "");
  assert.equal(formatMessageBubbleTime(undefined), "");
  assert.equal(formatRelativeTimeSmart(null), "");
});
