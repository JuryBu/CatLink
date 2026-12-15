import type { GatewayCapabilities } from "./agentProtocol.ts";
import { CAPABILITY_CATALOG } from "./agentProtocol.ts";

export type FeedbackCategory = "feature" | "ux" | "bug" | "agent_integration";

export const FEEDBACK_CATEGORY_META: Record<
  FeedbackCategory,
  { label: string; tag: string; placeholder: string }
> = {
  feature: {
    label: "功能建议",
    tag: "enhancement",
    placeholder: "描述你希望增加的功能、使用场景，或参考的产品体验…",
  },
  ux: {
    label: "体验打磨",
    tag: "ux",
    placeholder: "说说哪里用起来不够顺手、排版拥挤或交互别扭…",
  },
  bug: {
    label: "问题反馈",
    tag: "bug",
    placeholder: "简要说明现象、复现步骤以及你当时的网络/设备环境…",
  },
  agent_integration: {
    label: "Agent 接入",
    tag: "agent-integration",
    placeholder: "说明你接入的宿主（Codex / AG / WSF 等）、协议字段或遇到的问题…",
  },
};

export interface CompressedFeedbackScreenshot {
  id: string;
  name: string;
  mimeType: "image/webp" | "image/jpeg" | "image/png";
  bytes: Uint8Array;
  previewDataUrl: string;
  originalBytes: number;
  width: number;
  height: number;
}

export interface FeedbackEnvironmentSummary {
  version: string;
  webOtaVersion?: string | null;
  platform: string;
  os?: string;
  arch?: string;
  model?: string;
  sdk?: number;
  connected: boolean;
  connectionDetail?: string;
  endpointCount: number;
  capabilities: GatewayCapabilities;
  bridgeName?: string;
  bridgeVersion?: string;
  protocolVersion?: string;
  listViewMode?: string;
  diagLogsText?: string;
}

export interface FeedbackBundleDraft {
  category: FeedbackCategory;
  title: string;
  description: string;
  includeDiagLogs: boolean;
  screenshots: CompressedFeedbackScreenshot[];
  env: FeedbackEnvironmentSummary;
}

export const GITHUB_ISSUES_NEW_URL = "https://github.com/JuryBu/CatLink/issues/new";
export const GITHUB_AGENT_GUIDE_URL = "https://github.com/JuryBu/CatLink/blob/main/docs/AGENT_GUIDE.md";
export const GITHUB_CLOUD_ARRAY_GUIDE_URL =
  "https://github.com/JuryBu/CatLink/blob/main/docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md";
export const GITHUB_ECOSYSTEM_REPO_URL = "https://github.com/JuryBu/MCP-SKILL-RULES_packages";

const SAFE_LOOPBACK_IPV4 = new Set(["127.0.0.1", "0.0.0.0"]);

/**
 * Strict allowlist sanitizer modeled after CatCloud's privacy pipeline:
 * - Preserves only loopback literals (`127.0.0.1`, `0.0.0.0`, `::1`, `localhost`).
 * - Masks all other IPv4 addresses (including private LAN IPs) to `A.B.C.*`.
 * - Masks IPv6 literals to `a:b::*`.
 * - Strips user profile names (including spaces/CJK) in Windows/macOS/Linux paths and >=6-digit numeric account folders.
 * - Redacts pairing URIs, bearer tokens, secrets, and CSRF tokens while keeping timestamps (`HH:MM:SS`) and SemVer intact.
 */
const SENSITIVE_KEY_ALT =
  "auth_token|access_token|refresh_token|cluster_secret|token_proof_v2|token_proof|x-codeium-csrf-token|csrf_token|x-api-key|api_key|set-cookie|cookie|secret|token|hmac|password|account_master_seed|master_seed|wrapped_master_seed|device_ed25519_seed|wrapped_device_seed|recovery_code|file_key_b64|file_key_hex|identity_priv|private_key|ed25519_id_sk|x25519_id_sk|device_ed25519_sk|device_enroll_token|account_sync_key|local_store_key|dm_epoch_key|room_epoch_key|transfer_key|d1_key|social_read_token|socialReadToken|domain_root_seed|domain_root_sk|wrapped_domain_root_seed|tenant_root_key|lan_auth_key|operator_ed25519_sk|operator_ed25519_seed|array_access_pass_b64|access_pass_a1|access_pass_uri|tenant_grant_cert|operator_cert|delegation_cert|operator_delegation_cert|hook_token";

