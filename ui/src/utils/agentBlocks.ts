import type { CleanMessageView } from "../api/types.ts";

export type AgentBlockStatus = "running" | "done" | "error" | "cancelled";
export type AgentApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type AgentApprovalRisk = "low" | "medium" | "high";

export interface AgentThinkingBlock {
  id: string;
  type: "thinking";
  title?: string;
  content: string;
  status: AgentBlockStatus;
  duration_ms?: number;
  default_open?: boolean;
}

export interface AgentToolCallBlock {
  id: string;
  type: "tool_call";
  tool_name: string;
  title?: string;
  summary?: string;
  status: AgentBlockStatus;
  duration_ms?: number;
  args?: string;
  output?: string;
  exit_code?: number;
  default_open?: boolean;
}

export interface AgentDiffBlock {
  id: string;
  type: "diff";
  file_path: string;
  title?: string;
  additions?: number;
  deletions?: number;
  hunks: string;
  language?: string;
  default_open?: boolean;
}

export interface AgentApprovalOption {
  id: string;
  label: string;
  style?: "approve" | "deny" | "neutral";
}

export interface AgentApprovalBlock {
  id: string;
  type: "approval";
  approval_id: string;
  title?: string;
  action_label?: string;
  command_or_detail: string;
  risk: AgentApprovalRisk;
  status: AgentApprovalStatus;
  decision_id?: string;
  decision_label?: string;
  options: AgentApprovalOption[];
  expires_at_ms?: number;
}

export interface AgentKvCardBlock {
  id: string;
  type: "kv_card";
  title: string;
  badge?: string;
  tone: "neutral" | "info" | "ok" | "warn" | "error";
  summary?: string;
  items: Array<{ label: string; value: string }>;
  default_open?: boolean;
}

export interface AgentUnknownBlock {
  id: string;
  type: "unknown";
  raw_type: string;
  title: string;
  summary?: string;
  preview: string;
  status?: AgentBlockStatus;
  default_open?: boolean;
}

export type AgentBlockSpec =
  | AgentThinkingBlock
  | AgentToolCallBlock
  | AgentDiffBlock
  | AgentApprovalBlock
  | AgentKvCardBlock
  | AgentUnknownBlock;

export interface AgentBlockDeltaPatch {
  id: string;
  type?: string;
  mode?: "append" | "replace";
  title?: string;
  tool_name?: string;
  summary?: string;
  content?: string;
  delta?: string;
  args?: unknown;
  output?: string;
  output_delta?: string;
  file_path?: string;
  hunks?: string;
  hunks_delta?: string;
  additions?: number;
  deletions?: number;
  status?: string;
  duration_ms?: number;
  exit_code?: number;
  raw?: Record<string, unknown>;
}

export interface AgentBlockUpsertEvent {
  entity_id: string;
  msg_id: string;
  block: Record<string, unknown>;
  mode?: "append" | "replace";
  updated_at_ms?: number;
  sender_display?: CleanMessageView["sender_display"];
}

const MAX_BLOCKS_PER_MESSAGE = 48;
const MAX_BLOCK_TEXT_CHARS = 32_000;

