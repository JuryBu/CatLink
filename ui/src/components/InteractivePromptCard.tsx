import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  HelpCircle,
  Loader2,
  Lock,
  Send,
  Sparkles,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { InteractivePromptSpec } from "../utils/agentProtocol";

export interface InteractivePromptCardProps {
  prompt: InteractivePromptSpec;
  submitting?: boolean;
  onSubmit: (payload: {
    prompt_id: string;
    selected_ids: string[];
    custom_text?: string;
  }) => Promise<void> | void;
}

function formatExpiryLabel(expiresAtMs?: number): string | null {
  if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs)) return null;
  const d = new Date(expiresAtMs);
  if (Number.isNaN(d.getTime())) return null;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function InteractivePromptCard({
  prompt,
  submitting = false,
  onSubmit,
}: InteractivePromptCardProps): JSX.Element {
  const isPending = prompt.status === "pending";
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    Array.isArray(prompt.selected_ids) ? [...prompt.selected_ids] : []
  );
  const [customText, setCustomText] = useState<string>(() => prompt.custom_text ?? "");
  const [submittingLocal, setSubmittingLocal] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const lastPromptIdRef = useRef(prompt.prompt_id);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync local selection when prompt identity changes or transitions to a locked state
  useEffect(() => {
    const promptChanged = lastPromptIdRef.current !== prompt.prompt_id;
    if (promptChanged) {
      lastPromptIdRef.current = prompt.prompt_id;
      setSelectedIds(Array.isArray(prompt.selected_ids) ? [...prompt.selected_ids] : []);
      setCustomText(prompt.custom_text ?? "");
      setSubmitError(null);
      setSubmittingLocal(false);
      return;
    }
    if (prompt.status !== "pending") {
      if (Array.isArray(prompt.selected_ids)) {
        setSelectedIds([...prompt.selected_ids]);
      }
      if (typeof prompt.custom_text === "string") {
        setCustomText(prompt.custom_text);
      }
      setSubmitError(null);
    }
  }, [prompt.prompt_id, prompt.status, prompt.selected_ids, prompt.custom_text]);

  const isBusy = Boolean(submitting || submittingLocal);

  // Resolved display values so locked cards always highlight persisted answer first
  const effectiveSelectedIds = useMemo(() => {
    if (!isPending && Array.isArray(prompt.selected_ids)) {
      return prompt.selected_ids;
    }
    return selectedIds;
  }, [isPending, prompt.selected_ids, selectedIds]);

  const effectiveCustomText = useMemo(() => {
    if (!isPending && typeof prompt.custom_text === "string") {
      return prompt.custom_text;
    }
    return customText;
  }, [isPending, prompt.custom_text, customText]);

  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds]);

  const trimmedCustom = effectiveCustomText.trim();
  const canSubmit =
    isPending &&
    !isBusy &&
    (effectiveSelectedIds.length > 0 || (prompt.allow_custom_text && trimmedCustom.length > 0));

  const expiryText = formatExpiryLabel(prompt.expires_at_ms);

  const handleToggleOption = (optionId: string) => {
    if (!isPending || isBusy) return;
    setSubmitError(null);
    setSelectedIds((prev) => {
      if (prompt.multi_select) {
        return prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId];
      }
      return prev.includes(optionId) ? [] : [optionId];
    });
  };

  const handleSubmit = async () => {
    if (!canSubmit || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitError(null);
    setSubmittingLocal(true);
    try {
      const payload: {
        prompt_id: string;
        selected_ids: string[];
        custom_text?: string;
      } = {
        prompt_id: prompt.prompt_id,
        selected_ids: [...effectiveSelectedIds],
      };
      if (prompt.allow_custom_text && trimmedCustom) {
        payload.custom_text = trimmedCustom;
      }
      await onSubmit(payload);
    } catch (err) {
      if (mountedRef.current) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : "提交回复失败，请稍后重试";
        setSubmitError(message);
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmittingLocal(false);
      }
    }
  };

  const statusMeta = useMemo(() => {
    switch (prompt.status) {
      case "answered":
        return {
          label: "已作答",
          icon: <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />,
          bg: "rgba(18, 184, 134, 0.14)",
          color: "var(--ok)",
          border: "rgba(18, 184, 134, 0.30)",
        };
      case "expired":
        return {
          label: "已过期",
          icon: <Clock className="w-3.5 h-3.5 shrink-0" />,
          bg: "rgba(229, 153, 24, 0.15)",
          color: "var(--warn)",
          border: "rgba(229, 153, 24, 0.32)",
        };
      case "cancelled":
        return {
          label: "已取消",
          icon: <XCircle className="w-3.5 h-3.5 shrink-0" />,
          bg: "rgba(var(--surface-muted-rgb), 0.72)",
          color: "var(--text-secondary)",
          border: "var(--border-subtle)",
        };
      default:
        return {
          label: prompt.multi_select ? "多选决策" : "单选决策",
          icon: <HelpCircle className="w-3.5 h-3.5 shrink-0" />,
          bg: "var(--accent-soft)",
          color: "var(--accent-strong)",
          border: "rgba(47, 155, 244, 0.28)",
        };
    }
  }, [prompt.multi_select, prompt.status]);

  return (
    <div
      className="mt-2 w-full max-w-full min-w-0 rounded-[18px] p-3 sm:p-3.5 space-y-2.5 box-border overflow-hidden transition-colors"
      style={{
        background: isPending
          ? "rgba(var(--surface-elevated-rgb), 0.78)"
          : "rgba(var(--surface-rgb), 0.56)",
        border: isPending
          ? "1px solid rgba(47, 155, 244, 0.34)"
          : "1px solid var(--border-subtle)",
        color: "var(--text-primary)",
      }}
      role="group"
      aria-label={prompt.question}
    >
      {/* Card header: status pill + lock/expiry cue */}
      <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
            style={{
              background: statusMeta.bg,
              color: statusMeta.color,
              border: `1px solid ${statusMeta.border}`,
            }}
          >
            {statusMeta.icon}
            <span>{statusMeta.label}</span>
          </span>
          {!isPending && (
            <span
              className="inline-flex items-center gap-1 text-[10.5px]"
              style={{ color: "var(--text-secondary)" }}
            >
              <Lock className="w-3 h-3 shrink-0 opacity-75" />
              <span>已锁定</span>
            </span>
          )}
        </div>

        {isPending && expiryText && (
          <span
            className="inline-flex items-center gap-1 text-[10.5px] tabular-nums shrink-0"
            style={{ color: "var(--text-secondary)" }}
          >
            <Clock className="w-3 h-3 shrink-0 opacity-70" />
            <span>截至 {expiryText}</span>
          </span>
        )}
      </div>

      {/* Prompt question */}
      <div className="text-[13px] sm:text-[13.5px] font-semibold leading-snug [overflow-wrap:anywhere] selectable-text">
        {prompt.question}
      </div>

      {/* Options list */}
      <div className="space-y-1.5 min-w-0">
        {prompt.options.map((opt) => {
          const checked = selectedSet.has(opt.id);
          const lockedUnselected = !isPending && !checked;

          return (
            <button
              key={opt.id}
              type="button"
              disabled={!isPending || isBusy}
              onClick={() => handleToggleOption(opt.id)}
              aria-pressed={checked}
              className={`w-full max-w-full min-w-0 text-left px-2.5 sm:px-3 py-2 rounded-[14px] flex items-start gap-2.5 transition-all box-border ${
                isPending
                  ? "spring-btn cursor-pointer disabled:opacity-65"
                  : "cursor-default"
              } ${lockedUnselected ? "opacity-55" : ""}`}
              style={{
                background: checked
                  ? isPending
                    ? "var(--accent-soft)"
                    : "rgba(18, 184, 134, 0.12)"
                  : "rgba(var(--surface-rgb), 0.62)",
                border: checked
                  ? isPending
                    ? "1.5px solid var(--accent)"
                    : "1.5px solid rgba(18, 184, 134, 0.45)"
                  : "1px solid var(--border-subtle)",
              }}
            >
              {/* Radio or checkbox indicator */}
              <span
                aria-hidden="true"
                className={`mt-0.5 w-4 h-4 shrink-0 flex items-center justify-center transition-colors ${
                  prompt.multi_select ? "rounded-[5px]" : "rounded-full"
                }`}
                style={{
                  background: checked
                    ? isPending
                      ? "var(--accent)"
                      : "var(--ok)"
                    : "rgba(var(--surface-elevated-rgb), 0.72)",
                  border: checked
                    ? isPending
                      ? "1.5px solid var(--accent)"
                      : "1.5px solid var(--ok)"
                    : "1.5px solid var(--border-subtle)",
                  color: isPending ? "var(--accent-text)" : "#ffffff",
                }}
              >
                {checked &&
                  (prompt.multi_select ? (
                    <Check className="w-2.5 h-2.5" strokeWidth={3} />
                  ) : (
                    <span
                      className="w-1.5 h-1.5 rounded-full"
                      style={{ background: "currentColor" }}
                    />
                  ))}
              </span>

              {/* Option content */}
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                  <span
                    className="text-[12.5px] font-medium leading-snug [overflow-wrap:anywhere]"
                    style={{ color: "var(--text-primary)" }}
                  >
                    {opt.label}
                  </span>
                  {opt.recommended && (
                    <span
                      className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10px] font-semibold shrink-0"
                      style={{
                        background: "var(--accent-soft)",
                        color: "var(--accent-strong)",
                      }}
                    >
                      <Sparkles className="w-2.5 h-2.5 shrink-0" />
                      <span>推荐</span>
                    </span>
                  )}
                  {!isPending && checked && (
                    <span
                      className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10px] font-semibold shrink-0"
                      style={{
                        background: "rgba(18, 184, 134, 0.16)",
                        color: "var(--ok)",
                      }}
                    >
                      <Check className="w-2.5 h-2.5 shrink-0" strokeWidth={3} />
                      <span>已选</span>
                    </span>
                  )}
                </div>
                {opt.description && (
                  <p
                    className="text-[11px] leading-relaxed [overflow-wrap:anywhere]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {opt.description}
                  </p>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {/* Custom supplemental text input (editable in pending, read-only highlight when locked & non-empty) */}
      {isPending && prompt.allow_custom_text && (
        <div className="min-w-0 space-y-1">
          <textarea
            value={customText}
            disabled={isBusy}
            rows={2}
            maxLength={500}
            onChange={(e) => {
              setCustomText(e.target.value);
              if (submitError) setSubmitError(null);
            }}
            placeholder="补充说明或输入自定义回答（可选）…"
            className="w-full min-w-0 px-2.5 py-2 rounded-[13px] text-[12px] leading-relaxed outline-none resize-none selectable-text placeholder:opacity-55 disabled:opacity-60 box-border"
            style={{
              background: "rgba(var(--surface-rgb), 0.70)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          />
        </div>
      )}

      {!isPending && trimmedCustom && (
        <div
          className="px-2.5 py-2 rounded-[13px] text-[11.5px] leading-relaxed [overflow-wrap:anywhere] selectable-text"
          style={{
            background: "rgba(18, 184, 134, 0.08)",
            border: "1px solid rgba(18, 184, 134, 0.24)",
            color: "var(--text-primary)",
          }}
        >
          <span className="font-semibold" style={{ color: "var(--ok)" }}>
            补充说明：
          </span>
          <span>{trimmedCustom}</span>
        </div>
      )}

      {/* Submit error feedback */}
      {submitError && (
        <div
          className="flex items-start gap-1.5 px-2.5 py-1.5 rounded-xl text-[11px] leading-snug [overflow-wrap:anywhere]"
          style={{
            background: "rgba(229, 72, 77, 0.12)",
            border: "1px solid rgba(229, 72, 77, 0.28)",
            color: "var(--danger)",
          }}
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{submitError}</span>
        </div>
      )}

      {/* Action footer for pending prompt */}
      {isPending && (
        <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5 min-w-0">
          <span
            className="text-[11px] leading-tight min-w-0 break-words"
            style={{ color: "var(--text-secondary)" }}
          >
            {effectiveSelectedIds.length > 0
              ? prompt.multi_select
                ? `已选择 ${effectiveSelectedIds.length} 项`
                : "已选择 1 项，确认后立即回复"
              : prompt.allow_custom_text
                ? "点选上方选项或填写补充内容"
                : "请至少选择一项继续"}
          </span>

          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="spring-btn max-w-full px-3.5 py-1.5 rounded-full text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45 disabled:cursor-not-allowed"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {isBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : (
              <Send className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>{isBusy ? "提交中…" : "确认提交"}</span>
          </button>
        </div>
      )}
    </div>
  );
}
