import { Check, Copy, WrapText } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { detectPlatform, openExternalUrl } from "../api/platform";
import {
  parseMarkdown,
  type InlineNode,
  type MarkdownBlock,
  type TableAlign,
} from "../utils/markdownParser";
import { HorizontalScrollShell } from "./HorizontalScrollShell";

export interface MarkdownMessageProps {
  content: string;
  className?: string;
  compact?: boolean;
  onCopyCode?: (code: string, blockIndex: number) => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function renderInlineNodes(nodes: InlineNode[], keyPrefix: string): JSX.Element[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (node.type) {
      case "text":
        return <Fragment key={key}>{node.text}</Fragment>;
      case "br":
        return <br key={key} />;
      case "code":
        return (
          <code
            key={key}
            className="px-1.5 py-0.5 rounded-md text-[0.88em] font-mono break-all"
            style={{ background: "rgba(128, 148, 178, 0.22)" }}
          >
            {node.text}
          </code>
        );
      case "bold":
        return (
          <strong key={key} className="font-semibold">
            {renderInlineNodes(node.children, key)}
          </strong>
        );
      case "italic":
        return (
          <em key={key} className="italic">
            {renderInlineNodes(node.children, key)}
          </em>
        );
      case "strike":
        return (
          <del key={key} className="line-through opacity-75">
            {renderInlineNodes(node.children, key)}
          </del>
        );
      case "link":
        return (
          <a
            key={key}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (detectPlatform() === "tauri") {
                e.preventDefault();
                void openExternalUrl(node.href);
              }
            }}
            className="underline decoration-dotted break-all hover:opacity-85"
            style={{ color: "var(--accent-strong)" }}
          >
            {node.label}
          </a>
        );
    }
  });
}

function alignClass(align: TableAlign): string {
  if (align === "center") return "text-center";
  if (align === "right") return "text-right";
  return "text-left";
}

function headingClass(level: 1 | 2 | 3): string {
  if (level === 1) return "text-[1.12em] font-bold leading-snug";
  if (level === 2) return "text-[1.05em] font-semibold leading-snug";
  return "text-[0.98em] font-semibold leading-snug opacity-95";
}

