import { formatMessageBubbleTime } from "./dateFormat.ts";
import {
  DEFAULT_THEME_SCHEDULE,
  type CleanMessageView,
  type DeliveryStage,
  type ResolvedTheme,
  type StateTrackEntry,
  type ThemeMode,
  type ThemeSchedule,
} from "../api/types.ts";

function parseClockMinutes(hhmm: string, fallback: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  return h * 60 + min;
}

export function getBeijingMinutes(now: Date = new Date()): number {
  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return (utcMinutes + 8 * 60) % 1440;
}

export function getLocalMinutes(now: Date = new Date()): number {
  return now.getHours() * 60 + now.getMinutes();
}

export function resolveThemeBySchedule(
  mode: ThemeMode,
  schedule: ThemeSchedule = DEFAULT_THEME_SCHEDULE,
  now: Date = new Date(),
  options?: { useLocalClock?: boolean }
): ResolvedTheme {
  if (mode === "light") return "light";
  if (mode === "warm_dark") return "warm-dark";
  if (mode === "midnight_blue") return "midnight-blue";

  const currentMinutes = options?.useLocalClock ? getLocalMinutes(now) : getBeijingMinutes(now);
  const points: Array<{ min: number; theme: ResolvedTheme }> = [
    { min: parseClockMinutes(schedule.light_start, 7 * 60), theme: "light" },
    { min: parseClockMinutes(schedule.warm_dark_start, 18 * 60 + 30), theme: "warm-dark" },
    { min: parseClockMinutes(schedule.midnight_start, 22 * 60 + 30), theme: "midnight-blue" },
  ];
  points.sort((a, b) => a.min - b.min);

  let active = points[points.length - 1].theme;
  for (const pt of points) {
    if (currentMinutes >= pt.min) {
      active = pt.theme;
    }
  }
  return active;
}

export function formatBeijingClock(now: Date = new Date()): string {
  const bjt = getBeijingMinutes(now);
  const h = String(Math.floor(bjt / 60)).padStart(2, "0");
  const m = String(bjt % 60).padStart(2, "0");
  return `${h}:${m} BJT`;
}

export function formatLocalClock(now: Date = new Date()): string {
  const mins = getLocalMinutes(now);
  const h = String(Math.floor(mins / 60)).padStart(2, "0");
  const m = String(mins % 60).padStart(2, "0");
  return `${h}:${m} 当地`;
}

