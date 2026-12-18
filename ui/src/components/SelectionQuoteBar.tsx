import { Check, Copy, MessageSquarePlus, Quote, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { copyTextToClipboard, registerCatLinkBackHandler } from "../api/platform";
import {
  formatQuoteExcerptPreview,
  normalizeQuoteExcerptText,
} from "../utils/quoteExcerpt";

export interface SelectionQuoteCandidate {
  msg_id: string;
  sender_title: string;
  text: string;
  is_owner: boolean;
}

export interface ResolvedQuoteSelection {
  candidate: SelectionQuoteCandidate;
  rect: DOMRect | null;
}

export interface SelectionQuoteBarProps {
  containerRef: RefObject<HTMLElement | null>;
  isMobile: boolean;
  active?: boolean;
  onQuote: (candidate: SelectionQuoteCandidate, options?: { annotate?: boolean }) => boolean | void;
  onCopied?: () => void;
}

const QUOTE_ROOT_SELECTOR = '[data-msg-quote-root="1"]';
const EDITABLE_SELECTOR = 'textarea, input, [contenteditable="true"], [contenteditable=""]';

function nodeToElement(node: Node | null): Element | null {
  if (!node) return null;
  if (node.nodeType === Node.ELEMENT_NODE) return node as Element;
  return node.parentElement;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (el.matches(EDITABLE_SELECTOR)) return true;
  if (el.closest(EDITABLE_SELECTOR)) return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  return false;
}

/**
 * Inspects the live window selection and returns a validated quote candidate
 * only when the entire selection stays inside a single message quote root
 * (never empty, never inside inputs/textareas, never spanning across bubbles).
 */
export function resolveCurrentQuoteSelection(
  container?: HTMLElement | null
): ResolvedQuoteSelection | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const activeEl = document.activeElement;
  if (activeEl && isEditableElement(activeEl)) {
    return null;
  }

  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
    return null;
  }

  const range = sel.getRangeAt(0);
  const anchorEl = nodeToElement(sel.anchorNode);
  const focusEl = nodeToElement(sel.focusNode);
  const startEl = nodeToElement(range.startContainer);
  const endEl = nodeToElement(range.endContainer);

  if (
    isEditableElement(anchorEl) ||
    isEditableElement(focusEl) ||
    isEditableElement(startEl) ||
    isEditableElement(endEl)
  ) {
    return null;
  }

  if (container) {
    if (
      !startEl ||
      !endEl ||
      !container.contains(startEl) ||
      !container.contains(endEl)
    ) {
      return null;
    }
  }

  const startRoot = startEl?.closest(QUOTE_ROOT_SELECTOR) ?? null;
  const endRoot = endEl?.closest(QUOTE_ROOT_SELECTOR) ?? null;
  if (!startRoot || !endRoot || startRoot !== endRoot) {
    return null;
  }

  // Also ensure common ancestor is not an outer container spanning outside the root
  const commonEl = nodeToElement(range.commonAncestorContainer);
  if (commonEl && !startRoot.contains(commonEl) && commonEl !== startRoot) {
    return null;
  }

  const msgId = startRoot.getAttribute("data-msg-id")?.trim() || "";
  if (!msgId) return null;

  const normalizedText = normalizeQuoteExcerptText(sel.toString());
  if (!normalizedText) return null;

  const senderTitle = startRoot.getAttribute("data-msg-sender")?.trim() || "消息";
  const isOwner = startRoot.getAttribute("data-msg-is-owner") === "1";

  let rect: DOMRect | null = range.getBoundingClientRect();
  const rects = range.getClientRects();
  if (rects.length > 0 && typeof window !== "undefined") {
    const vh = window.innerHeight || 800;
    const composerReserve = 104;
    // For tall multi-line selections, prefer the last visible line rect so the floating bar never gets pushed over the composer
    if (!rect || rect.height > 120 || rect.bottom > vh - composerReserve) {
      let lastVisible: DOMRect | null = null;
      for (let i = rects.length - 1; i >= 0; i--) {
        const r = rects[i];
        if (r && (r.width > 0 || r.height > 0) && r.bottom <= vh - composerReserve && r.top >= 12) {
          lastVisible = r;
          break;
        }
      }
      if (lastVisible) {
        rect = lastVisible;
      }
    }
  }
  if (!rect || (rect.width === 0 && rect.height === 0)) {
    rect = null;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (r && (r.width > 0 || r.height > 0)) {
        rect = r;
        break;
      }
    }
  }

  return {
    candidate: {
      msg_id: msgId,
      sender_title: senderTitle,
      text: normalizedText,
      is_owner: isOwner,
    },
    rect,
  };
}

