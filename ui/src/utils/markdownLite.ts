export type MarkdownBlock =
  | { type: "code"; lang: string; content: string }
  | { type: "paragraph"; runs: InlineRun[] };

export type InlineRun =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "code"; text: string }
  | { type: "link"; label: string; href: string };

const SAFE_URL_RE = /^https?:\/\/[^\s<>"]+$/i;

export function parseInlineRuns(text: string): InlineRun[] {
  const runs: InlineRun[] = [];
  const tokenRe = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"')]+)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      runs.push({ type: "text", text: text.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith("`") && raw.endsWith("`")) {
      runs.push({ type: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      runs.push({ type: "bold", text: raw.slice(2, -2) });
    } else if (match[2] && match[3] && SAFE_URL_RE.test(match[3])) {
      runs.push({ type: "link", label: match[2], href: match[3] });
    } else if (SAFE_URL_RE.test(raw)) {
      runs.push({ type: "link", label: raw, href: raw });
    } else {
      runs.push({ type: "text", text: raw });
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    runs.push({ type: "text", text: text.slice(lastIndex) });
  }
  return runs;
}

export function parseMessageBlocks(body: string): MarkdownBlock[] {
  const normalized = body.replace(/\r\n/g, "\n");
  const blocks: MarkdownBlock[] = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushTextChunk = (chunk: string) => {
    const trimmed = chunk.trim();
    if (!trimmed) return;
    for (const para of trimmed.split(/\n{2,}/)) {
      const p = para.trim();
      if (p) {
        blocks.push({ type: "paragraph", runs: parseInlineRuns(p) });
      }
    }
  };

  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushTextChunk(normalized.slice(lastIndex, match.index));
    }
    blocks.push({
      type: "code",
      lang: match[1] || "",
      content: match[2].replace(/\n$/, ""),
    });
    lastIndex = fenceRe.lastIndex;
  }

  if (lastIndex < normalized.length) {
    pushTextChunk(normalized.slice(lastIndex));
  }

  if (blocks.length === 0 && normalized.length > 0) {
    blocks.push({ type: "paragraph", runs: [{ type: "text", text: normalized }] });
  }

  return blocks;
}
