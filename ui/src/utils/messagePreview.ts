export interface RawLastMessageSummary {
  body?: string;
  created_at_ms?: number;
  from_machine?: string;
  has_bundle?: boolean;
  /** Bridge v3.1.4+ lightweight media summary fields emitted by listEntitySummaries */
  last_preview?: string;
  media_kind?: string;
  attachment_count?: number;
  meta?: Record<string, unknown>;
  bundle_ref?: { entries?: Array<{ name?: string; mime?: string }> } | null;
  sender_display?: { title?: string; host?: string; machine_id?: string };
}

const SUMMARY_IMG_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const SUMMARY_AUDIO_EXT_RE = /\.(m4a|mp3|ogg|opus|wav|aac|flac|webm)$/i;

export const MIN_VALID_CLIENT_TS_MS = 1_577_836_800_000; // 2020-01-01T00:00:00Z
export const MAX_FUTURE_CLIENT_TS_SKEW_MS = 5 * 60 * 1000; // +5 minutes

/**
 * Strips client-only `preview_items` from `ContextReference[]` so UI thumbnails/excerpts
 * never leak into Outbox IndexedDB, localStorage, bridge RingStore, or cloud sync.
 */
export function stripContextRefPreviewItems<T extends Record<string, unknown>>(
  refs: T[] | null | undefined
): Array<Omit<T, "preview_items">> | undefined {
  if (!Array.isArray(refs) || refs.length === 0) return undefined;
  return refs.map((ref) => {
    if (!ref || typeof ref !== "object") return ref as Omit<T, "preview_items">;
    if (!("preview_items" in ref)) return { ...ref } as Omit<T, "preview_items">;
    const { preview_items: _discard, ...rest } = ref;
    return rest as Omit<T, "preview_items">;
  });
}

/**
 * Sanitizes an outgoing `meta` object so nested `meta.context_refs` never carries
 * client-only `preview_items`. Optionally strips `context_refs` entirely for friend DMs.
 */
