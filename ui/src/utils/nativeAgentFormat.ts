import type { CleanMessageView } from "../api/types.ts";
import { isSocialPendingMessageId } from "./socialPendingQueue.ts";

export interface ParsedAnnotationCard {
  id: string;
  quote: string;
  comment: string;
  sourceLabel?: string;
}

export interface ParsedContextAttachmentChip {
  name: string;
  detail: string;
}

export interface ParsedCollapsedSystemBlock {
  kind:
    | "system_xml"
    | "agents_instructions"
    | "context_summary"
    | "subagent_event"
    | "task_notification"
    | "command_output"
    | "automation_envelope";
  label: string;
  summary: string;
  raw: string;
}

export interface ParsedCommCoreEnvelope {
  messageId: string;
  deliveryId?: string;
  sourceLabel: string;
  sourceKind: "human_message" | "agent_message" | "external_event" | "unknown";
  machineId?: string;
  channel?: string;
}

export interface ParsedNativeAgentMessage {
  /** Clean Markdown body ready for display; falls back safely to raw text if parsing produces empty content with no structured cards */
  body: string;
  annotations: ParsedAnnotationCard[];
  contextChips: ParsedContextAttachmentChip[];
  collapsedBlocks: ParsedCollapsedSystemBlock[];
  commCoreEnvelope: ParsedCommCoreEnvelope | null;
  /** True when any native host noise/annotations/envelope was detected and normalized */
  transformed: boolean;
  /** True if a structured block failed strict JSON parse and fell back safely without dropping text */
  hadParseFallback: boolean;
}

const COMM_CORE_ANCHOR_RE =
  /^\[COMMUNICATION_CORE\s+message_id=([0-9a-f-]{8,64})(?:\s+delivery_id=([0-9a-f-]{8,64}))?[^\]]*\]$/im;

const RESPONSE_ANNOTATIONS_TAG_RE = /<response-annotations>\s*([\s\S]*?)\s*<\/response-annotations>/gi;

const CODEX_MY_REQUEST_RE = /^#{1,2}[\t ]+My request(?: for Codex)?[\t ]*:\s*$/im;
const CODEX_MY_REQUEST_INLINE_RE = /(?:^|[\r\n\s])#{1,2}[\t ]+My request(?: for Codex)?[\t ]*[:：]\s*/i;

const CODEX_INJECTION_HEADER_RE =
  /^#{1,2}[\t ]+(?:Files (?:mentioned|pasted) by the user|Context from my IDE setup)[\t ]*:/i;

const LEADING_SYSTEM_XML_TAGS = [
  "environment_context",
  "developer_instructions",
  "permissions instructions",
  "collaboration_mode",
  "apps_instructions",
  "plugins_instructions",
  "skills_instructions",
  "app-context",
  "turn_aborted",
  "INSTRUCTIONS",
  "recommended_plugins",
  "SYSTEM_MESSAGE",
  "CONTEXT_SUMMARY",
  "task-notification",
  "local-command-caveat",
  "local-command-stdout",
  "command-name",
  "command-message",
  "command-args",
  "system-reminder",
  "ide_opened_file",
  "ide_selection",
  "bash-input",
  "bash-stdout",
  "subagent_notification",
  "heartbeat",
] as const;

