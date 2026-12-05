import type { EntityPresenceState, StateTrackEntry } from "../api/types.ts";

const GENERIC_PRESENCE_TEXTS = new Set([
  "对方正在处理中...",
  "对方正在处理中…",
  "对方正在思考中...",
  "对方正在思考中…",
  "对方正在看你的消息...",
  "对方正在查看消息...",
  "对方正在准备回复...",
  "对方正在输入回复...",
  "对方正在思考并准备回复...",
  "已送达，对方正在准备回复...",
  "已送达，对方正在准备回复…",
  "已送达对话，正在查看消息...",
  "已送达对话，正在查看消息…",
  "已送达交流核心，等待对方查收...",
  "已中途插队投递，模型将在当前步骤边界看到...",
  "正在处理...",
  "正在处理…",
  "已阅并处理完成",
  "对方已回复",
]);

export const CUSTOM_NOTE_GUARD_MS = 180_000;
export const DONE_BANNER_IDLE_GUARD_MS = 600_000;

export function isGenericPresenceText(raw?: string | null): boolean {
  const t = (raw || "").trim();
  return !t || GENERIC_PRESENCE_TEXTS.has(t);
}

function isActivePhase(phase?: EntityPresenceState["phase"]): boolean {
  return phase === "thinking" || phase === "typing" || phase === "queued";
}

export function reducePresenceFromStateUpdate(
  cur: EntityPresenceState | undefined,
  st: StateTrackEntry,
  nowMs: number
): EntityPresenceState | undefined {
  // Prevent a late state_update from an older message overwriting a newer message's active presence
  if (cur?.last_msg_id && st.msg_id && cur.last_msg_id !== st.msg_id && st.stage >= 5) {
    return cur;
  }

  const trimmedNote = (st.note || "").trim();
  const hasCustomNote = !isGenericPresenceText(trimmedNote);
  const keepExistingCustom =
    Boolean(
      cur &&
        isActivePhase(cur.phase) &&
        cur.custom_note &&
        cur.text &&
        nowMs - cur.updated_at_ms < CUSTOM_NOTE_GUARD_MS &&
        !hasCustomNote
    );

  if (st.stage === 4) {
    if (keepExistingCustom && cur) {
      return {
        ...cur,
        phase: "thinking",
        updated_at_ms: nowMs,
        last_msg_id: st.msg_id || cur.last_msg_id,
      };
    }
    return {
      phase: "thinking",
      text: trimmedNote || "已送达对话，正在查看消息...",
      updated_at_ms: nowMs,
      last_msg_id: st.msg_id,
      custom_note: hasCustomNote,
    };
  }

  if (st.stage === 5 && st.result === "processing") {
    if (keepExistingCustom && cur) {
      return {
        ...cur,
        phase: "typing",
        updated_at_ms: nowMs,
        last_msg_id: st.msg_id || cur.last_msg_id,
      };
    }
    return {
      phase: "typing",
      text: trimmedNote || "对方正在思考并准备回复...",
      updated_at_ms: nowMs,
      last_msg_id: st.msg_id,
      custom_note: hasCustomNote,
    };
  }

  if (st.stage === 5 && st.result === "done") {
    if (!cur && !hasCustomNote) return cur;
    return {
      phase: "done_no_reply",
      text: trimmedNote || "已阅并处理完成",
      updated_at_ms: nowMs,
      last_msg_id: st.msg_id,
      custom_note: hasCustomNote,
    };
  }

  if (st.stage === 5 && st.result === "failed") {
    return {
      phase: "offline",
      text: trimmedNote || "目标处理异常或暂不可达",
      updated_at_ms: nowMs,
      last_msg_id: st.msg_id,
      custom_note: hasCustomNote,
    };
  }

  return cur;
}

export function reducePresenceFromPresenceUpdate(
  cur: EntityPresenceState | undefined,
  incoming: {
    phase: EntityPresenceState["phase"];
    text?: string;
    updated_at_ms?: number;
  },
  fallbackNowMs: number
): EntityPresenceState {
  const nowMs = incoming.updated_at_ms || fallbackNowMs;
  const trimmedText = (incoming.text || "").trim();
  const hasCustomNote = !isGenericPresenceText(trimmedText);

  // Never let a generic bridge heartbeat ("对方正在处理中..." / "对方正在思考中...") clobber a specific ACK progress note
  if (
    isActivePhase(incoming.phase) &&
    cur &&
    isActivePhase(cur.phase) &&
    cur.custom_note &&
    cur.text &&
    nowMs - cur.updated_at_ms < CUSTOM_NOTE_GUARD_MS &&
    !hasCustomNote
  ) {
    return {
      ...cur,
      phase: incoming.phase,
      updated_at_ms: nowMs,
    };
  }

  // Keep a recent done_no_reply banner visible until user collapses it, a new message arrives, or timeout expires
  if (
    incoming.phase === "idle" &&
    cur?.phase === "done_no_reply" &&
    nowMs - cur.updated_at_ms < DONE_BANNER_IDLE_GUARD_MS
  ) {
    return cur;
  }

  return {
    phase: incoming.phase,
    text: trimmedText || incoming.text,
    updated_at_ms: nowMs,
    last_msg_id: cur?.last_msg_id,
    custom_note: hasCustomNote,
  };
}
