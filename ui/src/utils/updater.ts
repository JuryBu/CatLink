export const APP_FALLBACK_VERSION = "0.3.1";
export const GITHUB_OWNER_REPO = "JuryBu/CatLink";
export const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER_REPO}/releases/latest`;
export const GITHUB_RELEASES_PAGE_URL = `https://github.com/${GITHUB_OWNER_REPO}/releases`;

export type UpdateRuntimePlatform = "tauri" | "android" | "web";

export type UpdateProgressPhase =
  | "downloading"
  | "verifying"
  | "need_install_permission"
  | "installing"
  | "error";

export interface UpdateProgressEvent {
  phase: UpdateProgressPhase;
  percent: number;
  downloaded_bytes: number;
  total_bytes: number;
  message: string;
}

export interface UpdateAssetInfo {
  name: string;
  sizeBytes: number;
  originalDownloadUrl: string;
  downloadUrl: string;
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
  asset?: UpdateAssetInfo;
  sha256VerifiedAvailable?: boolean;
  message: string;
  checkedAtMs?: number;
}

export interface CheckLatestReleaseOptions {
  platform: UpdateRuntimePlatform;
  currentVersion: string;
  mirrorPrefix?: string | null;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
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
}

interface GithubReleaseResponse {
  tag_name?: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  assets?: GithubReleaseAsset[];
}

const VALID_UPDATE_PHASES = new Set<UpdateProgressPhase>([
  "downloading",
  "verifying",
  "need_install_permission",
  "installing",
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

  // Release version is strictly greater than prerelease of the same core tuple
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
 * Validate whether an optional download mirror prefix is a safe HTTPS prefix.
 * Empty / whitespace-only values are considered valid ("direct connection").
 */
export function isValidMirrorPrefix(mirrorPrefix?: string | null): boolean {
  const trimmed = String(mirrorPrefix ?? "").trim();
  if (!trimmed) return true;
  if (/[\s\u0000-\u001f]/.test(trimmed)) return false;
  if (!/^https:\/\//i.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" && Boolean(u.hostname);
  } catch {
    return false;
  }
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

  return {
    phase: phaseRaw as UpdateProgressPhase,
    percent: clampedPercent,
    downloaded_bytes: downloaded,
    total_bytes: total,
    message: typeof obj.message === "string" ? obj.message : "",
  };
}

function selectPlatformAsset(
  assets: GithubReleaseAsset[],
  platform: UpdateRuntimePlatform
): GithubReleaseAsset | null {
  const valid = assets.filter(
    (a) => typeof a?.name === "string" && typeof a?.browser_download_url === "string" && a.browser_download_url.trim().length > 0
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

export async function checkLatestRelease(
  options: CheckLatestReleaseOptions
): Promise<UpdateCheckResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0 ? options.timeoutMs : 15000;
  const currentVersion = normalizeVersionTag(options.currentVersion);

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
      timeoutMs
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

    if (!resp.ok) {
      const rateRemaining = resp.headers?.get?.("x-ratelimit-remaining");
      const msg =
        resp.status === 403 && rateRemaining === "0"
          ? "GitHub 版本接口请求过于频繁，请稍后再试"
          : `检查更新失败（GitHub 返回 HTTP ${resp.status}），请稍后重试`;
      return {
        status: "error",
        currentVersion,
        latestVersion: currentVersion,
        releaseUrl: GITHUB_RELEASES_PAGE_URL,
        message: msg,
        checkedAtMs: Date.now(),
      };
    }

    const release = (await resp.json()) as GithubReleaseResponse;
    const tagName = String(release.tag_name ?? "").trim();
    const latestVersion = normalizeVersionTag(tagName || currentVersion);
    const releaseNotes = typeof release.body === "string" ? release.body.trim() : "";
    const publishedAt = typeof release.published_at === "string" ? release.published_at : undefined;
    const rawHtmlUrl = typeof release.html_url === "string" ? release.html_url.trim() : "";
    const releaseUrl = /^https:\/\//i.test(rawHtmlUrl) ? rawHtmlUrl : GITHUB_RELEASES_PAGE_URL;
    const releaseName = typeof release.name === "string" && release.name.trim() ? release.name.trim() : tagName || `v${latestVersion}`;
    const assets = Array.isArray(release.assets) ? release.assets : [];

    const hasNewer = compareSemver(latestVersion, currentVersion) > 0;
    const targetAsset = selectPlatformAsset(assets, options.platform);
    const shaAsset =
      assets.find(
        (a) =>
          typeof a?.name === "string" &&
          a.name.trim().toLowerCase() === "sha256sums.txt" &&
          typeof a.browser_download_url === "string" &&
          a.browser_download_url.trim().length > 0
      ) ?? null;

    let resolvedAsset: UpdateAssetInfo | undefined;
    let sha256VerifiedAvailable = false;

    if (targetAsset && targetAsset.name && targetAsset.browser_download_url) {
      const originalDownloadUrl = targetAsset.browser_download_url.trim();
      const mirroredDownloadUrl = applyDownloadMirror(originalDownloadUrl, options.mirrorPrefix);
      let expectedSha256 = "";

      if (hasNewer && shaAsset?.browser_download_url) {
        const rawShaUrl = shaAsset.browser_download_url.trim();
        const shaUrlsToTry = [applyDownloadMirror(rawShaUrl, options.mirrorPrefix)];
        if (shaUrlsToTry[0] !== rawShaUrl) {
          shaUrlsToTry.push(rawShaUrl);
        }

        for (const candidateUrl of shaUrlsToTry) {
          try {
            const shaResp = await fetchWithTimeout(fetchImpl, candidateUrl, { method: "GET" }, timeoutMs);
            if (!shaResp.ok) continue;
            const shaText = await shaResp.text();
            const sums = parseSha256Sums(shaText);
            const matched = lookupSha256ForAsset(sums, targetAsset.name);
            if (isValidSha256Hex(matched)) {
              expectedSha256 = matched.toLowerCase();
              break;
            }
          } catch {
            // Try fallback URL if mirror timed out or failed
          }
        }
      }

      sha256VerifiedAvailable = isValidSha256Hex(expectedSha256);
      resolvedAsset = {
        name: targetAsset.name,
        sizeBytes: typeof targetAsset.size === "number" && Number.isFinite(targetAsset.size) ? targetAsset.size : 0,
        originalDownloadUrl,
        downloadUrl: mirroredDownloadUrl,
        sha256: expectedSha256,
      };
    }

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
        asset: resolvedAsset,
        sha256VerifiedAvailable,
        message: `当前 v${currentVersion} 已是最新版本`,
        checkedAtMs: Date.now(),
      };
    }

    let availableMsg = `发现新版本 v${latestVersion}，已就绪 SHA-256 安全校验，可一键自动更新`;
    if (options.platform === "web") {
      availableMsg = `发现新版本 v${latestVersion}，可前往发布页下载最新桌面端或安卓端`;
    } else if (!resolvedAsset) {
      availableMsg = `发现新版本 v${latestVersion}，但当前发布尚未附带本平台安装包，请稍后再试或前往发布页查看`;
    } else if (!sha256VerifiedAvailable) {
      availableMsg = `发现新版本 v${latestVersion}，但暂未获取到 SHA256SUMS.txt 验签指纹（为保障安全已暂停一键安装，可稍后重试或检查镜像前缀）`;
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
      asset: resolvedAsset,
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
        ? "连接 GitHub 检查更新超时，请检查网络后重试"
        : "检查更新失败，请检查网络连接后重试",
      checkedAtMs: Date.now(),
    };
  }
}
