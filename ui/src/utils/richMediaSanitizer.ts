/**
 * Security sanitizers and lightweight parsers for CatLink rich agent widgets:
 * 1. Sandboxed HTML widget wrapper (comment-safe strict offline-first CSP + safe tail auto-resize).
 * 2. Strict allowlist SVG sanitizer (defense-in-depth; UI also renders SVG via `<img src="blob:...">`).
 * 3. Safe ANSI SGR 16/256/24-bit color parser (including ITU T.416 colon forms, zero innerHTML).
 */

export interface PreparedWidgetHtml {
  html: string;
  hasExternalResources: boolean;
  externalHosts: string[];
}

export interface PrepareWidgetHtmlOptions {
  resizeToken?: string;
  allowExternalResources?: boolean;
  themeMode?: "light" | "dark";
  /** Disable postMessage resize helper (e.g. standalone fullscreen modal/activity) */
  disableResizeHelper?: boolean;
}

export const STRICT_WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'unsafe-inline' data: blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; worker-src blob: data:; connect-src data: blob:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

export const EXTERNAL_OPT_IN_WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob: data: https:; style-src 'unsafe-inline' data: blob: https:; img-src data: blob: https:; font-src data: blob: https:; media-src data: blob: https:; worker-src blob: data:; connect-src data: blob: https:; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

