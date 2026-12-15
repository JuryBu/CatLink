import {
  AlertCircle,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileDiff,
  Info,
  Loader2,
  Lock,
  Puzzle,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import {
  formatBlockDuration,
  type AgentApprovalBlock,
  type AgentBlockSpec,
  type AgentDiffBlock,
  type AgentKvCardBlock,
  type AgentThinkingBlock,
  type AgentToolCallBlock,
  type AgentUnknownBlock,
} from "../utils/agentBlocks";
import type { FileAttachmentDescriptor } from "../utils/fileAttachment";
import type { LightboxImageItem } from "./ImageLightboxModal";
import { HtmlWidgetBlockCard } from "./rich/HtmlWidgetBlockCard";
import { ChartBlockCard, DiagramBlockCard, SvgBlockCard } from "./rich/VisualBlocksCards";
import {
  AnsiTextBlock,
  CalloutBlockCard,
  FileArtifactBlockCard,
  GalleryBlockCard,
  PlanBlockCard,
  SubagentBlockCard,
  TerminalBlockCard,
} from "./rich/WorkflowBlocksCards";

export interface AgentBlocksViewProps {
  blocks: AgentBlockSpec[];
  submittingApprovalId?: string | null;
  onSubmitApproval?: (payload: {
    approval_id: string;
    decision_id: string;
    decision_label: string;
    block: AgentApprovalBlock;
  }) => Promise<void> | void;
  resolveFileUrl?: (fileId: string, variant?: "original" | "thumb") => string;
  resolveGatewayUrl?: (rawPath: string) => string | null;
  onOpenLightbox?: (images: LightboxImageItem[], initialIndex: number) => void;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
}

const PREVIEW_CHAR_LIMIT = 4000;

function formatSingleLinePreview(text: string, maxLen = 76): string {
  const one = text.replace(/\s+/g, " ").trim();
  if (!one) return "";
  return one.length > maxLen ? `${one.slice(0, maxLen)}…` : one;
}

function BoundedMonospaceText({
  text,
  maxHeightClass = "max-h-[220px]",
}: {
  text: string;
  maxHeightClass?: string;
}): JSX.Element {
  const [showAll, setShowAll] = useState(false);
  const isTruncated = !showAll && text.length > PREVIEW_CHAR_LIMIT;
  const shown = isTruncated ? text.slice(0, PREVIEW_CHAR_LIMIT) : text;

  return (
    <div className="min-w-0 max-w-full space-y-1">
      <pre
        className={`m-0 px-2.5 py-2 rounded-xl text-[11px] leading-relaxed font-mono whitespace-pre-wrap [overflow-wrap:anywhere] overflow-y-auto ${maxHeightClass} selectable-text`}
        style={{ background: "rgba(0, 0, 0, 0.06)" }}
      >
        {shown}
      </pre>
      {isTruncated && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="text-[10.5px] font-medium px-2 py-0.5 rounded-lg cursor-pointer hover:underline"
          style={{ color: "var(--accent-strong)" }}
        >
          展开完整内容（共 {text.length.toLocaleString()} 字）
        </button>
      )}
    </div>
  );
}