export function sanitizeOutgoingMetaContextRefs(
  meta: Record<string, unknown> | null | undefined,
  options?: { dropContextRefs?: boolean }
): Record<string, unknown> | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const next: Record<string, unknown> = { ...meta };
  if (options?.dropContextRefs) {
    delete next.context_refs;
    return Object.keys(next).length > 0 ? next : undefined;
  }
  if (Array.isArray(next.context_refs)) {
    const cleaned = stripContextRefPreviewItems(next.context_refs as Array<Record<string, unknown>>);
    if (cleaned && cleaned.length > 0) {
      next.context_refs = cleaned;
    } else {
      delete next.context_refs;
    }
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Single source of truth for validating `client_created_at_ms` across Outbox,
 * MessageBubble display, and multi-select forward ordering.
 * Accepts only strict safe integer timestamps in [2020-01-01, now + 5min].
 */
export function resolveValidClientCreatedAtMs(
  meta: Record<string, unknown> | null | undefined,
  fallbackMs: number,
  topLevelClientTs?: unknown,
  nowMs = Date.now()
): number {
  const candidates: unknown[] = [meta?.client_created_at_ms, topLevelClientTs];
  const maxAllowed = nowMs + MAX_FUTURE_CLIENT_TS_SKEW_MS;
  for (const raw of candidates) {
    if (
      typeof raw === "number" &&
      Number.isSafeInteger(raw) &&
      raw >= MIN_VALID_CLIENT_TS_MS &&
      raw <= maxAllowed
    ) {
      return raw;
    }
  }
  return fallbackMs;
}

/**
 * Derives a clean non-empty sidebar preview from `last_message`, falling back to
 * `[图片]`, `[N 张图片]`, `[语音]`, `[表情包]`, or `[文件] ...` when a media-only
 * message has an empty text body (prevents Transfer Assistant from reverting to its
 * placeholder description after sending screenshots).
 */
export function deriveLastMessagePreview(
  lastMsg: RawLastMessageSummary | null | undefined,
  explicitPreview?: unknown
): string | undefined {
  if (typeof explicitPreview === "string" && explicitPreview.trim()) {
    return explicitPreview.trim();
  }
  if (typeof lastMsg?.last_preview === "string" && lastMsg.last_preview.trim()) {
    return lastMsg.last_preview.trim();
  }
  const body = typeof lastMsg?.body === "string" ? lastMsg.body.trim() : "";
  if (body) return body;

  const meta = lastMsg?.meta && typeof lastMsg.meta === "object" ? lastMsg.meta : null;
  const rawAttachments = Array.isArray(meta?.attachments)
    ? (meta.attachments as Array<Record<string, unknown>>)
    : [];
  const bundleEntries = Array.isArray(lastMsg?.bundle_ref?.entries)
    ? lastMsg.bundle_ref.entries
    : [];

  if (meta?.sticker && typeof meta.sticker === "object") {
    const lbl =
      typeof (meta.sticker as { label?: unknown }).label === "string"
        ? (meta.sticker as { label: string }).label.trim()
        : "";
    return lbl ? `[表情包: ${lbl}]` : "[表情包]";
  }

  if (rawAttachments.length > 0) {
    let imageCount = 0;
    let voiceCount = 0;
    let stickerCount = 0;
    const fileNames: string[] = [];
    for (const att of rawAttachments) {
      if (!att || typeof att !== "object") continue;
      const kind = typeof att.kind === "string" ? att.kind.toLowerCase() : "";
      const mime = typeof att.mime_type === "string" ? att.mime_type.toLowerCase() : "";
      const name = typeof att.name === "string" ? att.name.trim() : "";
      if (kind === "sticker") {
        stickerCount += 1;
      } else if (kind === "voice" || mime.startsWith("audio/") || SUMMARY_AUDIO_EXT_RE.test(name)) {
        voiceCount += 1;
      } else if (kind === "image" || mime.startsWith("image/") || SUMMARY_IMG_EXT_RE.test(name)) {
        imageCount += 1;
      } else {
        fileNames.push(name || "文件");
      }
    }
    if (stickerCount > 0 && imageCount === 0 && voiceCount === 0 && fileNames.length === 0) {
      return "[表情包]";
    }
    if (imageCount > 0 && fileNames.length === 0 && voiceCount === 0 && stickerCount === 0) {
      return imageCount === 1 ? "[图片]" : `[${imageCount} 张图片]`;
    }
    if (voiceCount > 0 && imageCount === 0 && fileNames.length === 0 && stickerCount === 0) {
      return "[语音]";
    }
    if (fileNames.length > 0 && imageCount === 0 && voiceCount === 0 && stickerCount === 0) {
      return fileNames.length === 1
        ? `[文件] ${fileNames[0]}`
        : `[${fileNames.length} 个文件] ${fileNames[0]}`;
    }
    const parts: string[] = [];
    if (imageCount > 0) parts.push(imageCount === 1 ? "[图片]" : `[${imageCount} 张图片]`);
    if (stickerCount > 0) parts.push("[表情包]");
    if (voiceCount > 0) parts.push("[语音]");
    if (fileNames.length > 0) parts.push(`[文件] ${fileNames[0]}`);
    if (parts.length > 0) return parts.join(" ");
  }

  if (bundleEntries.length > 0) {
    const imgCount = bundleEntries.filter((e) => {
      const m = typeof e?.mime === "string" ? e.mime.toLowerCase() : "";
      const n = typeof e?.name === "string" ? e.name : "";
      return m.startsWith("image/") || SUMMARY_IMG_EXT_RE.test(n);
    }).length;
    if (imgCount === bundleEntries.length) {
      return imgCount === 1 ? "[图片]" : `[${imgCount} 张图片]`;
    }
    const rawFirst = bundleEntries[0]?.name;
    const firstName = typeof rawFirst === "string" ? rawFirst.trim() : "";
    return firstName ? `[文件] ${firstName}` : "[附件]";
  }

  if (meta?.voice && typeof meta.voice === "object") {
    return "[语音]";
  }
  const refs = Array.isArray(meta?.context_refs) ? meta.context_refs : [];
  if (refs.length > 0) {
    return "[引用上下文]";
  }
  const quotes = Array.isArray(meta?.quote_excerpts) ? meta.quote_excerpts : [];
  if (quotes.length > 0) {
    return "[引用回复]";
  }
  if (meta?.interactive_prompt && typeof meta.interactive_prompt === "object") {
    return "[交互卡片]";
  }
  const blocks = Array.isArray(meta?.blocks) ? meta.blocks : [];
  if (blocks.length > 0) {
    return "[结构化内容]";
  }
  // Bridge v3.1.4+ structured lightweight media_kind + attachment_count summary fallback
  const mediaKind = typeof lastMsg?.media_kind === "string" ? lastMsg.media_kind.toLowerCase() : "";
  const attCount =
    typeof lastMsg?.attachment_count === "number" && Number.isFinite(lastMsg.attachment_count)
      ? Math.max(0, Math.floor(lastMsg.attachment_count))
      : 0;
  if (mediaKind === "image") {
    return attCount > 1 ? `[${attCount} 张图片]` : "[图片]";
  }
  if (mediaKind === "voice" || mediaKind === "audio") {
    return "[语音]";
  }
  if (mediaKind === "video") {
    return "[视频]";
  }
  if (mediaKind === "sticker") {
    return "[表情包]";
  }
  if (mediaKind === "file" || attCount > 0) {
    return attCount > 1 ? `[${attCount} 个文件]` : "[文件]";
  }
  if (lastMsg?.has_bundle === true) {
    return "[附件]";
  }
  return undefined;
}
