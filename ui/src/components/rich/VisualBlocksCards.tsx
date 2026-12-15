import {
  BarChart3,
  Check,
  Code2,
  Copy,
  Eye,
  GitBranch,
  Maximize2,
  RotateCcw,
  Shapes,
  SunMoon,
  Table2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { copyTextToClipboard, registerCatLinkBackHandler } from "../../api/platform";
import type {
  AgentChartBlock,
  AgentDiagramBlock,
  AgentSvgBlock,
} from "../../utils/agentBlocks";
import { renderMermaidOffline } from "../../utils/mermaidOffline";
import { sanitizeSvgMarkup } from "../../utils/richMediaSanitizer";

const CHART_COLORS = [
  "#2f9bf4",
  "#12b886",
  "#8b5cf6",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#ef4444",
  "#84cc16",
];

function readDocumentDarkTheme(): boolean {
  if (typeof document === "undefined") return false;
  const t = document.documentElement.dataset.theme;
  return Boolean(t && t !== "light");
}

/** Reactive subscription to `<html data-theme="...">` so Mermaid diagrams live-update on day/night switches */
function useDocumentDarkTheme(): boolean {
  const [isDark, setIsDark] = useState<boolean>(() => readDocumentDarkTheme());

  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const sync = () => setIsDark(readDocumentDarkTheme());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => obs.disconnect();
  }, []);

  return isDark;
}

/**
 * Kernel-level SVG isolation: render sanitized/generated SVG strictly via `<img src="blob:image/svg+xml">`
 * instead of `dangerouslySetInnerHTML`, guaranteeing zero script execution, zero event handlers,
 * zero external loads, and zero host CSS/DOM ID pollution even under worst-case parser quirks.
 */
function useSvgBlobUrl(svgMarkup: string | null): string | null {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!svgMarkup || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      setBlobUrl(null);
      return;
    }
    const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [svgMarkup]);

  return blobUrl;
}

function formatAxisValue(val: number, span: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) return `${(val / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 10_000) return `${(val / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  if (span < 2) return Number(val.toFixed(2)).toString();
  if (Number.isInteger(val)) return String(val);
  return Number(val.toFixed(1)).toString();
}

function VectorZoomModal({
  title,
  svgMarkup,
  renderSvgForTone,
  surfaceTone,
  onClose,
}: {
  title: string;
  svgMarkup?: string | null;
  renderSvgForTone?: (tone: "light" | "dark") => string | null;
  surfaceTone: "light" | "dark";
  onClose: () => void;
}): JSX.Element | null {
  const [zoom, setZoom] = useState(1);
  const [tone, setTone] = useState<"light" | "dark">(surfaceTone);

  const effectiveSvg = useMemo(() => {
    if (renderSvgForTone) return renderSvgForTone(tone);
    return svgMarkup ?? null;
  }, [renderSvgForTone, svgMarkup, tone]);

  const blobUrl = useSvgBlobUrl(effectiveSvg);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    const unreg = registerCatLinkBackHandler(() => {
      onClose();
      return true;
    }, 60);
    return () => {
      window.removeEventListener("keydown", onKey);
      unreg();
    };
  }, [onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[1200] flex flex-col"
      style={{
        background: "rgba(10, 16, 28, 0.92)",
        paddingTop: "env(safe-area-inset-top, 0px)",
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div
        className="flex items-center justify-between gap-2 px-3.5 py-2.5 shrink-0 border-b border-white/10 text-white"
        style={{ background: "rgba(15, 23, 42, 0.88)" }}
      >
        <span className="text-[13px] font-semibold truncate">{title}</span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            title="缩小"
          >
            <ZoomOut className="w-4 h-4" />
          </button>
          <span className="text-[11px] tabular-nums w-10 text-center opacity-85">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => Math.min(3.5, Number((z + 0.25).toFixed(2))))}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            title="放大"
          >
            <ZoomIn className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setZoom(1)}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            title="复位"
          >
            <RotateCcw className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setTone((t) => (t === "light" ? "dark" : "light"))}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
            title="切换画布底色"
          >
            <SunMoon className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full bg-white/15 hover:bg-white/25 text-white cursor-pointer"
            aria-label="关闭大图"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div
        className="flex-1 overflow-auto p-5 flex items-center justify-center"
        style={{ background: tone === "dark" ? "#0f172a" : "#f8fafc" }}
      >
        {blobUrl && (
          <img
            src={blobUrl}
            alt={title}
            draggable={false}
            className="origin-center transition-transform duration-150 block max-w-full h-auto select-none"
            style={{ transform: `scale(${zoom})` }}
          />
        )}
      </div>
    </div>,
    document.body
  );
}