export function formatHumanElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  if (ms < 9950) {
    return `${(ms / 1000).toFixed(1)}秒`;
  }
  if (ms < 10000) {
    return "10秒";
  }
  if (ms < 60000) {
    return `${Math.floor(ms / 1000)}秒`;
  }
  if (ms < 3600000) {
    const totalSecs = Math.floor(ms / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return `${mins}分${secs}秒`;
  }
  const totalMins = Math.floor(ms / 60000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return `${hours}小时${mins}分`;
}

export interface StageSummary {
  stage: DeliveryStage;
  /** Exact failed stage (1..5) when tone === "danger", so 5-step pills highlight the true failing hop */
  failedStage?: DeliveryStage;
  label: string;
  tone: "muted" | "info" | "success" | "working" | "danger";
  latencyMs: number | null;
  note: string | null;
  isLiveTicking: boolean;
  startedAtMs: number;
}

export const STAGE_LABELS: Record<DeliveryStage, string> = {
  1: "云存",
  2: "达机",
  3: "入核",
  4: "注入",
  5: "完成",
};

const REAL_EPOCH_MIN_MS = 1_577_836_800_000; // 2020-01-01T00:00:00Z
const HISTORICAL_STALE_MS = 12 * 60 * 60 * 1000; // 12h
const INFERRED_REPLY_GRACE_MS = 2 * 60 * 1000; // 2m guard so in-flight/interrupted messages are not overwritten by unrelated replies
const MAX_TRANSIT_STAGE_LATENCY_MS = 30 * 60 * 1000; // 30m for stages 1..3
const MAX_TERMINAL_STAGE_LATENCY_MS = 6 * 60 * 60 * 1000; // 6h for stages 4..5

export function isBackfilledMessage(
  msg: Pick<CleanMessageView, "msg_id" | "meta">
): boolean {
  if (typeof msg.msg_id === "string" && msg.msg_id.startsWith("msg_in_bf_")) {
    return true;
  }
  const meta = msg.meta as Record<string, unknown> | undefined;
  return Boolean(meta && (meta.backfilled === true || meta.backfill === true));
}

export function sanitizeStageLatencyMs(
  stage: DeliveryStage,
  createdAtMs: number,
  updatedAtMs: number,
  options?: { isBackfill?: boolean }
): number | null {
  if (!Number.isFinite(createdAtMs) || !Number.isFinite(updatedAtMs) || updatedAtMs < createdAtMs) {
    return null;
  }
  if (options?.isBackfill) {
    return null;
  }
  const diff = updatedAtMs - createdAtMs;
  if (stage <= 3 && diff > MAX_TRANSIT_STAGE_LATENCY_MS) {
    return null;
  }
  if (stage >= 4 && diff > MAX_TERMINAL_STAGE_LATENCY_MS) {
    return null;
  }
  return diff;
}

export interface SummarizeMessageStageOptions {
  hasSubsequentReply?: boolean;
  hasDirectReply?: boolean;
  isBoard?: boolean;
  nowMs?: number;
}

function parseExplicitFailedStage(meta: Record<string, unknown> | undefined): DeliveryStage | null {
  if (!meta || typeof meta !== "object") return null;
  const raw = meta.failed_stage;
  if (raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 5) return raw;
  return null;
}

const CORE_INGEST_FAIL_RE =
  /fetch failed|ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET|CORE_UNAVAILABLE|CORE_MCP_|CORE_BRIDGE_|communication-core|socket|endpoint/i;
const HOST_DELIVERY_FAIL_RE =
  /failed_before_send|unsupported|expired|timeout|timed out|未送达|离线/i;

/**
 * Determine which of the 5 delivery stages actually failed so the UI does not falsely color
 * unreached steps blue (e.g. when CatLink-Bridge catches `fetch failed` before core ingestion
 * yet reports stage=5 result="failed" on legacy v3.1.5 bridges).
 */
export function inferFailedDeliveryStage(
  msg: Pick<CleanMessageView, "states">,
  best: StateTrackEntry
): DeliveryStage {
  const explicit = parseExplicitFailedStage(best.meta);
  if (explicit !== null) return explicit;
  if (best.stage < 5) return best.stage;

  const states = Array.isArray(msg.states) ? msg.states : [];
  const hasStage4 = states.some((st) => st.stage === 4 && st.result !== "failed");
  if (hasStage4) return 5;

  const hasCoreMessageId =
    Boolean(
      best.meta &&
        typeof best.meta.core_message_id === "string" &&
        best.meta.core_message_id.trim().length > 0
    ) ||
    states.some(
      (st) =>
        st.stage === 3 && st.result !== "failed"
    );
  const note = (best.note || "").trim();

  if (!hasCoreMessageId) {
    if (CORE_INGEST_FAIL_RE.test(note)) {
      return 3;
    }
    return 5;
  }

  if (HOST_DELIVERY_FAIL_RE.test(note)) {
    return 4;
  }
  return 5;
}

/**
 * Translate raw bridge/core transport error notes into clear, human-friendly Chinese guidance
 * while retaining the compact technical code for troubleshooting.
 */
export function formatDeliveryFailureReason(
  rawNote: string | null | undefined,
  failedStage?: DeliveryStage
): string | null {
  const note = (rawNote || "").trim();
  if (!note) {
    if (failedStage === 3) return "未送入本机交流核心，消息尚未发出，请点击「重试」";
    if (failedStage === 4) return "未能注入目标对话，请确认目标在线后点击「重试」";
    return "消息未能正常处理，请点击「重试」重新发送";
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET|CORE_UNAVAILABLE/i.test(note)) {
    return `连接本机交流核心失败（核心可能正在重启切换），消息未送达，点击「重试」即可重发（${note}）`;
  }
  if (/^failed_before_send$/i.test(note) || /failed_before_send/i.test(note)) {
    return "目标对话当前离线或暂不可达，消息未送入，可点击「重试」重新发送或入待发列";
  }
  if (/^unsupported$/i.test(note)) {
    return "目标对话当前不支持这种投递方式";
  }
  if (/^(timeout|timed out|expired)$/i.test(note)) {
    return `等待投递超时，消息未确认送达，可点击「重试」（${note}）`;
  }
  return note;
}

export function summarizeMessageStage(
  msg: CleanMessageView,
  options?: SummarizeMessageStageOptions
): StageSummary {
  const startedAtMs = msg.created_at_ms;
  const nowMs = options?.nowMs ?? Date.now();
  const hasSubsequentReply = Boolean(options?.hasSubsequentReply);
  const hasDirectReply = Boolean(options?.hasDirectReply);
  const isBoard = Boolean(options?.isBoard);
  const isBackfill = isBackfilledMessage(msg);
  const isAgedRealMsg =
    Number.isFinite(startedAtMs) &&
    startedAtMs >= REAL_EPOCH_MIN_MS &&
    nowMs - startedAtMs >= HISTORICAL_STALE_MS;

  if (!msg.states || msg.states.length === 0) {
    if (isBoard) {
      return {
        stage: 5,
        label: "已发布",
        tone: "muted",
        latencyMs: null,
        note: null,
        isLiveTicking: false,
        startedAtMs,
      };
    }
    const quietEnoughToInfer =
      isBackfill ||
      isAgedRealMsg ||
      (startedAtMs >= REAL_EPOCH_MIN_MS && nowMs - startedAtMs >= INFERRED_REPLY_GRACE_MS);
    if (hasDirectReply || (hasSubsequentReply && quietEnoughToInfer)) {
      return {
        stage: 5,
        label: "已回复",
        tone: "success",
        latencyMs: null,
        note: null,
        isLiveTicking: false,
        startedAtMs,
      };
    }
    if (isBackfill || isAgedRealMsg) {
      return {
        stage: 5,
        label: "历史已送达",
        tone: "muted",
        latencyMs: null,
        note: null,
        isLiveTicking: false,
        startedAtMs,
      };
    }
    return {
      stage: 1,
      label: "发送中",
      tone: "muted",
      latencyMs: null,
      note: null,
      isLiveTicking: false,
      startedAtMs,
    };
  }

  let best: StateTrackEntry = msg.states[0];
  for (const st of msg.states) {
    if (
      st.stage > best.stage ||
      (st.stage === best.stage &&
        (st.ack_seq > best.ack_seq ||
          (st.ack_seq === best.ack_seq && st.updated_at_ms > best.updated_at_ms)))
    ) {
      best = st;
    }
  }

  const latencyMs = sanitizeStageLatencyMs(best.stage, msg.created_at_ms, best.updated_at_ms, {
    isBackfill,
  });
  const lastActivityMs = Math.max(startedAtMs, best.updated_at_ms || 0);
  const quietEnoughToInfer =
    isBackfill ||
    isAgedRealMsg ||
    (lastActivityMs >= REAL_EPOCH_MIN_MS && nowMs - lastActivityMs >= INFERRED_REPLY_GRACE_MS);

  if (best.result === "failed") {
    const failedStage = inferFailedDeliveryStage(msg, best);
    const label =
      best.stage < 5
        ? failedStage === 3
          ? "入核失败"
          : failedStage === 4
            ? "投递失败"
            : "发送失败"
        : "处理失败";
    return {
      stage: best.stage,
      failedStage,
      label,
      tone: "danger",
      latencyMs,
      note: best.note,
      isLiveTicking: false,
      startedAtMs,
    };
  }

  if (best.stage === 5) {
    if (best.result === "processing") {
      if (hasDirectReply || (hasSubsequentReply && quietEnoughToInfer)) {
        return {
          stage: 5,
          label: "已回复",
          tone: "success",
          latencyMs: null,
          note: best.note,
          isLiveTicking: false,
          startedAtMs,
        };
      }
      if (isBackfill || isAgedRealMsg) {
        return {
          stage: 5,
          label: "历史已送达",
          tone: "muted",
          latencyMs: null,
          note: null,
          isLiveTicking: false,
          startedAtMs,
        };
      }
      return {
        stage: 5,
        label: "处理中",
        tone: "working",
        latencyMs,
        note: best.note,
        isLiveTicking: true,
        startedAtMs,
      };
    }
    return {
      stage: 5,
      label: "已处理",
      tone: "success",
      latencyMs,
      note: best.note,
      isLiveTicking: false,
      startedAtMs,
    };
  }

  if (hasDirectReply || (hasSubsequentReply && quietEnoughToInfer)) {
    return {
      stage: 5,
      label: "已回复",
      tone: "success",
      latencyMs: null,
      note: best.note,
      isLiveTicking: false,
      startedAtMs,
    };
  }

  if (isBackfill || isAgedRealMsg) {
    return {
      stage: 5,
      label: "历史已送达",
      tone: "muted",
      latencyMs: null,
      note: null,
      isLiveTicking: false,
      startedAtMs,
    };
  }

  if (best.stage === 4) {
    return {
      stage: 4,
      label: "已送达对话",
      tone: "info",
      latencyMs,
      note: best.note,
      isLiveTicking: true,
      startedAtMs,
    };
  }
  if (best.stage === 3) {
    return {
      stage: 3,
      label: "核心已入账",
      tone: "info",
      latencyMs,
      note: best.note,
      isLiveTicking: false,
      startedAtMs,
    };
  }
  if (best.stage === 2) {
    return {
      stage: 2,
      label: "已达目标机",
      tone: "muted",
      latencyMs,
      note: best.note,
      isLiveTicking: false,
      startedAtMs,
    };
  }
  return {
    stage: 1,
    label: "已达云端",
    tone: "muted",
    latencyMs,
    note: best.note,
    isLiveTicking: false,
    startedAtMs,
  };
}

export function mergeMessageStateUpdate(
  messages: CleanMessageView[],
  update: StateTrackEntry
): CleanMessageView[] {
  let changed = false;
  const next = messages.map((msg) => {
    const metaCoreId =
      typeof msg.meta?.core_message_id === "string" ? msg.meta.core_message_id : null;
    const metaClientId =
      typeof msg.meta?.client_msg_id === "string" ? msg.meta.client_msg_id : null;
    const matches =
      msg.msg_id === update.msg_id ||
      (metaCoreId !== null && metaCoreId === update.msg_id) ||
      (metaClientId !== null && metaClientId === update.msg_id);
    if (!matches) return msg;
    const existingIdx = msg.states.findIndex(
      (s) => s.reporter_peer === update.reporter_peer && s.stage === update.stage
    );
    const states = [...msg.states];
    if (existingIdx >= 0) {
      if (update.ack_seq >= states[existingIdx].ack_seq) {
        states[existingIdx] = update;
        changed = true;
      }
    } else {
      states.push(update);
      changed = true;
    }
    return changed ? { ...msg, states } : msg;
  });
  return changed ? next : messages;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatShortTime(tsMs: number, nowMs?: number): string {
  return formatMessageBubbleTime(tsMs, nowMs);
}