function ThinkingBlockCard({ block }: { block: AgentThinkingBlock }): JSX.Element {
  const [open, setOpen] = useState(Boolean(block.default_open));
  const running = block.status === "running";
  const dur = formatBlockDuration(block.duration_ms);
  const preview = formatSingleLinePreview(block.content, 68);

  return (
    <div
      className="rounded-[15px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.44)",
        border: running
          ? "1px solid rgba(99, 102, 241, 0.36)"
          : "1px solid var(--border-subtle)",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left cursor-pointer hover:bg-black/5 min-w-0"
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Brain
            className={`w-3.5 h-3.5 shrink-0 ${running ? "animate-pulse" : ""}`}
            style={{ color: "var(--accent-strong)" }}
          />
          <span className="text-[11.5px] font-semibold shrink-0">
            {block.title || (running ? "正在深度思考…" : "思考过程")}
          </span>
          {dur && (
            <span
              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] tabular-nums shrink-0"
              style={{
                background: "rgba(var(--surface-rgb), 0.72)",
                color: "var(--text-secondary)",
              }}
            >
              {dur}
            </span>
          )}
          {!open && preview && (
            <span
              className="text-[11px] truncate opacity-70 min-w-0"
              style={{ color: "var(--text-secondary)" }}
            >
              {preview}
            </span>
          )}
        </div>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-65" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-65" />
        )}
      </button>

      {open && (
        <div
          className="px-2.5 py-2 border-t border-[var(--border-subtle)] min-w-0 max-w-full"
          style={{ background: "rgba(var(--surface-rgb), 0.22)" }}
        >
          {block.content ? (
            <div className="text-[11.5px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[260px] overflow-y-auto opacity-85 selectable-text">
              {block.content}
            </div>
          ) : (
            <div className="text-[11px] opacity-65">正在推理中…</div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolCallBlockCard({ block }: { block: AgentToolCallBlock }): JSX.Element {
  const [open, setOpen] = useState(Boolean(block.default_open));
  const dur = formatBlockDuration(block.duration_ms);
  const isShell = /shell|exec|cmd|bash|powershell|terminal|run_command/i.test(block.tool_name);
  const hasBody = Boolean(block.args || block.output || block.exit_code !== undefined);

  const statusIcon =
    block.status === "running" ? (
      <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: "var(--accent-strong)" }} />
    ) : block.status === "error" ? (
      <XCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--danger)" }} />
    ) : block.status === "cancelled" ? (
      <AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />
    ) : (
      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
    );

  return (
    <div
      className="rounded-[14px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.48)",
        border:
          block.status === "error"
            ? "1px solid rgba(229, 72, 77, 0.32)"
            : block.status === "running"
              ? "1px solid rgba(47, 155, 244, 0.35)"
              : "1px solid var(--border-subtle)",
      }}
    >
      <button
        type="button"
        disabled={!hasBody}
        onClick={() => hasBody && setOpen((v) => !v)}
        aria-expanded={hasBody ? open : undefined}
        className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left min-w-0 ${
          hasBody ? "cursor-pointer hover:bg-black/5" : "cursor-default"
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          {statusIcon}
          {isShell ? (
            <Terminal className="w-3 h-3 shrink-0 opacity-75" />
          ) : (
            <Wrench className="w-3 h-3 shrink-0 opacity-75" />
          )}
          <span className="text-[11.5px] font-semibold truncate max-w-[140px] sm:max-w-[200px]">
            {block.title || block.tool_name}
          </span>
          {block.summary && (
            <span
              className="text-[11px] truncate opacity-75 min-w-0 flex-1"
              style={{ color: "var(--text-secondary)" }}
            >
              {block.summary}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {block.exit_code !== undefined && block.exit_code !== 0 && (
            <span
              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-mono font-semibold"
              style={{ background: "rgba(229, 72, 77, 0.14)", color: "var(--danger)" }}
            >
              exit {block.exit_code}
            </span>
          )}
          {dur && (
            <span
              className="text-[10px] tabular-nums opacity-65"
              style={{ color: "var(--text-secondary)" }}
            >
              {dur}
            </span>
          )}
          {hasBody &&
            (open ? (
              <ChevronDown className="w-3.5 h-3.5 opacity-60" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 opacity-60" />
            ))}
        </div>
      </button>

      {open && hasBody && (
        <div className="px-2.5 py-2 border-t border-[var(--border-subtle)] space-y-2 min-w-0 max-w-full">
          {block.args && (
            <div className="space-y-1 min-w-0">
              <div className="text-[10px] font-semibold opacity-65">输入参数 / 命令</div>
              <BoundedMonospaceText text={block.args} maxHeightClass="max-h-[150px]" />
            </div>
          )}
          {block.output && (
            <div className="space-y-1 min-w-0">
              <div className="flex items-center justify-between text-[10px] font-semibold opacity-65">
                <span>执行输出</span>
                {block.exit_code !== undefined && (
                  <span className="font-mono">exit={block.exit_code}</span>
                )}
              </div>
              {block.output.includes("\u001b[") ? (
                <AnsiTextBlock text={block.output} maxHeightClass="max-h-[220px]" />
              ) : (
                <BoundedMonospaceText text={block.output} maxHeightClass="max-h-[220px]" />
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DiffBlockCard({ block }: { block: AgentDiffBlock }): JSX.Element {
  const [open, setOpen] = useState(Boolean(block.default_open));
  const lines = block.hunks ? block.hunks.split(/\r?\n/) : [];
  const leafName = block.file_path.split(/[\\/]/).filter(Boolean).pop() || block.file_path;

  return (
    <div
      className="rounded-[15px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.50)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={block.file_path}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left cursor-pointer hover:bg-black/5 min-w-0"
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <FileDiff className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold font-mono truncate">
            {block.title || leafName}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 text-[10.5px] font-mono tabular-nums">
          {(block.additions ?? 0) > 0 && (
            <span className="font-semibold" style={{ color: "var(--ok)" }}>
              +{block.additions}
            </span>
          )}
          {(block.deletions ?? 0) > 0 && (
            <span className="font-semibold" style={{ color: "var(--danger)" }}>
              -{block.deletions}
            </span>
          )}
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 opacity-60" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 opacity-60" />
          )}
        </div>
      </button>

      {open && (
        <div className="border-t border-[var(--border-subtle)] min-w-0 max-w-full">
          <div
            className="px-2.5 py-1 text-[10px] font-mono opacity-70 truncate border-b border-[var(--border-subtle)]"
            style={{ background: "rgba(var(--surface-rgb), 0.35)" }}
          >
            {block.file_path}
          </div>
          {lines.length > 0 ? (
            <div
              className="max-h-[260px] overflow-auto font-mono text-[10.5px] leading-relaxed selectable-text"
              style={{ background: "rgba(0, 0, 0, 0.05)" }}
            >
              {lines.slice(0, 300).map((line, i) => {
                const isAdd = line.startsWith("+") && !line.startsWith("+++");
                const isDel = line.startsWith("-") && !line.startsWith("---");
                const isHunk = line.startsWith("@@");
                return (
                  <div
                    key={i}
                    className="px-2.5 py-[1px] whitespace-pre"
                    style={{
                      background: isAdd
                        ? "rgba(18, 184, 134, 0.14)"
                        : isDel
                          ? "rgba(229, 72, 77, 0.13)"
                          : isHunk
                            ? "rgba(47, 155, 244, 0.10)"
                            : "transparent",
                      color: isAdd
                        ? "var(--ok)"
                        : isDel
                          ? "var(--danger)"
                          : isHunk
                            ? "var(--accent-strong)"
                            : "var(--text-primary)",
                    }}
                  >
                    {line || " "}
                  </div>
                );
              })}
              {lines.length > 300 && (
                <div className="px-2.5 py-1.5 text-[10px] opacity-65">
                  …已展示前 300 行（共 {lines.length} 行改动）
                </div>
              )}
            </div>
          ) : (
            <div className="px-2.5 py-2 text-[11px] opacity-65">暂无 Diff 详情</div>
          )}
        </div>
      )}
    </div>
  );
}

function ApprovalBlockCard({
  block,
  submitting,
  onSubmitApproval,
}: {
  block: AgentApprovalBlock;
  submitting: boolean;
  onSubmitApproval?: AgentBlocksViewProps["onSubmitApproval"];
}): JSX.Element {
  const isPending = block.status === "pending";
  const [submittingLocal, setSubmittingLocal] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isBusy = Boolean(submitting || submittingLocal);

  const handleDecision = async (decisionId: string, decisionLabel: string) => {
    if (!isPending || isBusy || submittingRef.current || !onSubmitApproval) return;
    submittingRef.current = true;
    setSubmittingLocal(true);
    setSubmitError(null);
    try {
      await onSubmitApproval({
        approval_id: block.approval_id,
        decision_id: decisionId,
        decision_label: decisionLabel,
        block,
      });
    } catch (err) {
      if (mountedRef.current) {
        setSubmitError(
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "提交审批结果失败，请稍后重试"
        );
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmittingLocal(false);
      }
    }
  };

  const riskBorder =
    !isPending
      ? "var(--border-subtle)"
      : block.risk === "high"
        ? "rgba(229, 72, 77, 0.44)"
        : block.risk === "medium"
          ? "rgba(229, 153, 24, 0.42)"
          : "rgba(47, 155, 244, 0.36)";
  const riskBadgeBg =
    block.status === "approved"
      ? "rgba(18, 184, 134, 0.15)"
      : block.status === "denied"
        ? "rgba(229, 72, 77, 0.14)"
        : block.risk === "high"
          ? "rgba(229, 72, 77, 0.14)"
          : block.risk === "medium"
            ? "rgba(229, 153, 24, 0.16)"
            : "var(--accent-soft)";
  const riskBadgeColor =
    block.status === "approved"
      ? "var(--ok)"
      : block.status === "denied"
        ? "var(--danger)"
        : block.risk === "high"
          ? "var(--danger)"
          : block.risk === "medium"
            ? "var(--warn)"
            : "var(--accent-strong)";

  const statusText =
    block.status === "approved"
      ? `已批准${block.decision_label ? ` · ${block.decision_label}` : ""}`
      : block.status === "denied"
        ? `已拒绝${block.decision_label ? ` · ${block.decision_label}` : ""}`
        : block.status === "expired"
          ? "已过期"
          : block.risk === "high"
            ? "高风险操作审批"
            : "操作权限审批";

  return (
    <div
      className="rounded-[17px] p-3 space-y-2.5 max-w-full min-w-0 overflow-hidden box-border"
      style={{
        background: isPending
          ? "rgba(var(--surface-elevated-rgb), 0.80)"
          : "rgba(var(--surface-rgb), 0.52)",
        border: `1px solid ${riskBorder}`,
      }}
      role="group"
      aria-label={block.title || statusText}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
        <span
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold"
          style={{ background: riskBadgeBg, color: riskBadgeColor }}
        >
          {block.status === "approved" ? (
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
          )}
          <span>{statusText}</span>
        </span>
        {!isPending && (
          <span className="inline-flex items-center gap-1 text-[10.5px] opacity-70">
            <Lock className="w-3 h-3" />
            <span>已锁定</span>
          </span>
        )}
      </div>

      {block.title && (
        <div className="text-[12.5px] font-semibold leading-snug [overflow-wrap:anywhere]">
          {block.title}
        </div>
      )}

      <BoundedMonospaceText text={block.command_or_detail} maxHeightClass="max-h-[150px]" />

      {submitError && (
        <div
          className="flex items-start gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] leading-snug [overflow-wrap:anywhere]"
          style={{
            background: "rgba(229, 72, 77, 0.12)",
            color: "var(--danger)",
          }}
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{submitError}</span>
        </div>
      )}

      {isPending && (
        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
          {block.options.map((opt) => {
            const isApprove = opt.style === "approve";
            const isDeny = opt.style === "deny";
            return (
              <button
                key={opt.id}
                type="button"
                disabled={isBusy || !onSubmitApproval}
                onClick={() => void handleDecision(opt.id, opt.label)}
                className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                style={{
                  background: isApprove
                    ? "var(--ok)"
                    : isDeny
                      ? "rgba(229, 72, 77, 0.14)"
                      : "rgba(var(--surface-rgb), 0.72)",
                  color: isApprove
                    ? "#ffffff"
                    : isDeny
                      ? "var(--danger)"
                      : "var(--text-primary)",
                  border: isApprove
                    ? "1px solid transparent"
                    : isDeny
                      ? "1px solid rgba(229, 72, 77, 0.32)"
                      : "1px solid var(--border-subtle)",
                }}
              >
                {isBusy ? (
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                ) : isApprove ? (
                  <Check className="w-3 h-3 shrink-0" />
                ) : isDeny ? (
                  <XCircle className="w-3 h-3 shrink-0" />
                ) : null}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function KvCardBlockView({ block }: { block: AgentKvCardBlock }): JSX.Element {
  const [open, setOpen] = useState(block.default_open !== false);
  const toneColor =
    block.tone === "ok"
      ? "var(--ok)"
      : block.tone === "warn"
        ? "var(--warn)"
        : block.tone === "error"
          ? "var(--danger)"
          : block.tone === "info"
            ? "var(--accent-strong)"
            : "var(--text-secondary)";

  return (
    <div
      className="rounded-[15px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.48)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left cursor-pointer hover:bg-black/5 min-w-0"
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Info className="w-3.5 h-3.5 shrink-0" style={{ color: toneColor }} />
          <span className="text-[11.5px] font-semibold truncate">{block.title}</span>
          {block.badge && (
            <span
              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0"
              style={{
                background: "rgba(var(--surface-rgb), 0.72)",
                color: toneColor,
                border: "1px solid var(--border-subtle)",
              }}
            >
              {block.badge}
            </span>
          )}
        </div>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-60" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-60" />
        )}
      </button>

      {open && (
        <div className="px-2.5 py-2 border-t border-[var(--border-subtle)] space-y-1.5 min-w-0">
          {block.summary && (
            <div className="text-[11.5px] leading-relaxed [overflow-wrap:anywhere] opacity-85">
              {block.summary}
            </div>
          )}
          {block.items.length > 0 && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 min-w-0">
              {block.items.map((it, idx) => (
                <div
                  key={idx}
                  className="px-2 py-1 rounded-xl flex items-center justify-between gap-2 text-[11px] min-w-0"
                  style={{ background: "rgba(var(--surface-rgb), 0.55)" }}
                >
                  <span className="opacity-70 shrink-0">{it.label}</span>
                  <span className="font-medium truncate [overflow-wrap:anywhere] text-right">
                    {it.value}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function UnknownBlockCard({ block }: { block: AgentUnknownBlock }): JSX.Element {
  const [open, setOpen] = useState(Boolean(block.default_open));

  return (
    <div
      className="rounded-[14px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.42)",
        border: "1px dashed var(--border-subtle)",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left cursor-pointer hover:bg-black/5 min-w-0"
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <Puzzle className="w-3.5 h-3.5 shrink-0 opacity-75" />
          <span
            className="px-1.5 py-[0.5px] rounded-md text-[9.5px] font-mono shrink-0 max-w-[112px] truncate"
            style={{ background: "rgba(var(--surface-rgb), 0.7)", color: "var(--text-secondary)" }}
            title={block.raw_type}
          >
            {block.raw_type}
          </span>
          <span className="text-[11.5px] font-medium truncate shrink-0 max-w-[56%] sm:max-w-[44%]">
            {block.title}
          </span>
          {!open && block.summary && (
            <span className="hidden sm:inline text-[11px] truncate opacity-70 min-w-0 flex-1">
              {block.summary}
            </span>
          )}
        </div>
        {open ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0 opacity-60" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-60" />
        )}
      </button>

      {open && (
        <div className="px-2.5 py-2 border-t border-[var(--border-subtle)] space-y-1.5 min-w-0">
          {block.summary && (
            <div className="text-[11.5px] leading-relaxed [overflow-wrap:anywhere] opacity-85">
              {block.summary}
            </div>
          )}
          {block.preview && <BoundedMonospaceText text={block.preview} maxHeightClass="max-h-[180px]" />}
        </div>
      )}
    </div>
  );
}

export function AgentBlocksView({
  blocks,
  submittingApprovalId,
  onSubmitApproval,
  resolveFileUrl,
  resolveGatewayUrl,
  onOpenLightbox,
  onOpenFile,
}: AgentBlocksViewProps): JSX.Element | null {
  if (!blocks || blocks.length === 0) return null;

  return (
    <div className="space-y-1.5 max-w-full min-w-0">
      {blocks.map((block) => {
        switch (block.type) {
          case "thinking":
            return <ThinkingBlockCard key={block.id} block={block} />;
          case "plan":
            return <PlanBlockCard key={block.id} block={block} />;
          case "subagent":
            return <SubagentBlockCard key={block.id} block={block} />;
          case "tool_call":
            return <ToolCallBlockCard key={block.id} block={block} />;
          case "terminal":
            return <TerminalBlockCard key={block.id} block={block} />;
          case "diff":
            return <DiffBlockCard key={block.id} block={block} />;
          case "html_widget":
            return (
              <HtmlWidgetBlockCard
                key={block.id}
                block={block}
                resolveFileUrl={resolveFileUrl}
                resolveGatewayUrl={resolveGatewayUrl}
                onOpenFile={onOpenFile}
              />
            );
          case "diagram":
            return <DiagramBlockCard key={block.id} block={block} />;
          case "svg":
            return <SvgBlockCard key={block.id} block={block} />;
          case "chart":
            return <ChartBlockCard key={block.id} block={block} />;
          case "callout":
            return <CalloutBlockCard key={block.id} block={block} />;
          case "gallery":
            return (
              <GalleryBlockCard
                key={block.id}
                block={block}
                resolveFileUrl={resolveFileUrl}
                resolveGatewayUrl={resolveGatewayUrl}
                onOpenLightbox={onOpenLightbox}
              />
            );
          case "file_card":
            return (
              <FileArtifactBlockCard
                key={block.id}
                block={block}
                resolveFileUrl={resolveFileUrl}
                resolveGatewayUrl={resolveGatewayUrl}
                onOpenFile={onOpenFile}
              />
            );
          case "approval":
            return (
              <ApprovalBlockCard
                key={block.id}
                block={block}
                submitting={submittingApprovalId === block.approval_id}
                onSubmitApproval={onSubmitApproval}
              />
            );
          case "kv_card":
            return <KvCardBlockView key={block.id} block={block} />;
          default:
            return <UnknownBlockCard key={block.id} block={block} />;
        }
      })}
    </div>
  );
}
