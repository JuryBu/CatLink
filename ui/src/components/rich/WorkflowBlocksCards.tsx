import {
  AlertCircle,
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  FileText,
  Flame,
  Images,
  Info,
  Lightbulb,
  ListChecks,
  Loader2,
  MinusCircle,
  Sparkles,
  Terminal,
  WrapText,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { copyTextToClipboard } from "../../api/platform";
import {
  formatBlockDuration,
  type AgentCalloutBlock,
  type AgentFileCardBlock,
  type AgentGalleryBlock,
  type AgentPlanBlock,
  type AgentSubagentBlock,
  type AgentTerminalBlock,
} from "../../utils/agentBlocks";
import type { FileAttachmentDescriptor } from "../../utils/fileAttachment";
import { parseAnsiSegments, stripAnsiForCopy } from "../../utils/richMediaSanitizer";
import { formatBytes } from "../../utils/themeSchedule";
import type { LightboxImageItem } from "../ImageLightboxModal";

export function AnsiTextBlock({
  text,
  wrapped = true,
  maxHeightClass = "max-h-[240px]",
}: {
  text: string;
  wrapped?: boolean;
  maxHeightClass?: string;
}): JSX.Element {
  const [showAll, setShowAll] = useState(false);
  const truncated = !showAll && text.length > 5000;
  const shown = truncated ? text.slice(0, 5000) : text;
  const segments = useMemo(() => parseAnsiSegments(shown), [shown]);

  return (
    <div className="min-w-0 max-w-full space-y-1">
      <pre
        className={`m-0 px-2.5 py-2 rounded-xl text-[11px] leading-relaxed font-mono overflow-auto ${maxHeightClass} selectable-text ${
          wrapped ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
        }`}
        style={{ background: "rgba(10, 15, 26, 0.88)", color: "#e2e8f0" }}
      >
        {segments.map((seg, i) => (
          <span
            key={i}
            style={{
              color: seg.fg,
              backgroundColor: seg.bg,
              fontWeight: seg.bold ? 700 : undefined,
              opacity: seg.dim ? 0.65 : undefined,
              fontStyle: seg.italic ? "italic" : undefined,
              textDecoration: seg.underline ? "underline" : undefined,
            }}
          >
            {seg.text}
          </span>
        ))}
      </pre>
      {truncated && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className="text-[10.5px] font-medium px-2 py-0.5 rounded-lg cursor-pointer hover:underline"
          style={{ color: "var(--accent-strong)" }}
        >
          展开完整输出（共 {text.length.toLocaleString()} 字）
        </button>
      )}
    </div>
  );
}

// ============================================================================
// 1. Multi-step Plan / Checklist Card (update_steps / update_plan / TodoWrite)
// ============================================================================