function clampText(raw: unknown, maxChars = MAX_BLOCK_TEXT_CHARS): string {
  if (typeof raw !== "string") return "";
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n…[已截断，原长 ${raw.length} 字符]`;
}

function stringifyStructuredValue(raw: unknown, maxChars = 16_000): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return clampText(raw, maxChars);
  try {
    return clampText(JSON.stringify(raw, null, 2), maxChars);
  } catch {
    return clampText(String(raw), maxChars);
  }
}

function normalizeBlockStatus(raw: unknown, fallback: AgentBlockStatus = "done"): AgentBlockStatus {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "running" || s === "in_progress" || s === "pending" || s === "streaming") return "running";
  if (s === "error" || s === "failed" || s === "failure") return "error";
  if (s === "cancelled" || s === "canceled" || s === "aborted") return "cancelled";
  if (s === "done" || s === "completed" || s === "success" || s === "ok") return "done";
  return fallback;
}

function normalizeApprovalStatus(raw: unknown): AgentApprovalStatus {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "approved" || s === "allowed" || s === "accepted") return "approved";
  if (s === "denied" || s === "rejected" || s === "declined") return "denied";
  if (s === "expired" || s === "cancelled" || s === "canceled") return "expired";
  return "pending";
}

function normalizeApprovalRisk(raw: unknown): AgentApprovalRisk {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "high" || s === "danger" || s === "critical") return "high";
  if (s === "low" || s === "safe") return "low";
  return "medium";
}

function parseOptionalDurationMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw);
  }
  return undefined;
}

function cleanDisplayFilePath(raw: string): string {
  const s = raw.trim().replace(/^\\\\\?\\/, "");
  if (!s) return "未命名文件";
  return s;
}

function countDiffStats(hunks: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of hunks.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

/**
 * Safely parses any single raw structured block object into a typed `AgentBlockSpec`.
 * Unknown block types NEVER throw or disappear: they degrade into a safe collapsible `unknown` block.
 */
export function parseAgentBlock(raw: unknown, fallbackIndex = 0): AgentBlockSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const rawType = String(r.type ?? r.kind ?? "").trim().toLowerCase();
  if (!rawType) return null;

  const id = String(r.id ?? r.block_id ?? r.call_id ?? r.approval_id ?? `blk_${rawType}_${fallbackIndex}`).trim();

  if (rawType === "thinking" || rawType === "reasoning" || rawType === "thought") {
    const content = clampText(
      typeof r.content === "string"
        ? r.content
        : typeof r.text === "string"
          ? r.text
          : typeof r.summary === "string"
            ? r.summary
            : ""
    );
    if (!content && normalizeBlockStatus(r.status, "done") !== "running") return null;
    return {
      id,
      type: "thinking",
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      content,
      status: normalizeBlockStatus(r.status, "done"),
      duration_ms: parseOptionalDurationMs(r.duration_ms),
      default_open: Boolean(r.default_open),
    };
  }

  if (rawType === "tool_call" || rawType === "tool" || rawType === "command" || rawType === "function_call") {
    const toolName = String(r.tool_name ?? r.name ?? r.tool ?? r.command_name ?? "tool").trim() || "tool";
    const argsStr =
      r.args !== undefined
        ? stringifyStructuredValue(r.args)
        : r.arguments !== undefined
          ? stringifyStructuredValue(r.arguments)
          : r.input !== undefined
            ? stringifyStructuredValue(r.input)
            : typeof r.command === "string"
              ? clampText(r.command, 4000)
              : "";
    const outputStr =
      r.output !== undefined
        ? stringifyStructuredValue(r.output)
        : r.result !== undefined
          ? stringifyStructuredValue(r.result)
          : r.stdout !== undefined
            ? stringifyStructuredValue(r.stdout)
            : "";
    return {
      id,
      type: "tool_call",
      tool_name: toolName,
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      status: normalizeBlockStatus(r.status, "done"),
      duration_ms: parseOptionalDurationMs(r.duration_ms),
      args: argsStr || undefined,
      output: outputStr || undefined,
      exit_code:
        typeof r.exit_code === "number" && Number.isFinite(r.exit_code)
          ? Math.trunc(r.exit_code)
          : undefined,
      default_open: Boolean(r.default_open),
    };
  }

  if (rawType === "diff" || rawType === "file_change" || rawType === "patch") {
    const filePath = cleanDisplayFilePath(String(r.file_path ?? r.path ?? r.file ?? ""));
    const hunks = clampText(
      typeof r.hunks === "string"
        ? r.hunks
        : typeof r.diff === "string"
          ? r.diff
          : typeof r.patch === "string"
            ? r.patch
            : typeof r.content === "string"
              ? r.content
              : ""
    );
    const derived = hunks ? countDiffStats(hunks) : { additions: 0, deletions: 0 };
    return {
      id,
      type: "diff",
      file_path: filePath,
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      additions:
        typeof r.additions === "number" && Number.isFinite(r.additions)
          ? Math.max(0, Math.trunc(r.additions))
          : derived.additions,
      deletions:
        typeof r.deletions === "number" && Number.isFinite(r.deletions)
          ? Math.max(0, Math.trunc(r.deletions))
          : derived.deletions,
      hunks,
      language: typeof r.language === "string" && r.language.trim() ? r.language.trim() : undefined,
      default_open: Boolean(r.default_open),
    };
  }

  if (rawType === "approval" || rawType === "permission_request" || rawType === "command_approval") {
    const approvalId = String(r.approval_id ?? r.prompt_id ?? id).trim();
    const detail = clampText(
      typeof r.command_or_detail === "string"
        ? r.command_or_detail
        : typeof r.command === "string"
          ? r.command
          : typeof r.detail === "string"
            ? r.detail
            : typeof r.description === "string"
              ? r.description
              : "",
      8000
    );
    if (!approvalId || !detail) return null;

    const rawOpts = Array.isArray(r.options) ? r.options : [];
    const parsedOpts: AgentApprovalOption[] = [];
    for (const item of rawOpts) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const oid = String(o.id ?? "").trim();
      const label = String(o.label ?? oid).trim();
      if (!oid || !label) continue;
      const style =
        o.style === "approve" || o.style === "deny" || o.style === "neutral"
          ? o.style
          : /deny|reject|cancel|refuse/i.test(oid)
            ? "deny"
            : /allow|approve|accept|yes/i.test(oid)
              ? "approve"
              : "neutral";
      parsedOpts.push({ id: oid, label, style });
    }
    const defaultOptions: AgentApprovalOption[] = [
      { id: "approve_once", label: "允许本次", style: "approve" },
      { id: "approve_session", label: "本会话允许", style: "neutral" },
      { id: "deny", label: "拒绝", style: "deny" },
    ];

    return {
      id,
      type: "approval",
      approval_id: approvalId,
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      action_label:
        typeof r.action_label === "string" && r.action_label.trim() ? r.action_label.trim() : undefined,
      command_or_detail: detail,
      risk: normalizeApprovalRisk(r.risk),
      status: normalizeApprovalStatus(r.status),
      decision_id: typeof r.decision_id === "string" ? r.decision_id : undefined,
      decision_label: typeof r.decision_label === "string" ? r.decision_label : undefined,
      options: parsedOpts.length > 0 ? parsedOpts.slice(0, 6) : defaultOptions,
      expires_at_ms:
        typeof r.expires_at_ms === "number" && Number.isFinite(r.expires_at_ms)
          ? r.expires_at_ms
          : undefined,
    };
  }

  if (rawType === "kv_card" || rawType === "status_card" || rawType === "metrics" || rawType === "card") {
    const title = String(r.title ?? r.label ?? "结构化状态").trim();
    const rawItems = Array.isArray(r.items) ? r.items : [];
    const items: Array<{ label: string; value: string }> = [];
    for (const it of rawItems) {
      if (!it || typeof it !== "object") continue;
      const obj = it as Record<string, unknown>;
      const label = String(obj.label ?? obj.key ?? "").trim();
      const value = String(obj.value ?? "").trim();
      if (label && value && items.length < 24) {
        items.push({ label, value });
      }
    }
    const rawTone = String(r.tone ?? "neutral").trim().toLowerCase();
    const tone: AgentKvCardBlock["tone"] =
      rawTone === "info" || rawTone === "ok" || rawTone === "warn" || rawTone === "error"
        ? rawTone
        : "neutral";
    return {
      id,
      type: "kv_card",
      title,
      badge: typeof r.badge === "string" && r.badge.trim() ? r.badge.trim() : undefined,
      tone,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      items,
      default_open: r.default_open === undefined ? true : Boolean(r.default_open),
    };
  }

  // Forward-compatible graceful fallback for any future or custom agent tool block type
  const title = String(r.title ?? r.label ?? r.tool_name ?? r.name ?? rawType).trim() || rawType;
  const summary =
    typeof r.summary === "string" && r.summary.trim()
      ? r.summary.trim()
      : typeof r.description === "string" && r.description.trim()
        ? r.description.trim()
        : undefined;
  const preview =
    typeof r.content === "string" && r.content.trim()
      ? clampText(r.content.trim(), 12_000)
      : typeof r.text === "string" && r.text.trim()
        ? clampText(r.text.trim(), 12_000)
        : stringifyStructuredValue(r, 12_000);

  return {
    id,
    type: "unknown",
    raw_type: rawType,
    title,
    summary,
    preview,
    status: r.status !== undefined ? normalizeBlockStatus(r.status, "done") : undefined,
    default_open: Boolean(r.default_open),
  };
}

/**
 * Extracts inline `<think>...</think>` / `<thought>...</thought>` / `<thinking>...</thinking>` tags
 * outside fenced code blocks so models emitting raw think tags render cleanly in a collapsible card.
 * Also supports an unclosed leading `<think>` tag while a message is actively streaming.
 */
export function extractInlineThinkBlocks(
  body: string,
  options?: { isStreaming?: boolean }
): { body: string; thinkBlocks: AgentThinkingBlock[] } {
  if (!body || !/<(?:think|thought|thinking)\b/i.test(body)) {
    return { body, thinkBlocks: [] };
  }

  const thinkBlocks: AgentThinkingBlock[] = [];
  // Split by fenced code blocks so code examples mentioning `<think>` stay untouched
  const fenceRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
  const parts = body.split(fenceRe);

  const closedTagRe = /<(think|thought|thinking)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  for (let i = 0; i < parts.length; i += 2) {
    let seg = parts[i];
    if (!seg || !/<(?:think|thought|thinking)\b/i.test(seg)) continue;

    seg = seg.replace(closedTagRe, (_full, _tag: string, inner: string) => {
      const cleaned = inner.trim();
      if (cleaned) {
        thinkBlocks.push({
          id: `inline_think_${thinkBlocks.length}`,
          type: "thinking",
          content: clampText(cleaned),
          status: "done",
          default_open: false,
        });
      }
      return "";
    });

    // While actively streaming, allow an unclosed trailing `<think>...` to stream inside a live thinking block
    if (options?.isStreaming && /<(think|thought|thinking)(?:\s[^>]*)?>/i.test(seg)) {
      const openMatch = /<(think|thought|thinking)(?:\s[^>]*)?>([\s\S]*)$/i.exec(seg);
      if (openMatch) {
        const streamingContent = openMatch[2].trim();
        thinkBlocks.push({
          id: `inline_think_live_${thinkBlocks.length}`,
          type: "thinking",
          content: clampText(streamingContent),
          status: "running",
          default_open: false,
        });
        seg = seg.slice(0, openMatch.index);
      }
    }

    parts[i] = seg;
  }

  if (thinkBlocks.length === 0) {
    return { body, thinkBlocks: [] };
  }

  const nextBody = parts.join("").replace(/^\s*\n+/, "").replace(/\n{3,}/g, "\n\n").trim();
  return { body: nextBody, thinkBlocks };
}

/**
 * Extracts all structured agent blocks from a message's `meta` (supporting canonical `meta.blocks[]`
 * as well as convenience shortcuts `meta.thinking`, `meta.reasoning`, `meta.tool_calls`, `meta.diffs`, `meta.approval`)
 * plus optional inline `<think>` blocks extracted from body.
 */
export function extractAgentBlocksFromMessage(
  message: Pick<CleanMessageView, "meta" | "body">,
  options?: { inlineThinkBlocks?: AgentThinkingBlock[] }
): AgentBlockSpec[] {
  const meta = (message.meta && typeof message.meta === "object" ? message.meta : {}) as Record<string, unknown>;
  const out: AgentBlockSpec[] = [];
  const seenIds = new Set<string>();

  const pushUnique = (blk: AgentBlockSpec | null) => {
    if (!blk || out.length >= MAX_BLOCKS_PER_MESSAGE) return;
    if (seenIds.has(blk.id)) return;
    seenIds.add(blk.id);
    out.push(blk);
  };

  // 1. Inline <think> blocks first (unless explicit structured thinking block already exists in meta)
  const hasExplicitThinking =
    Boolean(meta.thinking || meta.reasoning) ||
    (Array.isArray(meta.blocks) &&
      meta.blocks.some(
        (b) =>
          b &&
          typeof b === "object" &&
          /^(?:thinking|reasoning|thought)$/i.test(String((b as Record<string, unknown>).type ?? ""))
      ));
  if (!hasExplicitThinking && options?.inlineThinkBlocks?.length) {
    for (const tb of options.inlineThinkBlocks) {
      pushUnique(tb);
    }
  }

  // 2. Shortcut `meta.thinking` / `meta.reasoning`
  const rawThinking = meta.thinking ?? meta.reasoning;
  if (typeof rawThinking === "string" && rawThinking.trim()) {
    pushUnique({
      id: "meta_thinking",
      type: "thinking",
      content: clampText(rawThinking.trim()),
      status: meta.stream_status === "streaming" ? "running" : "done",
      default_open: false,
    });
  } else if (rawThinking && typeof rawThinking === "object" && !Array.isArray(rawThinking)) {
    pushUnique(parseAgentBlock({ type: "thinking", id: "meta_thinking", ...(rawThinking as Record<string, unknown>) }, out.length));
  }

  // 3. Canonical `meta.blocks[]`
  if (Array.isArray(meta.blocks)) {
    for (let i = 0; i < meta.blocks.length; i += 1) {
      pushUnique(parseAgentBlock(meta.blocks[i], i));
    }
  }

  // 4. Shortcut `meta.tool_calls[]`
  if (Array.isArray(meta.tool_calls)) {
    for (let i = 0; i < meta.tool_calls.length; i += 1) {
      const item = meta.tool_calls[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        pushUnique(parseAgentBlock({ type: "tool_call", ...(item as Record<string, unknown>) }, out.length));
      }
    }
  }

  // 5. Shortcut `meta.diffs[]`
  if (Array.isArray(meta.diffs)) {
    for (let i = 0; i < meta.diffs.length; i += 1) {
      const item = meta.diffs[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        pushUnique(parseAgentBlock({ type: "diff", ...(item as Record<string, unknown>) }, out.length));
      }
    }
  }

  // 6. Shortcut `meta.approval`
  if (meta.approval && typeof meta.approval === "object" && !Array.isArray(meta.approval)) {
    pushUnique(parseAgentBlock({ type: "approval", ...(meta.approval as Record<string, unknown>) }, out.length));
  }

  // 7. Terminal stream convergence: if parent message has reached `final` or `aborted`,
  // never leave stale `running` spinners stuck on thinking/tool_call/unknown blocks
  const streamStatus = typeof meta.stream_status === "string" ? meta.stream_status : "";
  if (streamStatus === "final" || streamStatus === "aborted") {
    const convergedStatus: AgentBlockStatus = streamStatus === "aborted" ? "cancelled" : "done";
    return out.map((blk) => {
      if (blk.type === "thinking" && blk.status === "running") {
        return { ...blk, status: convergedStatus };
      }
      if (blk.type === "tool_call" && blk.status === "running") {
        return { ...blk, status: convergedStatus };
      }
      if (blk.type === "unknown" && blk.status === "running") {
        return { ...blk, status: convergedStatus };
      }
      return blk;
    });
  }

  return out;
}

/**
 * Merges incoming raw block patches (`block_deltas` or single `agent_block_upsert`) into an existing
 * `meta.blocks` raw array by stable `id`, supporting both `append` (streaming thinking/tool output)
 * and `replace` (state transition from `running` to `done`/`error`).
 */
export function mergeRawAgentBlocks(
  existingRaw: unknown,
  incomingPatches: unknown,
  defaultMode: "append" | "replace" = "replace"
): Array<Record<string, unknown>> {
  const list: Array<Record<string, unknown>> = Array.isArray(existingRaw)
    ? existingRaw
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && !Array.isArray(x)))
        .map((x) => ({ ...x }))
    : [];

  const patches = Array.isArray(incomingPatches)
    ? incomingPatches
    : incomingPatches && typeof incomingPatches === "object"
      ? [incomingPatches]
      : [];

  for (const rawPatch of patches) {
    if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) continue;
    const patch = rawPatch as Record<string, unknown>;
    const id = String(patch.id ?? patch.block_id ?? patch.call_id ?? patch.approval_id ?? "").trim();
    if (!id) {
      if (list.length < MAX_BLOCKS_PER_MESSAGE) {
        list.push({ ...patch, id: `blk_auto_${list.length}` });
      }
      continue;
    }

    const mode = patch.mode === "append" || patch.mode === "replace" ? patch.mode : defaultMode;
    const idx = list.findIndex(
      (b) => String(b.id ?? b.block_id ?? b.call_id ?? b.approval_id ?? "").trim() === id
    );

    if (idx < 0) {
      if (list.length >= MAX_BLOCKS_PER_MESSAGE) continue;
      const created: Record<string, unknown> = { ...patch, id };
      if (typeof patch.delta === "string" && created.content === undefined) {
        created.content = patch.delta;
      }
      if (typeof patch.output_delta === "string" && created.output === undefined) {
        created.output = patch.output_delta;
      }
      if (typeof patch.hunks_delta === "string" && created.hunks === undefined) {
        created.hunks = patch.hunks_delta;
      }
      delete created.mode;
      delete created.delta;
      delete created.output_delta;
      delete created.hunks_delta;
      list.push(created);
      continue;
    }

    const prev = list[idx];
    const next: Record<string, unknown> = { ...prev, ...patch, id };

    if (mode === "append") {
      const contentAppend =
        typeof patch.delta === "string"
          ? patch.delta
          : typeof patch.content === "string"
            ? patch.content
            : "";
      if (contentAppend) {
        const prevContent = typeof prev.content === "string" ? prev.content : "";
        next.content = clampText(`${prevContent}${contentAppend}`);
      }
      const outputAppend =
        typeof patch.output_delta === "string"
          ? patch.output_delta
          : typeof patch.output === "string"
            ? patch.output
            : "";
      if (outputAppend) {
        const prevOutput = typeof prev.output === "string" ? prev.output : "";
        next.output = clampText(`${prevOutput}${outputAppend}`);
      }
      const hunksAppend =
        typeof patch.hunks_delta === "string"
          ? patch.hunks_delta
          : typeof patch.hunks === "string"
            ? patch.hunks
            : "";
      if (hunksAppend) {
        const prevHunks = typeof prev.hunks === "string" ? prev.hunks : "";
        next.hunks = clampText(`${prevHunks}${hunksAppend}`);
      }
    } else {
      if (typeof patch.delta === "string" && patch.content === undefined) {
        const prevContent = typeof prev.content === "string" ? prev.content : "";
        next.content = clampText(`${prevContent}${patch.delta}`);
      }
      if (typeof patch.output_delta === "string" && patch.output === undefined) {
        const prevOutput = typeof prev.output === "string" ? prev.output : "";
        next.output = clampText(`${prevOutput}${patch.output_delta}`);
      }
      if (typeof patch.hunks_delta === "string" && patch.hunks === undefined) {
        const prevHunks = typeof prev.hunks === "string" ? prev.hunks : "";
        next.hunks = clampText(`${prevHunks}${patch.hunks_delta}`);
      }
    }

    delete next.mode;
    delete next.delta;
    delete next.output_delta;
    delete next.hunks_delta;
    list[idx] = next;
  }

  return list;
}

export function normalizeAgentBlockUpsertEvent(raw: unknown): AgentBlockUpsertEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const entityId = String(r.entity_id ?? r.target_entity ?? "").trim();
  const msgId = String(r.msg_id ?? r.message_id ?? "").trim();
  const blockObj =
    r.block && typeof r.block === "object" && !Array.isArray(r.block)
      ? (r.block as Record<string, unknown>)
      : null;
  if (!entityId || !msgId || !blockObj) return null;

  return {
    entity_id: entityId,
    msg_id: msgId,
    block: blockObj,
    mode: r.mode === "append" ? "append" : "replace",
    updated_at_ms:
      typeof r.updated_at_ms === "number" && Number.isFinite(r.updated_at_ms)
        ? r.updated_at_ms
        : Date.now(),
    sender_display:
      r.sender_display && typeof r.sender_display === "object"
        ? (r.sender_display as CleanMessageView["sender_display"])
        : undefined,
  };
}

/**
 * Formats a clean human-readable approval decision reply when a bridge does not implement
 * `POST /api/v1/conversations/:entityId/prompt-response`.
 */
export function formatApprovalFallbackAnswer(
  block: AgentApprovalBlock,
  decisionId: string,
  decisionLabel?: string
): string {
  const matched = block.options.find((o) => o.id === decisionId);
  const label = (decisionLabel || matched?.label || decisionId).trim();
  const shortDetail = block.command_or_detail.replace(/\s+/g, " ").trim().slice(0, 120);
  return `审批决定：${label}${shortDetail ? `（${shortDetail}）` : ""}`;
}

export function formatBlockDuration(durationMs?: number): string {
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return rem > 0 ? `${m}m${rem}s` : `${m}m`;
}
