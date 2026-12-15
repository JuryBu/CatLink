/**
 * Zero-dependency offline Mermaid diagram renderer for CatLink.
 *
 * Hardened in v0.8.2 R1:
 * - Instance-scoped marker IDs prevent multi-diagram DOM ID collisions.
 * - Quote-aware edge tokenizer handles `"R&D"`, `"Input --> Output"`, chained piped labels
 *   (`A -->|ok| B -->|next| C`), long arrows (`---->`), bidirectional (`<-->`), and inline
 *   dashed/thick labels (`-. retry .->`, `== fast ==>`, `-- x > 0 -->`).
 * - Nested subgraphs with quoted/spaced titles, hyphenated/spaced sequence participants with
 *   activation (`+`/`-`) stripping & `alt`/`loop` frames, non-degenerating >=99.9% pie slices,
 *   dynamic legend widths, and CJK state aliases.
 */

export type MermaidDiagramKind =
  | "flowchart"
  | "sequence"
  | "state"
  | "pie"
  | "mindmap"
  | "class"
  | "er"
  | "timeline";

export interface MermaidRenderResult {
  ok: true;
  kind: MermaidDiagramKind;
  svg: string;
  width: number;
  height: number;
}

export interface MermaidRenderFailure {
  ok: false;
  reason: string;
}

export type MermaidRenderOutcome = MermaidRenderResult | MermaidRenderFailure;

interface Palette {
  nodeFill: string;
  nodeStroke: string;
  nodeText: string;
  accentFill: string;
  accentStroke: string;
  edgeStroke: string;
  edgeLabelBg: string;
  edgeLabelText: string;
  subgraphFill: string;
  subgraphStroke: string;
  mutedText: string;
  series: string[];
}

const LIGHT_PALETTE: Palette = {
  nodeFill: "#f8fbff",
  nodeStroke: "#3b82f6",
  nodeText: "#0f172a",
  accentFill: "#eff6ff",
  accentStroke: "#2563eb",
  edgeStroke: "#64748b",
  edgeLabelBg: "#ffffff",
  edgeLabelText: "#334155",
  subgraphFill: "rgba(59, 130, 246, 0.06)",
  subgraphStroke: "rgba(59, 130, 246, 0.42)",
  mutedText: "#64748b",
  series: ["#2f9bf4", "#12b886", "#8b5cf6", "#f59e0b", "#ec4899", "#06b6d4", "#ef4444", "#84cc16"],
};

const DARK_PALETTE: Palette = {
  nodeFill: "#1e293b",
  nodeStroke: "#60a5fa",
  nodeText: "#f1f5f9",
  accentFill: "#1d3557",
  accentStroke: "#38bdf8",
  edgeStroke: "#94a3b8",
  edgeLabelBg: "#0f172a",
  edgeLabelText: "#cbd5e1",
  subgraphFill: "rgba(96, 165, 250, 0.08)",
  subgraphStroke: "rgba(96, 165, 250, 0.38)",
  mutedText: "#94a3b8",
  series: ["#38bdf8", "#34d399", "#a78bfa", "#fbbf24", "#f472b6", "#22d3ee", "#f87171", "#a3e635"],
};

const MAX_SOURCE_CHARS = 32_000;
const MAX_NODES = 80;
let renderSeq = 0;

function esc(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function measureTextWidth(text: string, fontSize = 12): number {
  let w = 0;
  for (const ch of text) {
    w += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? fontSize * 1.04 : fontSize * 0.62;
  }
  return Math.ceil(w);
}

function wrapLines(raw: string, maxCharsPerLine = 22): string[] {
  const normalized = raw.replace(/<br\s*\/?>/gi, "\n").replace(/\\n/g, "\n");
  const out: string[] = [];
  for (const seg of normalized.split("\n")) {
    const trimmed = seg.trim();
    if (!trimmed) continue;
    let cur = "";
    let units = 0;
    for (const ch of trimmed) {
      const u = /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1.7 : 1;
      if (units + u > maxCharsPerLine && cur.length > 0) {
        out.push(cur);
        cur = ch;
        units = u;
      } else {
        cur += ch;
        units += u;
      }
    }
    if (cur) out.push(cur);
  }
  return out.length > 0 ? out.slice(0, 4) : [""];
}

function renderMultilineSvgText(
  x: number,
  y: number,
  lines: string[],
  fill: string,
  fontSize = 12,
  fontWeight = "500",
  anchor: "middle" | "start" | "end" = "middle"
): string {
  const lineH = Math.round(fontSize * 1.32);
  const startY = y - ((lines.length - 1) * lineH) / 2;
  return lines
    .map(
      (line, i) =>
        `<text x="${x}" y="${(startY + i * lineH).toFixed(1)}" text-anchor="${anchor}" dominant-baseline="central" fill="${fill}" font-size="${fontSize}" font-weight="${fontWeight}" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,Microsoft YaHei,sans-serif">${esc(line)}</text>`
    )
    .join("");
}

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** Splits `str` by `&` outside quoted/bracketed node definitions so `"R&D"` stays intact. */
function splitByAmpOutsideQuotes(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === "[" || ch === "(" || ch === "{") {
      depth += 1;
      cur += ch;
    } else if (ch === "]" || ch === ")" || ch === "}") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "&" && depth === 0) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

// ============================================================================
// 1. Flowchart / Graph / State Machine Layout Engine
// ============================================================================

type FlowNodeShape =
  | "rect"
  | "round"
  | "stadium"
  | "diamond"
  | "circle"
  | "cylinder"
  | "hex"
  | "start_dot"
  | "end_dot";

interface FlowNode {
  id: string;
  label: string;
  shape: FlowNodeShape;
  subgraphIds: string[];
}

interface FlowEdge {
  from: string;
  to: string;
  label?: string;
  style: "solid" | "dashed" | "thick";
  arrow: boolean;
  bidirectional?: boolean;
}

interface FlowSubgraph {
  id: string;
  title: string;
  depth: number;
}