const EXTERNAL_RESOURCE_RE =
  /(?:<(?:script|img|link|source|audio|video)\b[^>]*(?:\b(?:src|href)\s*=\s*["']?(https?:\/\/[^"'\s>]+))|import\s+(?:[^"']*from\s+)?["'](https?:\/\/[^"']+)["']|url\(\s*["']?(https?:\/\/[^"')\s]+))/gi;

export function detectExternalHtmlResources(rawHtml: string): string[] {
  if (!rawHtml) return [];
  const hosts = new Set<string>();
  const re = new RegExp(EXTERNAL_RESOURCE_RE.source, "gi");
  let match: RegExpExecArray | null;
  let guard = 0;
  while ((match = re.exec(rawHtml)) !== null && guard < 40) {
    guard += 1;
    const rawUrl = match[1] || match[2] || match[3] || "";
    if (!rawUrl) continue;
    try {
      const u = new URL(rawUrl);
      if (u.hostname) hosts.add(u.hostname.toLowerCase());
    } catch {
      // ignore malformed URL
    }
  }
  return Array.from(hosts);
}

function escapeHtmlAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function buildAutoResizeScript(safeToken: string): string {
  // Uses scrollY-compensated child bounding box and locks against 100vh positive-feedback loops.
  return `<script data-catlink-sandbox-helper="1">(function(){var t=${JSON.stringify(safeToken)};var last=0;var sends=0;var timer=null;function measure(){try{if(sends>=18)return;var b=document.body;if(!b)return;var sy=window.scrollY||0;var vh=window.innerHeight||0;var h=0;var kids=b.children;for(var i=0;i<kids.length;i++){var el=kids[i];if(el.tagName==="SCRIPT"||el.tagName==="STYLE")continue;var r=el.getBoundingClientRect();if(r&&r.height>0){var bot=r.bottom+sy;if(bot>h)h=bot;}}var cs=window.getComputedStyle(b);var pb=parseFloat(cs&&cs.paddingBottom||"0")||0;var contentH=Math.ceil(h+pb);if(contentH<=0)contentH=Math.ceil(b.offsetHeight||0);if(vh>0&&Math.abs(contentH-vh)<=2&&last>0)return;var clamped=Math.min(540,Math.max(120,contentH));if(clamped>0&&Math.abs(clamped-last)>=8){last=clamped;sends++;window.parent&&window.parent.postMessage({type:"catlink_widget_resize",token:t,height:clamped},"*");}}catch(_e){}}function sched(){if(timer)clearTimeout(timer);timer=setTimeout(measure,110);}window.addEventListener("load",function(){measure();setTimeout(measure,260);setTimeout(measure,750);});window.addEventListener("resize",sched);try{if(typeof ResizeObserver==="function"){var ro=new ResizeObserver(sched);if(document.body)ro.observe(document.body);}}catch(_e){}try{if(typeof MutationObserver==="function"){var mo=new MutationObserver(sched);if(document.body)mo.observe(document.body,{childList:true,subtree:true});}}catch(_e){}sched();})();</script>`;
}

/**
 * Finds the end index of an HTML tag starting at `openIdx`, respecting quoted attribute values
 * so `title=">"` never truncates tag scanning prematurely.
 */
function findHtmlTagEnd(src: string, openIdx: number): number {
  let quote: string | null = null;
  for (let i = openIdx + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

/**
 * Scans raw HTML outside HTML comments (`<!-- ... -->`) and raw-text elements (`<script>`, `<style>`)
 * to:
 * 1. Strip `<base>` and caller-supplied `<meta http-equiv="content-security-policy">` tags safely;
 * 2. Locate the first real `<head>` / `<html>` / `<!doctype>` open-tag end for unbypassable CSP injection.
 */
function stripDangerousHeadTagsAndLocateCspSlot(rawHtml: string): {
  cleaned: string;
  hasFullDoc: boolean;
  cspInsertPos: number;
} {
  let out = "";
  let i = 0;
  let hasFullDoc = false;
  let firstHeadEnd = -1;
  let firstHtmlEnd = -1;
  let doctypeEnd = -1;

  while (i < rawHtml.length) {
    const lt = rawHtml.indexOf("<", i);
    if (lt < 0) {
      out += rawHtml.slice(i);
      break;
    }
    out += rawHtml.slice(i, lt);

    // Preserve HTML comments verbatim without letting comment text spoof <head>/<html>/<!doctype>
    if (rawHtml.startsWith("<!--", lt)) {
      const endComment = rawHtml.indexOf("-->", lt + 4);
      if (endComment < 0) {
        out += rawHtml.slice(lt);
        break;
      }
      out += rawHtml.slice(lt, endComment + 3);
      i = endComment + 3;
      continue;
    }

    const gt = findHtmlTagEnd(rawHtml, lt);
    if (gt < 0) {
      out += rawHtml.slice(lt);
      break;
    }

    const tag = rawHtml.slice(lt, gt + 1);
    const lowerTag = tag.toLowerCase();

    // Skip over raw <script>...</script> and <style>...</style> contents verbatim
    if (/^<(script|style)(?=[\s/>])/i.test(tag)) {
      const rawName = /^<([a-z]+)/i.exec(tag)![1].toLowerCase();
      const closeRe = new RegExp(`</${rawName}\\s*>`, "gi");
      closeRe.lastIndex = gt + 1;
      const cm = closeRe.exec(rawHtml);
      const blockEnd = cm ? cm.index + cm[0].length : rawHtml.length;
      out += rawHtml.slice(lt, blockEnd);
      i = blockEnd;
      continue;
    }

    // Strip `<base ...>` anywhere outside comments/scripts
    if (/^<base(?=[\s/>])/i.test(tag)) {
      i = gt + 1;
      continue;
    }

    // Strip any `<meta ... http-equiv="content-security-policy" ...>` (even with extra whitespace)
    if (
      /^<meta(?=[\s/>])/i.test(tag) &&
      /http-equiv\s*=\s*(?:"\s*content-security-policy\s*"|'\s*content-security-policy\s*'|content-security-policy\b)/i.test(
        lowerTag
      )
    ) {
      i = gt + 1;
      continue;
    }

    const outTagStart = out.length;
    out += tag;
    const outTagEnd = out.length;

    if (/^<!doctype\s+html\b/i.test(tag)) {
      hasFullDoc = true;
      if (doctypeEnd < 0) doctypeEnd = outTagEnd;
    } else if (/^<html(?=[\s/>])/i.test(tag)) {
      hasFullDoc = true;
      if (firstHtmlEnd < 0) firstHtmlEnd = outTagEnd;
    } else if (/^<head(?=[\s/>])/i.test(tag) && firstHeadEnd < 0) {
      firstHeadEnd = outTagEnd;
    } else if (firstHeadEnd < 0 && firstHtmlEnd < 0 && doctypeEnd < 0 && outTagStart === 0) {
      // Fragment starting with ordinary tag
    }

    i = gt + 1;
  }

  let cspInsertPos = 0;
  if (firstHeadEnd >= 0) {
    cspInsertPos = firstHeadEnd;
  } else if (firstHtmlEnd >= 0) {
    cspInsertPos = firstHtmlEnd;
  } else if (doctypeEnd >= 0) {
    cspInsertPos = doctypeEnd;
  }

  return { cleaned: out, hasFullDoc, cspInsertPos };
}

/**
 * Wraps raw HTML (full document or fragment) with an unbypassable CSP `<meta>` placed outside
 * comments/scripts, strips `<base>` and caller CSP tags, and appends the resize helper safely
 * at document tail (never corrupting `"</body>"` string literals inside caller `<script>` blocks).
 */
export function prepareSandboxedWidgetHtml(
  rawHtml: string,
  options: PrepareWidgetHtmlOptions
): PreparedWidgetHtml {
  const safeToken =
    String(options.resizeToken || "w")
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 64) || "w";
  const externalHosts = detectExternalHtmlResources(rawHtml);
  const csp = options.allowExternalResources ? EXTERNAL_OPT_IN_WIDGET_CSP : STRICT_WIDGET_CSP;

  const { cleaned, hasFullDoc, cspInsertPos } = stripDangerousHeadTagsAndLocateCspSlot(
    String(rawHtml || "")
  );

  const cspMeta = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(csp)}">`;
  const helperScript = options.disableResizeHelper ? "" : buildAutoResizeScript(safeToken);

  let finalHtml: string;
  if (!hasFullDoc) {
    const bg = options.themeMode === "dark" ? "#111827" : "#ffffff";
    const fg = options.themeMode === "dark" ? "#f3f4f6" : "#111827";
    finalHtml = `<!doctype html><html><head>${cspMeta}<style>html,body{margin:0;padding:12px;box-sizing:border-box;background:${bg};color:${fg};font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;overflow-x:auto;}</style></head><body>${cleaned}${helperScript}</body></html>`;
  } else {
    const withCsp =
      cleaned.slice(0, cspInsertPos) + cspMeta + cleaned.slice(cspInsertPos);
    // Appending helperScript at the very end of the HTML document is valid HTML5 (parser adopts
    // trailing <script> into <body>) and guarantees we NEVER split a `"</body>"` string inside user JS.
    finalHtml = helperScript ? `${withCsp}\n${helperScript}` : withCsp;
  }

  return {
    html: finalHtml,
    hasExternalResources: externalHosts.length > 0,
    externalHosts,
  };
}

// ============================================================================
// Defense-in-depth Strict Allowlist SVG Sanitizer
// (UI also renders SVG via `<img src="blob:...">` for kernel-level isolation)
// ============================================================================

const MAX_SVG_BYTES = 512 * 1024;

const ALLOWED_SVG_TAGS = new Set([
  "svg",
  "g",
  "defs",
  "symbol",
  "use",
  "title",
  "desc",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "textpath",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "pattern",
  "marker",
  "filter",
  "fegaussianblur",
  "feoffset",
  "feblend",
  "femerge",
  "femergenode",
  "fedropshadow",
  "fecolormatrix",
  "feflood",
  "fecomposite",
  "image",
]);

const STRIP_WITH_BODY_TAGS = [
  "script",
  "style",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "canvas",
  "handler",
  "form",
  "applet",
];

function decodeHtmlEntitiesBasic(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#([0-9]+);?/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n");
}

function decodeCssEscapes(css: string): string {
  return css
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/\\([^\r\n])/g, "$1");
}

function sanitizeSvgInlineStyle(css: string): string {
  const decoded = decodeCssEscapes(decodeHtmlEntitiesBasic(css));
  if (/url\s*\(\s*["']?\s*(?!#)|@import|expression\s*\(|behavior\s*:/i.test(decoded)) {
    return decoded
      .replace(/@import\b[^;]*;?/gi, "")
      .replace(/expression\s*\([^)]*\)/gi, "")
      .replace(/behavior\s*:[^;"]*/gi, "")
      .replace(/url\s*\(\s*["']?\s*(?!#)[^"')]*["']?\s*\)/gi, "none");
  }
  return decoded;
}

function isSafeSvgHref(val: string): boolean {
  const decoded = decodeHtmlEntitiesBasic(val).replace(/[\u0000-\u0020\u007f]/g, "");
  if (!decoded) return false;
  if (decoded.startsWith("#")) return /^#[A-Za-z_][A-Za-z0-9_.:-]*$/.test(decoded);
  if (/^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(decoded)) {
    return decoded.length <= 256 * 1024;
  }
  return false;
}

/**
 * Extracts and sanitizes a standalone `<svg>...</svg>` using a strict SVG element allowlist
 * (rebuilding every tag through quote-aware scanning to defeat tag recombination, slash-separated
 * attributes, entity-encoded protocols, CSS escape bypasses, and foreignObject/script injection).
 */
export function sanitizeSvgMarkup(rawSvg: string): string | null {
  if (!rawSvg || typeof rawSvg !== "string") return null;
  if (rawSvg.length > MAX_SVG_BYTES) return null;

  let working = rawSvg
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?(?:\[[\s\S]*?\]\s*)?>/gi, "")
    .replace(/<!ENTITY[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  // Fixed-point removal of dangerous paired containers (defeats nested tag recombination)
  for (let pass = 0; pass < 4; pass += 1) {
    const before = working;
    for (const tag of STRIP_WITH_BODY_TAGS) {
      working = working
        .replace(new RegExp(`<${tag}(?=[\\s/>])[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), "")
        .replace(new RegExp(`<${tag}(?=[\\s/>])[^>]*\\/?>`, "gi"), "");
    }
    if (working === before) break;
  }

  const startIdx = working.search(/<svg(?=[\s/>])/i);
  if (startIdx < 0) return null;
  const endRe = /<\/svg\s*>/gi;
  let lastEnd = -1;
  let em: RegExpExecArray | null;
  while ((em = endRe.exec(working)) !== null) {
    lastEnd = em.index + em[0].length;
  }
  if (lastEnd <= startIdx) return null;

  const slice = working.slice(startIdx, lastEnd);

  // Quote-aware tag-by-tag allowlist reconstruction
  let rebuilt = "";
  let cursor = 0;
  while (cursor < slice.length) {
    const lt = slice.indexOf("<", cursor);
    if (lt < 0) {
      rebuilt += slice.slice(cursor);
      break;
    }
    rebuilt += slice.slice(cursor, lt);
    const gt = findHtmlTagEnd(slice, lt);
    if (gt < 0) break;
    cursor = gt + 1;

    const rawTag = slice.slice(lt + 1, gt).trim();
    if (!rawTag || rawTag.startsWith("!") || rawTag.startsWith("?")) continue;

    // Closing tag
    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().split(/[\s/]/)[0] || "";
      if (ALLOWED_SVG_TAGS.has(closeName.toLowerCase())) {
        rebuilt += `</${closeName}>`;
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const inner = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:_-]*)/.exec(inner);
    if (!nameMatch) continue;
    const tagName = nameMatch[1];
    const lowerName = tagName.toLowerCase();
    if (!ALLOWED_SVG_TAGS.has(lowerName)) {
      continue;
    }

    // Parse attributes separated by whitespace OR `/` (defeats `<image/href=...>` bypass)
    const attrSrc = inner.slice(tagName.length).replace(/^[\s/]+/, "");
    const attrRe = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/g;
    const safeAttrs: string[] = [];
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(attrSrc)) !== null) {
      const attrName = am[1];
      const lowerAttr = attrName.toLowerCase();
      const attrVal = am[2] ?? am[3] ?? am[4] ?? "";
      const decodedVal = decodeHtmlEntitiesBasic(attrVal);

      if (lowerAttr.startsWith("on")) continue;
      if (lowerAttr === "srcdoc" || lowerAttr === "formaction" || lowerAttr === "action" || lowerAttr === "data") {
        continue;
      }

      if (lowerAttr === "href" || lowerAttr === "xlink:href" || lowerAttr === "src") {
        if (!isSafeSvgHref(attrVal)) continue;
        safeAttrs.push(`${attrName}="${escapeHtmlAttr(attrVal.trim())}"`);
        continue;
      }

      if (lowerAttr === "style") {
        const cleanStyle = sanitizeSvgInlineStyle(attrVal);
        if (cleanStyle.trim()) {
          safeAttrs.push(`style="${escapeHtmlAttr(cleanStyle)}"`);
        }
        continue;
      }

      if (/(?:javascript|vbscript)\s*:/i.test(decodedVal)) continue;
      if (/url\s*\(\s*["']?\s*(?!#)/i.test(decodeCssEscapes(decodedVal))) continue;

      safeAttrs.push(
        am[2] !== undefined || am[3] !== undefined || am[4] !== undefined
          ? `${attrName}="${escapeHtmlAttr(attrVal)}"`
          : attrName
      );
    }

    if (lowerName === "svg") {
      if (!safeAttrs.some((a) => /^xmlns=/i.test(a))) {
        safeAttrs.unshift('xmlns="http://www.w3.org/2000/svg"');
      }
      const vbAttr = safeAttrs.find((a) => /^viewBox=/i.test(a));
      const hasWidth = safeAttrs.some((a) => /^width=/i.test(a));
      const hasHeight = safeAttrs.some((a) => /^height=/i.test(a));
      if (!vbAttr) {
        const wAttr = safeAttrs.find((a) => /^width=/i.test(a));
        const hAttr = safeAttrs.find((a) => /^height=/i.test(a));
        const wNum = wAttr ? Number.parseFloat(wAttr.replace(/^width="([^"]*)"$/i, "$1")) : NaN;
        const hNum = hAttr ? Number.parseFloat(hAttr.replace(/^height="([^"]*)"$/i, "$1")) : NaN;
        if (Number.isFinite(wNum) && wNum > 0 && Number.isFinite(hNum) && hNum > 0) {
          safeAttrs.push(`viewBox="0 0 ${Math.round(wNum)} ${Math.round(hNum)}"`);
        }
      } else if (!hasWidth && !hasHeight) {
        const vbMatch = /^viewBox="[\s,]*-?[\d.]+[\s,]+-?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)[\s,]*"$/i.exec(
          vbAttr
        );
        if (vbMatch) {
          const vw = Number.parseFloat(vbMatch[1]);
          const vh = Number.parseFloat(vbMatch[2]);
          if (Number.isFinite(vw) && vw > 0 && Number.isFinite(vh) && vh > 0) {
            safeAttrs.push(`width="${Math.round(vw)}"`, `height="${Math.round(vh)}"`);
          }
        }
      }
    }

    rebuilt += `<${tagName}${safeAttrs.length > 0 ? ` ${safeAttrs.join(" ")}` : ""}${selfClosing ? "/>" : ">"}`;
  }

  // Final defense-in-depth invariant: verify root <svg> exists and zero non-allowlisted tags remain
  if (!/^<svg\b/i.test(rebuilt) || !/<\/svg>$/i.test(rebuilt)) return null;
  if (/<(?:script|style|iframe|object|embed|foreignobject|a|animate|set)\b|\bon[a-z]+\s*=|javascript\s*:/i.test(rebuilt)) {
    return null;
  }
  return rebuilt;
}

// ============================================================================
// Safe Lightweight ANSI SGR Color Parser (Zero HTML Injection)
// ============================================================================

export interface AnsiTextSegment {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

const ANSI_16_FG: Record<number, string> = {
  30: "#475569",
  31: "#f87171",
  32: "#34d399",
  33: "#fbbf24",
  34: "#60a5fa",
  35: "#c084fc",
  36: "#22d3ee",
  37: "#e2e8f0",
  90: "#94a3b8",
  91: "#fca5a5",
  92: "#6ee7b7",
  93: "#fde047",
  94: "#93c5fd",
  95: "#d8b4fe",
  96: "#67e8f9",
  97: "#ffffff",
};

const ANSI_16_BG: Record<number, string> = {
  40: "rgba(30, 41, 59, 0.72)",
  41: "rgba(220, 38, 38, 0.28)",
  42: "rgba(16, 185, 129, 0.26)",
  43: "rgba(217, 119, 6, 0.28)",
  44: "rgba(37, 99, 235, 0.28)",
  45: "rgba(147, 51, 234, 0.28)",
  46: "rgba(8, 145, 178, 0.28)",
  47: "rgba(226, 232, 240, 0.24)",
  100: "rgba(71, 85, 105, 0.48)",
  101: "rgba(248, 113, 113, 0.30)",
  102: "rgba(52, 211, 153, 0.30)",
  103: "rgba(251, 191, 36, 0.30)",
  104: "rgba(96, 165, 250, 0.30)",
  105: "rgba(192, 132, 252, 0.30)",
  106: "rgba(34, 211, 238, 0.30)",
  107: "rgba(255, 255, 255, 0.28)",
};

function ansi256ToHex(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined;
  if (n < 8) return ANSI_16_FG[30 + n];
  if (n < 16) return ANSI_16_FG[90 + (n - 8)];
  if (n < 232) {
    const idx = n - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const step = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${step(r)}, ${step(g)}, ${step(b)})`;
  }
  const gray = 8 + (n - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

/**
 * Parses ANSI SGR color sequences (both `;` and ITU T.416 `:` subparameter forms) into safe
 * styled segments while stripping OSC/non-SGR CSI control sequences. Never produces HTML markup.
 */
export function parseAnsiSegments(raw: string): AnsiTextSegment[] {
  if (!raw) return [];
  const cleaned = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;:?]*[A-Za-ln-z]/g, "")
    .replace(/\r\n/g, "\n");

  if (!cleaned.includes("\u001b[")) {
    return [{ text: cleaned }];
  }

  const out: AnsiTextSegment[] = [];
  const sgrRe = /\u001b\[([0-9;:]*)m/g;
  let state: Omit<AnsiTextSegment, "text"> = {};
  let cursor = 0;
  let match: RegExpExecArray | null;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.fg === state.fg &&
      prev.bg === state.bg &&
      prev.bold === state.bold &&
      prev.dim === state.dim &&
      prev.italic === state.italic &&
      prev.underline === state.underline
    ) {
      prev.text += chunk;
    } else {
      out.push({ text: chunk, ...state });
    }
  };

  while ((match = sgrRe.exec(cleaned)) !== null) {
    if (match.index > cursor) {
      pushText(cleaned.slice(cursor, match.index));
    }
    cursor = match.index + match[0].length;

    const rawParams = match[1] ? match[1].replace(/:/g, ";") : "0";
    const codes = rawParams.split(";").map((c) => (c === "" ? 0 : Number.parseInt(c, 10)));

    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (!Number.isFinite(code)) continue;
      if (code === 0) {
        state = {};
      } else if (code === 1) {
        state = { ...state, bold: true };
      } else if (code === 2) {
        state = { ...state, dim: true };
      } else if (code === 3) {
        state = { ...state, italic: true };
      } else if (code === 4) {
        state = { ...state, underline: true };
      } else if (code === 22) {
        state = { ...state, bold: undefined, dim: undefined };
      } else if (code === 23) {
        state = { ...state, italic: undefined };
      } else if (code === 24) {
        state = { ...state, underline: undefined };
      } else if (code === 39) {
        state = { ...state, fg: undefined };
      } else if (code === 49) {
        state = { ...state, bg: undefined };
      } else if (ANSI_16_FG[code]) {
        state = { ...state, fg: ANSI_16_FG[code] };
      } else if (ANSI_16_BG[code]) {
        state = { ...state, bg: ANSI_16_BG[code] };
      } else if ((code === 38 || code === 48) && codes[i + 1] === 5 && codes[i + 2] !== undefined) {
        const col = ansi256ToHex(codes[i + 2]);
        if (col) {
          state = code === 38 ? { ...state, fg: col } : { ...state, bg: col };
        }
        i += 2;
      } else if ((code === 38 || code === 48) && codes[i + 1] === 2) {
        // Handle both `38;2;r;g;b` and ITU T.416 `38:2::r:g:b` (optional color-space slot)
        const hasColorspaceSlot = codes.length - i >= 6 && codes[i + 2] === 0;
        const offset = hasColorspaceSlot ? 3 : 2;
        if (codes[i + offset + 2] !== undefined) {
          const r = Math.max(0, Math.min(255, codes[i + offset] || 0));
          const g = Math.max(0, Math.min(255, codes[i + offset + 1] || 0));
          const b = Math.max(0, Math.min(255, codes[i + offset + 2] || 0));
          const col = `rgb(${r}, ${g}, ${b})`;
          state = code === 38 ? { ...state, fg: col } : { ...state, bg: col };
          i += offset + 2;
        }
      }
    }
  }

  if (cursor < cleaned.length) {
    pushText(cleaned.slice(cursor));
  }

  return out;
}

export function stripAnsiForCopy(raw: string): string {
  return parseAnsiSegments(raw)
    .map((s) => s.text)
    .join("");
}
