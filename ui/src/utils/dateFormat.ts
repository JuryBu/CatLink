/**
 * Shared local date/time formatting helpers with explicit cross-day and cross-year clarity.
 * Avoids ambiguous month/day or bare HH:mm labels across days and year boundaries (e.g. 2026 -> 2027).
 */

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isSameCalendarDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isYesterdayCalendarDay(target: Date, now: Date): boolean {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return isSameCalendarDay(target, yesterday);
}

export function getLocalDayKey(tsMs: number | null | undefined): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatFullTimestamp(tsMs: number | null | undefined): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Date divider pill shown between different calendar days in chat / file transfer streams.
 * - Today: "今天"
 * - Yesterday: "昨天"
 * - Same year: "12月5日"
 * - Different year: "2026年12月5日"
 */
export function formatChatDateDivider(
  tsMs: number | null | undefined,
  nowMs: number = Date.now()
): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  if (Number.isNaN(d.getTime()) || Number.isNaN(now.getTime())) return "";

  if (isSameCalendarDay(d, now)) return "今天";
  if (isYesterdayCalendarDay(d, now)) return "昨天";
  const month = d.getMonth() + 1;
  const day = d.getDate();
  if (d.getFullYear() === now.getFullYear()) {
    return `${month}月${day}日`;
  }
  return `${d.getFullYear()}年${month}月${day}日`;
}

/**
 * Timestamp displayed inside a message bubble footer.
 * - Today: "HH:mm"
 * - Yesterday: "昨天 HH:mm"
 * - Same year (earlier): "M/D HH:mm"
 * - Different year: "YYYY/M/D HH:mm"
 */
export function formatMessageBubbleTime(
  tsMs: number | null | undefined,
  nowMs: number = Date.now()
): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  if (Number.isNaN(d.getTime()) || Number.isNaN(now.getTime())) return "";

  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (isSameCalendarDay(d, now)) return clock;
  if (isYesterdayCalendarDay(d, now)) return `昨天 ${clock}`;
  const month = d.getMonth() + 1;
  const day = d.getDate();
  if (d.getFullYear() === now.getFullYear()) {
    return `${month}/${day} ${clock}`;
  }
  return `${d.getFullYear()}/${month}/${day} ${clock}`;
}

/**
 * Compact relative/calendar timestamp for conversation lists, contacts, boards, and pickers.
 * - Within 1 min (or slight <= 5 min future skew): "刚刚"
 * - Within 1 hour: "Xm"
 * - Same calendar day: "Xh"
 * - Yesterday: "昨天"
 * - Same year: "M/D"
 * - Different year: "YYYY/M/D"
 */
export function formatRelativeTimeSmart(
  tsMs?: number | null,
  nowMs: number = Date.now()
): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  if (Number.isNaN(d.getTime()) || Number.isNaN(now.getTime())) return "";

  const diffMs = nowMs - tsMs;
  if (diffMs >= -5 * 60_000 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    return `${Math.floor(diffMs / 60_000)}m`;
  }
  if (diffMs >= 3_600_000 && isSameCalendarDay(d, now)) {
    return `${Math.floor(diffMs / 3_600_000)}h`;
  }
  if (isYesterdayCalendarDay(d, now)) {
    return "昨天";
  }
  const month = d.getMonth() + 1;
  const day = d.getDate();
  if (d.getFullYear() === now.getFullYear()) {
    return `${month}/${day}`;
  }
  return `${d.getFullYear()}/${month}/${day}`;
}

/**
 * Timestamp used in settings cards (profile sync, diagnostic probe, update checks).
 * - Same year: "MM-DD HH:mm"
 * - Different year: "YYYY-MM-DD HH:mm"
 */
export function formatSyncDateTime(
  tsMs: number | null | undefined,
  nowMs: number = Date.now()
): string {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const now = new Date(nowMs);
  if (Number.isNaN(d.getTime()) || Number.isNaN(now.getTime())) return "";

  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const min = pad2(d.getMinutes());
  if (d.getFullYear() === now.getFullYear()) {
    return `${mm}-${dd} ${hh}:${min}`;
  }
  return `${d.getFullYear()}-${mm}-${dd} ${hh}:${min}`;
}
