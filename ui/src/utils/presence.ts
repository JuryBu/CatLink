import type { CleanMessageView, EntityPresenceState, StateTrackEntry } from "../api/types.ts";
import { summarizeMessageStage } from "./themeSchedule.ts";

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
  "投递结果确认中...",
  "投递结果确认中…",
  "正在跨机投递中...",
  "正在跨机投递中…",
  "消息已排队等待处理...",
  "消息已排队等待处理…",
  "已送达对端机器，等待确认...",
  "已送达对端机器，等待确认…",
  "等待对端确认...",
  "等待对端确认…",
  "正在处理...",
  "正在处理…",
  "已阅并处理完成",
  "对方已回复",
]);

const GENERIC_TRANSIT_NOTE_RE =
  /^(?:投递结果确认中|正在跨机投递|已送达.*(?:等待|查看|准备|确认)|消息已排队|等待对端确认|对方正在(?:处理|思考|查看|准备|输入))/;

export const CUSTOM_NOTE_GUARD_MS = 2 * 60 * 60 * 1000;
export const DONE_BANNER_IDLE_GUARD_MS = 600_000;

export function isGenericPresenceText(raw?: string | null): boolean {
  const t = (raw || "").trim();
  return !t || GENERIC_PRESENCE_TEXTS.has(t) || GENERIC_TRANSIT_NOTE_RE.test(t);
}