function parseNodeToken(rawToken: string): { id: string; label?: string; shape?: FlowNodeShape } | null {
  const t = rawToken.trim();
  if (!t) return null;

  const patterns: Array<{ re: RegExp; shape: FlowNodeShape }> = [
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\(\[([\s\S]+?)\]\)$/, shape: "stadium" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\(\(([\s\S]+?)\)\)$/, shape: "circle" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\[\(([\s\S]+?)\)\]$/, shape: "cylinder" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\{\{([\s\S]+?)\}\}$/, shape: "hex" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\[\[([\s\S]+?)\]\]$/, shape: "rect" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\[([\s\S]+?)\]$/, shape: "rect" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\(([\s\S]+?)\)$/, shape: "round" },
    { re: /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*\{([\s\S]+?)\}$/, shape: "diamond" },
  ];

  for (const p of patterns) {
    const m = p.re.exec(t);
    if (m) {
      return { id: m[1].trim(), label: stripQuotes(m[2]), shape: p.shape };
    }
  }

  const bare = /^([A-Za-z0-9_.\u4e00-\u9fff-]+)$/.exec(t);
  if (bare) return { id: bare[1] };
  return null;
}

interface ParsedFlowSegment {
  nodeExpr: string;
  edgeOut?: {
    label?: string;
    style: "solid" | "dashed" | "thick";
    arrow: boolean;
    bidirectional?: boolean;
  };
}

/**
 * Quote- and bracket-aware scanner for flowchart edge chains such as:
 * - `A["Input --> Output"] -->|ok| B["R&D"] -->|next| C`
 * - `A ----> B <--> C -. retry .-> D == fast ==> E -- x > 0 --> F`
 */
function tokenizeFlowLine(line: string): ParsedFlowSegment[] {
  const segments: ParsedFlowSegment[] = [];
  let segStart = 0;
  let i = 0;
  let quote: string | null = null;
  let depth = 0;

  const tryMatchEdgeAt = (
    pos: number
  ): {
    len: number;
    label?: string;
    style: "solid" | "dashed" | "thick";
    arrow: boolean;
    bidirectional?: boolean;
  } | null => {
    const tail = line.slice(pos);
    // 1. Inline-labeled arrows: `-. text .->`, `== text ==>`, `-- text -->`, `-- text ---`
    const mDashedLabel = /^-\.\s*([^.][\s\S]*?)\s*\.->/.exec(tail);
    if (mDashedLabel) {
      return { len: mDashedLabel[0].length, label: stripQuotes(mDashedLabel[1]), style: "dashed", arrow: true };
    }
    const mThickLabel = /^==\s+([\s\S]*?)\s+==>/.exec(tail);
    if (mThickLabel) {
      return { len: mThickLabel[0].length, label: stripQuotes(mThickLabel[1]), style: "thick", arrow: true };
    }
    const mSolidLabel = /^--\s+([\s\S]*?)\s+(-->|---)/.exec(tail);
    if (mSolidLabel) {
      return {
        len: mSolidLabel[0].length,
        label: stripQuotes(mSolidLabel[1]),
        style: "solid",
        arrow: mSolidLabel[2].includes(">"),
      };
    }

    // 2. Plain arrows (longest first so `---->` and `<-->` match as one token)
    const mPlain = /^(<--+>|<==+>|<\.-+\.>|-\.+-+>|-\.+-+|==+>|===+|--+>|---+)/.exec(tail);
    if (!mPlain) return null;
    const op = mPlain[1];
    let len = op.length;
    let label: string | undefined;

    // Consume optional pipe label `|text|` immediately following arrow
    const afterOp = tail.slice(len);
    const mPipe = /^\s*\|([^|]+)\|/.exec(afterOp);
    if (mPipe) {
      label = stripQuotes(mPipe[1]);
      len += mPipe[0].length;
    }

    const style: "solid" | "dashed" | "thick" = op.includes(".") ? "dashed" : op.includes("=") ? "thick" : "solid";
    const bidirectional = op.startsWith("<") && op.endsWith(">");
    const arrow = op.includes(">");
    return { len, label, style, arrow, bidirectional };
  };

  while (i < line.length) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "[" || ch === "(" || ch === "{") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "]" || ch === ")" || ch === "}") {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }

    if (depth === 0 && (ch === "-" || ch === "=" || ch === "<")) {
      const edge = tryMatchEdgeAt(i);
      if (edge) {
        const nodeExpr = line.slice(segStart, i).trim();
        segments.push({
          nodeExpr,
          edgeOut: {
            label: edge.label,
            style: edge.style,
            arrow: edge.arrow,
            bidirectional: edge.bidirectional,
          },
        });
        i += edge.len;
        segStart = i;
        continue;
      }
    }
    i += 1;
  }

  const tailExpr = line.slice(segStart).trim();
  if (tailExpr || segments.length > 0) {
    segments.push({ nodeExpr: tailExpr });
  }
  return segments;
}

