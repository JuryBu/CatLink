export const APP_FALLBACK_VERSION = "0.5.14";
export const GITHUB_OWNER_REPO = "JuryBu/CatLink";
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER_REPO}/releases/latest`;
export const GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_OWNER_REPO}/releases`;

/**
 * Verified high-availability HTTPS acceleration prefixes used ahead of direct
 * GitHub downloads when no custom mirror is configured. Direct GitHub remains
 * at the end of the candidate chain as a guaranteed fallback. Every downloaded
 * artifact is verified byte-for-byte with constant-time SHA-256 before install.
 */
export const DEFAULT_FALLBACK_MIRRORS: readonly string[] = [
  "https://cdn.gh-proxy.org/",
  "https://gh-proxy.com/",
  "https://gh-proxy.org/",
  "https://edgeone.gh-proxy.com/",
  "https://hk.gh-proxy.com/",
];

export type UpdateRuntimePlatform = "tauri" | "android" | "web";
export type UpdatePackageKind = "web_ota" | "full_package";

export type UpdateProgressPhase =
  | "downloading"
  | "verifying"
  | "need_install_permission"
  | "installing"
  | "reloading"
  | "error";

export interface UpdateProgressEvent {
  phase: UpdateProgressPhase;
  percent: number;
  downloaded_bytes: number;
  total_bytes: number;
  message: string;
  speed_bytes_per_sec?: number;
  channel_label?: string;
  channel_index?: number;
  channel_total?: number;
}

export interface UpdateAssetInfo {
  name: string;
  sizeBytes: number;
  originalDownloadUrl: string;
  downloadUrl: string;
  candidateUrls: string[];
  sha256: string;
}

export interface UpdateCheckResult {
  status: "available" | "up_to_date" | "error";
  currentVersion: string;
  latestVersion: string;
  tagName?: string;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  releaseUrl?: string;
  updateKind?: UpdatePackageKind;
  asset?: UpdateAssetInfo;
  fullPackageAsset?: UpdateAssetInfo;
  webBundleAsset?: UpdateAssetInfo;
  sha256VerifiedAvailable?: boolean;
  message: string;
  checkedAtMs?: number;
}

export interface CheckLatestReleaseOptions {
  platform: UpdateRuntimePlatform;
  currentVersion: string;
  currentVersionCode?: number;
  supportsWebOta?: boolean;
  mirrorPrefix?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Optional CORS-free native HTTPS text fetcher (Tauri Rust / Android OkHttp).
   * Receives candidate URLs in priority order and returns response text or null.
   */
  nativeFetchText?: (urls: string[]) => Promise<string | null>;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

interface GithubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
  digest?: string | null;
}

interface GithubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  assets?: GithubReleaseAsset[];
}

interface CatLinkReleaseManifest {
  schema_version?: number;
  version?: string;
  min_android_version_code?: number;
  min_desktop_version?: string;
  web_bundle?: { name?: string; size?: number; sha256?: string };
  android_apk?: { name?: string; version_code?: number; size?: number; sha256?: string };
  desktop_exe?: { name?: string; size?: number; sha256?: string };
}

const VALID_UPDATE_PHASES = new Set<UpdateProgressPhase>([
  "downloading",
  "verifying",
  "need_install_permission",
  "installing",
  "reloading",
  "error",
]);

export function normalizeVersionTag(raw: string | null | undefined): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^[vV]+/, "");
  return cleaned || APP_FALLBACK_VERSION;
}

