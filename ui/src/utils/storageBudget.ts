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

/**
 * Interactive crop exporter used by AvatarCropModal:
 * Draws an exact source rectangle (sx, sy, sw, sh in natural pixels) into a crisp square WebP/JPEG (~6-12 KB).
 */
export function exportCroppedAvatarDataUrl(
  img: HTMLImageElement,
  crop: { sx: number; sy: number; sw: number; sh: number },
  size = 160,
  quality = 0.86
): { dataUrl: string; approxBytes: number } {
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("浏览器不支持 Canvas 裁剪");
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, size, size);

  let dataUrl = canvas.toDataURL("image/webp", quality);
  if (!dataUrl.startsWith("data:image/webp")) {
    dataUrl = canvas.toDataURL("image/jpeg", quality);
  }
  const approxBytes = Math.round((dataUrl.length * 3) / 4);
  return { dataUrl, approxBytes };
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
    const scale = Math.min(1, maxDimension / Math.max(nw, nh));
    const width = Math.max(1, Math.round(nw * scale));
    const height = Math.max(1, Math.round(nh * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("浏览器不支持 Canvas");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    let dataUrl = canvas.toDataURL("image/webp", quality);
    if (!dataUrl.startsWith("data:image/webp")) {
      dataUrl = canvas.toDataURL("image/png");
    }
    const approxBytes = Math.round((dataUrl.length * 3) / 4);
    return { dataUrl, approxBytes };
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