function renderFlowLayoutSvg(
  nodesMap: Map<string, FlowNode>,
  edges: FlowEdge[],
  subgraphs: FlowSubgraph[],
  direction: "TD" | "LR" | "BT" | "RL",
  palette: Palette,
  kind: MermaidDiagramKind,
  uid: string
): MermaidRenderOutcome {
  const nodes = Array.from(nodesMap.values());
  if (nodes.length === 0) return { ok: false, reason: "empty_graph" };
  if (nodes.length > MAX_NODES) return { ok: false, reason: "too_many_nodes" };

  const horizontal = direction === "LR" || direction === "RL";
  const reversed = direction === "BT" || direction === "RL";

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const pred = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
    pred.set(n.id, []);
  }
  for (const e of edges) {
    if (!nodesMap.has(e.from) || !nodesMap.has(e.to) || e.from === e.to) continue;
    adj.get(e.from)!.push(e.to);
    pred.get(e.to)!.push(e.from);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      queue.push(n.id);
      layer.set(n.id, 0);
    }
  }
  if (queue.length === 0) {
    queue.push(nodes[0].id);
    layer.set(nodes[0].id, 0);
  }

  const visited = new Set<string>();
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++];
    if (visited.has(u)) continue;
    visited.add(u);
    const lu = layer.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      const nextLayer = Math.min(nodes.length, Math.max(layer.get(v) ?? 0, lu + 1));
      layer.set(v, nextLayer);
      const rem = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, rem);
      if (rem <= 0 && !visited.has(v)) {
        queue.push(v);
      }
    }
  }
  for (const n of nodes) {
    if (!layer.has(n.id)) {
      const parentLayers = (pred.get(n.id) ?? [])
        .map((p) => layer.get(p))
        .filter((v): v is number => v !== undefined);
      layer.set(n.id, parentLayers.length > 0 ? Math.max(...parentLayers) + 1 : 0);
    }
  }

  const nodeSizes = new Map<string, { w: number; h: number; lines: string[] }>();
  for (const n of nodes) {
    if (n.shape === "start_dot" || n.shape === "end_dot") {
      nodeSizes.set(n.id, { w: 24, h: 24, lines: [] });
      continue;
    }
    const lines = wrapLines(n.label || n.id, 18);
    const maxW = Math.max(...lines.map((l) => measureTextWidth(l, 12)), 44);
    const padX = n.shape === "diamond" ? 36 : n.shape === "hex" ? 34 : 26;
    const padY = n.shape === "diamond" ? 26 : 16;
    const w = Math.min(220, Math.max(72, maxW + padX));
    const h = Math.max(36, lines.length * 16 + padY);
    nodeSizes.set(n.id, { w, h, lines });
  }

  const maxLayer = Math.max(...Array.from(layer.values()), 0);
  const layers: FlowNode[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const n of nodes) {
    const idx = reversed ? maxLayer - (layer.get(n.id) ?? 0) : (layer.get(n.id) ?? 0);
    layers[idx].push(n);
  }

  const orderIndex = new Map<string, number>();
  for (let li = 0; li < layers.length; li += 1) {
    if (li > 0) {
      layers[li].sort((a, b) => {
        const sgA = a.subgraphIds[0] || "";
        const sgB = b.subgraphIds[0] || "";
        if (sgA !== sgB) return sgA.localeCompare(sgB);
        const score = (id: string) => {
          const ps = pred.get(id) ?? [];
          const vals = ps.map((p) => orderIndex.get(p)).filter((v): v is number => v !== undefined);
          return vals.length > 0 ? vals.reduce((s, x) => s + x, 0) / vals.length : 999;
        };
        return score(a.id) - score(b.id);
      });
    }
    layers[li].forEach((n, idx) => orderIndex.set(n.id, idx));
  }

  const padOuter = subgraphs.length > 0 ? 40 : 28;
  const gapMain = horizontal ? 66 : 54;
  const gapCross = horizontal ? 28 : 30;
  const pos = new Map<string, { cx: number; cy: number; w: number; h: number }>();

  const layerMainExtent = layers.map((grp) =>
    grp.length === 0
      ? 0
      : Math.max(...grp.map((n) => (horizontal ? nodeSizes.get(n.id)!.w : nodeSizes.get(n.id)!.h)))
  );
  const layerCrossExtent = layers.map((grp) => {
    if (grp.length === 0) return 0;
    const sum = grp.reduce(
      (acc, n) => acc + (horizontal ? nodeSizes.get(n.id)!.h : nodeSizes.get(n.id)!.w),
      0
    );
    return sum + Math.max(0, grp.length - 1) * gapCross;
  });
  const totalCross = Math.max(...layerCrossExtent, 120);

  let mainCursor = padOuter;
  for (let li = 0; li < layers.length; li += 1) {
    const grp = layers[li];
    if (grp.length === 0) continue;
    const mainDim = layerMainExtent[li];
    const crossStart = padOuter + (totalCross - layerCrossExtent[li]) / 2;
    let crossCursor = crossStart;

    for (const n of grp) {
      const sz = nodeSizes.get(n.id)!;
      if (horizontal) {
        const cx = mainCursor + mainDim / 2;
        const cy = crossCursor + sz.h / 2;
        pos.set(n.id, { cx, cy, w: sz.w, h: sz.h });
        crossCursor += sz.h + gapCross;
      } else {
        const cx = crossCursor + sz.w / 2;
        const cy = mainCursor + mainDim / 2;
        pos.set(n.id, { cx, cy, w: sz.w, h: sz.h });
        crossCursor += sz.w + gapCross;
      }
    }
    mainCursor += mainDim + gapMain;
  }

  const width = Math.ceil(horizontal ? mainCursor - gapMain + padOuter : totalCross + padOuter * 2);
  const height = Math.ceil(horizontal ? totalCross + padOuter * 2 : mainCursor - gapMain + padOuter);

  const svgParts: string[] = [];
  const markerId = `cl_arr_${uid}`;
  svgParts.push(
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="${palette.edgeStroke}"/></marker></defs>`
  );

  // Render outer subgraphs before inner subgraphs (all nested ancestor subgraphs are preserved)
  const orderedSubgraphs = [...subgraphs].sort((a, b) => a.depth - b.depth);
  for (const sg of orderedSubgraphs) {
    const members = nodes
      .filter((n) => n.subgraphIds.includes(sg.id))
      .map((n) => pos.get(n.id))
      .filter(Boolean) as Array<{ cx: number; cy: number; w: number; h: number }>;
    if (members.length === 0) continue;
    const extraPad = Math.max(0, 1 - sg.depth) * 10;
    const minX = Math.min(...members.map((m) => m.cx - m.w / 2)) - 14 - extraPad;
    const maxX = Math.max(...members.map((m) => m.cx + m.w / 2)) + 14 + extraPad;
    const minY = Math.min(...members.map((m) => m.cy - m.h / 2)) - 22 - extraPad;
    const maxY = Math.max(...members.map((m) => m.cy + m.h / 2)) + 12 + extraPad;
    svgParts.push(
      `<g><rect x="${minX.toFixed(1)}" y="${minY.toFixed(1)}" width="${(maxX - minX).toFixed(1)}" height="${(maxY - minY).toFixed(1)}" rx="12" fill="${palette.subgraphFill}" stroke="${palette.subgraphStroke}" stroke-width="1.2" stroke-dasharray="5 3"/><text x="${(minX + 10).toFixed(1)}" y="${(minY + 13).toFixed(1)}" fill="${palette.mutedText}" font-size="10.5" font-weight="600" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(sg.title)}</text></g>`
    );
  }

  // Edges (including clean self-loops)
  for (const e of edges) {
    const a = pos.get(e.from);
    const b = pos.get(e.to);
    if (!a || !b) continue;
    const dash = e.style === "dashed" ? ' stroke-dasharray="5 4"' : "";
    const sw = e.style === "thick" ? "2.4" : "1.5";
    const markerEnd = e.arrow ? ` marker-end="url(#${markerId})"` : "";
    const markerStart = e.bidirectional ? ` marker-start="url(#${markerId})"` : "";

    if (e.from === e.to) {
      const sx = a.cx + a.w / 2;
      const sy = a.cy - 6;
      const ex = a.cx + a.w / 2;
      const ey = a.cy + 8;
      svgParts.push(
        `<path d="M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${(sx + 34).toFixed(1)} ${(sy - 18).toFixed(1)}, ${(ex + 34).toFixed(1)} ${(ey + 18).toFixed(1)}, ${ex.toFixed(1)} ${ey.toFixed(1)}" fill="none" stroke="${palette.edgeStroke}" stroke-width="${sw}"${dash}${markerEnd}/>`
      );
      continue;
    }

    let x1 = a.cx;
    let y1 = a.cy;
    let x2 = b.cx;
    let y2 = b.cy;

    if (horizontal) {
      if (b.cx >= a.cx) {
        x1 = a.cx + a.w / 2;
        x2 = b.cx - b.w / 2;
      } else {
        x1 = a.cx - a.w / 2;
        x2 = b.cx + b.w / 2;
      }
    } else {
      if (b.cy >= a.cy) {
        y1 = a.cy + a.h / 2;
        y2 = b.cy - b.h / 2;
      } else {
        y1 = a.cy - a.h / 2;
        y2 = b.cy + b.h / 2;
      }
    }

    const dx = x2 - x1;
    const dy = y2 - y1;
    const c1x = horizontal ? x1 + dx * 0.45 : x1;
    const c1y = horizontal ? y1 : y1 + dy * 0.45;
    const c2x = horizontal ? x2 - dx * 0.45 : x2;
    const c2y = horizontal ? y2 : y2 - dy * 0.45;

    svgParts.push(
      `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${palette.edgeStroke}" stroke-width="${sw}"${dash}${markerStart}${markerEnd}/>`
    );

    if (e.label) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const lw = Math.min(156, measureTextWidth(e.label, 10.5) + 12);
      svgParts.push(
        `<rect x="${(mx - lw / 2).toFixed(1)}" y="${(my - 9).toFixed(1)}" width="${lw}" height="18" rx="6" fill="${palette.edgeLabelBg}" stroke="${palette.subgraphStroke}" stroke-width="0.8"/><text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" text-anchor="middle" dominant-baseline="central" fill="${palette.edgeLabelText}" font-size="10.5" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(e.label)}</text>`
      );
    }
  }

  for (const n of nodes) {
    const p = pos.get(n.id);
    const sz = nodeSizes.get(n.id);
    if (!p || !sz) continue;
    const x = p.cx - p.w / 2;
    const y = p.cy - p.h / 2;

    if (n.shape === "start_dot") {
      svgParts.push(`<circle cx="${p.cx}" cy="${p.cy}" r="9" fill="${palette.accentStroke}"/>`);
      continue;
    }
    if (n.shape === "end_dot") {
      svgParts.push(
        `<circle cx="${p.cx}" cy="${p.cy}" r="11" fill="none" stroke="${palette.accentStroke}" stroke-width="2"/><circle cx="${p.cx}" cy="${p.cy}" r="6.5" fill="${palette.accentStroke}"/>`
      );
      continue;
    }

    let shapeEl = "";
    if (n.shape === "diamond") {
      const pts = `${p.cx},${y} ${x + p.w},${p.cy} ${p.cx},${y + p.h} ${x},${p.cy}`;
      shapeEl = `<polygon points="${pts}" fill="${palette.accentFill}" stroke="${palette.accentStroke}" stroke-width="1.5"/>`;
    } else if (n.shape === "hex") {
      const cut = 12;
      const pts = `${x + cut},${y} ${x + p.w - cut},${y} ${x + p.w},${p.cy} ${x + p.w - cut},${y + p.h} ${x + cut},${y + p.h} ${x},${p.cy}`;
      shapeEl = `<polygon points="${pts}" fill="${palette.accentFill}" stroke="${palette.accentStroke}" stroke-width="1.5"/>`;
    } else if (n.shape === "circle") {
      const r = Math.max(p.w, p.h) / 2;
      shapeEl = `<ellipse cx="${p.cx}" cy="${p.cy}" rx="${(p.w / 2).toFixed(1)}" ry="${Math.min(r, p.h / 2 + 4).toFixed(1)}" fill="${palette.nodeFill}" stroke="${palette.nodeStroke}" stroke-width="1.5"/>`;
    } else if (n.shape === "cylinder") {
      const rx = p.w / 2;
      const ry = 6;
      shapeEl = `<path d="M ${x} ${y + ry} A ${rx} ${ry} 0 0 1 ${x + p.w} ${y + ry} L ${x + p.w} ${y + p.h - ry} A ${rx} ${ry} 0 0 1 ${x} ${y + p.h - ry} Z" fill="${palette.nodeFill}" stroke="${palette.nodeStroke}" stroke-width="1.5"/><ellipse cx="${p.cx}" cy="${y + ry}" rx="${rx}" ry="${ry}" fill="${palette.accentFill}" stroke="${palette.nodeStroke}" stroke-width="1.2"/>`;
    } else {
      const rx = n.shape === "stadium" ? Math.round(p.h / 2) : n.shape === "round" ? 12 : 8;
      shapeEl = `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${p.w}" height="${p.h}" rx="${rx}" fill="${palette.nodeFill}" stroke="${palette.nodeStroke}" stroke-width="1.5"/>`;
    }

    svgParts.push(
      `<g>${shapeEl}${renderMultilineSvgText(p.cx, p.cy, sz.lines, palette.nodeText, 12, "500")}</g>`
    );
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${svgParts.join("")}</svg>`;
  return { ok: true, kind, svg, width, height };
}

function parseFlowchart(lines: string[], headerLine: string, palette: Palette, uid: string): MermaidRenderOutcome {
  const dirMatch = /\b(TD|TB|LR|RL|BT)\b/i.exec(headerLine);
  const rawDir = (dirMatch?.[1] || "TD").toUpperCase();
  const direction: "TD" | "LR" | "BT" | "RL" = rawDir === "TB" ? "TD" : (rawDir as "TD" | "LR" | "BT" | "RL");

  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const subgraphs: FlowSubgraph[] = [];
  const sgStack: string[] = [];

  const ensureNode = (tok: { id: string; label?: string; shape?: FlowNodeShape }) => {
    const prev = nodes.get(tok.id);
    if (!prev) {
      nodes.set(tok.id, {
        id: tok.id,
        label: tok.label ?? tok.id,
        shape: tok.shape ?? "rect",
        subgraphIds: [...sgStack],
      });
    } else {
      if (tok.label) prev.label = tok.label;
      if (tok.shape) prev.shape = tok.shape;
      for (const sid of sgStack) {
        if (!prev.subgraphIds.includes(sid)) prev.subgraphIds.push(sid);
      }
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim().replace(/;+$/, "").trim();
    if (!line || line.startsWith("%%")) continue;
    if (/^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(line)) continue;

    if (/^subgraph\b/i.test(line)) {
      const restSg = line.replace(/^subgraph\s*/i, "").trim();
      let id = "";
      let title = "";
      const bracketForm = /^([^\s\[]+)\s*\[([\s\S]+?)\]$/.exec(restSg);
      const quotedForm = /^"([^"]+)"$/.exec(restSg);
      if (bracketForm) {
        id = stripQuotes(bracketForm[1]);
        title = stripQuotes(bracketForm[2]);
      } else if (quotedForm) {
        title = quotedForm[1].trim();
        id = `sg_${subgraphs.length}_${title}`;
      } else {
        title = stripQuotes(restSg) || `Group ${subgraphs.length + 1}`;
        id = `sg_${subgraphs.length}_${title.split(/\s+/)[0]}`;
      }
      subgraphs.push({ id, title, depth: sgStack.length });
      sgStack.push(id);
      continue;
    }
    if (/^end$/i.test(line)) {
      sgStack.pop();
      continue;
    }

    const segments = tokenizeFlowLine(line);
    if (segments.length >= 2) {
      for (let i = 0; i < segments.length - 1; i += 1) {
        const curSeg = segments[i];
        const nextSeg = segments[i + 1];
        if (!curSeg.edgeOut) continue;
        const leftNodes = splitByAmpOutsideQuotes(curSeg.nodeExpr)
          .map((s) => parseNodeToken(s))
          .filter(Boolean) as Array<{ id: string; label?: string; shape?: FlowNodeShape }>;
        const rightNodes = splitByAmpOutsideQuotes(nextSeg.nodeExpr)
          .map((s) => parseNodeToken(s))
          .filter(Boolean) as Array<{ id: string; label?: string; shape?: FlowNodeShape }>;

        for (const ln of leftNodes) {
          ensureNode(ln);
          for (const rn of rightNodes) {
            ensureNode(rn);
            edges.push({
              from: ln.id,
              to: rn.id,
              label: curSeg.edgeOut.label,
              style: curSeg.edgeOut.style,
              arrow: curSeg.edgeOut.arrow,
              bidirectional: curSeg.edgeOut.bidirectional,
            });
          }
        }
      }
      continue;
    }

    const solo = parseNodeToken(line);
    if (solo) ensureNode(solo);
  }

  return renderFlowLayoutSvg(nodes, edges, subgraphs, direction, palette, "flowchart", uid);
}

// ============================================================================
// 2. Sequence Diagram Renderer
// ============================================================================

function parseSequenceDiagram(lines: string[], palette: Palette, uid: string): MermaidRenderOutcome {
  const participants: Array<{ id: string; label: string }> = [];
  const pIndex = new Map<string, number>();
  const ensureP = (rawId: string, alias?: string) => {
    const id = stripQuotes(rawId).replace(/^[+-]+|[+-]+$/g, "").trim();
    if (!id) return -1;
    const existing = pIndex.get(id);
    if (existing !== undefined) {
      if (alias) participants[existing].label = stripQuotes(alias);
      return existing;
    }
    const idx = participants.length;
    participants.push({ id, label: alias ? stripQuotes(alias) : id });
    pIndex.set(id, idx);
    return idx;
  };

  type SeqEvent =
    | { kind: "msg"; from: number; to: number; text: string; dashed: boolean }
    | { kind: "note"; idx: number; text: string }
    | { kind: "divider"; label: string };
  const events: SeqEvent[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;
    if (/^(?:autonumber|activate|deactivate|end|rect)\b/i.test(line)) continue;

    const frameMatch = /^(loop|alt|else|opt|par|and|critical)\s*(.*)$/i.exec(line);
    if (frameMatch) {
      const kw = frameMatch[1].toUpperCase();
      const desc = frameMatch[2].trim();
      events.push({ kind: "divider", label: desc ? `[${kw}] ${desc}` : `[${kw}]` });
      continue;
    }

    const pQuoted = /^(?:participant|actor)\s+"([^"]+)"(?:\s+as\s+(.+))?$/i.exec(line);
    if (pQuoted) {
      ensureP(pQuoted[1], pQuoted[2] || pQuoted[1]);
      continue;
    }
    const pMatch = /^(?:participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pMatch) {
      ensureP(pMatch[1].trim(), pMatch[2]?.trim());
      continue;
    }
    const noteMatch = /^Note\s+(?:left of|right of|over)\s+([^,:]+)(?:,[^:]+)?\s*:\s*(.+)$/i.exec(line);
    if (noteMatch) {
      const idx = ensureP(noteMatch[1].trim());
      if (idx >= 0) events.push({ kind: "note", idx, text: noteMatch[2].trim() });
      continue;
    }
    // Support hyphenated & spaced participant names + optional +/- activation suffix
    const msgMatch = /^(.+?)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-]?)(.+?)\s*:\s*(.*)$/.exec(line);
    if (msgMatch) {
      const from = ensureP(msgMatch[1]);
      const to = ensureP(msgMatch[4]);
      if (from >= 0 && to >= 0) {
        events.push({
          kind: "msg",
          from,
          to,
          text: msgMatch[5].trim(),
          dashed: msgMatch[2].startsWith("--"),
        });
      }
    }
  }

  if (participants.length === 0 || events.length === 0) {
    return { ok: false, reason: "empty_sequence" };
  }

  const longestMsg = Math.max(...events.map((e) => (e.kind === "msg" ? measureTextWidth(e.text, 11) : 80)), 110);
  const colW = Math.min(200, Math.max(148, Math.round(longestMsg * 0.65) + 40));
  const padX = 28;
  const rightExtra = 56;
  const topY = 24;
  const headerH = 36;

  // Dynamic row Y calculation so wrapped Notes never overflow
  const eventPositions: Array<{ y: number; h: number }> = [];
  let cursorY = topY + headerH + 22;
  for (const ev of events) {
    const h =
      ev.kind === "note"
        ? Math.max(32, wrapLines(ev.text, 20).length * 16 + 14)
        : ev.kind === "divider"
          ? 28
          : 44;
    eventPositions.push({ y: cursorY + h / 2, h });
    cursorY += h;
  }

  const width = Math.max(340, padX * 2 + participants.length * colW + rightExtra);
  const bodyBottom = cursorY + 14;
  const height = bodyBottom + headerH + 24;
  const cx = (i: number) => padX + colW * i + colW / 2;
  const markerId = `seq_arr_${uid}`;

  const parts: string[] = [
    `<defs><marker id="${markerId}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.2 L 9 5 L 0 8.8 z" fill="${palette.edgeStroke}"/></marker></defs>`,
  ];

  for (let i = 0; i < participants.length; i += 1) {
    const x = cx(i);
    const label = participants[i].label;
    const bw = Math.min(colW - 14, Math.max(76, measureTextWidth(label, 12) + 22));
    parts.push(
      `<line x1="${x}" y1="${topY + headerH}" x2="${x}" y2="${bodyBottom}" stroke="${palette.subgraphStroke}" stroke-width="1.3" stroke-dasharray="4 4"/>`
    );
    parts.push(
      `<rect x="${x - bw / 2}" y="${topY}" width="${bw}" height="${headerH}" rx="10" fill="${palette.nodeFill}" stroke="${palette.nodeStroke}" stroke-width="1.4"/>${renderMultilineSvgText(x, topY + headerH / 2, wrapLines(label, 14), palette.nodeText, 12, "600")}`
    );
    parts.push(
      `<rect x="${x - bw / 2}" y="${bodyBottom}" width="${bw}" height="${headerH}" rx="10" fill="${palette.nodeFill}" stroke="${palette.nodeStroke}" stroke-width="1.4"/>${renderMultilineSvgText(x, bodyBottom + headerH / 2, wrapLines(label, 14), palette.nodeText, 12, "600")}`
    );
  }

  events.forEach((ev, idx) => {
    const { y, h } = eventPositions[idx];
    if (ev.kind === "divider") {
      parts.push(
        `<line x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}" stroke="${palette.subgraphStroke}" stroke-width="1" stroke-dasharray="3 3"/><rect x="${padX + 8}" y="${y - 9}" width="${Math.min(260, measureTextWidth(ev.label, 10) + 16)}" height="18" rx="6" fill="${palette.accentFill}" stroke="${palette.subgraphStroke}" stroke-width="0.9"/><text x="${padX + 16}" y="${y}" dominant-baseline="central" fill="${palette.accentStroke}" font-size="10" font-weight="600" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(ev.label)}</text>`
      );
      return;
    }
    if (ev.kind === "note") {
      const x = cx(ev.idx);
      const wrapped = wrapLines(ev.text, 20);
      const nw = Math.min(210, Math.max(96, Math.max(...wrapped.map((l) => measureTextWidth(l, 11))) + 20));
      parts.push(
        `<rect x="${x - nw / 2}" y="${y - h / 2 + 2}" width="${nw}" height="${h - 4}" rx="8" fill="${palette.accentFill}" stroke="${palette.accentStroke}" stroke-width="1.1"/>${renderMultilineSvgText(x, y, wrapped, palette.nodeText, 11, "500")}`
      );
      return;
    }

    const x1 = cx(ev.from);
    const x2 = cx(ev.to);
    const dash = ev.dashed ? ' stroke-dasharray="5 4"' : "";
    if (ev.from === ev.to) {
      parts.push(
        `<path d="M ${x1} ${y - 6} C ${x1 + 38} ${y - 6}, ${x1 + 38} ${y + 14}, ${x1 + 3} ${y + 14}" fill="none" stroke="${palette.edgeStroke}" stroke-width="1.5"${dash} marker-end="url(#${markerId})"/>`
      );
      parts.push(
        `<text x="${x1 + 8}" y="${y - 12}" text-anchor="start" fill="${palette.edgeLabelText}" font-size="11" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(ev.text.slice(0, 26))}</text>`
      );
    } else {
      parts.push(
        `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${palette.edgeStroke}" stroke-width="1.5"${dash} marker-end="url(#${markerId})"/>`
      );
      const mx = (x1 + x2) / 2;
      parts.push(
        `<text x="${mx}" y="${y - 9}" text-anchor="middle" fill="${palette.edgeLabelText}" font-size="11" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(ev.text.slice(0, 34))}</text>`
      );
    }
  });

  return {
    ok: true,
    kind: "sequence",
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${parts.join("")}</svg>`,
    width,
    height,
  };
}

// ============================================================================
// 3. State / Pie / Mindmap / Class / ER / Timeline Renderers
// ============================================================================

function parseStateDiagram(lines: string[], palette: Palette, uid: string): MermaidRenderOutcome {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  let startCount = 0;
  let endCount = 0;

  const ensureState = (id: string, label?: string, shape: FlowNodeShape = "round") => {
    const prev = nodes.get(id);
    if (!prev) {
      nodes.set(id, { id, label: label ?? id, shape, subgraphIds: [] });
    } else if (label) {
      prev.label = label;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%") || /^direction\b/i.test(line)) continue;
    const aliasMatch = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.\u4e00-\u9fff-]+)$/.exec(line);
    if (aliasMatch) {
      ensureState(aliasMatch[2], aliasMatch[1], "round");
      continue;
    }
    const transMatch =
      /^(\[\*\]|[A-Za-z0-9_.\u4e00-\u9fff-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.\u4e00-\u9fff-]+)(?:\s*:\s*(.*))?$/.exec(
        line
      );
    if (transMatch) {
      let from = transMatch[1];
      let to = transMatch[2];
      if (from === "[*]") {
        from = `__start_${startCount++}`;
        ensureState(from, "", "start_dot");
      } else {
        ensureState(from);
      }
      if (to === "[*]") {
        to = `__end_${endCount++}`;
        ensureState(to, "", "end_dot");
      } else {
        ensureState(to);
      }
      edges.push({
        from,
        to,
        label: transMatch[3]?.trim() || undefined,
        style: "solid",
        arrow: true,
      });
    }
  }

  return renderFlowLayoutSvg(nodes, edges, [], "TD", palette, "state", uid);
}

function parsePieDiagram(lines: string[], headerLine: string, palette: Palette): MermaidRenderOutcome {
  let title = headerLine.replace(/^pie\s*(?:showData\s*)?(?:title\s+)?/i, "").trim();
  const entries: Array<{ label: string; value: number }> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;
    if (/^title\s+/i.test(line)) {
      title = line.replace(/^title\s+/i, "").trim();
      continue;
    }
    const m = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line);
    if (m) {
      const val = Number.parseFloat(m[2]);
      if (Number.isFinite(val) && val > 0) {
        entries.push({ label: m[1].trim(), value: val });
      }
    }
  }

  if (entries.length === 0) return { ok: false, reason: "empty_pie" };
  const total = entries.reduce((s, e) => s + e.value, 0);
  const maxLegendW = Math.max(...entries.map((e) => measureTextWidth(`${e.label} (100.0%)`, 11.5)), 120);
  const cx = 116;
  const cy = title ? 140 : 120;
  const r = 82;
  const width = Math.max(420, Math.min(640, 240 + maxLegendW + 24));
  const height = Math.max(cy + r + 26, (title ? 58 : 34) + entries.length * 24 + 20);

  const parts: string[] = [];
  if (title) {
    parts.push(
      `<text x="${width / 2}" y="22" text-anchor="middle" fill="${palette.nodeText}" font-size="13.5" font-weight="700" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(title)}</text>`
    );
  }

  let angle = -Math.PI / 2;
  entries.forEach((e, idx) => {
    const frac = e.value / total;
    const sweep = frac * Math.PI * 2;
    const color = palette.series[idx % palette.series.length];
    if (entries.length === 1 || frac >= 0.999) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}"/>`);
    } else if (frac > 0.0005) {
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(angle + sweep);
      const y2 = cy + r * Math.sin(angle + sweep);
      const large = sweep > Math.PI ? 1 : 0;
      parts.push(
        `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${color}" stroke="${palette.edgeLabelBg}" stroke-width="1.5"/>`
      );
    }
    angle += sweep;

    const ly = (title ? 58 : 34) + idx * 24;
    const pct = `${(frac * 100).toFixed(1)}%`;
    parts.push(
      `<rect x="224" y="${ly - 6}" width="11" height="11" rx="3" fill="${color}"/><text x="242" y="${ly}" dominant-baseline="central" fill="${palette.nodeText}" font-size="11.5" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(e.label)} (${pct})</text>`
    );
  });

  return {
    ok: true,
    kind: "pie",
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${parts.join("")}</svg>`,
    width,
    height,
  };
}

function parseMindmap(lines: string[], palette: Palette, uid: string): MermaidRenderOutcome {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const stack: Array<{ indent: number; id: string }> = [];
  let seq = 0;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("%%")) continue;
    const indent = rawLine.search(/\S/);
    const clean = rawLine
      .trim()
      .replace(/^(?:root)?(?:\(\(|\(\[|\[|\(|\{\{)/, "")
      .replace(/(?:\)\)|\]\)|\]|\)|\}\})$/, "")
      .trim();
    if (!clean) continue;

    const id = `mm_${seq++}`;
    nodes.set(id, { id, label: clean, shape: seq === 1 ? "stadium" : "round", subgraphIds: [] });
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length > 0) {
      edges.push({ from: stack[stack.length - 1].id, to: id, style: "solid", arrow: false });
    }
    stack.push({ indent, id });
  }

  return renderFlowLayoutSvg(nodes, edges, [], "LR", palette, "mindmap", uid);
}

function parseClassOrErDiagram(
  lines: string[],
  palette: Palette,
  kind: "class" | "er",
  uid: string
): MermaidRenderOutcome {
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const ensure = (id: string, label?: string) => {
    const clean = stripQuotes(id);
    if (!clean) return;
    if (!nodes.has(clean)) {
      nodes.set(clean, { id: clean, label: label ?? clean, shape: "rect", subgraphIds: [] });
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%") || line === "{" || line === "}") continue;
    const classDecl = /^class\s+([A-Za-z0-9_.\u4e00-\u9fff-]+)/.exec(line);
    if (classDecl) {
      ensure(classDecl[1]);
      continue;
    }
    const relRe =
      kind === "er"
        ? /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s+([|o}{]+(?:\.\.|--)[|o}{]+)\s+([A-Za-z0-9_.\u4e00-\u9fff-]+)(?:\s*:\s*(.*))?$/
        : /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*(<\|--|--\|>|<\|\.\.|\.\.\|>|\*--|o--|-->|\.\.>|--)\s*([A-Za-z0-9_.\u4e00-\u9fff-]+)(?:\s*:\s*(.*))?$/;
    const m = relRe.exec(line);
    if (m) {
      ensure(m[1]);
      ensure(m[3]);
      edges.push({
        from: m[1],
        to: m[3],
        label: m[4] ? stripQuotes(m[4]) : kind === "er" ? m[2] : undefined,
        style: m[2].includes("..") ? "dashed" : "solid",
        arrow: kind === "class" && (m[2].includes(">") || m[2].includes("<")),
      });
    }
  }

  return renderFlowLayoutSvg(nodes, edges, [], "TD", palette, kind, uid);
}

function parseTimeline(lines: string[], palette: Palette): MermaidRenderOutcome {
  let title = "";
  const items: Array<{ period: string; detail: string }> = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("%%")) continue;
    if (/^title\s+/i.test(line)) {
      title = line.replace(/^title\s+/i, "").trim();
      continue;
    }
    if (/^section\s+/i.test(line)) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      items.push({
        period: line.slice(0, colonIdx).trim(),
        detail: line.slice(colonIdx + 1).trim(),
      });
    }
  }
  if (items.length === 0) return { ok: false, reason: "empty_timeline" };

  const cardW = 144;
  const gap = 18;
  const padX = 24;
  const width = Math.max(320, padX * 2 + items.length * cardW + Math.max(0, items.length - 1) * gap);
  const topOffset = title ? 44 : 22;
  const axisY = topOffset + 42;
  const height = axisY + 86;

  const parts: string[] = [];
  if (title) {
    parts.push(
      `<text x="${width / 2}" y="22" text-anchor="middle" fill="${palette.nodeText}" font-size="13.5" font-weight="700" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(title)}</text>`
    );
  }
  parts.push(
    `<line x1="${padX}" y1="${axisY}" x2="${width - padX}" y2="${axisY}" stroke="${palette.accentStroke}" stroke-width="2.2"/>`
  );

  items.forEach((item, idx) => {
    const x = padX + idx * (cardW + gap) + cardW / 2;
    const color = palette.series[idx % palette.series.length];
    parts.push(`<circle cx="${x}" cy="${axisY}" r="6" fill="${color}" stroke="${palette.edgeLabelBg}" stroke-width="2"/>`);
    parts.push(
      `<text x="${x}" y="${axisY - 16}" text-anchor="middle" fill="${palette.nodeText}" font-size="11.5" font-weight="700" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,PingFang SC,sans-serif">${esc(item.period.slice(0, 18))}</text>`
    );
    parts.push(
      `<rect x="${x - cardW / 2}" y="${axisY + 14}" width="${cardW}" height="52" rx="10" fill="${palette.nodeFill}" stroke="${color}" stroke-width="1.3"/>${renderMultilineSvgText(x, axisY + 40, wrapLines(item.detail, 16), palette.nodeText, 11, "500")}`
    );
  });

  return {
    ok: true,
    kind: "timeline",
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">${parts.join("")}</svg>`,
    width,
    height,
  };
}