// ============================================================================
// 1. Offline Mermaid Diagram Card
// ============================================================================

export function DiagramBlockCard({ block }: { block: AgentDiagramBlock }): JSX.Element {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const isDark = useDocumentDarkTheme();
  const rendered = useMemo(
    () =>
      renderMermaidOffline(block.code, {
        theme: isDark ? "dark" : "light",
        instanceId: `dg_${uid}`,
      }),
    [block.code, isDark, uid]
  );
  const blobUrl = useSvgBlobUrl(rendered.ok ? rendered.svg : null);
  // Distinguish manual toggle from initial streaming fallback so completed diagrams auto-switch to visual mode
  const [userSourcePref, setUserSourcePref] = useState<boolean | null>(null);
  const showSource = userSourcePref !== null ? userSourcePref : !rendered.ok;
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(block.code);
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const title = block.title || (rendered.ok ? `Mermaid · ${rendered.kind}` : "Mermaid 图表");

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-rgb), 0.54)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <GitBranch className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">{title}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {rendered.ok && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              <span>放大</span>
            </button>
          )}
          {rendered.ok && (
            <button
              type="button"
              onClick={() => setUserSourcePref(!showSource)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              {showSource ? <Eye className="w-3 h-3" /> : <Code2 className="w-3 h-3" />}
              <span>{showSource ? "看图" : "源码"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>

      {block.summary && (
        <div className="px-3 py-1 text-[11px] opacity-80 border-t border-[var(--border-subtle)]">
          {block.summary}
        </div>
      )}

      {rendered.ok && !showSource && blobUrl ? (
        <div className="p-3 overflow-x-auto border-t border-[var(--border-subtle)]">
          <img
            src={blobUrl}
            alt={title}
            draggable={false}
            className="mx-auto block max-w-full h-auto select-none"
          />
        </div>
      ) : (
        <div className="p-2.5 border-t border-[var(--border-subtle)] space-y-1">
          {!rendered.ok && (
            <div className="text-[10.5px] opacity-70">
              当前语法暂未匹配离线简化渲染，已为你保留完整 Mermaid 源码：
            </div>
          )}
          <pre
            className="m-0 p-2.5 rounded-xl text-[11px] font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[240px] overflow-y-auto selectable-text"
            style={{ background: "rgba(0, 0, 0, 0.06)" }}
          >
            {block.code}
          </pre>
        </div>
      )}

      {fullscreen && rendered.ok && (
        <VectorZoomModal
          title={title}
          renderSvgForTone={(tone) => {
            const res = renderMermaidOffline(block.code, {
              theme: tone,
              instanceId: `dg_fs_${uid}_${tone}`,
            });
            return res.ok ? res.svg : null;
          }}
          surfaceTone={isDark ? "dark" : "light"}
          onClose={() => setFullscreen(false)}
        />
      )}
    </div>
  );
}

// ============================================================================
// 2. Kernel-Isolated SVG Vector Graphic Card (Zero innerHTML)
// ============================================================================

export function SvgBlockCard({ block }: { block: AgentSvgBlock }): JSX.Element {
  const safeSvg = useMemo(() => sanitizeSvgMarkup(block.svg), [block.svg]);
  const svgBlobUrl = useSvgBlobUrl(safeSvg);
  const [userSourcePref, setUserSourcePref] = useState<boolean | null>(null);
  const showSource = userSourcePref !== null ? userSourcePref : !safeSvg;
  const [bgLight, setBgLight] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(block.svg);
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const title = block.title || "SVG 矢量图";

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-rgb), 0.54)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Shapes className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">{title}</span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {safeSvg && !showSource && (
            <button
              type="button"
              onClick={() => setBgLight((v) => !v)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
              title="切换浅/深底色"
            >
              <SunMoon className="w-3 h-3" />
            </button>
          )}
          {safeSvg && (
            <button
              type="button"
              onClick={() => setFullscreen(true)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              <Maximize2 className="w-3 h-3" />
              <span>放大</span>
            </button>
          )}
          {safeSvg && (
            <button
              type="button"
              onClick={() => setUserSourcePref(!showSource)}
              className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
            >
              {showSource ? <Eye className="w-3 h-3" /> : <Code2 className="w-3 h-3" />}
              <span>{showSource ? "看图" : "源码"}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
          </button>
        </div>
      </div>

      {safeSvg && !showSource && svgBlobUrl ? (
        <div
          className="p-3 overflow-x-auto border-t border-[var(--border-subtle)] flex justify-center"
          style={{ background: bgLight ? "rgba(255,255,255,0.92)" : "rgba(15,23,42,0.90)" }}
        >
          <img
            src={svgBlobUrl}
            alt={title}
            draggable={false}
            className="block max-w-full max-h-[340px] w-auto h-auto object-contain select-none"
          />
        </div>
      ) : (
        <pre
          className="m-0 p-2.5 border-t border-[var(--border-subtle)] text-[10.5px] font-mono leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] max-h-[220px] overflow-y-auto selectable-text"
          style={{ background: "rgba(0, 0, 0, 0.06)" }}
        >
          {block.svg.slice(0, 10_000)}
        </pre>
      )}

      {fullscreen && safeSvg && (
        <VectorZoomModal
          title={title}
          svgMarkup={safeSvg}
          surfaceTone={bgLight ? "light" : "dark"}
          onClose={() => setFullscreen(false)}
        />
      )}
    </div>
  );
}

// ============================================================================
// 3. Lightweight Declarative Data Chart Card (Bar / Line / Area / Pie / Donut / Scatter)
// ============================================================================

export function ChartBlockCard({ block }: { block: AgentChartBlock }): JSX.Element {
  const [showTable, setShowTable] = useState(false);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  const unitSuffix = block.unit ? ` ${block.unit}` : "";
  const isPie = block.chart_type === "pie" || block.chart_type === "donut";

  const chartSvg = useMemo(() => {
    const w = 440;
    const h = 216;
    if (isPie) {
      const vals = block.series[0]?.values ?? [];
      const positiveVals = vals.map((v) => Math.max(0, Number.isFinite(v) ? v : 0));
      const total = positiveVals.reduce((a, b) => a + b, 0);
      if (total <= 0) {
        return (
          <div className="py-8 text-center text-[11.5px] opacity-70">
            暂无正数数据可绘制饼图，可切换右上角「数据表」查看原始数值
          </div>
        );
      }
      const cx = 104;
      const cy = 108;
      const r = 74;
      const innerR = block.chart_type === "donut" ? 40 : 0;
      let angle = -Math.PI / 2;

      return (
        <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-auto max-h-[244px]">
          {positiveVals.map((v, idx) => {
            if (v <= 0) return null;
            const frac = v / total;
            const sweep = frac * Math.PI * 2;
            const color = CHART_COLORS[idx % CHART_COLORS.length];
            const startAngle = angle;
            angle += sweep;
            const isActive = activeIdx === idx;
            const rr = isActive ? r + 4 : r;

            let slice: JSX.Element;
            if (frac >= 0.999) {
              slice = <circle cx={cx} cy={cy} r={rr} fill={color} />;
            } else {
              const x1 = cx + rr * Math.cos(startAngle);
              const y1 = cy + rr * Math.sin(startAngle);
              const x2 = cx + rr * Math.cos(startAngle + sweep);
              const y2 = cy + rr * Math.sin(startAngle + sweep);
              const large = sweep > Math.PI ? 1 : 0;
              slice = (
                <path
                  d={`M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rr} ${rr} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z`}
                  fill={color}
                  stroke="rgba(255,255,255,0.65)"
                  strokeWidth="1.2"
                />
              );
            }
            return (
              <g
                key={idx}
                className="cursor-pointer"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => setActiveIdx(idx)}
              >
                {slice}
              </g>
            );
          })}
          {innerR > 0 && (
            <circle cx={cx} cy={cy} r={innerR} fill="rgba(var(--surface-elevated-rgb), 0.96)" />
          )}
          {vals.slice(0, 7).map((v, idx) => {
            const ly = 24 + idx * 24;
            const pct = ((positiveVals[idx] / total) * 100).toFixed(1);
            const color = CHART_COLORS[idx % CHART_COLORS.length];
            return (
              <g
                key={`lg-${idx}`}
                className="cursor-pointer"
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => setActiveIdx(idx)}
              >
                <rect x={204} y={ly - 6} width={10} height={10} rx={3} fill={color} />
                <text
                  x={220}
                  y={ly + 3}
                  fill="currentColor"
                  fontSize="11"
                  opacity={activeIdx === null || activeIdx === idx ? 0.92 : 0.45}
                >
                  {(block.labels[idx] || `#${idx + 1}`).slice(0, 12)} · {v}
                  {unitSuffix} ({pct}%)
                </text>
              </g>
            );
          })}
          {vals.length > 7 && (
            <text x={204} y={202} fill="currentColor" fontSize="10" opacity="0.62">
              …还有 {vals.length - 7} 项，切「数据表」查看全部
            </text>
          )}
        </svg>
      );
    }

    const allVals = block.series.flatMap((s) => s.values.filter((v) => Number.isFinite(v)));
    const dataMax = allVals.length > 0 ? Math.max(...allVals) : 1;
    const dataMin = allVals.length > 0 ? Math.min(...allVals) : 0;
    const rawMax = Math.max(dataMax, 0) === 0 && Math.min(dataMin, 0) === 0 ? 1 : Math.max(dataMax, 0);
    const rawMin = Math.min(0, dataMin);
    const span = Math.max(1e-6, rawMax - rawMin);

    const tickValues = [0, 0.25, 0.5, 0.75, 1].map((t) => rawMin + span * t);
    const maxTickLen = Math.max(...tickValues.map((v) => formatAxisValue(v, span).length));
    const padL = Math.max(44, Math.min(70, maxTickLen * 6.5 + 14));
    const padR = 24;
    const padT = 18;
    const padB = 34;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const count = Math.max(1, block.labels.length);
    const yOf = (val: number) => padT + plotH - ((val - rawMin) / span) * plotH;
    const zeroY = yOf(0);

    const step = count > 8 ? Math.ceil(count / 7) : 1;
    const labelXPositions: number[] = [];

    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-auto max-h-[244px]">
        {tickValues.map((val, i) => {
          const yy = yOf(val);
          return (
            <g key={`grid-${i}`}>
              <line
                x1={padL}
                y1={yy}
                x2={w - padR}
                y2={yy}
                stroke="currentColor"
                strokeOpacity="0.12"
                strokeDasharray="3 3"
              />
              <text
                x={padL - 6}
                y={yy + 3.5}
                textAnchor="end"
                fill="currentColor"
                opacity="0.64"
                fontSize="9.5"
              >
                {formatAxisValue(val, span)}
              </text>
            </g>
          );
        })}

        {block.chart_type === "bar" &&
          block.labels.map((_, idx) => {
            const groupW = plotW / count;
            const seriesCount = Math.max(1, block.series.length);
            const slotW = Math.min(28, (groupW * 0.8) / seriesCount);
            const barWidth = Math.max(2, slotW - (slotW > 5 ? 1.5 : 0.6));
            const groupStart = padL + idx * groupW + (groupW - slotW * seriesCount) / 2;
            return block.series.map((s, si) => {
              const v = s.values[idx] ?? 0;
              const yTop = Math.min(zeroY, yOf(v));
              const bh = Math.max(2, Math.abs(yOf(v) - zeroY));
              const color = s.color || CHART_COLORS[si % CHART_COLORS.length];
              return (
                <rect
                  key={`b-${idx}-${si}`}
                  x={groupStart + si * slotW}
                  y={yTop}
                  width={barWidth}
                  height={bh}
                  rx={Math.min(3, barWidth / 2)}
                  fill={color}
                  opacity={activeIdx === null || activeIdx === idx ? 0.92 : 0.45}
                  className="cursor-pointer"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => setActiveIdx(idx)}
                />
              );
            });
          })}

        {(block.chart_type === "line" || block.chart_type === "area" || block.chart_type === "scatter") &&
          block.series.map((s, si) => {
            const color = s.color || CHART_COLORS[si % CHART_COLORS.length];
            const pts = s.values.map((v, idx) => {
              const x = count === 1 ? padL + plotW / 2 : padL + (idx / (count - 1)) * plotW;
              return { x, y: yOf(v), v, idx };
            });
            const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
            const areaPath =
              pts.length > 1
                ? `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${zeroY.toFixed(1)} L ${pts[0].x.toFixed(1)} ${zeroY.toFixed(1)} Z`
                : "";
            return (
              <g key={`s-${si}`}>
                {block.chart_type === "area" && areaPath && (
                  <path d={areaPath} fill={color} fillOpacity="0.16" />
                )}
                {block.chart_type !== "scatter" && linePath && (
                  <path d={linePath} fill="none" stroke={color} strokeWidth="2.1" strokeLinejoin="round" />
                )}
                {pts.map((p) => (
                  <circle
                    key={`pt-${si}-${p.idx}`}
                    cx={p.x}
                    cy={p.y}
                    r={activeIdx === p.idx ? 5 : 3.5}
                    fill={color}
                    stroke="#ffffff"
                    strokeWidth="1.2"
                    className="cursor-pointer"
                    onMouseEnter={() => setActiveIdx(p.idx)}
                    onClick={() => setActiveIdx(p.idx)}
                  />
                ))}
              </g>
            );
          })}

        {block.labels.map((lbl, idx) => {
          const isLast = idx === count - 1;
          if (idx % step !== 0 && !isLast) return null;
          const x =
            block.chart_type === "bar"
              ? padL + (idx + 0.5) * (plotW / count)
              : count === 1
                ? padL + plotW / 2
                : padL + (idx / (count - 1)) * plotW;
          const prevX = labelXPositions[labelXPositions.length - 1];
          if (prevX !== undefined && x - prevX < 34) {
            return null;
          }
          labelXPositions.push(x);
          return (
            <text
              key={`xl-${idx}`}
              x={x}
              y={h - 10}
              textAnchor={isLast && block.chart_type !== "bar" && count > 1 ? "end" : "middle"}
              fill="currentColor"
              opacity="0.72"
              fontSize="9.5"
            >
              {lbl.slice(0, 8)}
            </text>
          );
        })}
      </svg>
    );
  }, [activeIdx, block, isPie, unitSuffix]);

  return (
    <div
      className="rounded-[16px] overflow-hidden max-w-full min-w-0 box-border"
      style={{
        background: "rgba(var(--surface-rgb), 0.54)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <BarChart3 className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
          <span className="text-[11.5px] font-semibold truncate">{block.title || "数据图表"}</span>
        </div>
        <button
          type="button"
          onClick={() => setShowTable((v) => !v)}
          className="glass-chrome spring-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] cursor-pointer"
        >
          {showTable ? <BarChart3 className="w-3 h-3" /> : <Table2 className="w-3 h-3" />}
          <span>{showTable ? "图表" : "数据表"}</span>
        </button>
      </div>

      {block.summary && (
        <div className="px-3 py-1 text-[11px] opacity-80 border-t border-[var(--border-subtle)]">
          {block.summary}
        </div>
      )}

      {!showTable ? (
        <div className="p-2.5 border-t border-[var(--border-subtle)] space-y-1.5">
          {!isPie && block.series.length > 1 && (
            <div className="flex items-center gap-2.5 flex-wrap px-1 text-[10.5px]">
              {block.series.map((s, si) => (
                <span key={si} className="inline-flex items-center gap-1">
                  <span
                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                    style={{ background: s.color || CHART_COLORS[si % CHART_COLORS.length] }}
                  />
                  <span className="opacity-85">{s.name}</span>
                </span>
              ))}
            </div>
          )}
          {chartSvg}
          {activeIdx !== null && block.labels[activeIdx] !== undefined && (
            <div
              className="px-2.5 py-1 rounded-xl text-[10.5px] flex items-center gap-2 flex-wrap"
              style={{ background: "var(--accent-soft)", color: "var(--text-primary)" }}
            >
              <span className="font-semibold">{block.labels[activeIdx]}</span>
              {block.series.map((s, si) => (
                <span key={si} className="tabular-nums opacity-90">
                  {s.name}: {s.values[activeIdx] ?? "-"}
                  {unitSuffix}
                </span>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="overflow-x-auto border-t border-[var(--border-subtle)]">
          <table className="w-full border-collapse text-[11px]">
            <thead>
              <tr style={{ background: "rgba(var(--surface-muted-rgb), 0.45)" }}>
                <th className="px-2.5 py-1.5 text-left font-semibold">项</th>
                {block.series.map((s, i) => (
                  <th key={i} className="px-2.5 py-1.5 text-right font-semibold">
                    {s.name}
                    {unitSuffix}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.labels.map((lbl, rIdx) => (
                <tr key={rIdx} className="border-t border-[var(--border-subtle)]">
                  <td className="px-2.5 py-1">{lbl}</td>
                  {block.series.map((s, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1 text-right font-mono tabular-nums">
                      {s.values[rIdx] ?? "-"}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
