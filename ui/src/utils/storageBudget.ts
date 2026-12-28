/**
 * CatCloud-grade memory & storage hygiene:
 * - Zero uncontrolled disk sprawl: wallpapers, avatars & stickers are downscaled & compressed cleanly in-memory.
 * - Strict bounded ObjectURL LRU cache for attachment images: evicts and revokes promptly so memory stays flat.
 */

export interface MemoryImageCacheStats {
  entries: number;
  maxEntries: number;
  approxBytes: number;
}

/**
 * Strict raster data URL sanitizer: blocks data:image/svg+xml XSS and arbitrary http(s) SSRF tracking URLs.
 */
export function sanitizeRasterImageDataUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const trimmed = url.trim();
  if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export class BoundedObjectUrlCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly map = new Map<string, { url: string; bytes: number }>();
  private totalBytes = 0;

  constructor(maxEntries = 64, maxBytes = 36 * 1024 * 1024) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
  }

  get(key: string): string | null {
    const found = this.map.get(key);
    if (!found) return null;
    this.map.delete(key);
    this.map.set(key, found);
    return found.url;
  }

  put(key: string, blob: Blob): string {
    const existing = this.map.get(key);
    if (existing) {
      // Reuse existing live ObjectURL to avoid revoking an actively rendered <img>
      this.map.delete(key);
      this.map.set(key, existing);
      return existing.url;
    }

    const url = URL.createObjectURL(blob);
    const bytes = blob.size;
    this.map.set(key, { url, bytes });
    this.totalBytes += bytes;

    while (this.map.size > this.maxEntries || (this.totalBytes > this.maxBytes && this.map.size > 1)) {
      const oldestKey = this.map.keys().next().value;
      if (!oldestKey) break;
      const entry = this.map.get(oldestKey);
      if (entry) {
        URL.revokeObjectURL(entry.url);
        this.totalBytes -= entry.bytes;
      }
      this.map.delete(oldestKey);
    }
    return url;
  }

  deleteByPredicate(predicate: (key: string) => boolean): number {
    let removed = 0;
    for (const [key, entry] of Array.from(this.map.entries())) {
      if (!predicate(key)) continue;
      URL.revokeObjectURL(entry.url);
      this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
      this.map.delete(key);
      removed += 1;
    }
    return removed;
  }

  clear(): void {
    for (const entry of this.map.values()) {
      URL.revokeObjectURL(entry.url);
    }
    this.map.clear();
    this.totalBytes = 0;
  }

  stats(): MemoryImageCacheStats {
    return {
      entries: this.map.size,
      maxEntries: this.maxEntries,
      approxBytes: this.totalBytes,
    };
  }
}

export async function compressImageFileToWallpaperDataUrl(
  file: File | Blob,
  maxDimension = 2200,
  quality = 0.84
): Promise<{ dataUrl: string; approxBytes: number; width: number; height: number }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("图片解码失败"));
      el.src = objectUrl;
    });

    const scale = Math.min(1, maxDimension / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("浏览器不支持 Canvas 压缩");
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, 0, 0, width, height);

    let dataUrl = canvas.toDataURL("image/webp", quality);
    if (!dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/jpeg", quality);
    }
    const approxBytes = Math.round((dataUrl.length * 3) / 4);
    return { dataUrl, approxBytes, width, height };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Safe single-avatar ceiling below backend 32 KiB limit (leaving margin for JSON escaping). */
export const MAX_AVATAR_DATA_URL_BYTES = 28 * 1024;
/** Safe social-card avatar ceiling below social 24 KiB limit. */
export const MAX_SOCIAL_AVATAR_DATA_URL_BYTES = 22 * 1024;

/**
 * Interactive crop exporter used by AvatarCropModal:
 * Draws an exact source rectangle (sx, sy, sw, sh in natural pixels) into a crisp square WebP/JPEG (~6-14 KB)
 * and adaptively steps down quality/dimension if a complex texture or JPEG fallback exceeds `maxBytes`.
 */