function parseSemver(raw: string): ParsedSemver {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^[vV]+/, "");
  const withoutBuild = cleaned.split("+")[0] ?? "";
  const dashIdx = withoutBuild.indexOf("-");
  const corePart = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const prePart = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : "";

  const segments = corePart.split(".");
  const toNonNegInt = (seg: string | undefined): number => {
    if (!seg) return 0;
    const match = /^\d+/.exec(seg.trim());
    if (!match) return 0;
    const n = Number.parseInt(match[0], 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  return {
    major: toNonNegInt(segments[0]),
    minor: toNonNegInt(segments[1]),
    patch: toNonNegInt(segments[2]),
    prerelease: prePart
      ? prePart
          .split(".")
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  };
}

/**
 * Strictly compare two semantic versions (auto-stripping leading "v"/"V").
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA) ? Number.parseInt(idA, 10) : null;
    const numB = /^\d+$/.test(idB) ? Number.parseInt(idB, 10) : null;
    if (numA !== null && numB !== null) {
      return numA > numB ? 1 : -1;
    }
    if (numA !== null && numB === null) return -1;
    if (numA === null && numB !== null) return 1;
    return idA > idB ? 1 : -1;
  }

  return 0;
}

function extractBasename(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : trimmed;
}

/**
 * Parse SHA256SUMS.txt content into a map of basename -> lowercase 64-char hex sha256.
 * Supports both `sha256  filename` and `sha256 *filename`.
 */
export function parseSha256Sums(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!raw || typeof raw !== "string") return result;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})[ \t]+(\*?[ \t]*)?(.+)$/.exec(trimmed);
    if (!match) continue;

    const digest = match[1].toLowerCase();
    let filename = match[3].trim();
    if (filename.startsWith("*")) {
      filename = filename.slice(1).trim();
    }
    const base = extractBasename(filename);
    if (base) {
      result[base] = digest;
    }
  }

  return result;
}

export function isValidSha256Hex(raw: string | null | undefined): boolean {
  return typeof raw === "string" && /^[a-fA-F0-9]{64}$/.test(raw.trim());
}

/**
 * Parse GitHub API asset.digest field (e.g. "sha256:abcd...").
 */
export function parseGithubAssetDigest(digest: string | null | undefined): string {
  if (!digest || typeof digest !== "string") return "";
  const cleaned = digest.trim().replace(/^sha256:/i, "").trim().toLowerCase();
  return isValidSha256Hex(cleaned) ? cleaned : "";
}

function isPrivateOrReservedIpv4Tuple(a: number, b: number, c: number, d: number): boolean {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmark
  if (a >= 224) return true; // Multicast / reserved / broadcast
  return false;
}