const SYSTEM_TAG_LABELS: Record<string, { kind: ParsedCollapsedSystemBlock["kind"]; label: string }> = {
  environment_context: { kind: "system_xml", label: "环境上下文" },
  developer_instructions: { kind: "system_xml", label: "开发者指令" },
  "permissions instructions": { kind: "system_xml", label: "权限策略" },
  collaboration_mode: { kind: "system_xml", label: "协作模式" },
  apps_instructions: { kind: "system_xml", label: "应用指令" },
  plugins_instructions: { kind: "system_xml", label: "插件指令" },
  skills_instructions: { kind: "system_xml", label: "技能说明" },
  "app-context": { kind: "system_xml", label: "应用上下文" },
  turn_aborted: { kind: "system_xml", label: "回合中止标记" },
  INSTRUCTIONS: { kind: "agents_instructions", label: "AGENTS.md 规则注入" },
  recommended_plugins: { kind: "agents_instructions", label: "推荐插件列表" },
  SYSTEM_MESSAGE: { kind: "system_xml", label: "系统提示" },
  CONTEXT_SUMMARY: { kind: "context_summary", label: "上下文压缩摘要" },
  "task-notification": { kind: "task_notification", label: "后台任务通知" },
  "local-command-caveat": { kind: "command_output", label: "本地命令提示" },
  "local-command-stdout": { kind: "command_output", label: "本地命令输出" },
  "command-name": { kind: "command_output", label: "命令名" },
  "command-message": { kind: "command_output", label: "命令消息" },
  "command-args": { kind: "command_output", label: "命令参数" },
  "system-reminder": { kind: "system_xml", label: "系统提醒" },
  ide_opened_file: { kind: "system_xml", label: "IDE 打开文件" },
  ide_selection: { kind: "system_xml", label: "IDE 选区" },
  "bash-input": { kind: "command_output", label: "终端输入" },
  "bash-stdout": { kind: "command_output", label: "终端输出" },
  subagent_notification: { kind: "subagent_event", label: "子代理状态通知" },
  heartbeat: { kind: "subagent_event", label: "定时心跳" },
};

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function summarizeSnippet(raw: string, maxChars = 72): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (!single) return "";
  const chars = Array.from(single);
  if (chars.length <= maxChars) return single;
  return `${chars.slice(0, maxChars - 1).join("").trimEnd()}…`;
}

/**
 * Redacts accidental host tokens (e.g. Windsurf CSRF token) and oversized inline base64 blobs
 * that may leak when a bridge forwards raw desktop logs directly.
 */