export function exportCroppedAvatarDataUrl(
  img: HTMLImageElement,
  crop: { sx: number; sy: number; sw: number; sh: number },
  size = 160,
  quality = 0.86,
  maxBytes = MAX_AVATAR_DATA_URL_BYTES
): { dataUrl: string; approxBytes: number } {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("浏览器不支持 Canvas 裁剪");
  }
  const sizeCandidates = Array.from(
    new Set([size, 144, 128, 112, 96, 80, 64].map((d) => Math.min(size, Math.max(64, d))))
  ).sort((a, b) => b - a);
  const qualityCandidates = Array.from(
    new Set([quality, 0.78, 0.68, 0.56, 0.44, 0.34].map((q) => Math.min(quality, q)))
  ).sort((a, b) => b - a);

  let bestDataUrl = "";
  let bestBytes = Number.POSITIVE_INFINITY;

  for (const dim of sizeCandidates) {
    canvas.width = dim;
    canvas.height = dim;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, dim, dim);
    ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, dim, dim);

    let drewWhiteBgForJpeg = false;
    for (const q of qualityCandidates) {
      let dataUrl = canvas.toDataURL("image/webp", q);
      if (!dataUrl.startsWith("data:image/webp")) {
        if (!drewWhiteBgForJpeg) {
          // Fill white background before JPEG fallback so transparent PNG avatars never turn black
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, dim, dim);
          ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, dim, dim);
          drewWhiteBgForJpeg = true;
        }
        dataUrl = canvas.toDataURL("image/jpeg", q);
      }
      const utf8Bytes = utf8ByteLength(dataUrl);
      if (utf8Bytes < bestBytes) {
        bestDataUrl = dataUrl;
        bestBytes = utf8Bytes;
      }
      if (utf8Bytes <= maxBytes) {
        return { dataUrl, approxBytes: Math.round((dataUrl.length * 3) / 4) };
      }
    }
  }
  if (bestBytes > maxBytes) {
    throw new Error(`图片细节较复杂，压缩后仍超过 ${Math.floor(maxBytes / 1024)} KB，请换一张或放大裁剪`);
  }
  return { dataUrl: bestDataUrl, approxBytes: Math.round((bestDataUrl.length * 3) / 4) };
}

export async function compressImageFileToAvatarDataUrl(
  file: File | Blob,
  size = 160,
  quality = 0.84
): Promise<{ dataUrl: string; approxBytes: number }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("头像图片解码失败"));
      el.src = objectUrl;
    });

    const nw = Math.max(1, img.naturalWidth || 1);
    const nh = Math.max(1, img.naturalHeight || 1);
    const crop = Math.min(nw, nh);
    const sx = Math.floor((nw - crop) / 2);
    const sy = Math.floor((nh - crop) / 2);
    return exportCroppedAvatarDataUrl(img, { sx, sy, sw: crop, sh: crop }, size, quality);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Must stay aligned with backend MAX_PROFILE_STICKERS & MAX_PROFILE_AVATAR_BYTES (32 KiB) to prevent HTTP 413 sync failures. */
export const MAX_CUSTOM_STICKERS = 60;
export const MAX_STICKER_DATA_URL_BYTES = 32 * 1024;

function utf8ByteLength(str: string): number {
  return typeof TextEncoder !== "undefined" ? new TextEncoder().encode(str).length : str.length;
}