function isUnsafeRemoteHostname(rawHost: string): boolean {
  const cleaned = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!cleaned) return true;

  // Bracketed or raw IPv6 literal
  if (cleaned.startsWith("[") || cleaned.includes(":")) {
    const bare = cleaned.replace(/^\[|\]$/g, "");
    if (!bare || bare === "::" || bare === "::1" || bare === "0:0:0:0:0:0:0:1") {
      return true;
    }
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or normalized ::ffff:7f00:1)
    if (bare.startsWith("::ffff:")) {
      const tail = bare.slice("::ffff:".length);
      const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
      if (dotted) {
        return isPrivateOrReservedIpv4Tuple(
          Number(dotted[1]),
          Number(dotted[2]),
          Number(dotted[3]),
          Number(dotted[4])
        );
      }
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (hexPair) {
        const hi = Number.parseInt(hexPair[1], 16);
        const lo = Number.parseInt(hexPair[2], 16);
        return isPrivateOrReservedIpv4Tuple((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
      }
      return true;
    }
    // ULA (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    const firstGroup = bare.split(":")[0] || "";
    if (firstGroup.length > 0 && /^[0-9a-f]{1,4}$/.test(firstGroup)) {
      const firstVal = Number.parseInt(firstGroup, 16);
      if ((firstVal & 0xfe00) === 0xfc00) return true;
      if ((firstVal & 0xffc0) === 0xfe80) return true;
      if ((firstVal & 0xff00) === 0xff00) return true;
    }
    // Reject loopback/private/ambiguous IPv6 shorthand like 0::1
    if (/^(?:0+:)+1$/.test(bare) || /^(?:0+:)+0+$/.test(bare)) return true;
    return false;
  }

  // Local / internal reserved domain names
  if (
    cleaned === "localhost" ||
    cleaned.endsWith(".localhost") ||
    cleaned.endsWith(".local") ||
    cleaned.endsWith(".internal") ||
    cleaned.endsWith(".home.arpa")
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(cleaned);
  if (ipv4Match) {
    return isPrivateOrReservedIpv4Tuple(
      Number(ipv4Match[1]),
      Number(ipv4Match[2]),
      Number(ipv4Match[3]),
      Number(ipv4Match[4])
    );
  }

  // Reject single-label intranet hostnames and purely numeric hosts
  if (!cleaned.includes(".") || /^\d+$/.test(cleaned)) {
    return true;
  }

  // Reject invalid domain labels
  const labels = cleaned.split(".");
  if (
    labels.some(
      (label) =>
        !label ||
        label.length > 63 ||
        label.startsWith("-") ||
        label.endsWith("-") ||
        !/^[a-z0-9-]+$/.test(label)
    )
  ) {
    return true;
  }

  // Reject numeric-only TLD (e.g. malformed/obfuscated IPv4)
  if (/^\d+$/.test(labels[labels.length - 1] ?? "")) {
    return true;
  }

  return false;
}

function isSafeRemoteHttpsUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return false;
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return false;
  if (!/^https:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    if (!u.hostname || isUnsafeRemoteHostname(u.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate whether an optional download mirror prefix is a safe public HTTPS prefix.
 * Empty / whitespace-only values are considered valid ("auto accelerated mirrors + direct fallback").
 */
export function isValidMirrorPrefix(mirrorPrefix?: string | null): boolean {
  const trimmed = String(mirrorPrefix ?? "").trim();
  if (!trimmed) return true;
  if (trimmed.includes("#")) return false;
  return isSafeRemoteHttpsUrl(trimmed);
}

/**
 * Safely prepend a validated HTTPS mirror prefix to a GitHub download URL.
 * Returns originalUrl unchanged when mirrorPrefix is empty or invalid.
 */
export function applyDownloadMirror(
  originalUrl: string,
  mirrorPrefix?: string | null
): string {
  const cleanOriginal = String(originalUrl ?? "").trim();
  if (!cleanOriginal) return "";

  const trimmedPrefix = String(mirrorPrefix ?? "").trim();
  if (!trimmedPrefix || !isValidMirrorPrefix(trimmedPrefix)) {
    return cleanOriginal;
  }

  const normalizedPrefix =
    trimmedPrefix.includes("?") || trimmedPrefix.endsWith("/")
      ? trimmedPrefix
      : `${trimmedPrefix}/`;

  if (cleanOriginal.toLowerCase().startsWith(normalizedPrefix.toLowerCase())) {
    return cleanOriginal;
  }

  return `${normalizedPrefix}${cleanOriginal}`;
}

/**
 * Build prioritized, deduplicated HTTPS candidate URLs for resilient high-speed downloads:
 * - If user configured a custom mirror: [userMirror, ...defaultFallbackMirrors, direct]
 * - Otherwise: [...defaultFallbackMirrors, direct]
 * Direct GitHub URL is always kept at the end as a guaranteed fallback.
 */
export function buildCandidateDownloadUrls(
  originalUrl: string,
  mirrorPrefix?: string | null,
  fallbackMirrors: readonly string[] = DEFAULT_FALLBACK_MIRRORS
): string[] {
  const cleanOriginal = String(originalUrl ?? "").trim();
  if (!isSafeRemoteHttpsUrl(cleanOriginal)) return [];

  const list: string[] = [];
  const pushUnique = (candidate: string) => {
    const trimmed = candidate.trim();
    if (!isSafeRemoteHttpsUrl(trimmed)) return;
    if (!list.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      list.push(trimmed);
    }
  };

  const userMirror = String(mirrorPrefix ?? "").trim();
  if (userMirror && isValidMirrorPrefix(userMirror)) {
    pushUnique(applyDownloadMirror(cleanOriginal, userMirror));
  }
  for (const fallback of fallbackMirrors) {
    const cleanFallback = String(fallback ?? "").trim();
    if (cleanFallback && isValidMirrorPrefix(cleanFallback)) {
      pushUnique(applyDownloadMirror(cleanOriginal, cleanFallback));
    }
  }
  pushUnique(cleanOriginal);
  return list;
}

/**
 * Format transfer speed in bytes/sec into a concise human-readable label (e.g. "3.2 MB/s", "520 KB/s").
 */
export function formatTransferSpeed(bytesPerSec?: number | null): string {
  if (typeof bytesPerSec !== "number" || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) {
    return "";
  }
  if (bytesPerSec < 1024) {
    return `${Math.round(bytesPerSec)} B/s`;
  }
  if (bytesPerSec < 1024 * 1024) {
    const kb = bytesPerSec / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB/s`;
  }
  const mb = bytesPerSec / (1024 * 1024);
  return `${mb.toFixed(1)} MB/s`;
}

/**
 * Derive a clean user-facing channel label from a candidate HTTPS download URL.
 */
export function describeDownloadChannel(url?: string | null): string {
  const trimmed = String(url ?? "").trim();
  if (!trimmed) return "";
  try {
    const host = new URL(trimmed).hostname.toLowerCase();
    if (host === "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com")) {
      return "GitHub 官方直连";
    }
    if (host === "cdn.gh-proxy.org") {
      return "优选加速通道 · CDN";
    }
    if (host === "edgeone.gh-proxy.com") {
      return "优选加速通道 · EdgeOne";
    }
    if (host === "hk.gh-proxy.com") {
      return "优选加速通道 · 香港";
    }
    if (host === "gh-proxy.com" || host === "gh-proxy.org") {
      return "优选加速通道";
    }
    return "自定义加速通道";
  } catch {
    return "";
  }
}

export function normalizeUpdateProgress(raw: unknown): UpdateProgressEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const phaseRaw = typeof obj.phase === "string" ? obj.phase.trim() : "";
  if (!VALID_UPDATE_PHASES.has(phaseRaw as UpdateProgressPhase)) {
    return null;
  }

  const numOrZero = (v: unknown): number => {
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  const downloaded = Math.round(numOrZero(obj.downloaded_bytes));
  const total = Math.round(numOrZero(obj.total_bytes));
  const rawPercent = numOrZero(obj.percent);
  const clampedPercent = Math.min(100, Math.max(0, Math.round(rawPercent * 10) / 10));

  const normalized: UpdateProgressEvent = {
    phase: phaseRaw as UpdateProgressPhase,
    percent: clampedPercent,
    downloaded_bytes: downloaded,
    total_bytes: total,
    message: typeof obj.message === "string" ? obj.message : "",
  };

  const rawSpeed = obj.speed_bytes_per_sec ?? obj.speedBytesPerSec;
  if (rawSpeed !== undefined && rawSpeed !== null) {
    const speedNum = typeof rawSpeed === "number" ? rawSpeed : Number(rawSpeed);
    if (Number.isFinite(speedNum) && speedNum > 0) {
      normalized.speed_bytes_per_sec = Math.round(speedNum);
    }
  }

  const rawChannelLabel = obj.channel_label ?? obj.channelLabel;
  if (typeof rawChannelLabel === "string" && rawChannelLabel.trim()) {
    normalized.channel_label = rawChannelLabel.trim();
  }

  const rawChannelIndex = obj.channel_index ?? obj.channelIndex;
  if (rawChannelIndex !== undefined && rawChannelIndex !== null) {
    const idx = typeof rawChannelIndex === "number" ? rawChannelIndex : Number(rawChannelIndex);
    if (Number.isFinite(idx) && idx >= 1) {
      normalized.channel_index = Math.floor(idx);
    }
  }

  const rawChannelTotal = obj.channel_total ?? obj.channelTotal;
  if (rawChannelTotal !== undefined && rawChannelTotal !== null) {
    const tot = typeof rawChannelTotal === "number" ? rawChannelTotal : Number(rawChannelTotal);
    if (Number.isFinite(tot) && tot >= 1) {
      normalized.channel_total = Math.floor(tot);
    }
  }

  return normalized;
}

function selectPlatformAsset(
  assets: GithubReleaseAsset[],
  platform: UpdateRuntimePlatform
): GithubReleaseAsset | null {
  const valid = assets.filter(
    (a) =>
      typeof a?.name === "string" &&
      typeof a?.browser_download_url === "string" &&
      a.browser_download_url.trim().length > 0
  );

  if (platform === "tauri") {
    return (
      valid.find((a) => a.name!.toLowerCase() === "catlink-desktop.exe") ??
      valid.find((a) => a.name!.toLowerCase().endsWith(".exe")) ??
      null
    );
  }

  if (platform === "android") {
    return (
      valid.find((a) => a.name!.toLowerCase() === "catlink-android-arm64-v8a-release.apk") ??
      valid.find((a) => a.name!.toLowerCase().endsWith(".apk")) ??
      null
    );
  }

  return null;
}

function findAssetByExactName(
  assets: GithubReleaseAsset[],
  expectedName: string
): GithubReleaseAsset | null {
  const lower = expectedName.toLowerCase();
  return (
    assets.find(
      (a) =>
        typeof a?.name === "string" &&
        a.name.trim().toLowerCase() === lower &&
        typeof a.browser_download_url === "string" &&
        a.browser_download_url.trim().length > 0
    ) ?? null
  );
}

function lookupSha256ForAsset(
  sums: Record<string, string>,
  assetName: string
): string {
  if (sums[assetName]) return sums[assetName];
  const lower = assetName.toLowerCase();
  for (const [k, v] of Object.entries(sums)) {
    if (k.toLowerCase() === lower) return v;
  }
  return "";
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextResilient(
  urls: string[],
  timeoutMs: number,
  fetchImpl: typeof fetch,
  nativeFetchText?: (urls: string[]) => Promise<string | null>
): Promise<string | null> {
  if (urls.length === 0) return null;

  if (nativeFetchText) {
    try {
      const nativeText = await nativeFetchText(urls);
      if (nativeText && nativeText.trim().length > 0) {
        return nativeText;
      }
    } catch {
      // Fallback to browser fetch below
    }
  }

  const perCandidateTimeout = Math.min(timeoutMs, 8000);
  for (const candidateUrl of urls) {
    try {
      const resp = await fetchWithTimeout(
        fetchImpl,
        candidateUrl,
        { method: "GET" },
        perCandidateTimeout
      );
      if (!resp.ok) continue;
      const txt = await resp.text();
      if (txt && txt.trim().length > 0) {
        return txt;
      }
    } catch {
      // Try next mirror / fallback URL (handles CORS on github release redirects too)
    }
  }
  return null;
}

export async function checkLatestRelease(
  options: CheckLatestReleaseOptions
): Promise<UpdateCheckResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : 12000;
  const currentVersion = normalizeVersionTag(options.currentVersion);

  try {
    let release: GithubReleaseResponse | null = null;
    let lastHttpErrorStatus: number | null = null;
    let lastRateRemaining: string | null = null;

    try {
      const resp = await fetchWithTimeout(
        fetchImpl,
        GITHUB_LATEST_RELEASE_API,
        {
          method: "GET",
          headers: {
            Accept: "application/vnd.github+json",
          },
        },
        Math.min(timeoutMs, 10000)
      );

      if (resp.status === 404) {
        return {
          status: "up_to_date",
          currentVersion,
          latestVersion: currentVersion,
          releaseUrl: GITHUB_RELEASES_PAGE_URL,
          message: "当前已是最新开发版，待新版本发布后可在此一键自动更新",
          checkedAtMs: Date.now(),
        };
      }

      if (resp.ok) {
        release = (await resp.json()) as GithubReleaseResponse;
      } else {
        lastHttpErrorStatus = resp.status;
        lastRateRemaining = resp.headers?.get?.("x-ratelimit-remaining") ?? null;
      }
    } catch {
      // Fall through to native CORS-free fetcher if available
    }

    if (!release && options.nativeFetchText) {
      try {
        const rawJson = await options.nativeFetchText([GITHUB_LATEST_RELEASE_API]);
        if (rawJson) {
          release = JSON.parse(rawJson) as GithubReleaseResponse;
        }
      } catch {
        // Ignore parse/network error and report below
      }
    }

    if (!release) {
      if (lastHttpErrorStatus !== null) {
        const msg =
          lastHttpErrorStatus === 403 && lastRateRemaining === "0"
            ? "GitHub 版本接口请求过于频繁，请稍后再试"
            : `检查更新失败（GitHub 返回 HTTP ${lastHttpErrorStatus}），请稍后重试`;
        return {
          status: "error",
          currentVersion,
          latestVersion: currentVersion,
          releaseUrl: GITHUB_RELEASES_PAGE_URL,
          message: msg,
          checkedAtMs: Date.now(),
        };
      }
      return {
        status: "error",
        currentVersion,
        latestVersion: currentVersion,
        releaseUrl: GITHUB_RELEASES_PAGE_URL,
        message: "连接版本服务器超时，请检查网络或稍后重试",
        checkedAtMs: Date.now(),
      };
    }

    const tagName = String(release.tag_name ?? "").trim();
    const latestVersion = normalizeVersionTag(tagName || currentVersion);
    const releaseNotes = typeof release.body === "string" ? release.body.trim() : "";
    const publishedAt = typeof release.published_at === "string" ? release.published_at : undefined;
    const rawHtmlUrl = typeof release.html_url === "string" ? release.html_url.trim() : "";
    const releaseUrl = /^https:\/\//i.test(rawHtmlUrl) ? rawHtmlUrl : GITHUB_RELEASES_PAGE_URL;
    const releaseName =
      typeof release.name === "string" && release.name.trim()
        ? release.name.trim()
        : tagName || `v${latestVersion}`;
    const assets = Array.isArray(release.assets) ? release.assets : [];

    const hasNewer = compareSemver(latestVersion, currentVersion) > 0;
    const targetAsset = selectPlatformAsset(assets, options.platform);
    const webBundleRaw = findAssetByExactName(assets, "catlink-web-bundle.zip");
    const manifestRaw = findAssetByExactName(assets, "catlink-manifest.json");
    const shaAsset = findAssetByExactName(assets, "SHA256SUMS.txt");

    // Step 1: Parse authoritative SHA-256 directly from GitHub API asset.digest (ZERO CORS!)
    let targetSha = parseGithubAssetDigest(targetAsset?.digest);
    let webBundleSha = parseGithubAssetDigest(webBundleRaw?.digest);

    // Step 2: Fetch optional catlink-manifest.json when newer & web OTA might apply
    let manifest: CatLinkReleaseManifest | null = null;
    if (
      hasNewer &&
      options.platform === "android" &&
      options.supportsWebOta &&
      webBundleRaw?.browser_download_url &&
      manifestRaw?.browser_download_url
    ) {
      const manifestUrls = buildCandidateDownloadUrls(
        manifestRaw.browser_download_url,
        options.mirrorPrefix
      );
      // For browser fetch without nativeFetchText, prefer CORS-friendly mirrors first
      const orderedManifestUrls = options.nativeFetchText
        ? manifestUrls
        : [...manifestUrls.filter((u) => !u.startsWith("https://github.com/")), ...manifestUrls.filter((u) => u.startsWith("https://github.com/"))];
      const manifestText = await fetchTextResilient(
        orderedManifestUrls,
        timeoutMs,
        fetchImpl,
        options.nativeFetchText
      );
      if (manifestText) {
        try {
          manifest = JSON.parse(manifestText) as CatLinkReleaseManifest;
          if (!isValidSha256Hex(webBundleSha) && isValidSha256Hex(manifest.web_bundle?.sha256)) {
            webBundleSha = manifest.web_bundle!.sha256!.trim().toLowerCase();
          }
          if (!isValidSha256Hex(targetSha) && isValidSha256Hex(manifest.android_apk?.sha256)) {
            targetSha = manifest.android_apk!.sha256!.trim().toLowerCase();
          }
        } catch {
          manifest = null;
        }
      }
    }

    // Step 3: Fallback to SHA256SUMS.txt ONLY if asset.digest and manifest didn't already provide SHA-256
    if (
      hasNewer &&
      targetAsset?.name &&
      !isValidSha256Hex(targetSha) &&
      shaAsset?.browser_download_url
    ) {
      const rawShaUrls = buildCandidateDownloadUrls(
        shaAsset.browser_download_url,
        options.mirrorPrefix
      );
      // In browser WebView without native bridge, try CORS-enabled mirrors before github.com redirect
      const orderedShaUrls = options.nativeFetchText
        ? rawShaUrls
        : [...rawShaUrls.filter((u) => !u.startsWith("https://github.com/")), ...rawShaUrls.filter((u) => u.startsWith("https://github.com/"))];
      const shaText = await fetchTextResilient(
        orderedShaUrls,
        timeoutMs,
        fetchImpl,
        options.nativeFetchText
      );
      if (shaText) {
        const sums = parseSha256Sums(shaText);
        const matched = lookupSha256ForAsset(sums, targetAsset.name);
        if (isValidSha256Hex(matched)) {
          targetSha = matched.toLowerCase();
        }
        if (webBundleRaw?.name && !isValidSha256Hex(webBundleSha)) {
          const matchedWeb = lookupSha256ForAsset(sums, webBundleRaw.name);
          if (isValidSha256Hex(matchedWeb)) {
            webBundleSha = matchedWeb.toLowerCase();
          }
        }
      }
    }

    let fullPackageAsset: UpdateAssetInfo | undefined;
    if (targetAsset?.name && targetAsset.browser_download_url) {
      const originalDownloadUrl = targetAsset.browser_download_url.trim();
      const candidateUrls = buildCandidateDownloadUrls(originalDownloadUrl, options.mirrorPrefix);
      fullPackageAsset = {
        name: targetAsset.name,
        sizeBytes:
          typeof targetAsset.size === "number" && Number.isFinite(targetAsset.size)
            ? targetAsset.size
            : 0,
        originalDownloadUrl,
        downloadUrl: candidateUrls[0] || originalDownloadUrl,
        candidateUrls,
        sha256: isValidSha256Hex(targetSha) ? targetSha : "",
      };
    }

    let webBundleAsset: UpdateAssetInfo | undefined;
    if (webBundleRaw?.name && webBundleRaw.browser_download_url && isValidSha256Hex(webBundleSha)) {
      const originalDownloadUrl = webBundleRaw.browser_download_url.trim();
      const candidateUrls = buildCandidateDownloadUrls(originalDownloadUrl, options.mirrorPrefix);
      webBundleAsset = {
        name: webBundleRaw.name,
        sizeBytes:
          typeof webBundleRaw.size === "number" && Number.isFinite(webBundleRaw.size)
            ? webBundleRaw.size
            : 0,
        originalDownloadUrl,
        downloadUrl: candidateUrls[0] || originalDownloadUrl,
        candidateUrls,
        sha256: webBundleSha,
      };
    }

    // Decide whether Android can perform instant lightweight Web OTA (~280KB, no APK prompt)
    const minAndroidVc =
      typeof manifest?.min_android_version_code === "number" &&
      Number.isFinite(manifest.min_android_version_code)
        ? manifest.min_android_version_code
        : null;
    const canUseWebOta =
      hasNewer &&
      options.platform === "android" &&
      Boolean(options.supportsWebOta) &&
      typeof options.currentVersionCode === "number" &&
      options.currentVersionCode > 0 &&
      minAndroidVc !== null &&
      options.currentVersionCode >= minAndroidVc &&
      Boolean(webBundleAsset && isValidSha256Hex(webBundleAsset.sha256));

    const updateKind: UpdatePackageKind = canUseWebOta ? "web_ota" : "full_package";
    const activeAsset = canUseWebOta ? webBundleAsset : fullPackageAsset;
    const sha256VerifiedAvailable = Boolean(activeAsset && isValidSha256Hex(activeAsset.sha256));

    if (!hasNewer) {
      return {
        status: "up_to_date",
        currentVersion,
        latestVersion,
        tagName: tagName || `v${latestVersion}`,
        releaseName,
        releaseNotes,
        publishedAt,
        releaseUrl,
        updateKind: "full_package",
        asset: fullPackageAsset,
        fullPackageAsset,
        webBundleAsset,
        sha256VerifiedAvailable: Boolean(fullPackageAsset && isValidSha256Hex(fullPackageAsset.sha256)),
        message: `当前 v${currentVersion} 已是最新版本`,
        checkedAtMs: Date.now(),
      };
    }

    let availableMsg = canUseWebOta
      ? `发现新版本 v${latestVersion}，支持轻量流量包热更新（免弹安装器，1 秒原地生效）`
      : `发现新版本 v${latestVersion}，已完成 SHA-256 校验就绪，可应用内一键更新`;
    if (options.platform === "web") {
      availableMsg = `发现新版本 v${latestVersion}，可前往发布页下载最新桌面端或安卓端`;
    } else if (!activeAsset) {
      availableMsg = `发现新版本 v${latestVersion}，但当前发布尚未附带本平台安装包，请稍后再试`;
    } else if (!sha256VerifiedAvailable) {
      availableMsg = `发现新版本 v${latestVersion}，暂未获取到校验指纹，请稍后重试`;
    }

    return {
      status: "available",
      currentVersion,
      latestVersion,
      tagName: tagName || `v${latestVersion}`,
      releaseName,
      releaseNotes,
      publishedAt,
      releaseUrl,
      updateKind,
      asset: activeAsset,
      fullPackageAsset,
      webBundleAsset,
      sha256VerifiedAvailable,
      message: availableMsg,
      checkedAtMs: Date.now(),
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    return {
      status: "error",
      currentVersion,
      latestVersion: currentVersion,
      releaseUrl: GITHUB_RELEASES_PAGE_URL,
      message: isAbort
        ? "连接版本服务器超时，请检查网络后重试"
        : "检查更新失败，请检查网络连接后重试",
      checkedAtMs: Date.now(),
    };
  }
}
