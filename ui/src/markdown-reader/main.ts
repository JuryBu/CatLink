import {
  parseMarkdown,
  type InlineNode,
  type MarkdownBlock,
  type TableAlign,
} from "../utils/markdownParser";
import { renderLatexToHtml } from "../utils/katexLoader";
import "./styles.css";

interface MarkdownReaderPayload {
  title: string;
  markdown: string;
  darkTheme?: boolean;
  truncated?: boolean;
  truncatedHint?: string;
  encoding?: string;
  bytes?: number;
}

interface PendingMathJob {
  el: HTMLElement;
  expr: string;
  displayMode: boolean;
}

interface TocEntry {
  id: string;
  level: number;
  text: string;
  slug: string;
  children: InlineNode[];
}

function normalizeAnchorSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[`*_~()（）【】[\]《》「」"'.,:;!?，。：；！？·↔→←—–]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

declare global {
  interface Window {
    __CATLINK_MD_PAYLOAD__?: MarkdownReaderPayload;
  }
}

function formatReadableBytes(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

function extractPlainText(nodes: InlineNode[]): string {
  let out = "";
  for (const n of nodes) {
    switch (n.type) {
      case "text":
      case "code":
        out += n.text;
        break;
      case "math_inline":
        out += n.content;
        break;
      case "bold":
      case "italic":
      case "strike":
        out += extractPlainText(n.children);
        break;
      case "link":
      case "anchor_link":
        out += n.label;
        break;
      case "image":
        out += n.alt || "图片";
        break;
      case "local_file_ref":
        out += n.label || n.basename;
        break;
      case "br":
        out += " ";
        break;
    }
  }
  return out.trim();
}

function applyAlignment(el: HTMLElement, align: TableAlign): void {
  if (align === "center") el.style.textAlign = "center";
  else if (align === "right") el.style.textAlign = "right";
  else el.style.textAlign = "left";
}

function appendInlineNodes(
  parent: HTMLElement,
  nodes: InlineNode[],
  mathJobs: PendingMathJob[],
  asBlockContainer: boolean,
  allowInteractive = true
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "text":
        parent.appendChild(document.createTextNode(node.text));
        break;

      case "br":
        parent.appendChild(document.createElement("br"));
        break;

      case "code": {
        const code = document.createElement("code");
        code.className = "inline-code";
        code.textContent = node.text;
        parent.appendChild(code);
        break;
      }

      case "math_inline": {
        const isDisplay = asBlockContainer && allowInteractive && Boolean(node.display);
        const span = document.createElement(isDisplay ? "div" : "span");
        span.className = isDisplay
          ? "md-math-block math-pending"
          : "md-math-inline math-pending";
        span.textContent = isDisplay ? `$$${node.content}$$` : `$${node.content}$`;
        parent.appendChild(span);
        mathJobs.push({ el: span, expr: node.content, displayMode: isDisplay });
        break;
      }

      case "bold": {
        const strong = document.createElement("strong");
        appendInlineNodes(strong, node.children, mathJobs, false, allowInteractive);
        parent.appendChild(strong);
        break;
      }

      case "italic": {
        const em = document.createElement("em");
        appendInlineNodes(em, node.children, mathJobs, false, allowInteractive);
        parent.appendChild(em);
        break;
      }

      case "strike": {
        const del = document.createElement("del");
        appendInlineNodes(del, node.children, mathJobs, false, allowInteractive);
        parent.appendChild(del);
        break;
      }

      case "link": {
        // Only render clickable https:// anchors when interactive (matches Android shouldOverrideUrlLoading)
        if (allowInteractive && /^https:\/\//i.test(node.href)) {
          const a = document.createElement("a");
          a.className = "md-link";
          a.href = node.href;
          a.rel = "noopener noreferrer";
          a.textContent = node.label || node.href;
          parent.appendChild(a);
        } else {
          const span = document.createElement("span");
          if (allowInteractive) span.className = "md-link";
          span.textContent = node.label || node.href;
          parent.appendChild(span);
        }
        break;
      }

      case "anchor_link": {
        if (allowInteractive) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "md-anchor-link";
          btn.dataset.anchorTarget = node.anchor;
          btn.textContent = node.label || node.anchor;
          parent.appendChild(btn);
        } else {
          parent.appendChild(document.createTextNode(node.label || node.anchor));
        }
        break;
      }

      case "image": {
        // Offline strict sandbox blocks remote image fetches; show a clean figure card instead of broken icon
        if (asBlockContainer) {
          parent.appendChild(createFigureRefCard(node.alt || "外链图片", node.src, "图"));
        } else {
          const inlineTag = document.createElement("span");
          inlineTag.className = "inline-code";
          inlineTag.textContent = `[图片: ${node.alt || node.src}]`;
          parent.appendChild(inlineTag);
        }
        break;
      }

      case "local_file_ref": {
        const badge = node.mediaKind === "image" ? "图" : "件";
        if (asBlockContainer) {
          parent.appendChild(createFigureRefCard(node.label || node.basename, node.decodedPath, badge));
        } else {
          const inlineTag = document.createElement("span");
          inlineTag.className = "inline-code";
          inlineTag.textContent = `[${badge}: ${node.label || node.basename}]`;
          parent.appendChild(inlineTag);
        }
        break;
      }
    }
  }
}

function createFigureRefCard(title: string, pathText: string, iconGlyph: string): HTMLElement {
  const card = document.createElement("div");
  card.className = "figure-ref-card";

  const icon = document.createElement("div");
  icon.className = "figure-ref-icon";
  icon.textContent = iconGlyph;
  card.appendChild(icon);

  const body = document.createElement("div");
  body.className = "figure-ref-body";

  const titleEl = document.createElement("div");
  titleEl.className = "figure-ref-title";
  titleEl.textContent = title;
  body.appendChild(titleEl);

  if (pathText && pathText !== title) {
    const pathEl = document.createElement("div");
    pathEl.className = "figure-ref-path";
    pathEl.textContent = pathText;
    body.appendChild(pathEl);
  }

  card.appendChild(body);
  return card;
}

function buildBlockElement(
  block: MarkdownBlock,
  idx: number,
  mathJobs: PendingMathJob[],
  toc: TocEntry[]
): HTMLElement {
  switch (block.type) {
    case "heading": {
      const tag = `h${Math.min(6, Math.max(1, block.level))}` as
        | "h1"
        | "h2"
        | "h3"
        | "h4"
        | "h5"
        | "h6";
      const h = document.createElement(tag);
      const id = `sec-${idx}`;
      h.id = id;
      appendInlineNodes(h, block.children, mathJobs, false);
      const plain = extractPlainText(block.children);
      if (plain) {
        toc.push({
          id,
          level: block.level,
          text: plain,
          slug: normalizeAnchorSlug(plain),
          children: block.children,
        });
      }
      return h;
    }

    case "hr":
      return document.createElement("hr");

    case "paragraph": {
      const onlyFigure =
        block.children.length === 1 &&
        (block.children[0].type === "local_file_ref" || block.children[0].type === "image");
      if (onlyFigure) {
        const wrap = document.createElement("div");
        appendInlineNodes(wrap, block.children, mathJobs, true);
        return wrap;
      }
      const p = document.createElement("p");
      appendInlineNodes(p, block.children, mathJobs, true);
      return p;
    }

    case "math_block": {
      const div = document.createElement("div");
      div.className = "md-math-block math-pending";
      div.textContent = block.content;
      mathJobs.push({ el: div, expr: block.content, displayMode: true });
      return div;
    }

    case "code": {
      const card = document.createElement("div");
      card.className = "code-card";
      const head = document.createElement("div");
      head.className = "code-card-head";
      head.textContent = block.lang || "code";
      card.appendChild(head);

      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = block.content;
      pre.appendChild(code);
      card.appendChild(pre);
      return card;
    }

    case "blockquote": {
      const first = block.children[0];
      if (first && first.type === "text") {
        const alertMatch = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(first.text);
        if (alertMatch) {
          const labels: Record<string, string> = {
            note: "说明",
            tip: "建议",
            important: "重要",
            warning: "注意",
            caution: "高风险提醒",
          };
          const toneKey = alertMatch[1].toLowerCase();
          const restFirst = first.text.slice(alertMatch[0].length);
          const restNodes: InlineNode[] = restFirst
            ? [{ type: "text", text: restFirst }, ...block.children.slice(1)]
            : [...block.children.slice(1)];
          while (restNodes.length > 0 && restNodes[0].type === "br") {
            restNodes.shift();
          }
          const card = document.createElement("div");
          card.className = "callout-card";
          const titleEl = document.createElement("div");
          titleEl.className = "callout-title";
          titleEl.textContent = labels[toneKey] || "提示";
          card.appendChild(titleEl);
          const contentEl = document.createElement("div");
          appendInlineNodes(contentEl, restNodes, mathJobs, true);
          card.appendChild(contentEl);
          return card;
        }
      }
      const bq = document.createElement("blockquote");
      appendInlineNodes(bq, block.children, mathJobs, true);
      return bq;
    }

    case "list": {
      const listEl = document.createElement(block.ordered ? "ol" : "ul");
      if (block.ordered && block.start !== 1) {
        (listEl as HTMLOListElement).start = block.start;
      }
      block.items.forEach((itemNodes, itemIdx) => {
        const li = document.createElement("li");
        const meta = block.itemMeta?.[itemIdx];
        const indentPx = meta && meta.indent > 0 ? Math.min(4, meta.indent) * 16 : 0;
        if (meta && typeof meta.checked === "boolean") {
          li.className = "task-item";
          li.style.marginLeft = `${indentPx - 18}px`;
          const box = document.createElement("span");
          box.className = meta.checked ? "task-box checked" : "task-box";
          box.textContent = meta.checked ? "✓" : "";
          li.appendChild(box);
          const textWrap = document.createElement("span");
          textWrap.style.minWidth = "0";
          textWrap.style.flex = "1";
          appendInlineNodes(textWrap, itemNodes, mathJobs, false);
          li.appendChild(textWrap);
        } else {
          if (indentPx > 0) {
            li.style.marginLeft = `${indentPx}px`;
          }
          appendInlineNodes(li, itemNodes, mathJobs, false);
        }
        listEl.appendChild(li);
      });
      return listEl;
    }

    case "table": {
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      const table = document.createElement("table");

      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      block.headers.forEach((cellNodes, cIdx) => {
        const th = document.createElement("th");
        applyAlignment(th, block.alignments[cIdx] ?? null);
        appendInlineNodes(th, cellNodes, mathJobs, false);
        headRow.appendChild(th);
      });
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      block.rows.forEach((row) => {
        const tr = document.createElement("tr");
        row.forEach((cellNodes, cIdx) => {
          const td = document.createElement("td");
          applyAlignment(td, block.alignments[cIdx] ?? null);
          appendInlineNodes(td, cellNodes, mathJobs, false);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      wrap.appendChild(table);
      return wrap;
    }
  }
}

function renderOneMathJob(job: PendingMathJob): void {
  const html = renderLatexToHtml(job.expr, job.displayMode);
  job.el.classList.remove("math-pending");
  if (html) {
    // Safe: generated locally offline by KaTeX with `trust: false` and `maxExpand: 200`
    job.el.innerHTML = html;
  }
}

function scheduleIncrementalMath(
  jobs: PendingMathJob[],
  progressTrack: HTMLElement,
  progressFill: HTMLElement,
  statusPill: HTMLElement
): void {
  const total = jobs.length;
  if (total === 0) {
    progressTrack.style.opacity = "0";
    return;
  }

  let cursor = 0;
  // Render initial visible batch synchronously so first screen formulas appear immediately
  const initialCount = Math.min(total, 48);
  for (; cursor < initialCount; cursor++) {
    renderOneMathJob(jobs[cursor]);
  }

  if (cursor >= total) {
    progressTrack.style.opacity = "0";
    statusPill.textContent = `${total} 处公式`;
    return;
  }

  const pump = () => {
    const start = performance.now();
    // Stay within ~12ms frame budget for buttery smooth 60/120fps scrolling on huge papers
    while (cursor < total && performance.now() - start < 12) {
      renderOneMathJob(jobs[cursor]);
      cursor += 1;
    }
    const pct = Math.min(100, Math.round((cursor / total) * 100));
    progressFill.style.width = `${pct}%`;
    if (cursor < total) {
      statusPill.textContent = `排版公式 ${cursor}/${total}`;
      requestAnimationFrame(pump);
    } else {
      statusPill.textContent = `${total} 处公式`;
      window.setTimeout(() => {
        progressTrack.style.opacity = "0";
      }, 220);
    }
  };

  progressFill.style.width = `${Math.round((cursor / total) * 100)}%`;
  statusPill.textContent = `排版公式 ${cursor}/${total}`;
  requestAnimationFrame(pump);
}

async function loadPayload(): Promise<MarkdownReaderPayload> {
  if (window.__CATLINK_MD_PAYLOAD__) {
    return window.__CATLINK_MD_PAYLOAD__;
  }
  const resp = await fetch("./payload.json", { cache: "no-store" });
  if (!resp.ok) {
    throw new Error(`加载文档数据失败 (HTTP ${resp.status})`);
  }
  return (await resp.json()) as MarkdownReaderPayload;
}

function mountReader(payload: MarkdownReaderPayload): void {
  const root = document.getElementById("reader-root");
  if (!root) return;

  const isDark =
    typeof payload.darkTheme === "boolean"
      ? payload.darkTheme
      : window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  document.documentElement.classList.toggle("dark", isDark);
  document.title = payload.title || "Markdown 预览";

  const blocks = parseMarkdown(payload.markdown || "");
  const mathJobs: PendingMathJob[] = [];
  const toc: TocEntry[] = [];

  const mdContainer = document.createElement("main");
  mdContainer.className = "md-body";
  const frag = document.createDocumentFragment();
  blocks.forEach((b, idx) => {
    frag.appendChild(buildBlockElement(b, idx, mathJobs, toc));
  });
  mdContainer.appendChild(frag);

  // Sticky lightweight toolbar
  const toolbar = document.createElement("div");
  toolbar.className = "reader-toolbar";

  const leftGroup = document.createElement("div");
  leftGroup.className = "toolbar-group";

  const rightGroup = document.createElement("div");
  rightGroup.className = "toolbar-group";

  let showSource = false;
  let fontSize = 15;

  // TOC drawer elements (only created when document has >= 2 headings)
  let tocScrim: HTMLElement | null = null;
  if (toc.length >= 2) {
    const tocBtn = document.createElement("button");
    tocBtn.type = "button";
    tocBtn.className = "tb-btn";
    tocBtn.textContent = `目录 (${toc.length})`;

    tocScrim = document.createElement("div");
    tocScrim.className = "toc-scrim";
    tocScrim.addEventListener("click", (e) => {
      if (e.target === tocScrim) {
        tocScrim?.classList.remove("open");
      }
    });

    const sheet = document.createElement("div");
    sheet.className = "toc-sheet";

    const header = document.createElement("div");
    header.className = "toc-header";
    const headTitle = document.createElement("span");
    headTitle.textContent = `文档目录 · 共 ${toc.length} 节`;
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tb-btn";
    closeBtn.textContent = "关闭";
    closeBtn.addEventListener("click", () => tocScrim?.classList.remove("open"));
    header.appendChild(headTitle);
    header.appendChild(closeBtn);
    sheet.appendChild(header);

    const list = document.createElement("div");
    list.className = "toc-list";
    const tocMathJobs: PendingMathJob[] = [];
    for (const item of toc) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `toc-item lvl-${Math.min(6, Math.max(1, item.level))}`;
      // Strictly non-interactive inside <button> so links/anchors never nest illegal controls
      appendInlineNodes(btn, item.children, tocMathJobs, false, false);
      btn.addEventListener("click", () => {
        tocScrim?.classList.remove("open");
        if (showSource) {
          setSourceMode(false);
        }
        const target = document.getElementById(item.id);
        target?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      list.appendChild(btn);
    }
    // Render formulas inside TOC headings immediately so TOC never shows raw LaTeX
    for (const job of tocMathJobs) {
      renderOneMathJob(job);
    }
    sheet.appendChild(list);
    tocScrim.appendChild(sheet);

    tocBtn.addEventListener("click", () => {
      tocScrim?.classList.add("open");
    });
    leftGroup.appendChild(tocBtn);
  }

  // Wire in-document `#anchor` link buttons to smoothly jump to matching headings
  mdContainer.addEventListener("click", (ev) => {
    const targetEl = (ev.target as HTMLElement | null)?.closest?.(
      "button.md-anchor-link"
    ) as HTMLButtonElement | null;
    if (!targetEl) return;
    const rawAnchor = targetEl.dataset.anchorTarget || "";
    const normAnchor = normalizeAnchorSlug(rawAnchor);
    if (!normAnchor) return;
    const exact =
      toc.find((t) => t.slug.length > 0 && t.slug === normAnchor) ||
      toc.find(
        (t) =>
          t.slug.length > 0 &&
          (t.slug.includes(normAnchor) || normAnchor.includes(t.slug))
      );
    if (exact) {
      document.getElementById(exact.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  });

  const modeBtn = document.createElement("button");
  modeBtn.type = "button";
  modeBtn.className = "tb-btn";
  modeBtn.textContent = "源码";
  leftGroup.appendChild(modeBtn);

  const statusPill = document.createElement("span");
  statusPill.className = "tb-pill-status";
  leftGroup.appendChild(statusPill);

  const zoomOutBtn = document.createElement("button");
  zoomOutBtn.type = "button";
  zoomOutBtn.className = "tb-btn";
  zoomOutBtn.textContent = "A-";
  zoomOutBtn.setAttribute("aria-label", "缩小字号");

  const zoomInBtn = document.createElement("button");
  zoomInBtn.type = "button";
  zoomInBtn.className = "tb-btn";
  zoomInBtn.textContent = "A+";
  zoomInBtn.setAttribute("aria-label", "放大字号");

  const updateFontSize = (next: number) => {
    fontSize = Math.max(13, Math.min(21, next));
    document.documentElement.style.setProperty("--font-size", `${fontSize}px`);
    zoomOutBtn.disabled = fontSize <= 13;
    zoomInBtn.disabled = fontSize >= 21;
  };
  zoomOutBtn.addEventListener("click", () => updateFontSize(fontSize - 1));
  zoomInBtn.addEventListener("click", () => updateFontSize(fontSize + 1));

  rightGroup.appendChild(zoomOutBtn);
  rightGroup.appendChild(zoomInBtn);
  toolbar.appendChild(leftGroup);
  toolbar.appendChild(rightGroup);

  const progressTrack = document.createElement("div");
  progressTrack.className = "math-progress-track";
  const progressFill = document.createElement("div");
  progressFill.className = "math-progress-fill";
  progressTrack.appendChild(progressFill);

  const page = document.createElement("div");
  page.className = "reader-page";

  const docHead = document.createElement("div");
  docHead.className = "doc-head";
  const docTitle = document.createElement("h1");
  docTitle.className = "doc-title";
  docTitle.textContent = payload.title || "Markdown 文档";
  const docMeta = document.createElement("div");
  docMeta.className = "doc-meta";
  const metaParts = ["Markdown 渲染预览"];
  const sizeStr = formatReadableBytes(payload.bytes);
  if (sizeStr) metaParts.push(sizeStr);
  if (payload.encoding && payload.encoding !== "UTF-8") metaParts.push(payload.encoding);
  docMeta.textContent = metaParts.join(" · ");
  docHead.appendChild(docTitle);
  docHead.appendChild(docMeta);
  page.appendChild(docHead);

  if (payload.truncated) {
    const banner = document.createElement("div");
    banner.className = "doc-banner";
    banner.textContent =
      payload.truncatedHint ||
      "文件超过 4 MB，当前仅预览前段内容；可点右上角「外部」用其他应用查看全文。";
    page.appendChild(banner);
  }

  let rawSourceEl: HTMLPreElement | null = null;
  const setSourceMode = (next: boolean) => {
    showSource = next;
    modeBtn.textContent = showSource ? "预览" : "源码";
    modeBtn.classList.toggle("active", showSource);
    if (showSource) {
      if (!rawSourceEl) {
        rawSourceEl = document.createElement("pre");
        rawSourceEl.className = "raw-source-pre";
        rawSourceEl.textContent = payload.markdown || "";
      }
      mdContainer.style.display = "none";
      if (!rawSourceEl.parentElement) {
        page.appendChild(rawSourceEl);
      }
      rawSourceEl.style.display = "block";
    } else {
      if (rawSourceEl) rawSourceEl.style.display = "none";
      mdContainer.style.display = "block";
    }
  };
  modeBtn.addEventListener("click", () => setSourceMode(!showSource));

  page.appendChild(mdContainer);

  root.replaceChildren(toolbar, progressTrack, page);
  if (tocScrim) {
    root.appendChild(tocScrim);
  }

  scheduleIncrementalMath(mathJobs, progressTrack, progressFill, statusPill);
}

void loadPayload()
  .then(mountReader)
  .catch((err) => {
    const root = document.getElementById("reader-root");
    if (!root) return;
    const box = document.createElement("div");
    box.className = "reader-page";
    const errDiv = document.createElement("div");
    errDiv.className = "reader-error";
    errDiv.textContent =
      err instanceof Error ? `Markdown 预览加载失败：${err.message}` : "Markdown 预览加载失败";
    box.appendChild(errDiv);
    root.replaceChildren(box);
  });