export async function compressStickerFileToDataUrl(
  file: File | Blob,
  maxDimension = 180,
  quality = 0.82
): Promise<{ dataUrl: string; approxBytes: number }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("表情包图片解码失败"));
      el.src = objectUrl;
    });

    const nw = Math.max(1, img.naturalWidth || 1);
    const nh = Math.max(1, img.naturalHeight || 1);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持 Canvas");

    const dimCandidates = Array.from(
      new Set([maxDimension, 160, 136, 112, 96].map((d) => Math.min(maxDimension, d)))
    ).sort((a, b) => b - a);
    const qualityCandidates = Array.from(
      new Set([quality, 0.72, 0.58, 0.44, 0.34].map((q) => Math.min(quality, q)))
    ).sort((a, b) => b - a);

    for (const dim of dimCandidates) {
      const scale = Math.min(1, dim / Math.max(nw, nh));
      const width = Math.max(1, Math.round(nw * scale));
      const height = Math.max(1, Math.round(nh * scale));
      canvas.width = width;
      canvas.height = height;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);

      for (const q of qualityCandidates) {
        let dataUrl = canvas.toDataURL("image/webp", q);
        if (!dataUrl.startsWith("data:image/webp")) {
          // Fallback to JPEG for opaque/size-capped safety if WebP encoding is unavailable
          const pngUrl = canvas.toDataURL("image/png");
          dataUrl = utf8ByteLength(pngUrl) <= MAX_STICKER_DATA_URL_BYTES ? pngUrl : canvas.toDataURL("image/jpeg", q);
        }
        const rawBytes = utf8ByteLength(dataUrl);
        if (rawBytes <= MAX_STICKER_DATA_URL_BYTES) {
          return { dataUrl, approxBytes: Math.round((dataUrl.length * 3) / 4) };
        }
      }
    }

    throw new Error("图片压缩后仍超出 32 KB 同步上限，请换一张更简洁的表情图片");
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Sniffs header bytes to detect animated WebP (ANIM chunk) or APNG (acTL chunk)
 * so canvas downscaling never freezes animated stickers/images into a static frame.
 */
async function isAnimatedWebpOrApng(blob: Blob): Promise<boolean> {
  try {
    const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
    const text = String.fromCharCode(...head);
    const lower = blob.type.toLowerCase();
    if (lower.includes("webp") && text.includes("ANIM")) return true;
    if (lower.includes("png") && text.includes("acTL")) return true;
    return false;
  } catch {
    return false;
  }
}

export interface BubbleThumbnailResult {
  blob: Blob;
  downscaled: boolean;
}

/**
 * Generates a crisp, memory-light bubble preview thumbnail for oversized raster images
 * while preserving tall screenshot legibility (pixel-area budget with short-edge floor),
 * PNG transparency, and animated GIF/WebP/APNG motion.
 */
