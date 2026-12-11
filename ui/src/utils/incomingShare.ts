import type { DirectoryEntity } from "../api/types.ts";
import {
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  getDisplayTitle,
} from "./entityHelpers.ts";

export interface IncomingShareFileItem {
  id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  is_image: boolean;
  url: string;
}

export interface IncomingSharePayload {
  batch_id: string;
  created_at_ms: number;
  text: string;
  subject: string;
  files: IncomingShareFileItem[];
  skipped_reasons: string[];
}

export interface ShareTargetCandidate {
  entity_id: string;
  title: string;
  subtitle: string;
  kind: "transfer" | "board" | "conversation";
  machine_id?: string;
  host?: string;
  is_pinned_quick?: boolean;
  entity?: DirectoryEntity;
}

const ALLOWED_SHARED_URL_PREFIXES = [
  "https://appassets.androidplatform.net/shared-inbox/",
  "/shared-inbox/",
];

export function isValidIncomingShareUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return false;
  return ALLOWED_SHARED_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function normalizeIncomingSharePayload(raw: unknown): IncomingSharePayload | null {
  let obj: Record<string, unknown> | null = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    obj = raw as Record<string, unknown>;
  }
  if (!obj) return null;

  const batchId = typeof obj.batch_id === "string" ? obj.batch_id.trim() : "";
  if (!batchId || batchId.length > 96) return null;

  const createdAtMs =
    typeof obj.created_at_ms === "number" && Number.isFinite(obj.created_at_ms)
      ? obj.created_at_ms
      : Date.now();
  const text = typeof obj.text === "string" ? obj.text.trim() : "";
  const subject = typeof obj.subject === "string" ? obj.subject.trim() : "";

  const rawFiles = Array.isArray(obj.files) ? obj.files : [];
  const files: IncomingShareFileItem[] = [];
  const seenIds = new Set<string>();
  for (const item of rawFiles) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const mimeType =
      typeof rec.mime_type === "string" && rec.mime_type.trim()
        ? rec.mime_type.trim()
        : "application/octet-stream";
    const sizeBytes =
      typeof rec.size_bytes === "number" && Number.isFinite(rec.size_bytes) && rec.size_bytes > 0
        ? Math.floor(rec.size_bytes)
        : 0;
    if (!id || !name || seenIds.has(id) || !isValidIncomingShareUrl(rec.url)) continue;
    seenIds.add(id);
    const isImage =
      typeof rec.is_image === "boolean"
        ? rec.is_image
        : mimeType.toLowerCase().startsWith("image/") && !mimeType.toLowerCase().includes("svg");
    files.push({
      id,
      name,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      is_image: isImage,
      url: rec.url.trim(),
    });
  }

  const skippedReasons = Array.isArray(obj.skipped_reasons)
    ? obj.skipped_reasons
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map((s) => s.trim())
    : [];

  if (files.length === 0 && !text && !subject && skippedReasons.length === 0) {
    return null;
  }

  return {
    batch_id: batchId,
    created_at_ms: createdAtMs,
    text,
    subject,
    files,
    skipped_reasons: skippedReasons,
  };
}

export function buildInitialShareComposerText(payload: IncomingSharePayload): string {
  const subject = payload.subject.trim();
  const text = payload.text.trim();
  if (!subject) return text;
  if (!text) return subject;
  if (text.includes(subject)) return text;
  return `${subject}\n${text}`;
}

export function buildShareTargetCandidates(params: {
  entities: DirectoryEntity[];
  customAliases: Record<string, string>;
  resolvedTitles: Record<string, string>;
  pinnedEntities: string[];
  query: string;
}): ShareTargetCandidate[] {
  const { entities, customAliases, resolvedTitles, pinnedEntities, query } = params;
  const q = query.trim().toLowerCase();
  const pinnedSet = new Set(pinnedEntities);

  const transferEntity = entities.find((e) => e.entity_id === TRANSFER_ENTITY_ID);
  const transferCandidate: ShareTargetCandidate = {
    entity_id: TRANSFER_ENTITY_ID,
    title: "文件传输助手",
    subtitle: "手机 ↔ 电脑 · 独立持久传输空间",
    kind: "transfer",
    is_pinned_quick: true,
    entity: transferEntity,
  };

  const others: Array<{ candidate: ShareTargetCandidate; score: number; ts: number }> = [];
  const seen = new Set<string>([TRANSFER_ENTITY_ID, "owner:inbox", "P_owner"]);

  for (const e of entities) {
    if (!e.entity_id || seen.has(e.entity_id)) continue;
    if (e.kind === "inbox" || e.kind === "transfer") continue;
    seen.add(e.entity_id);

    const title = getDisplayTitle(e, {
      entity_aliases: customAliases,
      resolved_titles: resolvedTitles,
    });
    const isBoard = e.kind === "board" || e.entity_id.startsWith("board:");
    const machineLabel = e.machine_id ? formatMachineName(e.machine_id) : "";
    const hostLabel = e.host ? formatHostName(e.host) : "";
    const subtitleParts = isBoard
      ? ["交流板", machineLabel].filter(Boolean)
      : [machineLabel, hostLabel, e.workspace ? e.workspace.split(/[/\\]/).pop() || "" : ""].filter(Boolean);

    const searchable = `${title} ${e.alias || ""} ${e.title || ""} ${subtitleParts.join(" ")} ${e.entity_id}`.toLowerCase();
    if (q && !searchable.includes(q)) continue;

    const pinnedBoost = pinnedSet.has(e.entity_id) ? 100 : 0;
    const recentBoost = e.last_activity_ms ? 20 : 0;
    const titleMatchBoost = q && title.toLowerCase().includes(q) ? 50 : 0;

    others.push({
      candidate: {
        entity_id: e.entity_id,
        title,
        subtitle: subtitleParts.join(" · ") || (isBoard ? "交流板" : "私聊对话"),
        kind: isBoard ? "board" : "conversation",
        machine_id: e.machine_id,
        host: e.host,
        entity: e,
      },
      score: pinnedBoost + recentBoost + titleMatchBoost,
      ts: e.last_activity_ms || 0,
    });
  }

  others.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.candidate.title.localeCompare(b.candidate.title, "zh-CN");
  });

  const result: ShareTargetCandidate[] = [];
  const transferMatches =
    !q ||
    "文件传输助手 transfer 手机 电脑 传输".toLowerCase().includes(q);
  if (transferMatches) {
    result.push(transferCandidate);
  }
  for (const item of others) {
    result.push(item.candidate);
  }
  return result;
}
