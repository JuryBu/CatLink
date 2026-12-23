/**
 * Pure planning and bounded-stream helpers for silent background offline media prefetch
 * (Wi-Fi + 5G). Keeps App.tsx concise and makes candidate selection and size enforcement
 * 100% unit-testable.
 */

import type { CleanMessageView, SafeAttachmentMeta } from "../api/types.ts";
import { extractFileExtension } from "./fileAttachment.ts";

export const AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const AUTO_PREFETCH_FILE_MAX_BYTES = 4 * 1024 * 1024;
export const AUTO_PREFETCH_MAX_THUMBS = 24;
export const AUTO_PREFETCH_MAX_ORIGINAL_IMAGES = 16;
export const AUTO_PREFETCH_MAX_FILES = 12;

const RECENT_MESSAGES_PER_ENTITY = 16;
const DEFAULT_MAX_RECENT_EXTRA_ENTITIES = 3;

export interface PrefetchThumbCandidate {
  fid: string;
  sourceMachine?: string;
}

export interface PrefetchOriginalImageCandidate {
  fid: string;
  name: string;
  mime: string;
  bytes: number;
  sourceMachine?: string;
}

export interface PrefetchFileCandidate {
  fid: string;
  name: string;
  mime: string;
  bytes: number;
  sourceMachine?: string;
}

export interface OfflinePrefetchPlan {
  thumbs: PrefetchThumbCandidate[];
  originalImages: PrefetchOriginalImageCandidate[];
  files: PrefetchFileCandidate[];
}

export interface BuildOfflinePrefetchPlanParams {
  messagesByEntity: Record<string, CleanMessageView[]>;
  selectedEntityId: string | null;
  transferEntityId: string;
  isFriendEntity: (eid: string) => boolean;
  maxRecentExtraEntities?: number;
}

const VALID_FILE_ID_RE = /^[A-Za-z0-9_.-]{4,128}$/;

const RASTER_IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "avif",
  "heic",
  "heif",
  "ico",
  "tif",
  "tiff",
  "jxl",
]);

const VIDEO_EXTS = new Set([
  "mp4",
  "mkv",
  "mov",
  "avi",
  "flv",
  "wmv",
  "m4v",
  "3gp",
  "3g2",
  "ogv",
  "mpg",
  "mpeg",
  "rmvb",
  "vob",
]);

const INSTALLER_OR_IMAGE_EXTS = new Set([
  "apk",
  "aab",
  "xapk",
  "apks",
  "exe",
  "msi",
  "dmg",
  "pkg",
  "deb",
  "rpm",
  "appimage",
  "iso",
  "img",
  "vhd",
  "vhdx",
  "vmdk",
]);

const BINARY_ARCHIVE_EXTS = new Set([
  "zip",
  "7z",
  "rar",
  "tar",
  "gz",
  "tgz",
  "xz",
  "bz2",
  "zst",
  "lz4",
  "cab",
  "bin",
  "dll",
  "so",
  "dylib",
  "wasm",
  "o",
  "a",
  "lib",
  "class",
  "jar",
  "war",
]);

const DISALLOWED_FILE_MIMES = new Set([
  "application/vnd.android.package-archive",
  "application/x-msdownload",
  "application/x-msi",
  "application/x-apple-diskimage",
  "application/x-iso9660-image",
  "application/zip",
  "application/x-zip-compressed",
  "application/x-7z-compressed",
  "application/vnd.rar",
  "application/x-rar-compressed",
  "application/x-tar",
  "application/gzip",
  "application/x-gzip",
  "application/x-bzip2",
  "application/x-xz",
  "application/x-executable",
  "application/x-sharedlib",
  "application/x-mach-binary",
]);

