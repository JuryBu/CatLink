import type { CleanMessageView, DirectoryEntity } from "../api/types.ts";
import {
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  getDisplayTitle,
  isFriendEntity,
  isFriendEntityId,
  isRoomEntity,
} from "./entityHelpers.ts";

export interface IncomingShareFileItem {
  id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  is_image: boolean;
  url: string;
  /** Gateway uploaded file_id when forwarding an existing CatLink file (enables zero-reupload fast forward) */
  file_id?: string;
  /** Safe relative gateway path (/api/v1/files/... or /api/v1/bundles/...) without query token */
  source_url?: string;
  /** Origin storage domain of file_id so transfer/social domains stay isolated */
  source_scope?: "uploads" | "transfer" | "social";
}

export interface IncomingSharePayload {
  batch_id: string;
  created_at_ms: number;
  mode?: "share" | "forward";
  /** Multi-select forwarding mode: combined single message vs sequential individual messages */
  forward_batch_mode?: "combined" | "individual";
  /** When `forward_batch_mode === "individual"`, each selected message as an independent payload */
  individual_payloads?: IncomingSharePayload[];
  source_entity_id?: string;
  text: string;
  subject: string;
  files: IncomingShareFileItem[];
  skipped_reasons: string[];
  /** Preserved voice metadata when forwarding a voice message */
  voice_meta?: {
    duration_ms?: number;
    transcript?: string;
    mime_type?: string;
    name?: string;
  };
}

export interface ShareTargetCandidate {
  entity_id: string;
  title: string;
  subtitle: string;
  kind: "transfer" | "friend" | "board" | "conversation";
  machine_id?: string;
  host?: string;
  is_pinned_quick?: boolean;
  entity?: DirectoryEntity;
}

const ALLOWED_SHARED_URL_PREFIXES = [
  "https://appassets.androidplatform.net/shared-inbox/",
  "/shared-inbox/",
  "https://appassets.androidplatform.net/social-media/",
  "/social-media/",
  "http://catlink-social-media.localhost/",
];

const GATEWAY_FILE_ID_RE = /^[A-Za-z0-9_.-]{4,96}$/;
const GATEWAY_FILE_PATH_RE = /^\/api\/v1\/files\/([A-Za-z0-9_-]{6,80})(?:\/.*)?$/;
const GATEWAY_BUNDLE_PATH_RE = /^\/api\/v1\/bundles\/[^\s"'<>?#]+$/;
const SOCIAL_MEDIA_PATH_RE = /^\/api\/v1\/social\/media\/[^\s"'<>?#]+$/;
const SOCIAL_LOCAL_URL_RE =
  /^(?:https:\/\/appassets\.androidplatform\.net\/social-media\/|http:\/\/catlink-social-media\.localhost\/|\/social-media\/)[A-Za-z0-9_.-]{4,96}$/;
const SAFE_RASTER_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif|bmp|avif);base64,[A-Za-z0-9+/=\s]+$/i;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const MAX_FORWARD_FILES = 10;

const EXT_TO_MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  json: "application/json",
  csv: "text/csv",
  html: "text/html",
  htm: "text/html",
  pdf: "application/pdf",
  zip: "application/zip",
  apk: "application/vnd.android.package-archive",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  avif: "image/avif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  mp4: "video/mp4",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function inferMimeFromFileName(name: string, explicitMime?: string): string {
  const cleanExplicit = explicitMime?.split(";")[0]?.trim().toLowerCase() || "";
  if (cleanExplicit && cleanExplicit !== "*/*" && cleanExplicit !== "application/octet-stream") {
    return cleanExplicit;
  }
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase();
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  }
  return cleanExplicit || "application/octet-stream";
}

function isPreviewableRasterImage(mimeType: string, name: string): boolean {
  const lowerMime = mimeType.toLowerCase();
  if (lowerMime.startsWith("image/") && !lowerMime.includes("svg")) return true;
  return IMAGE_EXT_RE.test(name);
}

/**
 * Extracts a safe relative gateway path (`/api/v1/files/...` or `/api/v1/bundles/...`)
 * stripping host, query token, and fragment while blocking path traversal.
 */
