import {
  CornerDownLeft,
  Loader2,
  Slash,
  Sparkles,
  Terminal,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type { SlashCommandItem } from "../utils/agentProtocol";

export interface SlashCommandPickerProps {
  open: boolean;
  query: string;
  commands: SlashCommandItem[];
  loading?: boolean;
  onSelect: (item: SlashCommandItem) => void;
  onClose: () => void;
}

const CATEGORY_META: Record<
  SlashCommandItem["category"],
  { label: string; bg: string; color: string; border: string }
> = {
  host: {
    label: "宿主",
    bg: "var(--accent-soft)",
    color: "var(--accent-strong)",
    border: "rgba(47, 155, 244, 0.28)",
  },
  skill: {
    label: "技能",
    bg: "rgba(18, 184, 134, 0.14)",
    color: "var(--ok)",
    border: "rgba(18, 184, 134, 0.30)",
  },
  custom: {
    label: "自定义",
    bg: "rgba(229, 153, 24, 0.15)",
    color: "var(--warn)",
    border: "rgba(229, 153, 24, 0.32)",
  },
  builtin: {
    label: "内置",
    bg: "rgba(var(--surface-muted-rgb), 0.78)",
    color: "var(--text-secondary)",
    border: "var(--border-subtle)",
  },
};

export function SlashCommandPicker({
  open,
  query,
  commands,
  loading = false,
  onSelect,
  onClose,
}: SlashCommandPickerProps): JSX.Element | null {
  const [activeIndex, setActiveIndex] = useState(0);

  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Reset highlight index when reopened or query/result list changes
  useEffect(() => {
    if (!open) {
      setActiveIndex(0);
      return;
    }
    setActiveIndex(0);
  }, [open, query, commands.length]);

  // Keep active item visible inside scroll container when navigating by keyboard
  useEffect(() => {
    if (!open || commands.length === 0) return;
    const node = itemRefs.current[activeIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open, commands.length]);

  // Register Android back handler while open
  useEffect(() => {
    if (!open) return;
    return registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 22);
  }, [open]);

  // Keyboard navigation (ArrowUp / ArrowDown / Enter / Escape)
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      // Do not hijack Enter/Arrow keys when focus is inside a separate modal, dialog, or non-composer input
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      if (activeEl instanceof HTMLElement) {
        if (activeEl.closest('[role="dialog"], [aria-modal="true"]')) return;
        const tag = activeEl.tagName.toLowerCase();
        if (tag === "input" || tag === "select") return;
      }

      if (e.key === "Escape") {
        if (e.defaultPrevented || hasCatLinkBackHandlerAbove(22)) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }

      const list = commandsRef.current;
      if (list.length === 0) return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex((prev) => (prev + 1) % list.length);
        return;
      }

      if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setActiveIndex((prev) => (prev - 1 + list.length) % list.length);
        return;
      }

      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const picked = list[activeIndexRef.current] ?? list[0];
        if (!picked) return;
        e.preventDefault();
        e.stopPropagation();
        onSelectRef.current(picked);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  if (!open) return null;

  const normalizedQuery = query.trim().replace(/^\/+/, "");
  const safeActiveIndex =
    commands.length > 0 ? Math.min(Math.max(0, activeIndex), commands.length - 1) : -1;

  return (
    <>
      {/* Transparent click-away backdrop */}
      <div
        className="fixed inset-0 z-30 bg-transparent"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Floating liquid-glass slash command picker anchored cleanly above composer */}
      <div
        role="listbox"
        aria-label="斜杠命令选择器"
        onClick={(e) => e.stopPropagation()}
        className="anim-pop glass-panel absolute left-0 bottom-full mb-2 z-40 w-full max-w-[460px] rounded-[22px] p-2.5 sm:p-3 shadow-2xl flex flex-col gap-2 min-w-0 max-h-[min(56vh,400px)] overflow-hidden box-border"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.985)",
          color: "var(--text-primary)",
        }}
      >
        {/* Header bar */}
        <div
          className="flex items-center justify-between gap-2 pb-1.5 border-b min-w-0 shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            <span
              className="w-6 h-6 rounded-xl flex items-center justify-center shrink-0"
              style={{
                background: "var(--accent-soft)",
                color: "var(--accent-strong)",
              }}
            >
              <Slash className="w-3.5 h-3.5" />
            </span>
            <span className="text-[12.5px] font-semibold truncate">斜杠命令与技能</span>
            {normalizedQuery && (
              <span
                className="px-2 py-[1px] rounded-full font-mono text-[11px] font-medium truncate max-w-[140px]"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.78)",
                  color: "var(--accent-strong)",
                }}
              >
                /{normalizedQuery}
              </span>
            )}
            {loading && (
              <Loader2
                className="w-3.5 h-3.5 animate-spin shrink-0"
                style={{ color: "var(--accent)" }}
              />
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <span
              className="hidden sm:inline-flex items-center gap-1 text-[10px] opacity-65 tabular-nums"
              style={{ color: "var(--text-secondary)" }}
            >
              <span>↑↓ 选择</span>
              <span>·</span>
              <span>Enter 确认</span>
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭命令面板"
              title="关闭 (Esc)"
              className="spring-btn w-6.5 h-6.5 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
              style={{ background: "rgba(var(--surface-muted-rgb), 0.65)" }}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Command list body */}
        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden space-y-1 pr-0.5">
          {loading && commands.length === 0 ? (
            <div
              className="px-3 py-5 rounded-2xl flex items-center justify-center gap-2 text-[12px]"
              style={{
                background: "rgba(var(--surface-rgb), 0.48)",
                color: "var(--text-secondary)",
              }}
            >
              <Loader2 className="w-4 h-4 animate-spin shrink-0" style={{ color: "var(--accent)" }} />
              <span>正在加载可用指令与技能…</span>
            </div>
          ) : commands.length === 0 ? (
            <div
              className="px-3.5 py-5 rounded-2xl text-center space-y-1.5"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                border: "1px dashed var(--border-subtle)",
              }}
            >
              <div className="flex justify-center">
                <Terminal className="w-4 h-4 opacity-55" style={{ color: "var(--text-secondary)" }} />
              </div>
              <p className="text-[12px] font-medium" style={{ color: "var(--text-primary)" }}>
                未匹配到对应指令，可直接按原样发送
              </p>
              <p className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                按 Esc 收起列表，或继续键入完整命令内容
              </p>
            </div>
          ) : (
            commands.map((item, idx) => {
              const isActive = idx === safeActiveIndex;
              const cat = CATEGORY_META[item.category] || CATEGORY_META.builtin;

              return (
                <button
                  key={`${item.category}:${item.command}:${idx}`}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isActive}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => {
                    // Prevent stealing input focus on desktop before click fires
                    e.preventDefault();
                  }}
                  onClick={() => onSelect(item)}
                  className="spring-btn w-full max-w-full min-w-0 text-left px-2.5 sm:px-3 py-2 rounded-[15px] flex items-start justify-between gap-2 cursor-pointer transition-colors box-border"
                  style={{
                    background: isActive
                      ? "var(--accent-soft)"
                      : "rgba(var(--surface-rgb), 0.46)",
                    border: isActive
                      ? "1px solid var(--accent)"
                      : "1px solid transparent",
                  }}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <span
                        className="font-mono text-[12.5px] font-semibold break-all"
                        style={{
                          color: isActive ? "var(--accent-strong)" : "var(--text-primary)",
                        }}
                      >
                        {item.command}
                      </span>

                      {item.args_hint && (
                        <span
                          className="font-mono text-[10.5px] px-1.5 py-[0.5px] rounded-md truncate max-w-[160px]"
                          style={{
                            background: "rgba(var(--surface-muted-rgb), 0.72)",
                            color: "var(--text-secondary)",
                          }}
                          title={item.args_hint}
                        >
                          {item.args_hint}
                        </span>
                      )}

                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-[0.5px] rounded-full text-[10px] font-semibold shrink-0"
                        style={{
                          background: cat.bg,
                          color: cat.color,
                          border: `1px solid ${cat.border}`,
                        }}
                      >
                        {item.category === "skill" && <Sparkles className="w-2.5 h-2.5 shrink-0" />}
                        <span>{cat.label}</span>
                      </span>

                      {item.submit_immediately && (
                        <span
                          className="inline-flex items-center gap-0.5 text-[10px] font-medium shrink-0"
                          style={{ color: "var(--ok)" }}
                          title="选中后直接发送"
                        >
                          <Zap className="w-2.5 h-2.5 shrink-0" />
                          <span>直发</span>
                        </span>
                      )}
                    </div>

                    {item.description && (
                      <p
                        className="text-[11.5px] leading-snug break-words line-clamp-2"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        {item.description}
                      </p>
                    )}
                  </div>

                  {isActive && (
                    <span
                      className="mt-1 shrink-0 opacity-75"
                      style={{ color: "var(--accent-strong)" }}
                      aria-hidden="true"
                    >
                      <CornerDownLeft className="w-3.5 h-3.5" />
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </>
  );
}