const JSON_SENSITIVE_DOUBLE_RE = new RegExp(
  `("(?:${SENSITIVE_KEY_ALT})"\\s*:\\s*")([^"\\\\]|\\\\.)*"`,
  "gi"
);
const JSON_SENSITIVE_SINGLE_RE = new RegExp(
  `('(?:${SENSITIVE_KEY_ALT})'\\s*:\\s*')([^'\\\\]|\\\\.)*'`,
  "gi"
);
const KV_SENSITIVE_RE = new RegExp(
  `(\\b(?:${SENSITIVE_KEY_ALT})\\s*[=:]\\s*)(?:"[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,"';&}]+)`,
  "gi"
);

export function formatSafeScreenshotEntryName(rawName: string, index: number): string {
  const clean = sanitizeFeedbackText(String(rawName || "image.webp").trim());
  const dotIdx = clean.lastIndexOf(".");
  const rawStem = dotIdx > 0 ? clean.slice(0, dotIdx) : clean;
  const rawExt = dotIdx > 0 ? clean.slice(dotIdx + 1).toLowerCase().replace(/[^a-z0-9]/g, "") : "";
  const safeExt = /^(webp|jpg|jpeg|png|gif|avif)$/.test(rawExt) ? rawExt : "webp";
  const safeStem =
    rawStem
      .replace(/[^a-zA-Z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 38) || "screenshot";
  return `${String(index + 1).padStart(2, "0")}-${safeStem}.${safeExt}`;
}

export function sanitizeFeedbackText(raw: string): string {
  if (!raw || typeof raw !== "string") return "";
  let s = raw;

  // 1. Pairing/social/array-pass URIs, 56-char recovery codes & explicit credentials (quoted, unquoted, JSON, HTTP Cookie headers)
  s = s.replace(/catlink:\/\/(?:p2|p3|pair|f1|friend|d1|a1)[^\s"'<>]+/gi, "catlink://[REDACTED]");
  s = s.replace(/\b[0-9A-HJKMNP-TV-Z]{4}(?:[\s_-][0-9A-HJKMNP-TV-Z]{4}){13}\b/gi, "[REDACTED_RECOVERY_CODE]");
  s = s.replace(/(?<![A-Za-z0-9])[0-9A-HJKMNP-TV-Z]{56}(?![A-Za-z0-9])/gi, "[REDACTED_RECOVERY_CODE]");
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
  s = s.replace(/([?&](?:token|auth_token|access_token|secret|cluster_secret|api_key|device_enroll_token)=)[^&\s"']+/gi, "$1[REDACTED]");
  s = s.replace(/^((?:Set-)?Cookie\s*:\s*)[^\r\n]+/gim, "$1[REDACTED]");
  s = s.replace(JSON_SENSITIVE_DOUBLE_RE, '$1[REDACTED]"');
  s = s.replace(JSON_SENSITIVE_SINGLE_RE, "$1[REDACTED]'");
  s = s.replace(KV_SENSITIVE_RE, "$1[REDACTED]");

  // 2. OS user directory paths (Windows single or JSON double backslash C:\Users\<name>, macOS /Users/, Linux /home/)
  s = s.replace(/([A-Za-z]:\\{1,2}Users\\{1,2})[^\\/\r\n"']+/gi, "$1<USER>");
  s = s.replace(/(\/(?:Users|home)\/)[^\\/\r\n"']+/g, "$1<USER>");
  // Mask long numeric account segments in paths (e.g. >= 6 digit account folders, including end-of-line)
  s = s.replace(/(\\{1,2}|\/)\d{6,16}(?=[\\/"'\s.,;)}\]]|$)/gm, "$1<ACCT_ID>");

  // 3. IPv4 allowlist masking (never touches 3-segment SemVer like v0.6.0)
  s = s.replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, (full, a, b, c, d) => {
    const nums = [Number(a), Number(b), Number(c), Number(d)];
    if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return full;
    if (SAFE_LOOPBACK_IPV4.has(full)) return full;
    return `${a}.${b}.${c}.*`;
  });

  // 4. Bracketed IPv6 (with optional %zoneId) and bare IPv6 (full or compressed `::`) masking
  s = s.replace(/\[([0-9a-fA-F:]{2,})(?:%[A-Za-z0-9._-]+)?\]/g, (full, inner: string) => {
    if (inner === "::1" || inner === "::") return full;
    if (!inner.includes(":")) return full;
    const parts = inner.split(":").filter(Boolean);
    if (parts.length < 2) return full;
    return `[${parts[0]}:${parts[1]}::*]`;
  });
  // Compressed bare IPv6 containing `::` (e.g. `2001:db8::1`, `fe80::abcd:1234%eth0`)
  s = s.replace(
    /(?<![A-Za-z0-9:])([0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*::[0-9a-fA-F:]*)(?:%[A-Za-z0-9._-]+)?(?![A-Za-z0-9:*])/g,
    (full, addr: string) => {
      if (addr === "::1" || addr === "::") return full;
      const parts = addr.split(":").filter(Boolean);
      return parts.length >= 2 ? `${parts[0]}:${parts[1]}::*` : "[IPV6_REDACTED]";
    }
  );
  // Full/multi-group bare IPv6 (preserving HH:MM:SS timestamps)
  s = s.replace(
    /\b([0-9a-fA-F]{1,4}:){3,}[0-9a-fA-F]{0,4}(?:%[A-Za-z0-9._-]+)?\b/g,
    (full) => {
      if (/^\d{2}:\d{2}:\d{2}$/.test(full)) return full;
      const cleaned = full.split("%")[0];
      const parts = cleaned.split(":").filter(Boolean);
      return parts.length >= 2 ? `${parts[0]}:${parts[1]}::*` : "[IPV6_REDACTED]";
    }
  );

  return s;
}

/**
 * Generates a compact, fully sanitized Markdown feedback report safe for offline sharing or GitHub Issues.
 */
export function buildSanitizedFeedbackMarkdown(draft: FeedbackBundleDraft): string {
  const catMeta = FEEDBACK_CATEGORY_META[draft.category];
  const cleanTitle = sanitizeFeedbackText(draft.title.trim()) || `CatLink ${catMeta.label}`;
  const cleanDesc = sanitizeFeedbackText(draft.description.trim()) || "（未填写补充描述）";
  const enabledCaps = CAPABILITY_CATALOG.filter((c) => Boolean(draft.env.capabilities[c.key])).map(
    (c) => `\`${c.key}\``
  );

  const lines: string[] = [
    `# [${catMeta.label}] ${cleanTitle}`,
    "",
    "## 问题描述 / 建议内容",
    cleanDesc,
    "",
    "## 运行环境摘要（已自动脱敏）",
    `- **CatLink 版本**：\`v${draft.env.version}\`${
      draft.env.webOtaVersion ? `（Web OTA: \`${draft.env.webOtaVersion}\`）` : ""
    }`,
    `- **平台**：\`${draft.env.platform}\`${
      draft.env.os ? ` / ${draft.env.os}` : ""
    }${draft.env.arch ? ` (${draft.env.arch})` : ""}${
      draft.env.model ? ` · ${sanitizeFeedbackText(draft.env.model)}` : ""
    }${draft.env.sdk ? ` · Android API ${draft.env.sdk}` : ""}`,
    `- **网关状态**：${draft.env.connected ? "在线" : "未连接"}${
      draft.env.connectionDetail ? `（${sanitizeFeedbackText(draft.env.connectionDetail)}）` : ""
    } · 已配置 ${draft.env.endpointCount} 条链路`,
  ];

  if (draft.env.bridgeName || draft.env.bridgeVersion) {
    lines.push(
      `- **网关标识**：${sanitizeFeedbackText(draft.env.bridgeName || "CatLink Bridge")}${
        draft.env.bridgeVersion ? ` \`${sanitizeFeedbackText(draft.env.bridgeVersion)}\`` : ""
      }`
    );
  }
  if (draft.env.listViewMode) {
    lines.push(`- **列表视图模式**：\`${draft.env.listViewMode}\``);
  }
  lines.push(
    `- **已点亮扩展能力**：${enabledCaps.length > 0 ? enabledCaps.join(", ") : "默认基础模式"}`
  );

  if (draft.screenshots.length > 0) {
    lines.push("", "## 附带压缩截图");
    draft.screenshots.forEach((s, idx) => {
      const kb = (s.bytes.byteLength / 1024).toFixed(1);
      const origKb = (s.originalBytes / 1024).toFixed(1);
      const safeEntryName = formatSafeScreenshotEntryName(s.name, idx);
      lines.push(
        `${idx + 1}. \`screenshots/${safeEntryName}\`（${s.width}×${s.height}，已压至 ${kb} KB / 原图 ${origKb} KB）`
      );
    });
  }

  if (draft.includeDiagLogs && draft.env.diagLogsText) {
    const sanitizedLogs = sanitizeFeedbackText(draft.env.diagLogsText).trim();
    if (sanitizedLogs) {
      const tailLines = sanitizedLogs.split(/\r?\n/).slice(-80).join("\n");
      lines.push("", "## 最近脱敏运行日志（末尾 80 行）", "```text", tailLines, "```");
    }
  }

  return lines.join("\n");
}

/**
 * Builds a GitHub pre-filled Issue URL strictly bounded to <= 600 chars in body to prevent HTTP 414 truncation.
 */
export function buildGitHubIssueUrl(draft: FeedbackBundleDraft): string {
  const catMeta = FEEDBACK_CATEGORY_META[draft.category];
  const title = `[${catMeta.label}] ${sanitizeFeedbackText(draft.title.trim()) || "体验与功能反馈"}`.slice(0, 120);
  const fullMd = buildSanitizedFeedbackMarkdown({
    ...draft,
    includeDiagLogs: false,
  });
  const compactBody =
    fullMd.length <= 560
      ? fullMd
      : `${fullMd.slice(0, 520).trimEnd()}\n\n> （完整脱敏报告与压缩截图请直接粘贴剪贴板或拖入导出的反馈 .zip 包）`;

  const params = new URLSearchParams();
  params.set("title", title);
  params.set("labels", catMeta.tag);
  params.set("body", compactBody);
  return `${GITHUB_ISSUES_NEW_URL}?${params.toString()}`;
}

// ============================================================================
// Zero-dependency standard ZIP builder (Stored method 0 + true IEEE 802.3 CRC32)
// Produces clean cross-platform .zip archives with zero external npm dependencies.
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  path: string;
  data: Uint8Array;
}

function sanitizeZipPath(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..")
    .join("/");
  return cleaned || "file.bin";
}

function encodeDosDateTime(inputDate: Date): { dosTime: number; dosDate: number } {
  const date = Number.isNaN(inputDate.getTime()) ? new Date() : inputDate;
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Packs UTF-8 filenames and byte payloads into a valid standard `.zip` Uint8Array (Store mode, zero deps).
 * Enforces a hard total payload cap (default 8 MiB) and deduplicates colliding entry paths.
 */
export function buildStoredZipArchive(
  entries: ZipEntryInput[],
  options?: { maxTotalBytes?: number; now?: Date }
): Uint8Array {
  const maxBytes = Math.min(0xffffffff, Math.max(1024, options?.maxTotalBytes ?? 8 * 1024 * 1024));
  if (entries.length > 0xffff) {
    throw new Error("ZIP 归档条目数超过标准格式上限");
  }
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = encodeDosDateTime(options?.now ?? new Date());

  let totalPayload = 0;
  const seenPaths = new Set<string>();
  const prepared = entries.map((entry) => {
    let safePath = sanitizeZipPath(entry.path);
    if (seenPaths.has(safePath)) {
      const dot = safePath.lastIndexOf(".");
      const stem = dot > 0 ? safePath.slice(0, dot) : safePath;
      const ext = dot > 0 ? safePath.slice(dot) : "";
      let suffix = 2;
      while (seenPaths.has(`${stem}_${suffix}${ext}`)) suffix += 1;
      safePath = `${stem}_${suffix}${ext}`;
    }
    seenPaths.add(safePath);
    const nameBytes = encoder.encode(safePath);
    if (nameBytes.length > 0xffff) {
      throw new Error(`ZIP 条目路径过长：${safePath.slice(0, 48)}`);
    }
    const data = entry.data;
    totalPayload += data.byteLength;
    if (totalPayload > maxBytes) {
      throw new Error(`反馈包体积超过 ${(maxBytes / (1024 * 1024)).toFixed(1)} MB 安全上限`);
    }
    const crc = computeCrc32(data);
    return { nameBytes, data, crc };
  });

  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const item of prepared) {
    // Local file header (30 bytes + filename)
    const lh = new Uint8Array(30 + item.nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true); // Local file header signature
    lhv.setUint16(4, 20, true); // Version needed 2.0
    lhv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lhv.setUint16(8, 0, true); // Compression method 0 (STORE)
    lhv.setUint16(10, dosTime, true);
    lhv.setUint16(12, dosDate, true);
    lhv.setUint32(14, item.crc, true);
    lhv.setUint32(18, item.data.byteLength, true);
    lhv.setUint32(22, item.data.byteLength, true);
    lhv.setUint16(26, item.nameBytes.length, true);
    lhv.setUint16(28, 0, true);
    lh.set(item.nameBytes, 30);

    localParts.push(lh, item.data);

    // Central directory header (46 bytes + filename)
    const ch = new Uint8Array(46 + item.nameBytes.length);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true); // Central directory signature
    chv.setUint16(4, 20, true); // Version made by
    chv.setUint16(6, 20, true); // Version needed
    chv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    chv.setUint16(10, 0, true); // STORE
    chv.setUint16(12, dosTime, true);
    chv.setUint16(14, dosDate, true);
    chv.setUint32(16, item.crc, true);
    chv.setUint32(20, item.data.byteLength, true);
    chv.setUint32(24, item.data.byteLength, true);
    chv.setUint16(28, item.nameBytes.length, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true); // Relative offset of local header
    ch.set(item.nameBytes, 46);

    centralParts.push(ch);
    offset += lh.byteLength + item.data.byteLength;
  }

  const centralSize = centralParts.reduce((acc, p) => acc + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const eocdv = new DataView(eocd.buffer);
  eocdv.setUint32(0, 0x06054b50, true); // End of central directory signature
  eocdv.setUint16(4, 0, true);
  eocdv.setUint16(6, 0, true);
  eocdv.setUint16(8, prepared.length, true);
  eocdv.setUint16(10, prepared.length, true);
  eocdv.setUint32(12, centralSize, true);
  eocdv.setUint32(16, offset, true);
  eocdv.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of localParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  for (const part of centralParts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

/**
 * Packs a sanitized offline feedback `.zip` containing `feedback.md`, `manifest.json`, optional `diag-logs.txt`,
 * and compressed screenshots under `screenshots/` so users can share via QQ/WeChat/CatLink without GitHub access.
 */
export function buildOfflineFeedbackZip(draft: FeedbackBundleDraft): {
  bytes: Uint8Array;
  fileName: string;
  markdown: string;
} {
  const encoder = new TextEncoder();
  const markdown = buildSanitizedFeedbackMarkdown(draft);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "-",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
  ].join("");

  const manifest = {
    schema: "catlink-feedback/v1",
    generated_at: now.toISOString(),
    category: draft.category,
    app_version: draft.env.version,
    platform: draft.env.platform,
    connected: draft.env.connected,
    capabilities: draft.env.capabilities,
    screenshot_count: draft.screenshots.length,
  };

  const entries: ZipEntryInput[] = [
    { path: "feedback.md", data: encoder.encode(markdown) },
    { path: "manifest.json", data: encoder.encode(JSON.stringify(manifest, null, 2)) },
  ];

  if (draft.includeDiagLogs && draft.env.diagLogsText) {
    const cleanLogs = sanitizeFeedbackText(draft.env.diagLogsText);
    entries.push({ path: "diag-logs.txt", data: encoder.encode(cleanLogs) });
  }

  draft.screenshots.forEach((shot, idx) => {
    const safeEntryName = formatSafeScreenshotEntryName(shot.name, idx);
    entries.push({
      path: `screenshots/${safeEntryName}`,
      data: shot.bytes,
    });
  });

  const bytes = buildStoredZipArchive(entries, { now });
  return {
    bytes,
    fileName: `catlink-feedback-${stamp}.zip`,
    markdown,
  };
}

/**
 * Compresses a user-selected feedback screenshot in-browser via Canvas so images stay legible
 * while staying lightweight (target <= 260 KB per image, zero network upload required).
 */
export async function compressFeedbackScreenshot(
  file: File | Blob,
  fileName = "screenshot.png",
  options?: { maxEdge?: number; maxBytes?: number }
): Promise<CompressedFeedbackScreenshot> {
  const maxEdge = options?.maxEdge ?? 1440;
  const maxBytes = options?.maxBytes ?? 260 * 1024;
  const objectUrl = URL.createObjectURL(file);

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片解码失败"));
      el.src = objectUrl;
    });

    const nw = Math.max(1, img.naturalWidth || 1);
    const nh = Math.max(1, img.naturalHeight || 1);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("当前环境不支持图片压缩");

    const edgeSteps = Array.from(new Set([maxEdge, 1200, 960, 760].map((v) => Math.min(maxEdge, v)))).sort(
      (a, b) => b - a
    );
    const qualitySteps = [0.84, 0.72, 0.58, 0.46];

    let bestBytes: Uint8Array | null = null;
    let bestDataUrl = "";
    let bestMime: "image/webp" | "image/jpeg" = "image/webp";
    let bestW = nw;
    let bestH = nh;

    for (const edge of edgeSteps) {
      const scale = Math.min(1, edge / Math.max(nw, nh));
      const w = Math.max(1, Math.round(nw * scale));
      const h = Math.max(1, Math.round(nh * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      for (const q of qualitySteps) {
        let dataUrl = canvas.toDataURL("image/webp", q);
        let mime: "image/webp" | "image/jpeg" = "image/webp";
        if (!dataUrl.startsWith("data:image/webp;base64,")) {
          // Fill white background before JPEG encoding so transparent PNG/WebP never turns pitch black
          ctx.save();
          ctx.globalCompositeOperation = "destination-over";
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.restore();
          dataUrl = canvas.toDataURL("image/jpeg", q);
          mime = "image/jpeg";
        }
        if (!dataUrl.startsWith("data:image/") || !dataUrl.includes(",")) {
          continue;
        }
        const b64 = dataUrl.split(",")[1] || "";
        if (!b64) continue;
        const binStr = atob(b64);
        if (binStr.length === 0) continue;
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) {
          bytes[i] = binStr.charCodeAt(i);
        }
        bestBytes = bytes;
        bestDataUrl = dataUrl;
        bestMime = mime;
        bestW = w;
        bestH = h;
        if (bytes.byteLength <= maxBytes) {
          break;
        }
      }
      if (bestBytes && bestBytes.byteLength <= maxBytes) {
        break;
      }
    }

    if (!bestBytes || bestBytes.byteLength === 0) {
      // Safe fallback: if original file is already small and JPEG/WebP, preserve original bytes instead of emitting 0-byte image
      if (
        file.size > 0 &&
        file.size <= maxBytes &&
        (file.type === "image/webp" || file.type === "image/jpeg")
      ) {
        const rawBuf = new Uint8Array(await file.arrayBuffer());
        const chunks: string[] = [];
        for (let i = 0; i < rawBuf.length; i += 0x8000) {
          chunks.push(String.fromCharCode(...rawBuf.subarray(i, i + 0x8000)));
        }
        bestBytes = rawBuf;
        bestMime = file.type;
        bestDataUrl = `data:${bestMime};base64,${btoa(chunks.join(""))}`;
        bestW = nw;
        bestH = nh;
      } else {
        throw new Error("压缩截图失败（图片尺寸过大或浏览器画布受限），请换用较小截图重试");
      }
    }

    const stem = fileName.replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9._-]+/g, "_") || "screenshot";
    const ext = bestMime === "image/webp" ? "webp" : "jpg";
    return {
      id: `shot_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: `${stem}.${ext}`,
      mimeType: bestMime,
      bytes: bestBytes,
      previewDataUrl: bestDataUrl,
      originalBytes: file.size,
      width: bestW,
      height: bestH,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export type AgentBootstrapMode =
  | "integrate_agent"
  | "cloud_array_join"
  | "setup_relay_cloud"
  | "troubleshoot_readonly";

/**
 * Generates a concise (12-16 line) Agent Bootstrap Prompt modeled after CatCloud's best practice:
 * puts detailed specs in `docs/AGENT_GUIDE.md` and `docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md`
 * while keeping the prompt focused, safe, and non-destructive.
 */
export function buildAgentBootstrapPrompt(
  mode: AgentBootstrapMode,
  env: Pick<FeedbackEnvironmentSummary, "version" | "platform" | "connected" | "capabilities" | "bridgeName">
): string {
  const enabledCaps = CAPABILITY_CATALOG.filter((c) => Boolean(env.capabilities[c.key])).map((c) => c.key);
  const capSummary = enabledCaps.length > 0 ? enabledCaps.join(", ") : "基础消息模式（未声明扩展能力）";

  const modeTaskMap: Record<AgentBootstrapMode, string> = {
    integrate_agent:
      "目标：帮我安全接入本地桌面 Agent（如 Codex app-server / Antigravity LS / WSF / Claude Code）或推荐部署开源交流核心生态，不要 fork 或重编 CatLink 客户端。",
    cloud_array_join:
      "目标：先结合我的需求帮我评估上手路径（① 免服务器凭好友名片码 catlink://f1# 或受限逻辑阵列通行证 catlink://a1# 接入现有逻辑阵列——支持端到端零知识加密个人多机/AI 空间且免共享 cluster_secret，电脑端配对走 catlink://p2# v:3；② 自租 1～2 台国内轻量云搭建专属逻辑云阵列，后续按需热增删/替换节点），再按选定方案完成电脑网桥配置与手机扫码配对。",
    setup_relay_cloud:
      "目标：帮我按 CatLink 规范配置局域网加密直连或自建 443 逻辑云阵列中继（含证书 SHA-256 钉扎、动态拓扑与 catlink://p2 配对），并完成端到端收发验收。",
    troubleshoot_readonly:
      "目标：先做纯只读体检排查当前 CatLink 网关连通性、目录/能力声明或推送异常，给出脱敏诊断结论，未征得我同意前不要修改配置或杀进程。",
  };

  const primaryGuideLine =
    mode === "cloud_array_join" || mode === "setup_relay_cloud"
      ? `请先阅读云端阵列选型与亲友接入指南：${GITHUB_CLOUD_ARRAY_GUIDE_URL}（并结合协议手册：${GITHUB_AGENT_GUIDE_URL}）`
      : `请先阅读官方 Agent 接入与协议权威手册：${GITHUB_AGENT_GUIDE_URL}（云端选型与亲友接入见：${GITHUB_CLOUD_ARRAY_GUIDE_URL}）`;

  return [
    "请全程使用简体中文回复我，先只读核查环境，修改配置或重启服务前务必征求我的确认。",
    modeTaskMap[mode],
    `当前客户端：CatLink v${env.version}（${env.platform}）｜网关连接：${env.connected ? "在线" : "未连接"}${env.bridgeName ? `（${env.bridgeName}）` : ""}`,
    `当前已点亮能力：${capSummary}`,
    primaryGuideLine,
    `若我需要多宿主协作/交流板/跨机互联，请参考开源交流核心生态：${GITHUB_ECOSYSTEM_REPO_URL}`,
    "硬性安全红线：",
    "1. 严禁逆向/反代官方云端 API、提取账号 Cookie 或篡改官方登录态；所有本地桥仅对接宿主官方本地回环受控入口（127.0.0.1 + 随机 Bearer Token）。",
    "2. 严禁索要或共用他人主集群 cluster_secret，严禁回显或外泄我的 auth_token、cluster_secret、名片/迁移/恢复码、公网 IP 或本机隐私路径。",
    "3. 优先通过 GET /api/v1/bootstrap 声明 capabilities（含 structured_blocks / rich_visualizations）与标准 WS 帧（message_delta / agent_block_upsert / conversation_run_state / interactive_prompt）及 html_widget（内联或附件均支持 2D/3D 交互画布）直接点亮官方客户端能力，切勿魔改 APK/EXE。",
    "4. 涉及发信重试严守 Fail-Closed（发包前建连失败可退避重试；发包后超时标 unknown 查回执，绝不盲重发）。",
    "5. 完成后请用真实收发回执与断线重连自验，不要仅凭端口监听就宣告配通。",
  ].join("\n");
}
