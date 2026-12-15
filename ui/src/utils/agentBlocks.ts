import type { CleanMessageView } from "../api/types.ts";

export interface VisualizeAttachmentCandidate {
  file_id?: string;
  fileId?: string;
  name?: string;
  mime?: string;
  url?: string;
  rawUrl?: string;
}

export type AgentBlockStatus = "running" | "done" | "error" | "cancelled";
export type AgentApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type AgentApprovalRisk = "low" | "medium" | "high";
export type AgentPlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";
export type AgentCalloutTone = "note" | "tip" | "important" | "warning" | "caution";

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

export interface AgentHtmlWidgetBlock {
  id: string;
  type: "html_widget";
  title: string;
  summary?: string;
  /** Inline HTML payload (up to 4 MiB, supports interactive 2D/3D Canvas/WebGL/SVG) */
  html?: string;
  /** Gateway file_id for fetching larger or detached HTML attachments securely */
  file_id?: string;
  /** Optional relative `/api/v1/...` attachment URL */
  attachment_url?: string;
  /** Display filename (e.g. `quest-ages.html`) */
  filename?: string;
  /** Preferred inline canvas height in pixels (clamped 160..560) */
  height_px?: number;
  /** Hint badge such as `3D / WebGL`, `交互图`, `Codex visualize` */
  badge?: string;
  /** Whether to auto-activate inline preview on mount (bounded by global LRU cap) */
  auto_preview?: boolean;
  /** True when a legacy bridge forwarded only a local disk path without HTML body or attachment */
  missing_content_hint?: boolean;
  /** Basename or sanitized hint from legacy `visualize {"path": "..."}` call */
  source_hint?: string;
}

export interface AgentDiagramBlock {
  id: string;
  type: "diagram";
  format: "mermaid";
  title?: string;
  summary?: string;
  code: string;
  default_open?: boolean;
}

export interface AgentSvgBlock {
  id: string;
  type: "svg";
  title?: string;
  summary?: string;
  svg: string;
  default_open?: boolean;
}

export interface AgentChartSeries {
  name: string;
  values: number[];
  color?: string;
}

export interface AgentChartBlock {
  id: string;
  type: "chart";
  chart_type: "bar" | "line" | "area" | "pie" | "donut" | "scatter";
  title?: string;
  summary?: string;
  unit?: string;
  labels: string[];
  series: AgentChartSeries[];
  default_open?: boolean;
}

export interface AgentPlanStep {
  id: string;
  title: string;
  status: AgentPlanStepStatus;
  detail?: string;
}

export interface AgentPlanBlock {
  id: string;
  type: "plan";
  title: string;
  summary?: string;
  steps: AgentPlanStep[];
  default_open?: boolean;
}

export interface AgentTerminalBlock {
  id: string;
  type: "terminal";
  title?: string;
  command: string;
  cwd?: string;
  output: string;
  status: AgentBlockStatus;
  exit_code?: number;
  duration_ms?: number;
  default_open?: boolean;
}

export interface AgentSubagentBlock {
  id: string;
  type: "subagent";
  role: string;
  model?: string;
  task: string;
  summary?: string;
  output?: string;
  status: AgentBlockStatus;
  duration_ms?: number;
  default_open?: boolean;
}

export interface AgentCalloutBlock {
  id: string;
  type: "callout";
  tone: AgentCalloutTone;
  title?: string;
  content: string;
}

export interface AgentGalleryItem {
  label?: string;
  caption?: string;
  file_id?: string;
  url?: string;
  name?: string;
}

export interface AgentGalleryBlock {
  id: string;
  type: "gallery";
  title?: string;
  summary?: string;
  layout: "grid" | "compare";
  items: AgentGalleryItem[];
}

