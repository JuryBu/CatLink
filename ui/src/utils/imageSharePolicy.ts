import {
  formatMachineDisplayName,
  type MachinePresenceState,
} from "./machinePresence.ts";

export interface ImageShareActionSource {
  url: string;
  rawUrl?: string;
  name?: string;
  /** True ONLY when `url` is a verified full-resolution original blob (e.g. upgraded in lightbox). */
  isOriginalBlob?: boolean;
  /** Set when upstream already verified the original is evicted/missing/offline on the source host. */
  originalUnavailableHint?: string;
}

export interface ImageOriginalActionPlan {
  /** Normalized original target URL with any accidental `?variant=thumb` stripped. */
  originalUrl: string;
  /** True when the caller should skip any client-side blob conversion and hand `originalUrl` straight to native/platform. */
  useDirectUrlOnly: boolean;
  /** True when `src.url` is a verified full-res original `blob:` (or the sole local blob source). */
  canUseDisplayBlobAsOriginal: boolean;
  /** True when checking scoped IndexedDB `readOfflineOriginalImage` is appropriate before native URL fetch. */
  canCheckOfflineOriginalCache: boolean;
  /** True ONLY when original is confirmed unavailable or device/source is offline so falling back to a thumbnail is honest. */
  allowThumbFallback: boolean;
  /** Human-readable reason shown to user whenever thumbnail fallback is actually used. */
  thumbFallbackNotice: string;
}

const SOCIAL_MEDIA_URL_RE =
  /^(?:https:\/\/appassets\.androidplatform\.net\/social-media\/|http:\/\/catlink-social-media\.localhost\/|\/social-media\/|\/api\/v1\/social\/media\/)/i;

const GATEWAY_ASSET_PATH_RE = /\/api\/v1\/(?:files|bundles)\//i;

/**
 * Strips any `?variant=thumb` or `&variant=thumb` query parameter from a gateway asset URL
 * so external share, save-to-device, and clipboard copy always target the lossless original.
 */
export function stripThumbVariantFromUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("data:") ||
    trimmed.startsWith("blob:") ||
    !/(?:[?&])variant=thumb(?:&|#|$)/i.test(trimmed)
  ) {
    return trimmed;
  }
  const hashIdx = trimmed.indexOf("#");
  const baseAndQuery = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const hashPart = hashIdx >= 0 ? trimmed.slice(hashIdx) : "";
  const qIdx = baseAndQuery.indexOf("?");
  if (qIdx < 0) return trimmed;

  const base = baseAndQuery.slice(0, qIdx);
  const query = baseAndQuery.slice(qIdx + 1);
  const kept = query
    .split("&")
    .filter((pair) => {
      if (!pair) return false;
      const eqIdx = pair.indexOf("=");
      const key = (eqIdx >= 0 ? pair.slice(0, eqIdx) : pair).trim().toLowerCase();
      const val = (eqIdx >= 0 ? pair.slice(eqIdx + 1) : "").trim().toLowerCase();
      return !(key === "variant" && val === "thumb");
    });

  return kept.length > 0 ? `${base}?${kept.join("&")}${hashPart}` : `${base}${hashPart}`;
}

export function isSocialMediaDirectUrl(url: string): boolean {
  const trimmed = String(url || "").trim();
  if (!trimmed) return false;
  if (SOCIAL_MEDIA_URL_RE.test(trimmed)) return true;
  return /\/api\/v1\/social\/media\//i.test(trimmed);
}

export function isGatewayOriginalAssetUrl(url: string): boolean {
  const trimmed = String(url || "").trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return false;
  return GATEWAY_ASSET_PATH_RE.test(trimmed);
}

/**
 * Extracts explicit `source_machine` query parameter from a gateway asset URL, if present.
 */