const ALLOWED_PREFETCH_FILE_EXTS = new Set([
  // Reading / documents / web / vector
  "md",
  "markdown",
  "txt",
  "log",
  "pdf",
  "html",
  "htm",
  "xhtml",
  "svg",
  "docx",
  "xlsx",
  "pptx",
  "doc",
  "xls",
  "ppt",
  "csv",
  "tsv",
  // Structured data / papers / source code
  "json",
  "xml",
  "yaml",
  "yml",
  "toml",
  "tex",
  "bib",
  "py",
  "ts",
  "tsx",
  "js",
  "mjs",
  "jsx",
  "css",
  "kt",
  "java",
  "rs",
  "go",
  "c",
  "cpp",
  "h",
  "sh",
  "ps1",
  "sql",
  // Audio / voice
  "mp3",
  "wav",
  "ogg",
  "m4a",
  "aac",
  "opus",
  "flac",
]);

function normalizeCleanMime(rawMime: string | null | undefined): string {
  if (typeof rawMime !== "string") return "";
  return rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
}

function isRasterImageMimeOrExt(name: string, cleanMime: string): boolean {
  if (cleanMime.startsWith("image/") && cleanMime !== "image/svg+xml") {
    return true;
  }
  const ext = extractFileExtension(name);
  return Boolean(ext && RASTER_IMAGE_EXTS.has(ext));
}