export interface AgentFileCardBlock {
  id: string;
  type: "file_card";
  name: string;
  file_id?: string;
  url?: string;
  bytes?: number;
  mime?: string;
  summary?: string;
  badge?: string;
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
  | AgentHtmlWidgetBlock
  | AgentDiagramBlock
  | AgentSvgBlock
  | AgentChartBlock
  | AgentPlanBlock
  | AgentTerminalBlock
  | AgentSubagentBlock
  | AgentCalloutBlock
  | AgentGalleryBlock
  | AgentFileCardBlock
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
  html?: string;
  html_delta?: string;
  code?: string;
  code_delta?: string;
  svg?: string;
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
export const MAX_HTML_WIDGET_CHARS = 4 * 1024 * 1024;
export const MAX_SVG_BLOCK_CHARS = 512 * 1024;

function clampText(raw: unknown, maxChars = MAX_BLOCK_TEXT_CHARS): string {
  if (typeof raw !== "string") return "";
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}\n…[已截断，原长 ${raw.length} 字符]`;
}

function clampRawPayload(raw: unknown, maxChars: number): string {
  if (typeof raw !== "string") return "";
  return raw.length <= maxChars ? raw : raw.slice(0, maxChars);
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

function normalizePlanStepStatus(raw: unknown): AgentPlanStepStatus {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "done" || s === "completed" || s === "success" || s === "ok" || s === "checked") return "done";
  if (s === "in_progress" || s === "running" || s === "active" || s === "working") return "in_progress";
  if (s === "failed" || s === "error") return "failed";
  if (s === "skipped" || s === "cancelled" || s === "canceled") return "skipped";
  return "pending";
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

function normalizeCalloutTone(raw: unknown): AgentCalloutTone {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "tip" || s === "success" || s === "ok") return "tip";
  if (s === "important" || s === "highlight") return "important";
  if (s === "warning" || s === "warn") return "warning";
  if (s === "caution" || s === "danger" || s === "error") return "caution";
  return "note";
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

function extractBasename(rawPath: string): string {
  const clean = rawPath.trim().replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || clean || "visualization.html";
}

function sanitizeGatewayAttachmentUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return undefined;
  // Strictly allow only relative CatLink gateway file/bundle API paths (prevents privileged host SSRF)
  if (
    /^\/api\/v1\/(?:files|bundles)\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/.test(trimmed) &&
    !trimmed.startsWith("//") &&
    !trimmed.includes("..")
  ) {
    let decoded = trimmed;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      return undefined;
    }
    if (/[\u0000-\u001f\u007f\\]/.test(decoded) || decoded.includes("..")) {
      return undefined;
    }
    return trimmed;
  }
  return undefined;
}

function sanitizeGalleryImageUrl(raw: unknown): string | undefined {
  const gw = sanitizeGatewayAttachmentUrl(raw);
  if (gw) return gw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^https?:\/\/[^\s<>"']+$/i.test(trimmed) && !/[\u0000-\u001f\u007f]/.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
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

function parseChartBlockSpec(r: Record<string, unknown>, id: string): AgentChartBlock | null {
  const rawCt = String(r.chart_type ?? r.chartType ?? r.kind ?? r.type ?? "bar").trim().toLowerCase();
  const chartType: AgentChartBlock["chart_type"] =
    rawCt === "line" || rawCt === "line_chart"
      ? "line"
      : rawCt === "area" || rawCt === "area_chart"
        ? "area"
        : rawCt === "pie" || rawCt === "pie_chart"
          ? "pie"
          : rawCt === "donut" || rawCt === "doughnut"
            ? "donut"
            : rawCt === "scatter" || rawCt === "scatter_chart"
              ? "scatter"
              : "bar";

  const labels: string[] = Array.isArray(r.labels)
    ? r.labels.map((x) => String(x ?? "").trim()).slice(0, 48)
    : Array.isArray(r.categories)
      ? r.categories.map((x) => String(x ?? "").trim()).slice(0, 48)
      : [];

  const series: AgentChartSeries[] = [];
  if (Array.isArray(r.series)) {
    for (const s of r.series) {
      if (!s || typeof s !== "object" || Array.isArray(s)) continue;
      const rec = s as Record<string, unknown>;
      const rawVals = Array.isArray(rec.values) ? rec.values : Array.isArray(rec.data) ? rec.data : [];
      const values = rawVals
        .map((v) => (typeof v === "number" ? v : Number.parseFloat(String(v))))
        .filter((n) => Number.isFinite(n))
        .slice(0, 48);
      if (values.length === 0) continue;
      series.push({
        name: String(rec.name ?? rec.label ?? `系列 ${series.length + 1}`).trim() || `系列 ${series.length + 1}`,
        values,
        color:
          typeof rec.color === "string" && /^#[0-9a-fA-F]{3,8}$|^rgb\([\d,\s.]+\)$/.test(rec.color.trim())
            ? rec.color.trim()
            : undefined,
      });
      if (series.length >= 8) break;
    }
  } else if (Array.isArray(r.data)) {
    // Support compact `[{ label, value }]` data array
    const compactLabels: string[] = [];
    const compactVals: number[] = [];
    for (const d of r.data) {
      if (!d || typeof d !== "object") continue;
      const rec = d as Record<string, unknown>;
      const val = typeof rec.value === "number" ? rec.value : Number.parseFloat(String(rec.value ?? rec.y ?? ""));
      if (!Number.isFinite(val)) continue;
      compactLabels.push(String(rec.label ?? rec.name ?? rec.x ?? `#${compactVals.length + 1}`).trim());
      compactVals.push(val);
      if (compactVals.length >= 48) break;
    }
    if (compactVals.length > 0) {
      if (labels.length === 0) labels.push(...compactLabels);
      series.push({
        name: String(r.series_name ?? r.title ?? "数值").trim() || "数值",
        values: compactVals,
      });
    }
  }

  if (series.length === 0) return null;
  const maxLen = Math.max(...series.map((s) => s.values.length), labels.length);
  const normalizedLabels =
    labels.length >= maxLen
      ? labels.slice(0, maxLen)
      : [...labels, ...Array.from({ length: maxLen - labels.length }, (_, i) => `#${labels.length + i + 1}`)];

  return {
    id,
    type: "chart",
    chart_type: chartType,
    title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
    summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
    unit: typeof r.unit === "string" && r.unit.trim() ? r.unit.trim().slice(0, 24) : undefined,
    labels: normalizedLabels,
    series,
    default_open: r.default_open === undefined ? true : Boolean(r.default_open),
  };
}