export function extractSafeGatewayRelativePath(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let pathOnly = "";
  if (trimmed.startsWith("/")) {
    pathOnly = trimmed.split(/[?#]/, 1)[0] || "";
  } else if (/^https?:\/\//i.test(trimmed)) {
    try {
      pathOnly = new URL(trimmed).pathname || "";
    } catch {
      return null;
    }
  } else {
    return null;
  }
  if (!pathOnly || pathOnly.includes("..") || pathOnly.includes("\\")) return null;
  if (
    GATEWAY_FILE_PATH_RE.test(pathOnly) ||
    GATEWAY_BUNDLE_PATH_RE.test(pathOnly) ||
    SOCIAL_MEDIA_PATH_RE.test(pathOnly)
  ) {
    return pathOnly;
  }
  return null;
}

export function extractGatewayFileIdFromUrl(rawUrl: unknown): string | null {
  const rel = extractSafeGatewayRelativePath(rawUrl);
  if (!rel) return null;
  const match = GATEWAY_FILE_PATH_RE.exec(rel);
  return match && match[1] ? match[1] : null;
}

export function isValidIncomingShareUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\")) return false;
  if (ALLOWED_SHARED_URL_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return true;
  }
  if (
    trimmed.startsWith("/api/v1/files/") ||
    trimmed.startsWith("/api/v1/bundles/") ||
    trimmed.startsWith("/api/v1/social/media/")
  ) {
    return extractSafeGatewayRelativePath(trimmed) === trimmed;
  }
  return false;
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
  const mode: "share" | "forward" = obj.mode === "forward" ? "forward" : "share";
  const sourceEntityId =
    typeof obj.source_entity_id === "string" && obj.source_entity_id.trim()
      ? obj.source_entity_id.trim()
      : undefined;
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
    const mimeType = inferMimeFromFileName(
      name,
      typeof rec.mime_type === "string" ? rec.mime_type : undefined
    );
    const sizeBytes =
      typeof rec.size_bytes === "number" && Number.isFinite(rec.size_bytes) && rec.size_bytes > 0
        ? Math.floor(rec.size_bytes)
        : 0;
    const safeSourceUrl = extractSafeGatewayRelativePath(rec.source_url) || undefined;
    const rawUrlCandidate =
      typeof rec.url === "string" && rec.url.trim()
        ? rec.url.trim()
        : safeSourceUrl || "";
    if (!id || !name || seenIds.has(id) || !isValidIncomingShareUrl(rawUrlCandidate)) continue;
    seenIds.add(id);
    const explicitFileId =
      typeof rec.file_id === "string" && GATEWAY_FILE_ID_RE.test(rec.file_id.trim())
        ? rec.file_id.trim()
        : undefined;
    const resolvedFileId =
      explicitFileId ||
      extractGatewayFileIdFromUrl(safeSourceUrl) ||
      extractGatewayFileIdFromUrl(rawUrlCandidate) ||
      undefined;
    const resolvedSourceUrl =
      safeSourceUrl ||
      extractSafeGatewayRelativePath(rawUrlCandidate) ||
      (resolvedFileId ? `/api/v1/files/${resolvedFileId}` : undefined);
    const sourceScope: "uploads" | "transfer" | undefined =
      rec.source_scope === "transfer"
        ? "transfer"
        : rec.source_scope === "uploads"
          ? "uploads"
          : undefined;
    const isImage =
      typeof rec.is_image === "boolean"
        ? rec.is_image
        : isPreviewableRasterImage(mimeType, name);
    files.push({
      id,
      name,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      is_image: isImage,
      url: rawUrlCandidate,
      ...(resolvedFileId ? { file_id: resolvedFileId } : {}),
      ...(resolvedSourceUrl ? { source_url: resolvedSourceUrl } : {}),
      ...(sourceScope ? { source_scope: sourceScope } : {}),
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
    mode,
    ...(sourceEntityId ? { source_entity_id: sourceEntityId } : {}),
    text,
    subject,
    files,
    skipped_reasons: skippedReasons,
  };
}

export function buildInAppForwardPayloadFromFile(params: {
  name: string;
  mime?: string;
  bytes?: number;
  fileId?: string;
  url?: string;
  rawUrl?: string;
  isImage?: boolean;
  sourceEntityId?: string;
}): IncomingSharePayload | null {
  const cleanName = params.name.trim() || (params.isImage ? "image.png" : "附件");
  const rawCandidate = (params.rawUrl || params.url || "").trim();
  const safeSocialUrl = SOCIAL_LOCAL_URL_RE.test(rawCandidate)
    ? rawCandidate
    : params.url && SOCIAL_LOCAL_URL_RE.test(params.url.trim())
      ? params.url.trim()
      : null;
  const safeRelPath =
    extractSafeGatewayRelativePath(params.rawUrl) ||
    extractSafeGatewayRelativePath(params.url) ||
    null;
  const explicitFileId =
    params.fileId && GATEWAY_FILE_ID_RE.test(params.fileId.trim())
      ? params.fileId.trim()
      : null;
  const resolvedFileId =
    explicitFileId ||
    extractGatewayFileIdFromUrl(safeRelPath) ||
    extractGatewayFileIdFromUrl(rawCandidate) ||
    null;
  const isSocialOrigin =
    Boolean(safeSocialUrl) ||
    Boolean(safeRelPath && SOCIAL_MEDIA_PATH_RE.test(safeRelPath)) ||
    isFriendEntityId(params.sourceEntityId);
  const resolvedSourceUrl =
    safeSocialUrl ||
    safeRelPath ||
    (resolvedFileId
      ? isSocialOrigin
        ? `/api/v1/social/media/${encodeURIComponent(resolvedFileId)}`
        : `/api/v1/files/${resolvedFileId}`
      : null);
  const safeDataUrl = SAFE_RASTER_DATA_URL_RE.test(rawCandidate) ? rawCandidate : null;
  const effectiveUrl = resolvedSourceUrl || safeDataUrl || "";
  if (!effectiveUrl) return null;

  let mimeType = inferMimeFromFileName(cleanName, params.mime);
  let finalName = cleanName;
  if (safeDataUrl) {
    const dataMimeMatch = /^data:(image\/([a-z0-9+.-]+));base64,/i.exec(safeDataUrl);
    if (dataMimeMatch && dataMimeMatch[1]) {
      mimeType = dataMimeMatch[1].toLowerCase();
      const rawExt = (dataMimeMatch[2] || "png").toLowerCase();
      const ext = rawExt === "jpeg" ? "jpg" : rawExt;
      if (!IMAGE_EXT_RE.test(finalName)) {
        finalName = `${finalName}.${ext}`;
      }
    }
  }
  const isImage =
    typeof params.isImage === "boolean"
      ? params.isImage
      : isPreviewableRasterImage(mimeType, finalName);
  const sizeBytes =
    typeof params.bytes === "number" && Number.isFinite(params.bytes) && params.bytes > 0
      ? Math.floor(params.bytes)
      : 0;
  const sourceScope: "uploads" | "transfer" | "social" = isSocialOrigin
    ? "social"
    : params.sourceEntityId === TRANSFER_ENTITY_ID
      ? "transfer"
      : "uploads";
  const now = Date.now();
  const nonce = Math.random().toString(36).slice(2, 8);

  return {
    batch_id: `fw_${now.toString(36)}_${nonce}`,
    created_at_ms: now,
    mode: "forward",
    ...(params.sourceEntityId ? { source_entity_id: params.sourceEntityId } : {}),
    text: "",
    subject: "",
    files: [
      {
        id: `f_1_${nonce}`,
        name: finalName,
        mime_type: mimeType,
        size_bytes: sizeBytes,
        is_image: isImage,
        url: effectiveUrl,
        ...(resolvedFileId ? { file_id: resolvedFileId } : {}),
        ...(resolvedSourceUrl ? { source_url: resolvedSourceUrl } : {}),
        source_scope: sourceScope,
      },
    ],
    skipped_reasons: [],
  };
}

export function buildInAppForwardPayloadFromMessage(params: {
  message: CleanMessageView;
  sourceEntityId?: string;
}): IncomingSharePayload | null {
  const { message, sourceEntityId } = params;
  const effectiveSourceEntityId = sourceEntityId || message.target_entity || undefined;
  const isSocialSource = isFriendEntityId(effectiveSourceEntityId);
  const sourceScope: "uploads" | "transfer" | "social" = isSocialSource
    ? "social"
    : effectiveSourceEntityId === TRANSFER_ENTITY_ID
      ? "transfer"
      : "uploads";

  const files: IncomingShareFileItem[] = [];
  const skippedReasons: string[] = [];
  const seenFileIds = new Set<string>();
  const seenNameSizes = new Set<string>();
  const nonce = Math.random().toString(36).slice(2, 7);

  const rawAttachments = Array.isArray((message.meta as { attachments?: unknown[] })?.attachments)
    ? ((message.meta as { attachments: Array<Record<string, unknown>> }).attachments || [])
    : [];

  for (const att of rawAttachments) {
    if (!att || typeof att !== "object") continue;
    const fid = typeof att.file_id === "string" ? att.file_id.trim() : "";
    if (!fid || !GATEWAY_FILE_ID_RE.test(fid) || seenFileIds.has(fid)) continue;
    seenFileIds.add(fid);
    const name = typeof att.name === "string" && att.name.trim() ? att.name.trim() : "附件";
    const bytes =
      typeof att.bytes === "number" && Number.isFinite(att.bytes) && att.bytes > 0
        ? Math.floor(att.bytes)
        : 0;
    if (bytes > 0) {
      seenNameSizes.add(`${name}|${bytes}`);
    }
    const mimeType = inferMimeFromFileName(
      name,
      typeof att.mime_type === "string" ? att.mime_type : undefined
    );
    const isImage =
      att.kind === "image" ||
      (att.kind !== "voice" && att.kind !== "file" && isPreviewableRasterImage(mimeType, name));
    const attDirectUrl =
      typeof att.url === "string" && SOCIAL_LOCAL_URL_RE.test(att.url.trim())
        ? att.url.trim()
        : typeof att.preview_url === "string" && SOCIAL_LOCAL_URL_RE.test(att.preview_url.trim())
          ? att.preview_url.trim()
          : null;
    const relPath =
      attDirectUrl ||
      (isSocialSource ? `/api/v1/social/media/${encodeURIComponent(fid)}` : `/api/v1/files/${fid}`);
    files.push({
      id: `f_${files.length + 1}_${nonce}`,
      name,
      mime_type: mimeType,
      size_bytes: bytes,
      is_image: isImage,
      url: relPath,
      file_id: fid,
      source_url: relPath,
      source_scope: sourceScope,
    });
  }

  if (message.bundle_ref && Array.isArray(message.bundle_ref.entries)) {
    const bundleId = message.bundle_ref.bundle_id?.trim();
    if (bundleId) {
      const seenBundleEntries = new Set<string>();
      for (const entry of message.bundle_ref.entries) {
        const name = entry?.name?.trim() || "";
        if (!name || seenBundleEntries.has(name)) continue;
        const bytes =
          typeof entry.raw_bytes === "number" && Number.isFinite(entry.raw_bytes) && entry.raw_bytes > 0
            ? Math.floor(entry.raw_bytes)
            : 0;
        if (bytes > 0 && seenNameSizes.has(`${name}|${bytes}`)) continue;
        seenBundleEntries.add(name);
        const relPath = `/api/v1/bundles/${encodeURIComponent(bundleId)}/entries/${encodeURIComponent(name)}`;
        if (!extractSafeGatewayRelativePath(relPath)) continue;
        const mimeType = inferMimeFromFileName(name, entry.mime);
        files.push({
          id: `b_${files.length + 1}_${nonce}`,
          name,
          mime_type: mimeType,
          size_bytes: bytes,
          is_image: isPreviewableRasterImage(mimeType, name),
          url: relPath,
          source_url: relPath,
          source_scope: sourceScope,
        });
      }
    }
  }

  const rawVoice =
    message.meta && typeof message.meta.voice === "object" && message.meta.voice !== null
      ? (message.meta.voice as Record<string, unknown>)
      : null;
  const voiceFileId =
    rawVoice && typeof rawVoice.file_id === "string" ? rawVoice.file_id.trim() : "";
  if (voiceFileId && GATEWAY_FILE_ID_RE.test(voiceFileId) && !seenFileIds.has(voiceFileId)) {
    seenFileIds.add(voiceFileId);
    const name =
      typeof rawVoice?.name === "string" && rawVoice.name.trim()
        ? rawVoice.name.trim()
        : "语音消息.webm";
    const mimeType = inferMimeFromFileName(
      name,
      typeof rawVoice?.mime_type === "string" ? rawVoice.mime_type : "audio/webm"
    );
    const voiceDirectUrl =
      typeof rawVoice?.url === "string" && SOCIAL_LOCAL_URL_RE.test(rawVoice.url.trim())
        ? rawVoice.url.trim()
        : null;
    const relPath =
      voiceDirectUrl ||
      (isSocialSource
        ? `/api/v1/social/media/${encodeURIComponent(voiceFileId)}`
        : `/api/v1/files/${voiceFileId}`);
    files.push({
      id: `v_${files.length + 1}_${nonce}`,
      name,
      mime_type: mimeType,
      size_bytes: 0,
      is_image: false,
      url: relPath,
      file_id: voiceFileId,
      source_url: relPath,
      source_scope: sourceScope,
    });
  }

  const rawSticker =
    message.meta && typeof message.meta.sticker === "object" && message.meta.sticker !== null
      ? (message.meta.sticker as Record<string, unknown>)
      : null;
  const stickerDataUrlRaw =
    rawSticker && typeof rawSticker.data_url === "string"
      ? rawSticker.data_url.trim()
      : rawSticker && typeof rawSticker.dataUrl === "string"
        ? rawSticker.dataUrl.trim()
        : "";
  const stickerLabel =
    rawSticker && typeof rawSticker.label === "string" && rawSticker.label.trim()
      ? rawSticker.label.trim()
      : "表情包";
  const hasSafeStickerImage = SAFE_RASTER_DATA_URL_RE.test(stickerDataUrlRaw);
  if (hasSafeStickerImage) {
    const mimeMatch = /^data:(image\/([a-z0-9+.-]+));base64,/i.exec(stickerDataUrlRaw);
    const mimeType = mimeMatch?.[1]?.toLowerCase() || "image/png";
    const rawExt = (mimeMatch?.[2] || "png").toLowerCase();
    const ext = rawExt === "jpeg" ? "jpg" : rawExt;
    const cleanStickerName = stickerLabel.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 48) || "sticker";
    files.push({
      id: `stk_${files.length + 1}_${nonce}`,
      name: /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(cleanStickerName)
        ? cleanStickerName
        : `${cleanStickerName}.${ext}`,
      mime_type: mimeType,
      size_bytes: 0,
      is_image: true,
      url: stickerDataUrlRaw,
      source_scope: sourceScope,
    });
  }

  let finalFiles = files;
  if (files.length > MAX_FORWARD_FILES) {
    finalFiles = files.slice(0, MAX_FORWARD_FILES);
    skippedReasons.push(`单次转发最多附带 ${MAX_FORWARD_FILES} 个文件，已自动截取前 ${MAX_FORWARD_FILES} 个`);
  }

  let cleanText = (message.body || "").trim();
  if (cleanText) {
    const lines = cleanText.split(/\r?\n/).filter((line) => {
      const normalized = line.trim().replace(/\s+/g, " ");
      if (
        hasSafeStickerImage &&
        (normalized === `[表情包: ${stickerLabel}]` ||
          normalized === `[表情包:${stickerLabel}]` ||
          normalized === "[表情包]")
      ) {
        return false;
      }
      if (voiceFileId && (normalized === "[语音消息]" || normalized === "[语音]")) {
        return false;
      }
      return true;
    });
    cleanText = lines.join("\n").trim();
  }

  if (!cleanText && finalFiles.length === 0) {
    return null;
  }

  const preservedVoiceMeta =
    rawVoice && voiceFileId
      ? {
          ...(typeof rawVoice.duration_ms === "number" && Number.isFinite(rawVoice.duration_ms)
            ? { duration_ms: rawVoice.duration_ms }
            : {}),
          ...(typeof rawVoice.transcript === "string" && rawVoice.transcript.trim()
            ? { transcript: rawVoice.transcript.trim() }
            : {}),
          ...(typeof rawVoice.mime_type === "string" && rawVoice.mime_type.trim()
            ? { mime_type: rawVoice.mime_type.trim() }
            : {}),
          ...(typeof rawVoice.name === "string" && rawVoice.name.trim()
            ? { name: rawVoice.name.trim() }
            : {}),
        }
      : undefined;

  const now = Date.now();
  return {
    batch_id: `fw_${now.toString(36)}_${nonce}`,
    created_at_ms: now,
    mode: "forward",
    ...(effectiveSourceEntityId ? { source_entity_id: effectiveSourceEntityId } : {}),
    text: cleanText,
    subject: "",
    files: finalFiles,
    skipped_reasons: skippedReasons,
    ...(preservedVoiceMeta ? { voice_meta: preservedVoiceMeta } : {}),
  };
}

export function pickDefaultShareTargetEntityId(params: {
  candidates: ShareTargetCandidate[];
  mode?: "share" | "forward";
  defaultTargetEntityId?: string | null;
  sourceEntityId?: string | null;
}): string {
  const { candidates, mode = "share", defaultTargetEntityId, sourceEntityId } = params;
  if (candidates.length === 0) {
    if (defaultTargetEntityId && defaultTargetEntityId !== "owner:inbox") {
      return defaultTargetEntityId;
    }
    return TRANSFER_ENTITY_ID;
  }
  if (mode === "forward") {
    const other = sourceEntityId
      ? candidates.find((c) => c.entity_id !== sourceEntityId)
      : candidates[0];
    if (other) return other.entity_id;
    return candidates[0].entity_id;
  }
  if (
    defaultTargetEntityId &&
    defaultTargetEntityId !== "owner:inbox" &&
    candidates.some((c) => c.entity_id === defaultTargetEntityId)
  ) {
    return defaultTargetEntityId;
  }
  const transfer = candidates.find((c) => c.entity_id === TRANSFER_ENTITY_ID);
  return transfer ? transfer.entity_id : candidates[0].entity_id;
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
  pureSocialMode?: boolean;
}): ShareTargetCandidate[] {
  const { entities, customAliases, resolvedTitles, pinnedEntities, query, pureSocialMode } = params;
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
    const isFriend = isFriendEntity(e);
    if (isFriend && e.blocked) continue;
    if (isRoomEntity(e)) continue;
    const isBoard = !isFriend && (e.kind === "board" || e.entity_id.startsWith("board:"));
    const machineLabel = e.machine_id ? formatMachineName(e.machine_id) : "";
    const hostLabel = e.host ? formatHostName(e.host) : "";
    const subtitleParts = isFriend
      ? ["真人好友 · 端到端加密", e.online ? "在线" : ""].filter(Boolean)
      : isBoard
        ? ["交流板", machineLabel].filter(Boolean)
        : [machineLabel, hostLabel, e.workspace ? e.workspace.split(/[/\\]/).pop() || "" : ""].filter(Boolean);

    const searchable = `${title} ${e.alias || ""} ${e.title || ""} ${isFriend ? "好友 friend" : ""} ${subtitleParts.join(" ")} ${e.entity_id}`.toLowerCase();
    if (q && !searchable.includes(q)) continue;

    const pinnedBoost = pinnedSet.has(e.entity_id) ? 100 : 0;
    const friendBoost = isFriend ? 35 : 0;
    const hasRealMsgTs = typeof e.last_message_at_ms === "number" && e.last_message_at_ms > 0;
    const recentBoost = hasRealMsgTs ? 25 : e.last_activity_ms ? 20 : 0;
    const titleMatchBoost = q && title.toLowerCase().includes(q) ? 50 : 0;

    others.push({
      candidate: {
        entity_id: e.entity_id,
        title,
        subtitle: subtitleParts.join(" · ") || (isFriend ? "真人好友" : isBoard ? "交流板" : "私聊对话"),
        kind: isFriend ? "friend" : isBoard ? "board" : "conversation",
        machine_id: isFriend ? undefined : e.machine_id,
        host: isFriend ? undefined : e.host,
        entity: e,
      },
      score: pinnedBoost + friendBoost + recentBoost + titleMatchBoost,
      ts: (hasRealMsgTs ? e.last_message_at_ms : e.last_activity_ms) || 0,
    });
  }

  others.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.ts !== a.ts) return b.ts - a.ts;
    return a.candidate.title.localeCompare(b.candidate.title, "zh-CN");
  });

  const result: ShareTargetCandidate[] = [];
  const transferMatches =
    !pureSocialMode &&
    (!q || "文件传输助手 transfer 手机 电脑 传输".toLowerCase().includes(q));
  if (transferMatches) {
    result.push(transferCandidate);
  }
  for (const item of others) {
    result.push(item.candidate);
  }
  return result;
}