export function PlanBlockCard({ block }: { block: AgentPlanBlock }): JSX.Element {
  const [open, setOpen] = useState(block.default_open ?? true);
  const doneCount = block.steps.filter((s) => s.status === "done").length;
  const pct = Math.round((doneCount * 100) / Math.max(1, block.steps.length));
  const hasRunning = block.steps.some((s) => s.status === "in_progress");

  return (
    <div
      className="rounded-[15px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.52)",
        border: hasRunning
          ? "1px solid rgba(47, 155, 244, 0.36)"
          : "1px solid var(--border-subtle)",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left cursor-pointer hover:bg-black/5 min-w-0"
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <ListChecks className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[12px] font-semibold truncate">{block.title}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span
            className="px-2 py-[0.5px] rounded-full text-[10px] font-semibold tabular-nums"
            style={{
              background: doneCount === block.steps.length ? "rgba(18,184,134,0.16)" : "var(--accent-soft)",
              color: doneCount === block.steps.length ? "var(--ok)" : "var(--accent-strong)",
            }}
          >
            {doneCount}/{block.steps.length}
          </span>
          {open ? <ChevronDown className="w-3.5 h-3.5 opacity-60" /> : <ChevronRight className="w-3.5 h-3.5 opacity-60" />}
        </div>
      </button>

      {/* Progress bar */}
      <div className="h-[3px] w-full bg-black/8 overflow-hidden">
        <div
          className="h-full transition-all duration-300"
          style={{
            width: `${pct}%`,
            background: doneCount === block.steps.length ? "var(--ok)" : "var(--accent)",
          }}
        />
      </div>

      {open && (
        <div className="px-3 py-2 space-y-1.5 border-t border-[var(--border-subtle)]">
          {block.summary && (
            <div className="text-[11px] opacity-80" style={{ color: "var(--text-secondary)" }}>
              {block.summary}
            </div>
          )}
          <div className="space-y-1">
            {block.steps.map((step) => (
              <div key={step.id} className="flex items-start gap-2 text-[11.5px] leading-snug min-w-0">
                {step.status === "done" ? (
                  <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" style={{ color: "var(--ok)" }} />
                ) : step.status === "in_progress" ? (
                  <Loader2 className="w-3.5 h-3.5 mt-0.5 shrink-0 animate-spin" style={{ color: "var(--accent-strong)" }} />
                ) : step.status === "failed" ? (
                  <XCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" style={{ color: "var(--danger)" }} />
                ) : step.status === "skipped" ? (
                  <MinusCircle className="w-3.5 h-3.5 mt-0.5 shrink-0 opacity-50" />
                ) : (
                  <Circle className="w-3.5 h-3.5 mt-0.5 shrink-0 opacity-45" />
                )}
                <div className="min-w-0 flex-1">
                  <div
                    className={
                      step.status === "done"
                        ? "opacity-75"
                        : step.status === "skipped"
                          ? "line-through opacity-55"
                          : step.status === "in_progress"
                            ? "font-semibold"
                            : ""
                    }
                  >
                    {step.title}
                  </div>
                  {step.detail && (
                    <div className="text-[10.5px] opacity-70 mt-0.5 break-words">{step.detail}</div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 2. ANSI Terminal Command Output Card
// ============================================================================

export function TerminalBlockCard({ block }: { block: AgentTerminalBlock }): JSX.Element {
  const [open, setOpen] = useState(Boolean(block.default_open));
  const [wrapped, setWrapped] = useState(true);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const timerRef = useRef<number | null>(null);
  const dur = formatBlockDuration(block.duration_ms);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedCmd(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopiedCmd(false), 1600);
    }
  };

  return (
    <div
      className="rounded-[15px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.52)",
        border:
          block.status === "error" || (block.exit_code !== undefined && block.exit_code !== 0)
            ? "1px solid rgba(229, 72, 77, 0.36)"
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
          {block.status === "running" ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" style={{ color: "var(--accent-strong)" }} />
          ) : block.status === "error" || (block.exit_code !== undefined && block.exit_code !== 0) ? (
            <XCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--danger)" }} />
          ) : (
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
          )}
          <Terminal className="w-3.5 h-3.5 shrink-0 opacity-75" />
          <span className="text-[11.5px] font-mono font-semibold truncate">
            {block.title || block.command}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {block.exit_code !== undefined && (
            <span
              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-mono font-semibold"
              style={{
                background: block.exit_code === 0 ? "rgba(18,184,134,0.14)" : "rgba(229,72,77,0.14)",
                color: block.exit_code === 0 ? "var(--ok)" : "var(--danger)",
              }}
            >
              exit {block.exit_code}
            </span>
          )}
          {dur && <span className="text-[10px] tabular-nums opacity-65">{dur}</span>}
          {open ? <ChevronDown className="w-3.5 h-3.5 opacity-60" /> : <ChevronRight className="w-3.5 h-3.5 opacity-60" />}
        </div>
      </button>

      {open && (
        <div className="p-2.5 border-t border-[var(--border-subtle)] space-y-2 min-w-0">
          <div className="flex items-center justify-between gap-2 flex-wrap text-[10.5px]">
            <span className="font-mono opacity-75 truncate min-w-0">
              {block.cwd ? `${block.cwd} $ ` : "$ "}
              {block.command}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setWrapped((v) => !v)}
                className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full cursor-pointer"
              >
                <WrapText className="w-3 h-3" />
                <span>{wrapped ? "横滑" : "换行"}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleCopy(block.output ? stripAnsiForCopy(block.output) : block.command)}
                className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full cursor-pointer"
              >
                {copiedCmd ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                <span>{copiedCmd ? "已复制" : "复制"}</span>
              </button>
            </div>
          </div>
          {block.output && <AnsiTextBlock text={block.output} wrapped={wrapped} />}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 3. Subagent / Swarm Worker Delegation Card
// ============================================================================

export function SubagentBlockCard({ block }: { block: AgentSubagentBlock }): JSX.Element {
  const [open, setOpen] = useState(Boolean(block.default_open));
  const dur = formatBlockDuration(block.duration_ms);
  const hasDetails = Boolean(block.output || block.task !== block.role);

  return (
    <div
      className="rounded-[15px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.48)",
        border:
          block.status === "running"
            ? "1px solid rgba(139, 92, 246, 0.42)"
            : "1px solid var(--border-subtle)",
      }}
    >
      <button
        type="button"
        disabled={!hasDetails}
        onClick={() => hasDetails && setOpen((v) => !v)}
        aria-expanded={hasDetails ? open : undefined}
        className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 text-left min-w-0 ${
          hasDetails ? "cursor-pointer hover:bg-black/5" : "cursor-default"
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          {block.status === "running" ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0 text-violet-400" />
          ) : block.status === "error" ? (
            <XCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--danger)" }} />
          ) : block.status === "cancelled" ? (
            <AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />
          ) : (
            <Bot className="w-3.5 h-3.5 shrink-0 text-violet-400" />
          )}
          <span className="text-[11.5px] font-semibold truncate">{block.role}</span>
          {block.model && (
            <span
              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-mono shrink-0"
              style={{ background: "rgba(139, 92, 246, 0.14)", color: "#8b5cf6" }}
            >
              {block.model}
            </span>
          )}
          {!open && block.summary && (
            <span className="text-[11px] opacity-70 truncate min-w-0">{block.summary}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {dur && <span className="text-[10px] tabular-nums opacity-65">{dur}</span>}
          {hasDetails && (open ? <ChevronDown className="w-3.5 h-3.5 opacity-60" /> : <ChevronRight className="w-3.5 h-3.5 opacity-60" />)}
        </div>
      </button>

      {open && hasDetails && (
        <div className="px-3 py-2 border-t border-[var(--border-subtle)] space-y-1.5 text-[11px]">
          <div className="opacity-85 break-words">{block.task}</div>
          {block.output && (
            <pre
              className="m-0 p-2 rounded-xl text-[10.5px] font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[200px] overflow-y-auto selectable-text"
              style={{ background: "rgba(0, 0, 0, 0.06)" }}
            >
              {block.output.slice(0, 4000)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 4. Callout / GitHub Alert Card
// ============================================================================

const CALLOUT_META: Record<
  AgentCalloutBlock["tone"],
  { label: string; color: string; bg: string; border: string; icon: (cls: string) => JSX.Element }
> = {
  note: {
    label: "说明",
    color: "#2563eb",
    bg: "rgba(37, 99, 235, 0.10)",
    border: "rgba(37, 99, 235, 0.34)",
    icon: (c) => <Info className={c} />,
  },
  tip: {
    label: "建议",
    color: "#10b981",
    bg: "rgba(16, 185, 129, 0.10)",
    border: "rgba(16, 185, 129, 0.34)",
    icon: (c) => <Lightbulb className={c} />,
  },
  important: {
    label: "重要",
    color: "#8b5cf6",
    bg: "rgba(139, 92, 246, 0.11)",
    border: "rgba(139, 92, 246, 0.36)",
    icon: (c) => <Sparkles className={c} />,
  },
  warning: {
    label: "注意",
    color: "#d97706",
    bg: "rgba(217, 119, 6, 0.11)",
    border: "rgba(217, 119, 6, 0.36)",
    icon: (c) => <AlertTriangle className={c} />,
  },
  caution: {
    label: "高风险提醒",
    color: "#dc2626",
    bg: "rgba(220, 38, 38, 0.11)",
    border: "rgba(220, 38, 38, 0.36)",
    icon: (c) => <Flame className={c} />,
  },
};

export function CalloutBlockCard({ block }: { block: AgentCalloutBlock }): JSX.Element {
  const cfg = CALLOUT_META[block.tone];
  return (
    <div
      className="rounded-[14px] px-3 py-2 space-y-1 max-w-full min-w-0"
      style={{
        background: cfg.bg,
        border: `1px solid ${cfg.border}`,
        borderLeft: `3.5px solid ${cfg.color}`,
      }}
    >
      <div className="flex items-center gap-1.5 text-[11.5px] font-semibold" style={{ color: cfg.color }}>
        {cfg.icon("w-3.5 h-3.5 shrink-0")}
        <span>{block.title || cfg.label}</span>
      </div>
      <div className="text-[11.5px] leading-relaxed whitespace-pre-wrap break-words selectable-text">
        {block.content}
      </div>
    </div>
  );
}

// ============================================================================
// 5. Image Gallery / Before-After Compare Card & File Artifact Card
// ============================================================================

export function GalleryBlockCard({
  block,
  resolveFileUrl,
  resolveGatewayUrl,
  onOpenLightbox,
}: {
  block: AgentGalleryBlock;
  resolveFileUrl?: (fileId: string, variant?: "original" | "thumb") => string;
  resolveGatewayUrl?: (rawPath: string) => string | null;
  onOpenLightbox?: (images: LightboxImageItem[], initialIndex: number) => void;
}): JSX.Element {
  const resolvedItems = useMemo(
    () =>
      block.items
        .map((it) => {
          const rawFromGateway =
            it.url && it.url.startsWith("/api/v1/") && resolveGatewayUrl
              ? resolveGatewayUrl(it.url) || ""
              : it.url || "";
          const rawUrl =
            it.file_id && resolveFileUrl ? resolveFileUrl(it.file_id, "original") : rawFromGateway;
          const thumbUrl = it.file_id && resolveFileUrl ? resolveFileUrl(it.file_id, "thumb") : rawUrl;
          return { ...it, rawUrl, thumbUrl };
        })
        .filter((it) => Boolean(it.rawUrl)),
    [block.items, resolveFileUrl, resolveGatewayUrl]
  );

  if (resolvedItems.length === 0) return <></>;

  const lightboxList: LightboxImageItem[] = resolvedItems.map((it, idx) => ({
    url: it.rawUrl,
    rawUrl: it.rawUrl,
    name: it.label || it.name || `图片 ${idx + 1}`,
  }));

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.50)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      {(block.title || block.summary) && (
        <div className="px-3 py-1.5 flex items-center gap-1.5 border-b border-[var(--border-subtle)]">
          <Images className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">
            {block.title || (block.layout === "compare" ? "对比预览" : "多图画廊")}
          </span>
        </div>
      )}
      <div
        className={`p-2 grid gap-2 ${
          block.layout === "compare" || resolvedItems.length === 2 ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-3"
        }`}
      >
        {resolvedItems.map((it, idx) => (
          <button
            key={idx}
            type="button"
            onClick={() => onOpenLightbox?.(lightboxList, idx)}
            className="group relative rounded-xl overflow-hidden text-left bg-black/5 cursor-pointer border border-[var(--border-subtle)]"
          >
            <img
              src={it.thumbUrl}
              alt={it.label || it.name || `图 ${idx + 1}`}
              loading="lazy"
              referrerPolicy="no-referrer"
              className="w-full h-28 object-cover block group-hover:scale-[1.02] transition-transform"
            />
            {(it.label || it.caption) && (
              <div className="px-2 py-1 text-[10.5px] truncate" style={{ background: "rgba(var(--surface-rgb), 0.78)" }}>
                {it.label || it.caption}
              </div>
            )}
          </button>
        ))}
      </div>
    </div>
  );
}

export function FileArtifactBlockCard({
  block,
  resolveFileUrl,
  resolveGatewayUrl,
  onOpenFile,
}: {
  block: AgentFileCardBlock;
  resolveFileUrl?: (fileId: string, variant?: "original" | "thumb") => string;
  resolveGatewayUrl?: (rawPath: string) => string | null;
  onOpenFile?: (file: FileAttachmentDescriptor) => void;
}): JSX.Element {
  const gatewayUrl =
    block.url && block.url.startsWith("/api/v1/") && resolveGatewayUrl
      ? resolveGatewayUrl(block.url) || ""
      : block.url || "";
  const url = block.file_id && resolveFileUrl ? resolveFileUrl(block.file_id, "original") : gatewayUrl;
  const canOpen = Boolean(url && onOpenFile);

  return (
    <button
      type="button"
      disabled={!canOpen}
      onClick={() => {
        if (!canOpen || !onOpenFile) return;
        onOpenFile({
          key: `artifact_${block.id}`,
          fileId: block.file_id,
          name: block.name,
          bytes: block.bytes ?? 0,
          mime: block.mime,
          url,
          rawUrl: url,
        });
      }}
      className={`w-full rounded-[15px] p-2.5 flex items-center gap-2.5 text-left min-w-0 max-w-full ${
        canOpen ? "cursor-pointer hover:bg-black/5" : "cursor-default"
      }`}
      style={{
        background: "rgba(var(--surface-rgb), 0.56)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
      >
        <FileText className="w-4 h-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[12px] font-semibold truncate">{block.name}</span>
          {block.badge && (
            <span className="px-1.5 py-[0.5px] rounded-full text-[9.5px] bg-black/8 shrink-0">
              {block.badge}
            </span>
          )}
        </div>
        <div className="text-[10.5px] opacity-75 truncate">
          {[block.bytes ? formatBytes(block.bytes) : "", block.summary || (canOpen ? "点击内置预览" : "产物文件")]
            .filter(Boolean)
            .join(" · ")}
        </div>
      </div>
    </button>
  );
}