export function isMeaningfulStateNote(raw?: string | null): boolean {
  return !isGenericPresenceText(raw);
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
  // Only stage >= 5 reflects a real agent-authored progress note; stage <= 4 are transport/routing transitions
  const hasCustomNote = st.stage >= 5 && !isGenericPresenceText(trimmedNote);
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
      custom_note: false,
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
    // When bridge auto-closes a message solely because an agent reply bubble already arrived,
    // clear active presence instead of showing a redundant "对方已阅并处理完成：对方已回复" banner.
    if (trimmedNote === "对方已回复") {
      return {
        phase: "idle",
        updated_at_ms: nowMs,
        last_msg_id: st.msg_id,
        custom_note: false,
      };
    }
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

  if (incoming.phase === "done_no_reply" && trimmedText === "对方已回复") {
    return {
      phase: "idle",
      updated_at_ms: nowMs,
      last_msg_id: cur?.last_msg_id,
      custom_note: false,
    };
  }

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

/**
 * Preserves any previously observed meaningful custom processing/done note on a message
 * when a later history reload or auto-reply "对方已回复" state overwrites stage 5.
 */
export function mergeMessageWithCachedNote(
  existing: CleanMessageView | undefined,
  incoming: CleanMessageView,
  cachedCustomNote?: string | null
): CleanMessageView {
  const states = Array.isArray(incoming.states) ? [...incoming.states] : [];
  let bestExistingNote: string | null = isMeaningfulStateNote(cachedCustomNote)
    ? cachedCustomNote!.trim()
    : null;

  if (!bestExistingNote && existing?.states) {
    for (let i = existing.states.length - 1; i >= 0; i -= 1) {
      const candidate = existing.states[i]?.note;
      if (isMeaningfulStateNote(candidate)) {
        bestExistingNote = candidate!.trim();
        break;
      }
    }
  }

  const incomingHasMeaningfulNote = states.some((s) => isMeaningfulStateNote(s.note));
  if (incomingHasMeaningfulNote || !bestExistingNote || states.length === 0) {
    return incoming;
  }

  // Attach preserved custom note to the highest-stage state entry when it has no meaningful note of its own
  let bestIdx = 0;
  for (let i = 1; i < states.length; i += 1) {
    const a = states[i];
    const b = states[bestIdx];
    if (
      a.stage > b.stage ||
      (a.stage === b.stage && (a.ack_seq > b.ack_seq || a.updated_at_ms > b.updated_at_ms))
    ) {
      bestIdx = i;
    }
  }
  const target = states[bestIdx];
  if (target && !isMeaningfulStateNote(target.note)) {
    states[bestIdx] = { ...target, note: bestExistingNote };
    return { ...incoming, states };
  }
  return incoming;
}

export interface PersistedDoneBanner {
  msgId: string;
  key: string;
  text: string;
  hasCustomNote: boolean;
}

/**
 * Hydrates a stable bottom "已阅并处理完成" banner directly from the latest message history
 * whenever the very last message in the conversation is an owner-sent message marked done
 * without a subsequent agent reply — so leaving and re-entering the chat never wipes it out.
 */
export function deriveTrailingDoneBanner(
  messages: CleanMessageView[],
  ownerPeerId: string
): PersistedDoneBanner | null {
  if (!messages || messages.length === 0) return null;
  const last = messages[messages.length - 1];
  const isOwnerMsg = last.origin_kind === "human_owner" || last.from_peer === ownerPeerId;
  if (!isOwnerMsg) return null;

  const summary = summarizeMessageStage(last);
  if (summary.stage !== 5 || summary.tone !== "success") return null;

  const rawNote = (summary.note || "").trim();
  if (rawNote === "对方已回复") return null;

  const hasCustomNote = isMeaningfulStateNote(rawNote);
  return {
    msgId: last.msg_id,
    key: `${last.msg_id}:${rawNote || "done"}`,
    text: hasCustomNote ? rawNote : "",
    hasCustomNote,
  };
}

/**
 * Hydrates the latest meaningful custom processing note from the trailing owner-sent message
 * whenever it is still in-flight (stage 4 or stage 5 processing) with no subsequent reply.
 * Prevents app restarts or generic bridge heartbeats ("对方正在处理中...") from wiping out
 * rich ACK progress notes (e.g., "已收到 5 张参考图...").
 */
export function deriveTrailingProcessingNote(
  messages: CleanMessageView[],
  ownerPeerId: string
): { msgId: string; text: string } | null {
  if (!messages || messages.length === 0) return null;
  let scanned = 0;
  for (let idx = messages.length - 1; idx >= 0 && scanned < 6; idx -= 1) {
    const msg = messages[idx];
    const isOwnerMsg = msg.origin_kind === "human_owner" || msg.from_peer === ownerPeerId;
    if (!isOwnerMsg) {
      // Stop as soon as an agent reply is encountered
      break;
    }
    scanned += 1;
    const summary = summarizeMessageStage(msg);
    const isInFlight =
      summary.isLiveTicking ||
      summary.stage === 4 ||
      (summary.stage === 5 && summary.tone === "working");
    if (!isInFlight) continue;

    const summaryNote = (summary.note || "").trim();
    if (isMeaningfulStateNote(summaryNote)) {
      return { msgId: msg.msg_id, text: summaryNote };
    }

    const states = Array.isArray(msg.states) ? msg.states : [];
    for (let i = states.length - 1; i >= 0; i -= 1) {
      const candidate = (states[i]?.note || "").trim();
      if (isMeaningfulStateNote(candidate)) {
        return { msgId: msg.msg_id, text: candidate };
      }
    }
  }
  return null;
}

export interface ActiveViewCheckInput {
  entityId: string | null;
  selectedEntityId: string | null;
  activeTab: string;
  mobileInChat: boolean;
  isNarrowViewport: boolean;
  isDocumentVisible: boolean;
  isWindowFocused: boolean;
  requireFocus: boolean;
}

/**
 * Determines whether the user is genuinely looking at a specific conversation right now,
 * so unread badges are never silently cleared while sitting on the mobile list/settings tab
 * or while an unattended desktop window sits unfocused in the background.
 */
export function isConversationActivelyViewed(input: ActiveViewCheckInput): boolean {
  if (!input.entityId || !input.selectedEntityId) return false;
  if (input.entityId !== input.selectedEntityId) return false;
  if (!input.isDocumentVisible) return false;
  if (input.activeTab !== "messages" && input.activeTab !== "boards") return false;
  if (input.isNarrowViewport && !input.mobileInChat) return false;
  if (input.requireFocus && !input.isWindowFocused) return false;
  return true;
}