export async function createBubbleThumbnailBlob(
  blob: Blob,
  maxEdge = 960,
  quality = 0.88
): Promise<BubbleThumbnailResult> {
  if (typeof document === "undefined" || !blob.type.startsWith("image/")) {
    return { blob, downscaled: false };
  }
  const lowerType = blob.type.toLowerCase();
  // Preserve animated GIFs, SVGs and already lightweight images untouched
  if (lowerType.includes("gif") || lowerType.includes("svg") || blob.size <= 180 * 1024) {
    return { blob, downscaled: false };
  }
  if (await isAnimatedWebpOrApng(blob)) {
    return { blob, downscaled: false };
  }
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode_failed"));
      el.src = objectUrl;
    });
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (nw <= 0 || nh <= 0) {
      return { blob, downscaled: false };
    }

    // For normal aspect images, cap long edge at maxEdge (960px).
    // For tall screenshots (aspect > 2.2), cap by pixel area (~1.1M px) with a crisp short-edge floor (>=560px)
    // and hard long-edge guard (<=2400px) so text never turns blurry.
    const longEdge = Math.max(nw, nh);
    const shortEdge = Math.min(nw, nh);
    const aspect = longEdge / Math.max(1, shortEdge);
    let scale = 1;
    if (aspect > 2.2) {
      const targetPixels = 1_100_000;
      const areaScale = Math.sqrt(targetPixels / Math.max(1, nw * nh));
      const floorScale = Math.min(1, 560 / Math.max(1, shortEdge));
      const hardCapScale = Math.min(1, 2400 / Math.max(1, longEdge));
      scale = Math.min(1, Math.min(hardCapScale, Math.max(areaScale, floorScale)));
    } else if (longEdge > maxEdge) {
      scale = maxEdge / longEdge;
    }

    if (scale >= 0.96) {
      return { blob, downscaled: false };
    }

    const width = Math.max(1, Math.round(nw * scale));
    const height = Math.max(1, Math.round(nh * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { blob, downscaled: false };
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const preserveAlpha = lowerType.includes("png") || lowerType.includes("webp") || lowerType.includes("avif");
    const fallbackMime = preserveAlpha ? "image/png" : "image/jpeg";
    const outBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(
        (res) => {
          if (res && res.size > 0) {
            resolve(res);
          } else {
            canvas.toBlob((fb) => resolve(fb), fallbackMime, preserveAlpha ? undefined : quality);
          }
        },
        "image/webp",
        quality
      );
    });
    if (outBlob && outBlob.size > 0 && outBlob.size < blob.size) {
      return { blob: outBlob, downscaled: true };
    }
    return { blob, downscaled: false };
  } catch {
    return { blob, downscaled: false };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Generates a compact persistent WebP/JPEG thumbnail (<= 48 KiB default, preferring <= 30 KiB)
 * to store in the gateway's permanent `chat-thumbs/` tier and local IndexedDB disk cache.
 * Preserves readability of tall/long screenshots by applying pixel-area sizing instead of
 * collapsing short edges down to illegible strips.
 */
export async function createPersistentThumbBlob(
  blob: Blob,
  maxBytes = 48 * 1024
): Promise<Blob | null> {
  if (typeof document === "undefined" || !blob.type.startsWith("image/")) {
    return null;
  }
  const lower = blob.type.toLowerCase();
  if (lower.includes("svg")) return null;
  // Aim under 30 KiB first so thumbnails survive even legacy 32 KiB cross-machine sync caps
  const preferredSyncBytes = Math.min(maxBytes, 30 * 1024);
  if (blob.size > 0 && blob.size <= preferredSyncBytes && (lower.includes("webp") || lower.includes("jpeg") || lower.includes("png"))) {
    return blob;
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode_failed"));
      el.src = objectUrl;
    });
    const nw = img.naturalWidth || 0;
    const nh = img.naturalHeight || 0;
    if (nw <= 0 || nh <= 0) return null;

    const aspect = Math.max(nw / nh, nh / nw);
    const isLongScreenshot = aspect > 2.2;

    const attempts: Array<{ maxEdge: number; longShortEdge: number; quality: number }> = [
      { maxEdge: 640, longShortEdge: 360, quality: 0.76 },
      { maxEdge: 520, longShortEdge: 300, quality: 0.68 },
      { maxEdge: 420, longShortEdge: 260, quality: 0.60 },
      { maxEdge: 340, longShortEdge: 220, quality: 0.52 },
      { maxEdge: 260, longShortEdge: 180, quality: 0.42 },
    ];
    let bestWithinMax: Blob | null = null;
    for (const att of attempts) {
      let scale: number;
      if (isLongScreenshot) {
        // Protect short edge readability on tall/wide screenshots while capping total pixel area
        const shortSide = Math.min(nw, nh);
        const shortScale = Math.min(1, att.longShortEdge / shortSide);
        const maxPixels = att.maxEdge * att.maxEdge * 1.4;
        const areaScale = Math.min(1, Math.sqrt(maxPixels / (nw * nh)));
        scale = Math.min(shortScale, areaScale);
      } else {
        scale = Math.min(1, att.maxEdge / Math.max(nw, nh));
      }
      const w = Math.max(1, Math.round(nw * scale));
      const h = Math.max(1, Math.round(nh * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const out = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob(
          (res) => {
            if (res && res.size > 0) {
              resolve(res);
              return;
            }
            // Paint white backdrop before opaque JPEG fallback so transparent PNGs never turn black
            ctx.save();
            ctx.globalCompositeOperation = "destination-over";
            ctx.fillStyle = "#ffffff";
            ctx.fillRect(0, 0, w, h);
            ctx.restore();
            canvas.toBlob((fb) => resolve(fb), "image/jpeg", att.quality);
          },
          "image/webp",
          att.quality
        );
      });
      if (out && out.size > 0) {
        if (out.size <= preferredSyncBytes) {
          return out;
        }
        // Prefer the smallest candidate still within maxBytes so legacy sync caps are most likely to pass
        if (out.size <= maxBytes && (!bestWithinMax || out.size < bestWithinMax.size)) {
          bestWithinMax = out;
        }
      }
    }
    return bestWithinMax;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function estimateLocalStorageFootprintBytes(): number {
  if (typeof window === "undefined") return 0;
  let total = 0;
  try {
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (!k || !k.startsWith("catlink.")) continue;
      const v = window.localStorage.getItem(k) || "";
      total += (k.length + v.length) * 2;
    }
  } catch {
    return 0;
  }
  return total;
}