function isAllowedPrefetchMime(cleanMime: string): boolean {
  if (!cleanMime || cleanMime === "application/octet-stream") return false;
  if (cleanMime.startsWith("text/")) return true;
  if (cleanMime.startsWith("audio/")) return true;
  if (cleanMime === "application/pdf") return true;
  if (cleanMime === "application/json" || cleanMime.endsWith("+json")) return true;
  if (
    cleanMime === "application/xml" ||
    cleanMime === "application/xhtml+xml" ||
    cleanMime.endsWith("+xml")
  ) {
    return true;
  }
  if (cleanMime === "image/svg+xml") return true;
  if (cleanMime.includes("officedocument")) return true;
  if (
    cleanMime === "application/msword" ||
    cleanMime === "application/vnd.ms-excel" ||
    cleanMime === "application/vnd.ms-powerpoint"
  ) {
    return true;
  }
  if (
    cleanMime === "application/javascript" ||
    cleanMime === "application/x-yaml" ||
    cleanMime === "application/toml"
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether a non-image attachment is eligible for silent background prefetch.
 *
 * - Rejects raster images (handled via `originalImages`), videos, installers, disk images,
 *   and binary archives.
 * - Treats `.webm` strictly as video unless MIME is explicitly `audio/*`.
 * - Allow-lists common readable documents, source code, vector SVG, and audio/voice files.
 * - Allows unknown sizes (`bytes <= 0`) to proceed so the streaming fetcher can enforce
 *   `Content-Length` and bounded chunk reading.
 */
export function isEligibleAutoPrefetchFile(
  name: string,
  mime: string,
  bytes: number,
  maxBytes = AUTO_PREFETCH_FILE_MAX_BYTES
): boolean {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : AUTO_PREFETCH_FILE_MAX_BYTES;
  if (bytes === Infinity || (Number.isFinite(bytes) && bytes > 0 && bytes > limit)) {
    return false;
  }

  const ext = extractFileExtension(name);
  const cleanMime = normalizeCleanMime(mime);

  // Exclude raster images (handled separately via originalImages)
  if (isRasterImageMimeOrExt(name, cleanMime)) {
    return false;
  }

  // Exclude video; `.webm` is eligible ONLY when explicitly declared as `audio/*`
  if (cleanMime.startsWith("video/")) {
    return false;
  }
  if (ext === "webm") {
    return cleanMime.startsWith("audio/");
  }
  if (ext && VIDEO_EXTS.has(ext)) {
    return false;
  }

  // Exclude installers, disk images, and binary archives
  if (ext && (INSTALLER_OR_IMAGE_EXTS.has(ext) || BINARY_ARCHIVE_EXTS.has(ext))) {
    return false;
  }
  if (cleanMime && DISALLOWED_FILE_MIMES.has(cleanMime)) {
    return false;
  }

  // Allow-list readable documents, code, SVG, and audio/voice materials
  if (ext && ALLOWED_PREFETCH_FILE_EXTS.has(ext)) {
    return true;
  }
  return isAllowedPrefetchMime(cleanMime);
}

function isSocialMediaUrlLike(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const lower = raw.trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("/api/v1/social/media/") ||
    lower.startsWith("/social-media/") ||
    lower.includes("appassets.androidplatform.net/social-media/") ||
    lower.includes("catlink-social-media.localhost/") ||
    lower.startsWith("catlink-social-media:")
  );
}

function isSafeNonFriendFileId(fid: string): boolean {
  if (!fid || fid.includes("..")) return false;
  if (isSocialMediaUrlLike(fid)) return false;
  return VALID_FILE_ID_RE.test(fid);
}

interface RawAttachmentRecord extends Partial<SafeAttachmentMeta> {
  source_machine?: unknown;
  url?: unknown;
  e2ee?: unknown;
  social_media?: unknown;
}

function isFriendAttachment(att: RawAttachmentRecord): boolean {
  if (att.e2ee === true || att.social_media === true) return true;
  if (isSocialMediaUrlLike(att.url) || isSocialMediaUrlLike(att.preview_url)) return true;
  return false;
}

function latestMessageTimestampMs(msgs: CleanMessageView[]): number {
  let latest = 0;
  for (const m of msgs) {
    const ts = typeof m?.created_at_ms === "number" && Number.isFinite(m.created_at_ms) ? m.created_at_ms : 0;
    if (ts > latest) latest = ts;
  }
  return latest;
}

/**
 * Builds the prioritized background offline prefetch plan across non-friend entities:
 * 1. Currently selected non-friend entity
 * 2. File Transfer Assistant entity (deduplicated)
 * 3. Top N most recently active extra non-friend entities (default 3)
 *
 * Scans the latest 16 messages per entity in reverse chronological order and produces
 * deduplicated, capped queues for thumbnails, original images (<= 8 MiB), and files (<= 4 MiB).
 */
export function buildOfflinePrefetchPlan(params: BuildOfflinePrefetchPlanParams): OfflinePrefetchPlan {
  const {
    messagesByEntity,
    selectedEntityId,
    transferEntityId,
    isFriendEntity,
    maxRecentExtraEntities = DEFAULT_MAX_RECENT_EXTRA_ENTITIES,
  } = params;

  const extraLimit = Math.max(
    0,
    Number.isFinite(maxRecentExtraEntities) ? Math.floor(maxRecentExtraEntities) : DEFAULT_MAX_RECENT_EXTRA_ENTITIES
  );

  const orderedEntities: string[] = [];
  const addedEntities = new Set<string>();

  const tryAddEntity = (eid: string | null | undefined) => {
    if (typeof eid !== "string") return;
    const clean = eid.trim();
    if (!clean || addedEntities.has(clean) || isFriendEntity(clean)) return;
    const msgs = messagesByEntity[clean];
    if (!Array.isArray(msgs) || msgs.length === 0) return;
    addedEntities.add(clean);
    orderedEntities.push(clean);
  };

  // Priority 1: currently selected entity
  tryAddEntity(selectedEntityId);
  // Priority 2: transfer assistant entity
  tryAddEntity(transferEntityId);

  // Priority 3: other loaded non-friend entities ordered by latest created_at_ms descending
  if (extraLimit > 0) {
    const extras: Array<{ eid: string; latestMs: number }> = [];
    for (const [eid, msgs] of Object.entries(messagesByEntity)) {
      if (!eid || addedEntities.has(eid) || isFriendEntity(eid)) continue;
      if (!Array.isArray(msgs) || msgs.length === 0) continue;
      extras.push({ eid, latestMs: latestMessageTimestampMs(msgs) });
    }
    extras.sort((a, b) => (b.latestMs !== a.latestMs ? b.latestMs - a.latestMs : a.eid.localeCompare(b.eid)));
    for (const item of extras.slice(0, extraLimit)) {
      addedEntities.add(item.eid);
      orderedEntities.push(item.eid);
    }
  }

  const thumbs: PrefetchThumbCandidate[] = [];
  const originalImages: PrefetchOriginalImageCandidate[] = [];
  const files: PrefetchFileCandidate[] = [];

  const seenThumbs = new Set<string>();
  const seenOriginalImages = new Set<string>();
  const seenFiles = new Set<string>();

  const allFull = () =>
    thumbs.length >= AUTO_PREFETCH_MAX_THUMBS &&
    originalImages.length >= AUTO_PREFETCH_MAX_ORIGINAL_IMAGES &&
    files.length >= AUTO_PREFETCH_MAX_FILES;

  for (const eid of orderedEntities) {
    if (allFull()) break;
    const msgs = messagesByEntity[eid];
    if (!Array.isArray(msgs) || msgs.length === 0) continue;

    const recent = msgs.slice(-RECENT_MESSAGES_PER_ENTITY);
    for (let i = recent.length - 1; i >= 0; i -= 1) {
      if (allFull()) break;
      const m = recent[i];
      if (!m) continue;
      if (typeof m.target_entity === "string" && m.target_entity && isFriendEntity(m.target_entity)) {
        continue;
      }

      const rawMeta = m.meta && typeof m.meta === "object" ? (m.meta as Record<string, unknown>) : null;
      const atts = Array.isArray(rawMeta?.attachments)
        ? (rawMeta.attachments as RawAttachmentRecord[])
        : [];
      const voiceMeta =
        rawMeta?.voice && typeof rawMeta.voice === "object"
          ? (rawMeta.voice as { file_id?: unknown; mime_type?: unknown; bytes?: unknown })
          : null;
      const voiceFileId = typeof voiceMeta?.file_id === "string" ? voiceMeta.file_id.trim() : "";
      const voiceMime = typeof voiceMeta?.mime_type === "string" ? voiceMeta.mime_type.trim() : "";

      const normalizedAtts: RawAttachmentRecord[] = [...atts];
      if (voiceFileId && !atts.some((x) => typeof x?.file_id === "string" && x.file_id.trim() === voiceFileId)) {
        normalizedAtts.push({
          file_id: voiceFileId,
          kind: "voice",
          mime_type: voiceMime || "audio/ogg",
          bytes: typeof voiceMeta?.bytes === "number" ? voiceMeta.bytes : 0,
          name: `voice_${voiceFileId.slice(-8)}.ogg`,
        });
      }
      if (normalizedAtts.length === 0) continue;

      for (const a of normalizedAtts) {
        if (allFull()) break;
        if (!a || typeof a !== "object") continue;
        const fid = typeof a.file_id === "string" ? a.file_id.trim() : "";
        if (!isSafeNonFriendFileId(fid)) continue;
        if (isFriendAttachment(a)) continue;

        const rawName = typeof a.name === "string" ? a.name.trim() : "";
        const rawMime =
          (typeof a.mime_type === "string" && a.mime_type.trim()) ||
          (voiceFileId && voiceFileId === fid && voiceMime ? voiceMime : "");
        const cleanMime = normalizeCleanMime(rawMime);
        const isVoice = a.kind === "voice" || (Boolean(voiceFileId) && voiceFileId === fid);
        const name =
          rawName ||
          (isVoice
            ? `voice_${fid.slice(-8)}.${cleanMime.includes("webm") ? "webm" : cleanMime.includes("mp4") || cleanMime.includes("m4a") ? "m4a" : "ogg"}`
            : "");
        const bytes =
          typeof a.bytes === "number" && Number.isFinite(a.bytes) && a.bytes > 0
            ? Math.floor(a.bytes)
            : 0;
        const sourceMachine =
          (typeof a.source_machine === "string" && a.source_machine.trim()) ||
          (typeof m.from_machine === "string" && m.from_machine.trim()) ||
          undefined;

        const isSvg = extractFileExtension(name) === "svg" || cleanMime === "image/svg+xml";
        const isRasterImg =
          !isVoice &&
          !isSvg &&
          (a.kind === "image" || isRasterImageMimeOrExt(name, cleanMime));

        if (isRasterImg) {
          if (thumbs.length < AUTO_PREFETCH_MAX_THUMBS && !seenThumbs.has(fid)) {
            seenThumbs.add(fid);
            thumbs.push({ fid, sourceMachine });
          }
          if (
            originalImages.length < AUTO_PREFETCH_MAX_ORIGINAL_IMAGES &&
            !seenOriginalImages.has(fid) &&
            (bytes <= 0 || bytes <= AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES)
          ) {
            seenOriginalImages.add(fid);
            originalImages.push({
              fid,
              name,
              mime: cleanMime,
              bytes,
              sourceMachine,
            });
          }
        } else if (
          files.length < AUTO_PREFETCH_MAX_FILES &&
          !seenFiles.has(fid) &&
          isEligibleAutoPrefetchFile(name, cleanMime, bytes, AUTO_PREFETCH_FILE_MAX_BYTES)
        ) {
          seenFiles.add(fid);
          files.push({
            fid,
            name,
            mime: cleanMime,
            bytes,
            sourceMachine,
          });
        }
      }
    }
  }

  return { thumbs, originalImages, files };
}

async function cancelResponseBodyQuietly(resp: Response): Promise<void> {
  try {
    if (resp.body && typeof resp.body.cancel === "function") {
      await resp.body.cancel();
    }
  } catch {
    // ignore cancel errors
  }
}

/**
 * Safely reads a Fetch `Response` into a `Blob` while enforcing a strict upper byte limit.
 *
 * 1. Inspects `Content-Length` upfront and immediately cancels the stream if it exceeds `maxBytes`.
 * 2. Streams chunks via `resp.body.getReader()`, accumulating bytes incrementally and cancelling
 *    immediately if the running total ever exceeds `maxBytes` (prevents buffering huge files in RAM).
 * 3. Preserves `Content-Type` on the returned `Blob`.
 */
export async function readResponseBlobBounded(
  resp: Response,
  maxBytes: number
): Promise<{ blob: Blob | null; exceeded: boolean }> {
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
  if (limit <= 0) {
    await cancelResponseBodyQuietly(resp);
    return { blob: null, exceeded: true };
  }

  const rawContentLength = resp.headers?.get?.("content-length")?.trim() ?? "";
  if (rawContentLength && /^\d+$/.test(rawContentLength)) {
    const declaredBytes = Number(rawContentLength);
    if (Number.isFinite(declaredBytes) && declaredBytes > limit) {
      await cancelResponseBodyQuietly(resp);
      return { blob: null, exceeded: true };
    }
  }

  const contentType = resp.headers?.get?.("content-type")?.trim() || "";

  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: BlobPart[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > limit) {
          try {
            await reader.cancel();
          } catch {
            // ignore cancel error
          }
          return { blob: null, exceeded: true };
        }
        const view =
          value.buffer instanceof ArrayBuffer
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : new Uint8Array(value);
        chunks.push(view);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore lock release error
      }
    }

    const blob = new Blob(chunks, contentType ? { type: contentType } : undefined);
    return { blob, exceeded: false };
  }

  // Fallback for environments or synthetic Responses without a ReadableStream body
  const fallbackBlob = await resp.blob();
  if (fallbackBlob.size > limit) {
    return { blob: null, exceeded: true };
  }
  const normalizedBlob =
    contentType && !fallbackBlob.type
      ? new Blob([fallbackBlob], { type: contentType })
      : fallbackBlob;
  return { blob: normalizedBlob, exceeded: false };
}