export function MarkdownMessage({
  content,
  className = "",
  compact = false,
  onCopyCode,
}: MarkdownMessageProps): JSX.Element {
  const blocks = useMemo(() => parseMarkdown(content), [content]);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const [wrappedMap, setWrappedMap] = useState<Record<number, boolean>>({});
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return detectPlatform() === "android" || window.innerWidth < 640;
  });
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 639px)");
    const sync = () => {
      setIsNarrowViewport(detectPlatform() === "android" || mq.matches || window.innerWidth < 640);
    };
    sync();
    mq.addEventListener?.("change", sync);
    window.addEventListener("resize", sync);
    return () => {
      mq.removeEventListener?.("change", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  const defaultWrapOnNarrow = isNarrowViewport;

  const toggleBlockWrap = useCallback((idx: number, currentWrapped: boolean) => {
    setWrappedMap((prev) => ({ ...prev, [idx]: !currentWrapped }));
  }, []);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(
    async (code: string, idx: number) => {
      onCopyCode?.(code, idx);
      const ok = await copyTextSafe(code);
      if (ok || onCopyCode) {
        setCopiedIdx(idx);
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
        }
        timerRef.current = window.setTimeout(() => {
          setCopiedIdx(null);
          timerRef.current = null;
        }, 1600);
      }
    },
    [onCopyCode]
  );

  const renderBlock = (block: MarkdownBlock, idx: number): JSX.Element => {
    switch (block.type) {
      case "heading": {
        const cls = `m-0 break-words ${headingClass(block.level)}`;
        const inner = renderInlineNodes(block.children, `h-${idx}`);
        if (block.level === 1) return <h1 key={idx} className={cls}>{inner}</h1>;
        if (block.level === 2) return <h2 key={idx} className={cls}>{inner}</h2>;
        return <h3 key={idx} className={cls}>{inner}</h3>;
      }

      case "paragraph":
        return (
          <p key={idx} className="m-0 break-words whitespace-pre-wrap">
            {renderInlineNodes(block.children, `p-${idx}`)}
          </p>
        );

      case "code": {
        const isCopied = copiedIdx === idx;
        const isWrapped = wrappedMap[idx] ?? defaultWrapOnNarrow;
        return (
          <div
            key={idx}
            className="w-full max-w-full rounded-xl overflow-hidden text-[0.88em] my-1"
            style={{
              background: "rgba(12, 18, 30, 0.84)",
              color: "#e6f1ff",
              border: "1px solid rgba(255, 255, 255, 0.12)",
            }}
          >
            <div className="flex items-center justify-between gap-2 px-2.5 py-1 bg-white/5 text-[0.86em] select-none">
              <span className="opacity-70 font-mono truncate select-none">{block.lang || "code"}</span>
              <div className="flex items-center gap-2.5 shrink-0 select-none">
                <button
                  type="button"
                  onClick={() => toggleBlockWrap(idx, isWrapped)}
                  className="flex items-center gap-1 opacity-75 hover:opacity-100 cursor-pointer"
                  aria-label={isWrapped ? "切换为横向滚动" : "切换为自动换行"}
                  title={isWrapped ? "当前已自动换行，点击切换横向滚动" : "点击自动换行查看完整代码"}
                >
                  <WrapText className="w-3 h-3" />
                  <span>{isWrapped ? "横滑" : "换行"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopy(block.content, idx)}
                  className="flex items-center gap-1 opacity-85 hover:opacity-100 cursor-pointer"
                  aria-label="复制代码"
                >
                  {isCopied ? (
                    <Check className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  <span>{isCopied ? "已复制" : "复制"}</span>
                </button>
              </div>
            </div>
            <HorizontalScrollShell
              enabled={!isWrapped}
              tone="dark"
              ariaLabel="代码块横向滚动条"
            >
              <pre
                className={`p-2.5 m-0 font-mono leading-relaxed ${
                  isWrapped
                    ? "max-w-full whitespace-pre-wrap break-all overflow-x-hidden"
                    : "whitespace-pre w-max min-w-full"
                }`}
              >
                <code>{block.content}</code>
              </pre>
            </HorizontalScrollShell>
          </div>
        );
      }

      case "blockquote":
        return (
          <blockquote
            key={idx}
            className="m-0 pl-2.5 py-0.5 rounded-r-md break-words opacity-90"
            style={{
              borderLeft: "3px solid var(--accent)",
              background: "rgba(128, 148, 178, 0.10)",
            }}
          >
            {renderInlineNodes(block.children, `bq-${idx}`)}
          </blockquote>
        );

      case "list": {
        const listItems = block.items.map((itemNodes, itemIdx) => (
          <li key={itemIdx} className="break-words pl-0.5">
            {renderInlineNodes(itemNodes, `li-${idx}-${itemIdx}`)}
          </li>
        ));
        if (block.ordered) {
          return (
            <ol
              key={idx}
              start={block.start}
              className="m-0 pl-5 list-decimal space-y-0.5 break-words"
            >
              {listItems}
            </ol>
          );
        }
        return (
          <ul key={idx} className="m-0 pl-4 list-disc space-y-0.5 break-words">
            {listItems}
          </ul>
        );
      }

      case "table":
        return (
          <div
            key={idx}
            className="w-full max-w-full overflow-hidden rounded-lg my-1"
            style={{
              border: "1px solid var(--border-subtle)",
              background: "rgba(var(--surface-rgb), 0.32)",
            }}
          >
            <HorizontalScrollShell enabled tone="surface" ariaLabel="表格横向滚动条">
              <table className="w-full border-collapse text-[0.9em]">
                <thead>
                  <tr style={{ background: "rgba(128, 148, 178, 0.16)" }}>
                    {block.headers.map((cell, cIdx) => (
                      <th
                        key={cIdx}
                        className={`px-2 py-1 font-semibold whitespace-nowrap ${alignClass(
                          block.alignments[cIdx] ?? null
                        )}`}
                        style={{ borderBottom: "1px solid var(--border-subtle)" }}
                      >
                        {renderInlineNodes(cell, `th-${idx}-${cIdx}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rIdx) => (
                    <tr
                      key={rIdx}
                      style={{
                        borderTop: rIdx > 0 ? "1px solid var(--border-subtle)" : undefined,
                      }}
                    >
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className={`px-2 py-1 align-top ${alignClass(
                            block.alignments[cIdx] ?? null
                          )}`}
                        >
                          {renderInlineNodes(cell, `td-${idx}-${rIdx}-${cIdx}`)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </HorizontalScrollShell>
          </div>
        );
    }
  };

  return (
    <div
      className={`min-w-0 max-w-full selectable-text break-words ${
        compact ? "space-y-1" : "space-y-1.5"
      } ${className}`}
    >
      {blocks.map((block, idx) => renderBlock(block, idx))}
    </div>
  );
}