export const DEFAULT_OLDER_IMAGES_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_CLEAR_UPLOADS_MIN_AGE_MS = 365 * 24 * 60 * 60 * 1000;

export type SelectiveClearUploadsMode = "none" | "older_images" | "all_uploads";

export type ClearBackendCacheRequestPlan =
  | {
      allowed: true;
      mode: SelectiveClearUploadsMode;
      body: Record<string, unknown>;
    }
  | {
      allowed: false;
      mode: SelectiveClearUploadsMode;
      reason: string;
    };

/**
 * Builds the `POST /api/v1/storage/clear-cache` request body with a strict fail-closed guard:
 * - `"older_images"` requires Bridge `capabilities.selective_clear_uploads_v1 === true` (v3.1.13+)
 *   and NEVER falls back to legacy `{ clear_uploads: true }`, which would wipe audio/video/docs.
 * - `"all_uploads"` sends both `clear_uploads_mode: "all_uploads"` and `clear_uploads: true`
 *   for transparent backward compatibility across new and legacy bridges.
 */
export function buildClearBackendCacheRequest(options: {
  clearUploads?: boolean;
  clearUploadsMode?: SelectiveClearUploadsMode;
  minAgeMs?: number;
  supportsSelectiveClearUploads?: boolean;
}): ClearBackendCacheRequestPlan {
  const mode: SelectiveClearUploadsMode =
    options.clearUploadsMode ?? (options.clearUploads ? "all_uploads" : "none");

  if (mode === "older_images") {
    if (!options.supportsSelectiveClearUploads) {
      return {
        allowed: false,
        mode,
        reason:
          "当前电脑网关暂不支持按类型仅清理旧原图（为防止误删音频、视频和文档，已自动拦截），请先将电脑网关更新至 v3.1.13 或以上版本",
      };
    }
    const rawAge = options.minAgeMs;
    const minAgeMs =
      typeof rawAge === "number" && Number.isFinite(rawAge)
        ? Math.min(MAX_CLEAR_UPLOADS_MIN_AGE_MS, Math.max(0, Math.floor(rawAge)))
        : DEFAULT_OLDER_IMAGES_MIN_AGE_MS;
    // Deliberately omit legacy `clear_uploads: true` so no intermediary/older bridge can misinterpret it as wipe-all
    return {
      allowed: true,
      mode,
      body: {
        clear_uploads_mode: "older_images",
        min_age_ms: minAgeMs,
      },
    };
  }

  if (mode === "all_uploads") {
    return {
      allowed: true,
      mode,
      body: {
        clear_uploads: true,
        clear_uploads_mode: "all_uploads",
      },
    };
  }

  return {
    allowed: true,
    mode: "none",
    body: {},
  };
}