export function extractSourceMachineFromUrl(rawUrl: string): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return null;
  const qIdx = trimmed.indexOf("?");
  if (qIdx < 0) return null;
  const hashIdx = trimmed.indexOf("#", qIdx);
  const query = hashIdx >= 0 ? trimmed.slice(qIdx + 1, hashIdx) : trimmed.slice(qIdx + 1);
  for (const pair of query.split("&")) {
    if (!pair) continue;
    const eqIdx = pair.indexOf("=");
    if (eqIdx < 0) continue;
    const key = pair.slice(0, eqIdx).trim().toLowerCase();
    if (key !== "source_machine") continue;
    const rawVal = pair.slice(eqIdx + 1).trim();
    if (!rawVal) return null;
    try {
      const decoded = decodeURIComponent(rawVal).trim();
      return decoded || null;
    } catch {
      return rawVal;
    }
  }
  return null;
}

/**
 * Produces a stable canonical lookup key for tracking known-unavailable (e.g. 410 evicted)
 * original image URLs independent of ephemeral local port, token, or variant parameters.
 */
export function canonicalImageUrlKey(rawUrl: string): string {
  const stripped = stripThumbVariantFromUrl(rawUrl);
  if (!stripped) return "";
  const m = /(\/api\/v1\/(?:files|bundles)\/[^?#]+)/i.exec(stripped);
  if (m && m[1]) return m[1];
  return stripped.split("#")[0] || stripped;
}

/**
 * Resolves the authoritative offline hint for a specific image URL.
 *
 * When the image URL carries `?source_machine=<M>` and `machinePresence.known` is true,
 * checks that actual source machine's live online status rather than blindly trusting the
 * active conversation entity's machine (critical for cross-machine boards, forwards,
 * File Transfer Assistant, and `@` context-reference previews).
 */
export function resolveImageSourceOfflineHint(params: {
  targetUrl: string;
  fallbackEntityOfflineHint?: string | null;
  machinePresence?: MachinePresenceState | null;
  machineNames?: Record<string, string>;
}): string | null {
  const sourceMachine = extractSourceMachineFromUrl(params.targetUrl);
  const presence = params.machinePresence;
  if (sourceMachine && presence?.known) {
    const normalizedSource = sourceMachine.trim().toLowerCase();
    const isSourceOnline = presence.onlineMachines.some(
      (m) => m.trim().toLowerCase() === normalizedSource
    );
    if (isSourceOnline) {
      return null;
    }
    const label = formatMachineDisplayName(sourceMachine, params.machineNames);
    return `${label}离线，上线后可查看`;
  }
  const fallback = String(params.fallbackEntityOfflineHint || "").trim();
  return fallback || null;
}

/**
 * Resolves a deterministic, lossless-first plan for sharing or saving an image on Android / Desktop / Web.
 *
 * Guarantees:
 * - Never hijacks a chat bubble thumbnail `blob:` URL or `thumbDiskCache` entry while the lossless
 *   original is available online or in native persistent cache.
 * - Friend E2EE media always goes straight to the native local social-media handler (zero plaintext cache).
 * - Only degrades to thumbnail when the original is confirmed unavailable or the source/network is offline
 *   and no local original exists, always surfacing an honest notice.
 */
export function resolveImageOriginalActionPlan(params: {
  src: ImageShareActionSource;
  isAndroid: boolean;
  isConnected: boolean;
  sourceOfflineHint?: string | null;
  hasNativeCachedOriginal?: boolean;
}): ImageOriginalActionPlan {
  const displayUrl = String(params.src.url || "").trim();
  const rawCandidate = String(params.src.rawUrl || "").trim();
  const rawNormalized = stripThumbVariantFromUrl(rawCandidate);
  const displayNormalized = stripThumbVariantFromUrl(displayUrl);
  const originalUrl = rawNormalized || displayNormalized;

  if (!originalUrl) {
    return {
      originalUrl: "",
      useDirectUrlOnly: true,
      canUseDisplayBlobAsOriginal: false,
      canCheckOfflineOriginalCache: false,
      allowThumbFallback: false,
      thumbFallbackNotice: "",
    };
  }

  // 1. Pure inline data:image/* (custom stickers, data-URI images)
  if (originalUrl.startsWith("data:")) {
    return {
      originalUrl,
      useDirectUrlOnly: true,
      canUseDisplayBlobAsOriginal: false,
      canCheckOfflineOriginalCache: false,
      allowThumbFallback: false,
      thumbFallbackNotice: "",
    };
  }

  // 2. Friend E2EE media: hand directly to native social media handler, never touch plaintext caches
  if (isSocialMediaDirectUrl(originalUrl)) {
    return {
      originalUrl,
      useDirectUrlOnly: true,
      canUseDisplayBlobAsOriginal: false,
      canCheckOfflineOriginalCache: false,
      allowThumbFallback: false,
      thumbFallbackNotice: "",
    };
  }

  // 3. Pure local blob: with no remote rawUrl (e.g. unsent local preview)
  if (originalUrl.startsWith("blob:")) {
    return {
      originalUrl,
      useDirectUrlOnly: !params.isAndroid,
      canUseDisplayBlobAsOriginal: true,
      canCheckOfflineOriginalCache: false,
      allowThumbFallback: false,
      thumbFallbackNotice: "",
    };
  }

  const explicitUnavailable = String(params.src.originalUnavailableHint || "").trim();
  const offlineHint = String(params.sourceOfflineHint || "").trim();
  const isOffline = !params.isConnected || Boolean(offlineHint);
  const hasNativeCached = Boolean(params.hasNativeCachedOriginal);

  // 4. Native Android 320 MiB persistent original cache already holds the exact lossless file:
  //    zero-copy FileProvider share / instant save works for any file size (even >16 MiB) and offline.
  if (params.isAndroid && hasNativeCached) {
    return {
      originalUrl,
      useDirectUrlOnly: true,
      canUseDisplayBlobAsOriginal: false,
      canCheckOfflineOriginalCache: false,
      allowThumbFallback: false,
      thumbFallbackNotice: "",
    };
  }

  const allowThumbFallback = Boolean(explicitUnavailable || isOffline);
  const thumbFallbackNotice = explicitUnavailable
    ? `${explicitUnavailable}，已改为使用高清缩略图`
    : offlineHint
      ? `${offlineHint.replace(/，?上线后可查看$/, "")}且未缓存原图，已改为使用高清缩略图`
      : "当前离线且未缓存原图，已改为使用高清缩略图";

  return {
    originalUrl,
    useDirectUrlOnly: false,
    // Strictly require explicit `isOriginalBlob === true` so bubble thumbnail blob: URLs are NEVER mistaken for originals
    canUseDisplayBlobAsOriginal: Boolean(params.src.isOriginalBlob && displayUrl.startsWith("blob:")),
    canCheckOfflineOriginalCache: params.isAndroid && isGatewayOriginalAssetUrl(originalUrl),
    allowThumbFallback,
    thumbFallbackNotice: allowThumbFallback ? thumbFallbackNotice : "",
  };
}

/**
 * Orders candidate URLs for desktop/web "Copy image to clipboard":
 * always prefers the lossless `rawUrl` (with any `?variant=thumb` stripped) over the bubble thumbnail `url`.
 */
export function orderClipboardImageCandidates(url: string, rawUrl?: string): string[] {
  const normalizedRaw = rawUrl ? stripThumbVariantFromUrl(rawUrl) : "";
  const trimmedUrl = String(url || "").trim();
  const normalizedUrl = trimmedUrl ? stripThumbVariantFromUrl(trimmedUrl) : "";
  const candidates: string[] = [];
  const pushUnique = (u: string) => {
    if (u && !candidates.includes(u)) {
      candidates.push(u);
    }
  };
  pushUnique(normalizedRaw);
  // If rawUrl was omitted but url itself carried ?variant=thumb, still try the lossless URL first
  if (normalizedUrl && normalizedUrl !== trimmedUrl) {
    pushUnique(normalizedUrl);
  }
  pushUnique(trimmedUrl);
  return candidates;
}