function sanitizeHostNoiseInText(input: string): { text: string; changed: boolean } {
  let out = input;
  let changed = false;

  // Mask Windsurf/Codeium CSRF tokens
  const maskedToken = out.replace(
    /(x-codeium-csrf-token\s*[:=]\s*)[^\s"',;]+/gi,
    "$1[REDACTED]"
  );
  if (maskedToken !== out) {
    out = maskedToken;
    changed = true;
  }

  // Replace raw Codex `<image name=[Image #1] path="..."></image>` with readable badge
  const cleanedImgTag = out.replace(
    /<image\s+name=\[(Image\s+#[^\]]+)\]\s+path=(?:"[^"]*"|'[^']*')\s*>\s*<\/image>/gi,
    (_m, imgName: string) => `[${imgName}]`
  );
  if (cleanedImgTag !== out) {
    out = cleanedImgTag;
    changed = true;
  }

  // Collapse giant inline base64 payloads (> 2 KiB) so mobile bubbles stay light and readable
  const collapsedB64 = out.replace(
    /data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/=]{2048,}/gi,
    (_m, mime: string) => `[已折叠内联二进制数据: ${mime}]`
  );
  if (collapsedB64 !== out) {
    out = collapsedB64;
    changed = true;
  }

  return { text: out, changed };
}

/**
 * Strips Antigravity `<USER_REQUEST>` wrapper and pairs `<ADDITIONAL_METADATA>` `@[Quote]` items.
 */
function unwrapAntigravityShell(
  input: string,
  annotations: ParsedAnnotationCard[],
  collapsedBlocks: ParsedCollapsedSystemBlock[]
): { text: string; changed: boolean } {
  const userReqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(input);
  if (!userReqMatch) return { text: input, changed: false };

  const beforeTag = input.slice(0, userReqMatch.index).trim();
  const afterTag = input.slice(userReqMatch.index + userReqMatch[0].length).trim();
  const remainder = [beforeTag, afterTag].filter(Boolean).join("\n").trim();

  // Safety guard: only unwrap when `<USER_REQUEST>` is a real envelope (no stray human prose outside tags)
  const remainderWithoutMetadata = remainder
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, "")
    .trim();
  if (remainderWithoutMetadata.length > 0) {
    return { text: input, changed: false };
  }

  let body = userReqMatch[1].trim();

  const metaMatch = /<ADDITIONAL_METADATA>([\s\S]*?)<\/ADDITIONAL_METADATA>/i.exec(remainder);
  if (metaMatch) {
    const metaBody = metaMatch[1];
    // Extract `@[Quote] is a [Text Block]: ...` entries from AGY metadata
    const quoteRe = /@\[Quote\]\s+is\s+a\s+\[[^\]]+\]:\s*\n([\s\S]*?)(?=\n@\[|$)/g;
    let qm: RegExpExecArray | null;
    let idx = 0;
    while ((qm = quoteRe.exec(metaBody)) !== null) {
      const quoteText = qm[1].trim();
      if (quoteText) {
        annotations.push({
          id: `agy_quote_${idx}`,
          quote: quoteText,
          comment: "",
          sourceLabel: "引用片段",
        });
        idx += 1;
      }
    }
    if (idx > 0) {
      body = body.replace(/@\[Quote\]\s*/g, "").trim();
    }
    const nonQuoteMeta = metaBody.replace(quoteRe, "").trim();
    if (nonQuoteMeta && nonQuoteMeta.length > 48) {
      collapsedBlocks.push({
        kind: "system_xml",
        label: "附加元数据",
        summary: summarizeSnippet(nonQuoteMeta),
        raw: nonQuoteMeta,
      });
    }
  }

  return { text: body, changed: true };
}

/**
 * Peels leading repeated XML system envelopes and `# AGENTS.md instructions` headers.
 */
function peelLeadingSystemBlocks(
  input: string,
  collapsedBlocks: ParsedCollapsedSystemBlock[]
): { text: string; changed: boolean } {
  let cursor = input.trimStart();
  let changed = false;
  let guard = 0;

  while (guard < 24 && cursor.length > 0) {
    guard += 1;
    let matchedThisRound = false;

    // `# AGENTS.md instructions...` followed by `<INSTRUCTIONS>...</INSTRUCTIONS>`
    const agentsHeaderMatch =
      /^#\s+AGENTS\.md\s+instructions[^\n]*\n+\s*<INSTRUCTIONS>([\s\S]*?)<\/INSTRUCTIONS>\s*/i.exec(cursor);
    if (agentsHeaderMatch) {
      const inner = agentsHeaderMatch[1].trim();
      collapsedBlocks.push({
        kind: "agents_instructions",
        label: "AGENTS.md 规则注入",
        summary: summarizeSnippet(inner),
        raw: agentsHeaderMatch[0].trim(),
      });
      cursor = cursor.slice(agentsHeaderMatch[0].length).trimStart();
      changed = true;
      matchedThisRound = true;
      continue;
    }

    for (const tagName of LEADING_SYSTEM_XML_TAGS) {
      const esc = escapeRegexLiteral(tagName);
      const re = new RegExp(`^<${esc}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${esc}>\\s*`, "i");
      const m = re.exec(cursor);
      if (m) {
        const meta = SYSTEM_TAG_LABELS[tagName] || { kind: "system_xml" as const, label: tagName };
        const inner = m[1].trim();
        collapsedBlocks.push({
          kind: meta.kind,
          label: meta.label,
          summary: summarizeSnippet(inner),
          raw: m[0].trim(),
        });
        cursor = cursor.slice(m[0].length).trimStart();
        changed = true;
        matchedThisRound = true;
        break;
      }
    }

    if (!matchedThisRound) break;
  }

  return { text: cursor, changed };
}

/**
 * Parses Codex native `Response annotations: ... <response-annotations>[...]</response-annotations>`
 * into clean structured quote+comment cards while preserving any surrounding user prose.
 */
function extractCodexResponseAnnotations(
  input: string,
  annotations: ParsedAnnotationCard[]
): { text: string; changed: boolean; parseFallback: boolean } {
  if (!/<response-annotations>/i.test(input)) {
    return { text: input, changed: false, parseFallback: false };
  }

  let parseFallback = false;
  let extractedCount = 0;

  // Split by fenced code blocks so code examples discussing `<response-annotations>` are never stripped
  const segments = input.split(/(```[\s\S]*?```)/g);
  const processedSegments = segments.map((seg, segIdx) => {
    if (segIdx % 2 === 1) return seg;
    return seg.replace(RESPONSE_ANNOTATIONS_TAG_RE, (fullMatch, jsonInner: string) => {
      const rawJson = String(jsonInner || "").trim();
      if (!rawJson) {
        parseFallback = true;
        return fullMatch;
      }
      try {
        const parsed = JSON.parse(rawJson);
        const arr = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
        if (arr.length === 0) {
          parseFallback = true;
          return fullMatch;
        }
        let addedHere = 0;
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const quote = String(
            rec.selectedText ?? rec.selected_text ?? rec.quote ?? rec.text ?? ""
          ).trim();
          const comment = String(
            rec.annotation ?? rec.comment ?? rec.note ?? ""
          ).trim();
          if (!quote && !comment) continue;
          annotations.push({
            id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `codex_ann_${extractedCount + i}`,
            quote,
            comment,
            sourceLabel: "Codex 划词批注",
          });
          addedHere += 1;
        }
        if (addedHere === 0) {
          parseFallback = true;
          return fullMatch;
        }
        extractedCount += addedHere;
        return "";
      } catch {
        parseFallback = true;
        return fullMatch;
      }
    });
  });

  if (extractedCount === 0) {
    return { text: input, changed: false, parseFallback };
  }

  // Strip only the English boilerplate system prompt immediately preceding extracted annotations
  const cleanedSegments = processedSegments.map((seg, segIdx) => {
    if (segIdx % 2 === 1) return seg;
    return seg.replace(
      /(?:^|\n)(?:#{1,3}\s*)?Response annotations:\s*\n(?:[^\n]*\n?){0,12}?(?=\n\s*\n|$)/gi,
      (block) => {
        if (
          /Each item contains text selected|Treat items as Annotation|codex-annotation|unstructured annotation labels|The user highlighted parts of your response/i.test(
            block
          )
        ) {
          return "";
        }
        return block;
      }
    );
  });

  const cleaned = cleanedSegments
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { text: cleaned, changed: true, parseFallback };
}

/**
 * Extracts Codex `# Files mentioned/pasted by the user:` / `# Context from my IDE setup:` headers
 * when paired with `# My request(?: for Codex)?:` so users see clean attachment chips + real request text.
 */
function extractCodexContextHeader(
  input: string,
  contextChips: ParsedContextAttachmentChip[]
): { text: string; changed: boolean } {
  if (!CODEX_INJECTION_HEADER_RE.test(input.trimStart())) {
    return { text: input, changed: false };
  }
  const reqMatch = CODEX_MY_REQUEST_RE.exec(input);
  if (!reqMatch) {
    return { text: input, changed: false };
  }

  const headerPart = input.slice(0, reqMatch.index);
  const requestPart = input.slice(reqMatch.index + reqMatch[0].length).trim();
  if (!requestPart) {
    return { text: input, changed: false };
  }

  const chipRe = /^##[\t ]+(.+?)[\t ]*:[\t ]*(.+)$/gm;
  let m: RegExpExecArray | null;
  while ((m = chipRe.exec(headerPart)) !== null) {
    let name = m[1].trim().replace(/^["']|["']$/g, "");
    const detail = m[2].trim();
    if (/^(?:file|path|document|attachment)$/i.test(name) && detail) {
      const cleanedPath = detail.replace(/^["']|["']$/g, "").replace(/[\\/]+$/, "");
      const segs = cleanedPath.split(/[\\/]/).filter(Boolean);
      const base = segs[segs.length - 1];
      if (base) name = base;
    }
    if (name && contextChips.length < 16) {
      contextChips.push({ name, detail });
    }
  }

  // Fallback chip if header was IDE setup without `## name: path` entries
  if (contextChips.length === 0) {
    const firstHeader = headerPart.split(/\r?\n/).find((l) => l.trim().startsWith("#"));
    if (firstHeader) {
      contextChips.push({
        name: firstHeader.replace(/^#+\s*/, "").replace(/:$/, "").trim() || "IDE 上下文",
        detail: summarizeSnippet(headerPart, 120),
      });
    }
  }

  return { text: requestPart, changed: true };
}

/**
 * Parses `[COMMUNICATION_CORE message_id=... delivery_id=...]` envelope inside raw native streams.
 * Preserves origin kind so forwarded agent messages are NEVER mislabeled as direct human input.
 */
export function extractCommCoreEnvelope(
  input: string
): { envelope: ParsedCommCoreEnvelope; body: string } | null {
  const anchorMatch = COMM_CORE_ANCHOR_RE.exec(input);
  if (!anchorMatch) return null;

  const headerRaw = input.slice(0, anchorMatch.index);
  // Never strip mid-body prose or fenced code blocks mentioning `[COMMUNICATION_CORE ...]`
  const fenceCountBefore = (headerRaw.match(/```/g) || []).length;
  if (fenceCountBefore % 2 === 1) return null;

  const headerLines = headerRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (headerLines.length > 8) return null;

  const headerPart = headerLines.join("\n");
  if (
    headerPart.length > 0 &&
    !/(?:由交流核心转送|来源类型[：:]|来源机器[：:]|主人在猫猫连线|代理对话|外部事件|回复超期提醒)/.test(
      headerPart
    )
  ) {
    return null;
  }

  const messageId = anchorMatch[1];
  const deliveryId = anchorMatch[2];
  const afterAnchor = input.slice(anchorMatch.index + anchorMatch[0].length).replace(/^\r?\n+/, "");

  const sourceKindMatch = /来源类型[：:]\s*([^\s；;\n]+)/.exec(headerPart);
  const rawKind = (sourceKindMatch?.[1] || "").trim().toLowerCase();
  const sourceKind: ParsedCommCoreEnvelope["sourceKind"] =
    rawKind === "human_message"
      ? "human_message"
      : rawKind === "agent_message"
        ? "agent_message"
        : rawKind === "external_event"
          ? "external_event"
          : /主人在猫猫连线/.test(headerPart)
            ? "human_message"
            : /代理对话/.test(headerPart)
              ? "agent_message"
              : "unknown";

  const machineMatch = /来源机器[：:]\s*([^\s；;\n]+)/.exec(headerPart);
  const channelMatch = /渠道[：:]\s*([^\s；;\n]+)/.exec(headerPart);
  const fromLabelMatch = /来自「([^」]+)」/.exec(headerPart);

  const sourceLabel =
    sourceKind === "human_message"
      ? "猫猫连线来信"
      : sourceKind === "external_event"
        ? "外部事件转送"
        : fromLabelMatch
          ? `代理转送 · ${fromLabelMatch[1]}`
          : "交流核心转送";

  // Strip trailing verbose `【CatLink 附件】` absolute local path block only when structured attachment list follows
  const cleanBody = afterAnchor
    .replace(/\n{1,2}【CatLink 附件】\s*\n\s*1\.\s+[\s\S]*$/u, "")
    .trim();

  return {
    envelope: {
      messageId,
      deliveryId,
      sourceLabel,
      sourceKind,
      machineId: machineMatch?.[1]?.trim(),
      channel: channelMatch?.[1]?.trim(),
    },
    body: cleanBody || afterAnchor.trim(),
  };
}

/**
 * Onion-peels five-host (Codex / Antigravity / Claude Code / WSF / DSH) native formatting noise
 * into structured UI primitives while strictly preserving human-readable content on any parse failure.
 */
export function parseNativeAgentMessage(rawBody: string): ParsedNativeAgentMessage {
  if (typeof rawBody !== "string" || !rawBody.trim()) {
    return {
      body: rawBody || "",
      annotations: [],
      contextChips: [],
      collapsedBlocks: [],
      commCoreEnvelope: null,
      transformed: false,
      hadParseFallback: false,
    };
  }

  const normalized = rawBody.replace(/\r\n?/g, "\n");
  const annotations: ParsedAnnotationCard[] = [];
  const contextChips: ParsedContextAttachmentChip[] = [];
  const collapsedBlocks: ParsedCollapsedSystemBlock[] = [];
  let commCoreEnvelope: ParsedCommCoreEnvelope | null = null;
  let transformed = false;
  let hadParseFallback = false;

  // Step 1: Sanitize accidental host tokens / raw image tags / giant base64 blobs
  let working = normalized;
  const sanitized = sanitizeHostNoiseInText(working);
  if (sanitized.changed) {
    working = sanitized.text;
    transformed = true;
  }

  // Step 2: Peel leading XML system envelopes before host shells (e.g. stacked Codex/AGY XML)
  const prePeeled = peelLeadingSystemBlocks(working, collapsedBlocks);
  if (prePeeled.changed) {
    working = prePeeled.text;
    transformed = true;
  }

  // Step 3: Unwrap Antigravity `<USER_REQUEST>` + `<ADDITIONAL_METADATA>` shell
  const agy = unwrapAntigravityShell(working, annotations, collapsedBlocks);
  if (agy.changed) {
    working = agy.text;
    transformed = true;
  }

  // Step 3.5: Peel any additional leading XML system blocks inside the unwrapped shell
  const peeled = peelLeadingSystemBlocks(working, collapsedBlocks);
  if (peeled.changed) {
    working = peeled.text;
    transformed = true;
  }

  // Step 4: Parse `[COMMUNICATION_CORE ...]` envelope if present in a native direct stream
  const commParsed = extractCommCoreEnvelope(working);
  if (commParsed) {
    commCoreEnvelope = commParsed.envelope;
    working = commParsed.body;
    transformed = true;
  }

  // Step 5: Parse Codex native `<response-annotations>` into quote+comment cards
  const annRes = extractCodexResponseAnnotations(working, annotations);
  if (annRes.changed) {
    working = annRes.text;
    transformed = true;
  }
  if (annRes.parseFallback) {
    hadParseFallback = true;
  }

  // Step 6: Extract Codex `# Files mentioned/pasted by the user:` + `# My request:` header
  const ctxRes = extractCodexContextHeader(working, contextChips);
  if (ctxRes.changed) {
    working = ctxRes.text;
    transformed = true;
  }

  // Safety guard: never drop user content silently if stripping produced an empty body with no structured cards
  const trimmedBody = working.trim();
  if (
    !trimmedBody &&
    annotations.length === 0 &&
    contextChips.length === 0 &&
    collapsedBlocks.length === 0 &&
    !commCoreEnvelope
  ) {
    return {
      body: normalized,
      annotations: [],
      contextChips: [],
      collapsedBlocks: [],
      commCoreEnvelope: null,
      transformed: false,
      hadParseFallback: true,
    };
  }

  return {
    body: trimmedBody,
    annotations,
    contextChips,
    collapsedBlocks,
    commCoreEnvelope,
    transformed,
    hadParseFallback,
  };
}

/**
 * Cleans noisy raw session titles emitted by native desktop bridges (e.g. Codex `# Files pasted by the user:`).
 * Leaves clean human titles untouched.
 */
export function cleanNativeConversationTitle(rawTitle: string): string {
  if (typeof rawTitle !== "string") return "";
  let s = rawTitle.replace(/\r\n?/g, "\n").trim();
  if (!s) return "";

  // Strip Windows extended-length path prefix `\\?\`
  s = s.replace(/^\\\\\?\\/g, "");

  // Decode file:/// URI titles gently if someone sends a file URI as title/workspace
  if (/^file:\/\/\//i.test(s)) {
    try {
      const decoded = decodeURIComponent(s.replace(/^file:\/\//i, "")).replace(/^\/([A-Za-z]:)/, "$1");
      const segs = decoded.split(/[\\/]+/).filter(Boolean);
      if (segs.length > 0) s = segs[segs.length - 1];
    } catch {
      // keep raw
    }
  }

  // Unwrap `<USER_REQUEST>` if a bridge copied raw AGY prompt into title
  const agyMatch = /<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i.exec(s);
  if (agyMatch && agyMatch[1].trim()) {
    s = agyMatch[1].trim();
  }

  // Strip Codex `# Files pasted/mentioned by the user:` / `# Context from my IDE setup:` noise
  if (CODEX_INJECTION_HEADER_RE.test(s)) {
    const reqMatch = CODEX_MY_REQUEST_RE.exec(s) || CODEX_MY_REQUEST_INLINE_RE.exec(s);
    if (reqMatch) {
      const afterReq = s.slice(reqMatch.index + reqMatch[0].length).trim();
      if (afterReq) {
        return summarizeSnippet(afterReq.split("\n")[0], 64);
      }
    }
    // Extract first referenced filename when title was truncated before `# My request:`
    const fileHeader = /^#\s+Files\s+(?:pasted|mentioned)\s+by\s+the\s+user:\s*(?:#{1,3}\s*)?["']?#?\s*([^"':\n]+)/i.exec(
      s
    );
    if (fileHeader && fileHeader[1].trim()) {
      return `文件：${summarizeSnippet(fileHeader[1].trim(), 48)}`;
    }
    const stripped = s
      .replace(/^#{1,3}\s*(?:Files\s+(?:pasted|mentioned)\s+by\s+the\s+user|Context\s+from\s+my\s+IDE\s+setup)\s*:\s*/i, "")
      .replace(/^#{1,3}\s*/, "")
      .trim();
    if (stripped) {
      return summarizeSnippet(stripped.split("\n")[0], 64);
    }
  }

  // Strip leading `继续开发项目：` disk path noise gently only when followed by extra text
  const commEnv = extractCommCoreEnvelope(s);
  if (commEnv && commEnv.body) {
    return summarizeSnippet(commEnv.body.split("\n")[0], 64);
  }

  return s.replace(/\s+/g, " ").trim();
}

/**
 * Deduplicates messages in hybrid streams (`communication_core` + native direct agent bridge):
 * 1. Explicit `meta.replaces_message_ids` suppresses superseded message IDs.
 * 2. Explicit `meta.canonical_message_id` or `[COMMUNICATION_CORE message_id=...]` merges onto `comm:<id>`,
 *    preferring the structured non-envelope CatLink/communication-core bubble over the raw forwarded copy.
 * 3. `dedupe_key` fallback prevents duplicate echo bubbles across dual sources.
 */
export function deduplicateHybridMessages(messages: CleanMessageView[]): CleanMessageView[] {
  if (!Array.isArray(messages) || messages.length <= 1) {
    return Array.isArray(messages) ? messages : [];
  }

  const suppressedIds = new Set<string>();
  for (const m of messages) {
    const replaces = m.meta?.replaces_message_ids;
    if (Array.isArray(replaces)) {
      for (const rid of replaces) {
        if (typeof rid === "string" && rid.trim()) {
          suppressedIds.add(rid.trim());
        }
      }
    }
  }

  const byCanonical = new Map<string, CleanMessageView>();
  const orderKeys: string[] = [];

  const scoreMessageQuality = (m: CleanMessageView, hasRawEnvelope: boolean): number => {
    let score = 0;
    if (isSocialPendingMessageId(m.msg_id)) {
      // Optimistic in-memory social pending placeholders must always yield to confirmed messages
      return -100;
    }
    if (!hasRawEnvelope) score += 10;
    if (m.source === "communication_core" || m.meta?.source_kind === "communication_core") score += 4;
    if (Array.isArray(m.states) && m.states.length > 0) score += 3;
    if (m.meta?.stream_status === "final") score += 2;
    if (m.meta?.stream_status === "streaming") score -= 1;
    return score;
  };

  for (const msg of messages) {
    if (!msg || !msg.msg_id) continue;
    if (suppressedIds.has(msg.msg_id)) continue;

    const parsedEnv = extractCommCoreEnvelope(msg.body || "");
    const explicitCanonical =
      typeof msg.meta?.canonical_message_id === "string" && msg.meta.canonical_message_id.trim()
        ? msg.meta.canonical_message_id.trim()
        : "";
    const commCoreMsgId =
      typeof msg.meta?.comm_core_message_id === "string" && msg.meta.comm_core_message_id.trim()
        ? msg.meta.comm_core_message_id.trim()
        : parsedEnv?.envelope.messageId || "";

    const resolvedDedupeKey =
      (typeof msg.dedupe_key === "string" && msg.dedupe_key.trim()) ||
      (typeof msg.meta?.dedupe_key === "string" && msg.meta.dedupe_key.trim()) ||
      "";
    const key = explicitCanonical
      ? `canon:${explicitCanonical}`
      : commCoreMsgId
        ? `comm:${commCoreMsgId}`
        : resolvedDedupeKey
          ? `dedupe:${resolvedDedupeKey}`
          : `id:${msg.msg_id}`;

    const existing = byCanonical.get(key);
    if (!existing) {
      byCanonical.set(key, msg);
      orderKeys.push(key);
      continue;
    }

    const existingEnv = extractCommCoreEnvelope(existing.body || "");
    const curScore = scoreMessageQuality(msg, Boolean(parsedEnv));
    const prevScore = scoreMessageQuality(existing, Boolean(existingEnv));
    const winner =
      curScore > prevScore || (curScore === prevScore && msg.created_at_ms >= existing.created_at_ms)
        ? msg
        : existing;
    const loserEnv = winner === msg ? existingEnv?.envelope : parsedEnv?.envelope;
    const winnerEnv = winner === msg ? parsedEnv?.envelope : existingEnv?.envelope;

    if (!winnerEnv && loserEnv && !winner.meta?.comm_core_envelope) {
      byCanonical.set(key, {
        ...winner,
        meta: {
          ...(winner.meta || {}),
          comm_core_envelope: loserEnv,
        },
      });
    } else {
      byCanonical.set(key, winner);
    }
  }

  return orderKeys
    .map((k) => byCanonical.get(k)!)
    .filter(Boolean)
    .sort((a, b) => a.created_at_ms - b.created_at_ms);
}