export function renderMermaidOffline(
  source: string,
  options?: { theme?: "light" | "dark"; instanceId?: string }
): MermaidRenderOutcome {
  if (!source || typeof source !== "string") return { ok: false, reason: "empty_source" };
  if (source.length > MAX_SOURCE_CHARS) return { ok: false, reason: "source_too_large" };

  const uid =
    (options?.instanceId || `m${++renderSeq}`).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24) || "m0";
  const palette = options?.theme === "dark" ? DARK_PALETTE : LIGHT_PALETTE;
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const contentLines: string[] = [];
  for (const l of rawLines) {
    const t = l.trim();
    if (!t || t.startsWith("%%")) continue;
    contentLines.push(l);
  }
  if (contentLines.length === 0) return { ok: false, reason: "empty_source" };

  const header = contentLines[0].trim();
  const rest = contentLines.slice(1);

  if (/^(?:flowchart|graph)\b/i.test(header)) {
    return parseFlowchart(rest, header, palette, uid);
  }
  if (/^sequenceDiagram\b/i.test(header)) {
    return parseSequenceDiagram(rest, palette, uid);
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(header)) {
    return parseStateDiagram(rest, palette, uid);
  }
  if (/^pie\b/i.test(header)) {
    return parsePieDiagram(rest, header, palette);
  }
  if (/^mindmap\b/i.test(header)) {
    return parseMindmap(rest, palette, uid);
  }
  if (/^classDiagram\b/i.test(header)) {
    return parseClassOrErDiagram(rest, palette, "class", uid);
  }
  if (/^erDiagram\b/i.test(header)) {
    return parseClassOrErDiagram(rest, palette, "er", uid);
  }
  if (/^(?:timeline|gantt)\b/i.test(header)) {
    return parseTimeline(rest, palette);
  }

  return { ok: false, reason: `unsupported_header:${header.slice(0, 32)}` };
}