function clearBrowserSelection(): void {
  try {
    window.getSelection()?.removeAllRanges();
  } catch {
    // ignore selection clearing errors
  }
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "");
}

function clamp(v: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, v));
}

export function SelectionQuoteBar({
  containerRef,
  isMobile,
  active = true,
  onQuote,
  onCopied,
}: SelectionQuoteBarProps): JSX.Element | null {
  const [selectionState, setSelectionState] = useState<ResolvedQuoteSelection | null>(null);
  const [copiedFeedback, setCopiedFeedback] = useState(false);
  const [barSize, setBarSize] = useState<{ width: number; height: number }>({
    width: 214,
    height: 38,
  });

  const barRef = useRef<HTMLDivElement | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const suppressClearUntilRef = useRef<number>(0);

  const dismissSelection = useCallback((clearNativeSelection = false) => {
    setSelectionState(null);
    setCopiedFeedback(false);
    if (clearNativeSelection) {
      clearBrowserSelection();
    }
  }, []);

  const syncSelectionNow = useCallback(() => {
    if (!active) {
      setSelectionState(null);
      return;
    }
    const resolved = resolveCurrentQuoteSelection(containerRef.current);
    if (!resolved) {
      if (Date.now() < suppressClearUntilRef.current) {
        return;
      }
      setSelectionState(null);
      setCopiedFeedback(false);
      return;
    }
    setSelectionState(resolved);
  }, [active, containerRef]);

  const scheduleSelectionSync = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      syncSelectionNow();
    }, 80);
  }, [syncSelectionNow]);

  useEffect(() => {
    if (!active) {
      dismissSelection(false);
      return;
    }
    const onSelectionChange = () => scheduleSelectionSync();
    const onMouseUp = () => scheduleSelectionSync();
    const onTouchEnd = () => scheduleSelectionSync();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        dismissSelection(false);
      }
    };

    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("mouseup", onMouseUp, true);
    document.addEventListener("touchend", onTouchEnd, true);
    window.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("mouseup", onMouseUp, true);
      document.removeEventListener("touchend", onTouchEnd, true);
      window.removeEventListener("keydown", onKeyDown);
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [active, dismissSelection, scheduleSelectionSync]);

  const hasActiveSelection = Boolean(active && selectionState);
  useEffect(() => {
    if (!hasActiveSelection) return;
    return registerCatLinkBackHandler(() => {
      dismissSelection(true);
      return true;
    }, 28);
  }, [hasActiveSelection, dismissSelection]);

  // Keep desktop floating pill aligned on scroll/resize and hide if scrolled out of container bounds
  useEffect(() => {
    if (!active || isMobile || !selectionState) return;
    const container = containerRef.current;
    const reposition = () => {
      const resolved = resolveCurrentQuoteSelection(container);
      if (!resolved || !resolved.rect) {
        setSelectionState(null);
        return;
      }
      if (container) {
        const bounds = container.getBoundingClientRect();
        if (resolved.rect.bottom < bounds.top + 32 || resolved.rect.top > bounds.bottom - 24) {
          setSelectionState(null);
          return;
        }
      }
      setSelectionState(resolved);
    };

    container?.addEventListener("scroll", reposition, { passive: true });
    window.addEventListener("resize", reposition);
    return () => {
      container?.removeEventListener("scroll", reposition);
      window.removeEventListener("resize", reposition);
    };
  }, [active, containerRef, isMobile, selectionState]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (isMobile || !selectionState || !barRef.current) return;
    const rect = barRef.current.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const w = Math.ceil(rect.width);
      const h = Math.ceil(rect.height);
      setBarSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    }
  }, [isMobile, selectionState, copiedFeedback]);

  if (!active || !selectionState) {
    return null;
  }

  const { candidate, rect } = selectionState;

  const handleQuoteClick = (annotate = false) => {
    const accepted = onQuote(candidate, annotate ? { annotate: true } : undefined);
    if (accepted !== false) {
      dismissSelection(true);
    }
  };

  const handleCopyClick = async () => {
    let ok = false;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(candidate.text);
        ok = true;
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      ok = await copyTextToClipboard(candidate.text);
    }
    if (ok) {
      setCopiedFeedback(true);
      onCopied?.();
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = null;
        dismissSelection(true);
      }, 420);
    }
  };

  // Mobile layout: compact frosted pill docked above composer so it never collides with Android's native copy/share bar
  if (isMobile) {
    const preview = formatQuoteExcerptPreview(candidate.text, 14);
    return (
      <div
        className="anim-pop glass-nav-pill w-full rounded-2xl px-2.5 py-1.5 flex items-center justify-between gap-2 shadow-lg"
        style={{
          borderColor: "rgba(47, 155, 244, 0.36)",
        }}
        onTouchStart={() => {
          suppressClearUntilRef.current = Date.now() + 450;
        }}
        onMouseDown={(e) => {
          e.preventDefault();
          suppressClearUntilRef.current = Date.now() + 450;
        }}
      >
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => handleQuoteClick(false)}
          className="spring-btn flex-1 min-w-0 flex items-center gap-1.5 text-left py-0.5 cursor-pointer"
          style={{ color: "var(--text-primary)" }}
          aria-label={`引用所选片段：${preview}`}
        >
          <span
            className="w-6 h-6 rounded-full flex items-center justify-center shrink-0"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <Quote className="w-3 h-3" />
          </span>
          <span className="text-[12px] font-medium truncate">
            <span style={{ color: "var(--accent-strong)" }}>引用：</span>
            <span>「{preview}」</span>
          </span>
        </button>

        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => handleQuoteClick(true)}
          className="spring-btn inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-semibold cursor-pointer shrink-0"
          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          aria-label="引用所选片段并立即写批注"
        >
          <MessageSquarePlus className="w-3 h-3 shrink-0" />
          <span>批注</span>
        </button>

        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => dismissSelection(true)}
          aria-label="取消片段引用"
          className="spring-btn w-6 h-6 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 hover:bg-black/10 cursor-pointer shrink-0"
          style={{ color: "var(--text-secondary)" }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  // Desktop layout: floating frosted glass capsule positioned safely below (or above) the selection rect via portal
  if (!rect || typeof document === "undefined") {
    return null;
  }

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const pad = 12;
  const gap = 8;
  const barW = barSize.width;
  const barH = barSize.height;

  const preferredTop = rect.bottom + gap;
  const composerReserve = 104;
  const maxSafeTop = Math.max(pad, vh - composerReserve - barH);
  const flipsAbove = preferredTop + barH + pad > vh - composerReserve && rect.top - barH - gap >= pad;
  const rawTop = flipsAbove ? rect.top - barH - gap : preferredTop;
  const top = clamp(Math.round(rawTop), pad, maxSafeTop);

  const centerX = rect.left + rect.width / 2;
  const left = clamp(Math.round(centerX - barW / 2), pad, Math.max(pad, vw - barW - pad));
  const shortcutHint = isMacPlatform() ? "⌘L" : "Ctrl+L";

  return createPortal(
    <div
      ref={barRef}
      role="toolbar"
      aria-label="选中文本快捷操作"
      onMouseDown={(e) => e.preventDefault()}
      className="anim-pop glass-nav-pill fixed z-[65] rounded-full px-1.5 py-1 flex items-center gap-1 shadow-xl select-none"
      style={{
        left: `${left}px`,
        top: `${top}px`,
        color: "var(--text-primary)",
      }}
    >
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => handleQuoteClick(false)}
        title={`引用当前选中文字片段 (${shortcutHint})`}
        className="spring-btn flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-semibold cursor-pointer"
        style={{
          background: "var(--accent)",
          color: "var(--accent-text)",
        }}
      >
        <Quote className="w-3.5 h-3.5 shrink-0" />
        <span>引用</span>
        <kbd
          className="px-1.5 py-[1px] rounded text-[10px] font-mono leading-tight"
          style={{
            background: "rgba(255, 255, 255, 0.22)",
            color: "var(--accent-text)",
          }}
        >
          {shortcutHint}
        </kbd>
      </button>

      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => handleQuoteClick(true)}
        title="引用此片段并立即写专属批注"
        className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[12px] font-medium hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
        style={{ color: "var(--accent-strong)" }}
      >
        <MessageSquarePlus className="w-3.5 h-3.5 shrink-0" />
        <span>引用并批注</span>
      </button>

      <span
        className="w-px h-4 shrink-0"
        style={{ background: "var(--border-subtle)" }}
        aria-hidden="true"
      />

      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleCopyClick()}
        title="复制选中文字"
        className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[12px] font-medium hover:bg-black/8 dark:hover:bg-white/10 cursor-pointer"
        style={{
          color: copiedFeedback ? "var(--ok)" : "var(--text-primary)",
        }}
      >
        {copiedFeedback ? (
          <>
            <Check className="w-3.5 h-3.5 shrink-0" />
            <span>已复制</span>
          </>
        ) : (
          <>
            <Copy className="w-3.5 h-3.5 shrink-0 opacity-80" />
            <span>复制</span>
          </>
        )}
      </button>
    </div>,
    document.body
  );
}