/**
 * Parses a JSON chart specification string (for Markdown ```` ```chart ```` / ```` ```catlink-chart ```` blocks).
 */
export function parseChartJsonSpec(rawJson: string, id = "md_chart"): AgentChartBlock | null {
  if (!rawJson || rawJson.length > MAX_BLOCK_TEXT_CHARS) return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parseChartBlockSpec(parsed as Record<string, unknown>, id);
  } catch {
    return null;
  }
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

  if (
    rawType === "terminal" ||
    rawType === "shell" ||
    rawType === "console" ||
    rawType === "command_output" ||
    rawType === "bash" ||
    rawType === "powershell"
  ) {
    const command = clampText(
      typeof r.command === "string"
        ? r.command
        : typeof r.cmd === "string"
          ? r.cmd
          : typeof r.input === "string"
            ? r.input
            : "",
      4000
    );
    const output = clampText(
      typeof r.output === "string"
        ? r.output
        : typeof r.stdout === "string"
          ? r.stdout
          : typeof r.content === "string"
            ? r.content
            : ""
    );
    if (!command && !output) return null;
    return {
      id,
      type: "terminal",
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      command: command || "(shell)",
      cwd: typeof r.cwd === "string" && r.cwd.trim() ? cleanDisplayFilePath(r.cwd) : undefined,
      output,
      status: normalizeBlockStatus(r.status, "done"),
      exit_code:
        typeof r.exit_code === "number" && Number.isFinite(r.exit_code)
          ? Math.trunc(r.exit_code)
          : undefined,
      duration_ms: parseOptionalDurationMs(r.duration_ms),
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

  if (
    rawType === "html_widget" ||
    rawType === "artifact" ||
    rawType === "visualization" ||
    rawType === "visualize" ||
    rawType === "html" ||
    rawType === "widget" ||
    rawType === "interactive_html" ||
    rawType === "canvas"
  ) {
    const rawHtml =
      typeof r.html === "string"
        ? clampRawPayload(r.html, MAX_HTML_WIDGET_CHARS)
        : typeof r.content === "string" && /<[a-z!/]/i.test(r.content)
          ? clampRawPayload(r.content, MAX_HTML_WIDGET_CHARS)
          : typeof r.markup === "string"
            ? clampRawPayload(r.markup, MAX_HTML_WIDGET_CHARS)
            : "";
    const fileId = typeof r.file_id === "string" && r.file_id.trim() ? r.file_id.trim() : typeof r.attachment_id === "string" && r.attachment_id.trim() ? r.attachment_id.trim() : undefined;
    const attachmentUrl = sanitizeGatewayAttachmentUrl(r.attachment_url ?? r.url);
    const filename =
      typeof r.filename === "string" && r.filename.trim()
        ? extractBasename(r.filename)
        : typeof r.path === "string" && r.path.trim()
          ? extractBasename(r.path)
          : undefined;
    const missingHint = Boolean(r.missing_content_hint) || (!rawHtml && !fileId && !attachmentUrl);
    if (missingHint && !filename && !r.title && !r.source_hint) return null;

    const rawHeight = typeof r.height_px === "number" ? r.height_px : typeof r.height === "number" ? r.height : undefined;
    const heightPx =
      rawHeight !== undefined && Number.isFinite(rawHeight)
        ? Math.max(160, Math.min(560, Math.round(rawHeight)))
        : undefined;
    const looks3d =
      /webgl|three|3d|orbit|canvas/i.test(rawHtml.slice(0, 8000)) ||
      /3d|webgl/i.test(String(r.title ?? r.badge ?? ""));

    return {
      id,
      type: "html_widget",
      title: String(r.title ?? filename ?? "交互式可视化").trim() || "交互式可视化",
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      html: rawHtml || undefined,
      file_id: fileId,
      attachment_url: attachmentUrl,
      filename,
      height_px: heightPx,
      badge:
        typeof r.badge === "string" && r.badge.trim()
          ? r.badge.trim()
          : looks3d
            ? "3D / 交互画布"
            : "交互可视化",
      auto_preview: r.auto_preview === undefined ? undefined : Boolean(r.auto_preview),
      missing_content_hint: missingHint || undefined,
      source_hint:
        typeof r.source_hint === "string" && r.source_hint.trim()
          ? r.source_hint.trim()
          : filename,
    };
  }

  if (rawType === "diagram" || rawType === "mermaid" || rawType === "flowchart" || rawType === "graph") {
    const code = clampText(
      typeof r.code === "string"
        ? r.code
        : typeof r.source === "string"
          ? r.source
          : typeof r.content === "string"
            ? r.content
            : ""
    ).trim();
    if (!code) return null;
    return {
      id,
      type: "diagram",
      format: "mermaid",
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      code,
      default_open: r.default_open === undefined ? true : Boolean(r.default_open),
    };
  }

  if (rawType === "svg" || rawType === "vector" || rawType === "graphic") {
    const svg = clampRawPayload(
      typeof r.svg === "string" ? r.svg : typeof r.content === "string" ? r.content : "",
      MAX_SVG_BLOCK_CHARS
    ).trim();
    if (!svg || !/<svg\b/i.test(svg)) return null;
    return {
      id,
      type: "svg",
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      svg,
      default_open: r.default_open === undefined ? true : Boolean(r.default_open),
    };
  }

  if (
    rawType === "chart" ||
    rawType === "bar_chart" ||
    rawType === "line_chart" ||
    rawType === "area_chart" ||
    rawType === "pie_chart" ||
    rawType === "donut" ||
    rawType === "doughnut" ||
    rawType === "scatter_chart" ||
    rawType === "plot" ||
    rawType === "graph_data"
  ) {
    return parseChartBlockSpec(r, id);
  }

  if (
    rawType === "plan" ||
    rawType === "checklist" ||
    rawType === "todo" ||
    rawType === "todos" ||
    rawType === "steps" ||
    rawType === "task_list"
  ) {
    const rawSteps = Array.isArray(r.steps) ? r.steps : Array.isArray(r.items) ? r.items : Array.isArray(r.todos) ? r.todos : [];
    const steps: AgentPlanStep[] = [];
    for (let i = 0; i < rawSteps.length && steps.length < 32; i += 1) {
      const s = rawSteps[i];
      if (typeof s === "string" && s.trim()) {
        steps.push({ id: `s_${i}`, title: s.trim(), status: "pending" });
        continue;
      }
      if (!s || typeof s !== "object") continue;
      const obj = s as Record<string, unknown>;
      const title = String(obj.title ?? obj.label ?? obj.text ?? obj.step ?? "").trim();
      if (!title) continue;
      steps.push({
        id: String(obj.id ?? `s_${i}`).trim(),
        title,
        status: normalizePlanStepStatus(obj.status ?? (obj.done === true ? "done" : "pending")),
        detail: typeof obj.detail === "string" && obj.detail.trim() ? obj.detail.trim() : undefined,
      });
    }
    if (steps.length === 0) return null;
    return {
      id,
      type: "plan",
      title: String(r.title ?? "任务执行计划").trim() || "任务执行计划",
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      steps,
      default_open: r.default_open === undefined ? true : Boolean(r.default_open),
    };
  }

  if (
    rawType === "subagent" ||
    rawType === "agent_task" ||
    rawType === "delegation" ||
    rawType === "swarm_worker" ||
    rawType === "worker"
  ) {
    const role = String(r.role ?? r.agent_name ?? r.title ?? r.name ?? "子代理").trim() || "子代理";
    const task = clampText(
      typeof r.task === "string"
        ? r.task
        : typeof r.prompt === "string"
          ? r.prompt
          : typeof r.summary === "string"
            ? r.summary
            : "",
      2000
    );
    return {
      id,
      type: "subagent",
      role,
      model: typeof r.model === "string" && r.model.trim() ? r.model.trim() : undefined,
      task: task || role,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      output:
        typeof r.output === "string"
          ? clampText(r.output)
          : typeof r.result === "string"
            ? clampText(r.result)
            : undefined,
      status: normalizeBlockStatus(r.status, "done"),
      duration_ms: parseOptionalDurationMs(r.duration_ms),
      default_open: Boolean(r.default_open),
    };
  }

  if (rawType === "callout" || rawType === "alert" || rawType === "notice" || rawType === "banner") {
    const content = clampText(
      typeof r.content === "string"
        ? r.content
        : typeof r.text === "string"
          ? r.text
          : typeof r.message === "string"
            ? r.message
            : "",
      8000
    ).trim();
    if (!content) return null;
    return {
      id,
      type: "callout",
      tone: normalizeCalloutTone(r.tone ?? r.level ?? r.variant),
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      content,
    };
  }

  if (rawType === "gallery" || rawType === "carousel" || rawType === "media_compare" || rawType === "images") {
    const rawItems = Array.isArray(r.items) ? r.items : Array.isArray(r.images) ? r.images : [];
    const items: AgentGalleryItem[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const fileId = typeof obj.file_id === "string" && obj.file_id.trim() ? obj.file_id.trim() : undefined;
      const url = sanitizeGalleryImageUrl(obj.url ?? obj.src);
      if (!fileId && !url) continue;
      items.push({
        label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : undefined,
        caption: typeof obj.caption === "string" && obj.caption.trim() ? obj.caption.trim() : undefined,
        file_id: fileId,
        url,
        name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : undefined,
      });
      if (items.length >= 16) break;
    }
    if (items.length === 0) return null;
    return {
      id,
      type: "gallery",
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : undefined,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      layout: r.layout === "compare" || rawType === "media_compare" ? "compare" : "grid",
      items,
    };
  }

  if (rawType === "file_card" || rawType === "artifact_file" || rawType === "attachment_card") {
    const name = String(r.name ?? r.filename ?? (typeof r.path === "string" ? extractBasename(r.path) : "")).trim();
    if (!name) return null;
    return {
      id,
      type: "file_card",
      name,
      file_id: typeof r.file_id === "string" && r.file_id.trim() ? r.file_id.trim() : undefined,
      url: sanitizeGatewayAttachmentUrl(r.url),
      bytes: typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes >= 0 ? Math.trunc(r.bytes) : undefined,
      mime: typeof r.mime === "string" && r.mime.trim() ? r.mime.trim() : undefined,
      summary: typeof r.summary === "string" && r.summary.trim() ? r.summary.trim() : undefined,
      badge: typeof r.badge === "string" && r.badge.trim() ? r.badge.trim() : undefined,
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
 */
export function extractInlineThinkBlocks(
  body: string,
  options?: { isStreaming?: boolean }
): { body: string; thinkBlocks: AgentThinkingBlock[] } {
  if (!body || !/<(?:think|thought|thinking)\b/i.test(body)) {
    return { body, thinkBlocks: [] };
  }

  const thinkBlocks: AgentThinkingBlock[] = [];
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
 * Recognizes bare Codex-style `visualize {"path":"...quest-ages.html"}` lines outside fenced code blocks.
 * - If the message carries a matching `.html`/`.htm` attachment, binds it directly into an interactive `html_widget` block.
 * - Otherwise converts the raw local path line into a clean guided `html_widget` placeholder instead of ugly raw JSON.
 */
function parseLooseVisualizeJson(rawJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(rawJson);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fallback for unescaped Windows backslashes inside JSON strings (e.g. "C:\Users\demo\a.html")
    try {
      const repaired = rawJson.replace(/\\(?!["\\/bfnrtu])/g, "\\\\");
      const parsed = JSON.parse(repaired);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Balanced-brace extractor for `visualize { ... }` directives outside fenced code blocks.
 * Supports multi-line JSON, nested `{}` (including inline CSS/HTML), optional list bullets,
 * optional spaces (`visualize{...}`), and unescaped Windows path backslashes.
 */
export function extractInlineVisualizeBlocks(
  body: string,
  attachments?: readonly VisualizeAttachmentCandidate[]
): { body: string; widgetBlocks: AgentHtmlWidgetBlock[] } {
  if (!body || !/\bvisualize\s*\{/i.test(body)) {
    return { body, widgetBlocks: [] };
  }

  const htmlAttachments = (attachments ?? []).filter(
    (a) => /\.(?:html?|svg)$/i.test(a.name || "") || /text\/html|image\/svg/i.test(a.mime || "")
  );

  const widgetBlocks: AgentHtmlWidgetBlock[] = [];
  const fenceRe = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
  const parts = body.split(fenceRe);

  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    if (!seg || !/\bvisualize\s*\{/i.test(seg)) continue;

    let out = "";
    let cursor = 0;
    const headRe = /(?:^|\r?\n)[ \t]*(?:[-*]\s+)?visualize[ \t]*\{/gi;
    let m: RegExpExecArray | null;

    while ((m = headRe.exec(seg)) !== null) {
      const matchStart = m.index;
      const braceStart = m.index + m[0].length - 1;
      if (matchStart < cursor) continue;

      // Scan forward with string-aware brace balancing
      let depth = 0;
      let inStr = false;
      let escaped = false;
      let braceEnd = -1;
      for (let j = braceStart; j < seg.length; j += 1) {
        const ch = seg[j];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            braceEnd = j;
            break;
          }
        }
      }

      if (braceEnd < 0) continue;
      // Ensure nothing non-whitespace follows on the same closing line
      let lineTailEnd = braceEnd + 1;
      while (lineTailEnd < seg.length && (seg[lineTailEnd] === " " || seg[lineTailEnd] === "\t")) {
        lineTailEnd += 1;
      }
      if (lineTailEnd < seg.length && seg[lineTailEnd] !== "\n" && seg[lineTailEnd] !== "\r") {
        continue;
      }

      const rawJson = seg.slice(braceStart, braceEnd + 1);
      const parsed = parseLooseVisualizeJson(rawJson);
      if (!parsed) continue;

      const rawPath = typeof parsed.path === "string" ? parsed.path.trim() : "";
      const inlineHtml = typeof parsed.html === "string" ? parsed.html : "";
      const explicitFileId = typeof parsed.file_id === "string" ? parsed.file_id.trim() : "";
      if (!rawPath && !inlineHtml && !explicitFileId) continue;

      const baseName = rawPath ? extractBasename(rawPath) : "";
      // Pure inline `visualize {"title":"...","html":"..."}` without path/file_id must NOT hijack an unrelated .html attachment
      const matchedAtt = explicitFileId
        ? htmlAttachments.find((a) => (a.file_id || a.fileId) === explicitFileId)
        : rawPath
          ? htmlAttachments.find((a) => (a.name || "").toLowerCase() === baseName.toLowerCase()) ??
            (htmlAttachments.length === 1 && /\.html?$/i.test(baseName) ? htmlAttachments[0] : undefined)
          : undefined;

      const resolvedFileId = explicitFileId || matchedAtt?.file_id || matchedAtt?.fileId;
      const resolvedUrl = sanitizeGatewayAttachmentUrl(matchedAtt?.rawUrl || matchedAtt?.url);

      const title =
        typeof parsed.title === "string" && parsed.title.trim()
          ? parsed.title.trim()
          : baseName
            ? baseName.replace(/\.html?$/i, "")
            : "交互可视化";

      widgetBlocks.push({
        id: `inline_visualize_${widgetBlocks.length}`,
        type: "html_widget",
        title,
        filename: matchedAtt?.name || (baseName || undefined),
        html: inlineHtml ? clampRawPayload(inlineHtml, MAX_HTML_WIDGET_CHARS) : undefined,
        file_id: resolvedFileId,
        attachment_url: resolvedUrl,
        badge: "交互可视化",
        missing_content_hint: !inlineHtml && !resolvedFileId && !resolvedUrl ? true : undefined,
        source_hint: baseName || undefined,
      });

      // Preserve leading newline if the match started with one, and drop the directive line
      const leadingNewline = m[0].startsWith("\r\n") ? "\r\n" : m[0].startsWith("\n") ? "\n" : "";
      out += seg.slice(cursor, matchStart) + leadingNewline;
      cursor = lineTailEnd;
      headRe.lastIndex = cursor;
    }

    out += seg.slice(cursor);
    parts[i] = out;
  }

  if (widgetBlocks.length === 0) {
    return { body, widgetBlocks: [] };
  }

  const nextBody = parts.join("").replace(/^\s*\n+/, "").replace(/\n{3,}/g, "\n\n").trim();
  return { body: nextBody, widgetBlocks };
}

/**
 * Extracts all structured agent blocks from a message's `meta` plus optional inline `<think>` / `visualize` blocks.
 */
export function extractAgentBlocksFromMessage(
  message: Pick<CleanMessageView, "meta" | "body">,
  options?: {
    inlineThinkBlocks?: AgentThinkingBlock[];
    inlineWidgetBlocks?: AgentHtmlWidgetBlock[];
  }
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

  // 1. Inline <think> blocks first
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

  // 4. Shortcuts: `meta.plan` / `meta.steps`, `meta.tool_calls[]`, `meta.diffs[]`, `meta.widgets[]`/`meta.artifacts[]`/`meta.visualizations[]`, `meta.approval`
  if (meta.plan && typeof meta.plan === "object" && !Array.isArray(meta.plan)) {
    pushUnique(parseAgentBlock({ type: "plan", id: "meta_plan", ...(meta.plan as Record<string, unknown>) }, out.length));
  } else if (Array.isArray(meta.steps) && meta.steps.length > 0) {
    pushUnique(parseAgentBlock({ type: "plan", id: "meta_steps", steps: meta.steps }, out.length));
  }

  if (Array.isArray(meta.tool_calls)) {
    for (let i = 0; i < meta.tool_calls.length; i += 1) {
      const item = meta.tool_calls[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        pushUnique(parseAgentBlock({ type: "tool_call", ...(item as Record<string, unknown>) }, out.length));
      }
    }
  }

  if (Array.isArray(meta.diffs)) {
    for (let i = 0; i < meta.diffs.length; i += 1) {
      const item = meta.diffs[i];
      if (item && typeof item === "object" && !Array.isArray(item)) {
        pushUnique(parseAgentBlock({ type: "diff", ...(item as Record<string, unknown>) }, out.length));
      }
    }
  }

  const shortcutWidgets = [
    ...(Array.isArray(meta.widgets) ? meta.widgets : []),
    ...(Array.isArray(meta.artifacts) ? meta.artifacts : []),
    ...(Array.isArray(meta.visualizations) ? meta.visualizations : []),
  ];
  for (let i = 0; i < shortcutWidgets.length; i += 1) {
    const item = shortcutWidgets[i];
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      pushUnique(parseAgentBlock({ type: obj.type ?? "html_widget", ...obj }, out.length));
    }
  }

  if (meta.approval && typeof meta.approval === "object" && !Array.isArray(meta.approval)) {
    pushUnique(parseAgentBlock({ type: "approval", ...(meta.approval as Record<string, unknown>) }, out.length));
  }

  // 5. Inline `visualize {"path":"..."}` blocks (skip duplicates if explicit html_widget already matches filename/file_id)
  if (options?.inlineWidgetBlocks?.length) {
    const existingWidgets = out.filter((b): b is AgentHtmlWidgetBlock => b.type === "html_widget");
    for (const wb of options.inlineWidgetBlocks) {
      const dup = existingWidgets.some(
        (ew) =>
          (wb.file_id && ew.file_id === wb.file_id) ||
          (wb.filename && ew.filename && ew.filename.toLowerCase() === wb.filename.toLowerCase() && !ew.missing_content_hint)
      );
      if (!dup) pushUnique(wb);
    }
  }

  // 6. Terminal stream convergence: never leave stale `running` spinners after stream ends
  const streamStatus = typeof meta.stream_status === "string" ? meta.stream_status : "";
  if (streamStatus === "final" || streamStatus === "aborted") {
    const convergedStatus: AgentBlockStatus = streamStatus === "aborted" ? "cancelled" : "done";
    return out.map((blk) => {
      if (
        (blk.type === "thinking" ||
          blk.type === "tool_call" ||
          blk.type === "terminal" ||
          blk.type === "subagent" ||
          blk.type === "unknown") &&
        blk.status === "running"
      ) {
        return { ...blk, status: convergedStatus };
      }
      if (blk.type === "plan") {
        const hasRunning = blk.steps.some((s) => s.status === "in_progress");
        if (hasRunning) {
          const targetStepStatus: AgentPlanStepStatus = streamStatus === "aborted" ? "skipped" : "done";
          return {
            ...blk,
            steps: blk.steps.map((s) => (s.status === "in_progress" ? { ...s, status: targetStepStatus } : s)),
          };
        }
      }
      return blk;
    });
  }

  return out;
}

/**
 * Merges incoming raw block patches (`block_deltas` or single `agent_block_upsert`) into an existing
 * `meta.blocks` raw array by stable `id`, supporting both `append` and `replace`.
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
      const isTerm = /^(?:terminal|shell|console|command_output|bash|powershell)$/i.test(String(created.type ?? ""));
      if (typeof patch.delta === "string") {
        if (isTerm && created.output === undefined) {
          created.output = patch.delta;
        } else if (created.content === undefined) {
          created.content = patch.delta;
        }
      }
      if (typeof patch.html_delta === "string" && created.html === undefined) {
        created.html = clampRawPayload(patch.html_delta, MAX_HTML_WIDGET_CHARS);
      }
      if (typeof patch.code_delta === "string" && created.code === undefined) {
        created.code = clampText(patch.code_delta);
      }
      if (typeof patch.output_delta === "string" && created.output === undefined) {
        created.output = patch.output_delta;
      }
      if (typeof patch.hunks_delta === "string" && created.hunks === undefined) {
        created.hunks = patch.hunks_delta;
      }
      delete created.mode;
      delete created.delta;
      delete created.html_delta;
      delete created.code_delta;
      delete created.output_delta;
      delete created.hunks_delta;
      list.push(created);
      continue;
    }

    const prev = list[idx];
    const next: Record<string, unknown> = { ...prev, ...patch, id };
    const isTermBlock = /^(?:terminal|shell|console|command_output|bash|powershell)$/i.test(
      String(next.type ?? prev.type ?? "")
    );

    if (mode === "append") {
      if (isTermBlock && typeof patch.delta === "string" && patch.output_delta === undefined && patch.output === undefined) {
        const prevOut = typeof prev.output === "string" ? prev.output : "";
        next.output = clampText(`${prevOut}${patch.delta}`);
      } else {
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
      }
      const htmlAppend =
        typeof patch.html_delta === "string"
          ? patch.html_delta
          : typeof patch.html === "string"
            ? patch.html
            : "";
      if (htmlAppend) {
        const prevHtml = typeof prev.html === "string" ? prev.html : "";
        next.html = clampRawPayload(`${prevHtml}${htmlAppend}`, MAX_HTML_WIDGET_CHARS);
      }
      const codeAppend =
        typeof patch.code_delta === "string"
          ? patch.code_delta
          : typeof patch.code === "string"
            ? patch.code
            : "";
      if (codeAppend) {
        const prevCode = typeof prev.code === "string" ? prev.code : "";
        next.code = clampText(`${prevCode}${codeAppend}`);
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
      if (typeof patch.html_delta === "string" && patch.html === undefined) {
        const prevHtml = typeof prev.html === "string" ? prev.html : "";
        next.html = clampRawPayload(`${prevHtml}${patch.html_delta}`, MAX_HTML_WIDGET_CHARS);
      }
      if (typeof patch.code_delta === "string" && patch.code === undefined) {
        const prevCode = typeof prev.code === "string" ? prev.code : "";
        next.code = clampText(`${prevCode}${patch.code_delta}`);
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
    delete next.html_delta;
    delete next.code_delta;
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
