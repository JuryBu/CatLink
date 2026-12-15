export interface RegisteredDesktopHtmlPreview {
  id: string;
  url: string;
}

export type DesktopHtmlPreviewInvoker = <T>(
  cmd: string,
  args?: Record<string, unknown>
) => Promise<T>;

export interface ResolvedHtmlPreviewSource {
  kind: "ready";
  url: string;
  loadedBytes: number;
  mode: "tauri-protocol" | "blob";
  desktopPreviewId: string | null;
}

export interface HtmlPreviewSourceError {
  kind: "error";
  message: string;
}

export type HtmlPreviewSourceResult = ResolvedHtmlPreviewSource | HtmlPreviewSourceError;

export interface DecodedHtmlChunks {
  html: string;
  byteLength: number;
  encoding: "utf-8" | "gb18030";
}

export interface CreateHtmlPreviewSourceOptions {
  chunks: readonly Uint8Array[];
  filename?: string;
  isTauriDesktop: boolean;
  allowExternalHttps?: boolean;
  isCancelled: () => boolean;
  invoker?: DesktopHtmlPreviewInvoker;
  createBlobUrl?: (blob: Blob) => string;
  revokeBlobUrl?: (url: string) => void;
}

interface DesktopRuntimeWindow {
  __TAURI_INTERNALS__?: unknown;
  CatLinkAndroid?: unknown;
}

export const DESKTOP_HTML_PREVIEW_INIT_ERROR =
  "桌面离线 HTML 预览初始化失败，请点击右上角「浏览器打开」查看完整交互";

const DESKTOP_PREVIEW_ID_RE = /^[0-9a-f]{16,64}$/;
const DESKTOP_PREVIEW_URL_RE =
  /^(?:https?:\/\/catlink-preview\.localhost\/preview\/[0-9a-f]{16,64}|catlink-preview:\/\/localhost\/preview\/[0-9a-f]{16,64})$/;
const GB_META_CHARSET_RE =
  /<meta\b[^>]*(?:\bcharset\s*=\s*["']?\s*(?:gbk|gb2312|gb18030|gb_2312|x-gbk)\b|\bcontent\s*=\s*["'][^"']*charset\s*=\s*(?:gbk|gb2312|gb18030|gb_2312|x-gbk)\b)/i;
const META_CHARSET_SCAN_CHARS = 4096;

export function isDesktopTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as unknown as DesktopRuntimeWindow;
  if (w.CatLinkAndroid) return false;
  return Boolean(w.__TAURI_INTERNALS__);
}

export function isValidDesktopPreviewId(id: string | null | undefined): boolean {
  return typeof id === "string" && DESKTOP_PREVIEW_ID_RE.test(id);
}

export function isValidDesktopPreviewUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && DESKTOP_PREVIEW_URL_RE.test(url);
}

async function defaultTauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>
): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

function decodeChunksWithEncoding(
  chunks: readonly Uint8Array[],
  encoding: string
): { html: string; byteLength: number } {
  const decoder = new TextDecoder(encoding, { fatal: false });
  const parts: string[] = [];
  let byteLength = 0;

  for (const chunk of chunks) {
    if (!chunk || chunk.byteLength === 0) continue;
    byteLength += chunk.byteLength;
    const piece = decoder.decode(chunk, { stream: true });
    if (piece) parts.push(piece);
  }

  const tail = decoder.decode();
  if (tail) parts.push(tail);

  return {
    html: parts.join(""),
    byteLength,
  };
}

function readLeadingBytes(chunks: readonly Uint8Array[], count: number): Uint8Array {
  const out = new Uint8Array(count);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk || chunk.byteLength === 0) continue;
    const take = Math.min(chunk.byteLength, count - offset);
    out.set(chunk.subarray(0, take), offset);
    offset += take;
    if (offset >= count) break;
  }
  return out.subarray(0, offset);
}

function hasUtf8Bom(chunks: readonly Uint8Array[]): boolean {
  const head = readLeadingBytes(chunks, 3);
  return head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;
}

function isStrictValidUtf8Chunks(chunks: readonly Uint8Array[]): boolean {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const chunk of chunks) {
      if (!chunk || chunk.byteLength === 0) continue;
      decoder.decode(chunk, { stream: true });
    }
    decoder.decode();
    return true;
  } catch {
    return false;
  }
}

function countReplacementChars(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 0xfffd) {
      count += 1;
    }
  }
  return count;
}

export function decodeUtf8Chunks(chunks: readonly Uint8Array[]): {
  html: string;
  byteLength: number;
} {
  return decodeChunksWithEncoding(chunks, "utf-8");
}

export function decodeHtmlChunks(chunks: readonly Uint8Array[]): DecodedHtmlChunks {
  const utf8 = decodeChunksWithEncoding(chunks, "utf-8");
  if (utf8.byteLength === 0 || hasUtf8Bom(chunks)) {
    return {
      html: utf8.html,
      byteLength: utf8.byteLength,
      encoding: "utf-8",
    };
  }

  const headSnippet = utf8.html.slice(0, META_CHARSET_SCAN_CHARS);
  const declaresGbCharset = GB_META_CHARSET_RE.test(headSnippet);
  const hasReplacementChar = utf8.html.includes("\uFFFD");
  const hasInvalidUtf8 = hasReplacementChar && !isStrictValidUtf8Chunks(chunks);

  if (declaresGbCharset || hasInvalidUtf8) {
    try {
      const gb = decodeChunksWithEncoding(chunks, "gb18030");
      if (
        declaresGbCharset ||
        countReplacementChars(gb.html) < countReplacementChars(utf8.html)
      ) {
        return {
          html: gb.html,
          byteLength: gb.byteLength,
          encoding: "gb18030",
        };
      }
    } catch {
      // Fall back to UTF-8 if runtime lacks gb18030 decoder
    }
  }

  return {
    html: utf8.html,
    byteLength: utf8.byteLength,
    encoding: "utf-8",
  };
}

export async function registerDesktopHtmlPreview(
  html: string,
  filename?: string,
  invoker?: DesktopHtmlPreviewInvoker,
  allowExternalHttps?: boolean
): Promise<RegisteredDesktopHtmlPreview | null> {
  if (!invoker && !isDesktopTauriRuntime()) {
    return null;
  }

  const invokeFn = invoker ?? defaultTauriInvoke;
  try {
    const args: Record<string, unknown> = {
      html,
      filename: typeof filename === "string" && filename.trim() ? filename.trim() : null,
    };
    if (allowExternalHttps === true) {
      args.allowExternalHttps = true;
    }
    const res = await invokeFn<Partial<RegisteredDesktopHtmlPreview> | null>(
      "register_html_preview",
      args
    );
    const id = typeof res?.id === "string" ? res.id.trim() : "";
    const url = typeof res?.url === "string" ? res.url.trim() : "";
    if (
      !isValidDesktopPreviewId(id) ||
      !isValidDesktopPreviewUrl(url) ||
      !url.endsWith(`/preview/${id}`)
    ) {
      return null;
    }
    return { id, url };
  } catch {
    return null;
  }
}

export async function revokeDesktopHtmlPreview(
  id: string | null | undefined,
  invoker?: DesktopHtmlPreviewInvoker
): Promise<boolean> {
  const cleanId = typeof id === "string" ? id.trim() : "";
  if (!isValidDesktopPreviewId(cleanId)) {
    return false;
  }
  if (!invoker && !isDesktopTauriRuntime()) {
    return false;
  }

  const invokeFn = invoker ?? defaultTauriInvoke;
  try {
    const removed = await invokeFn<boolean>("revoke_html_preview", { id: cleanId });
    return Boolean(removed);
  } catch {
    return false;
  }
}

export async function createHtmlPreviewSource(
  options: CreateHtmlPreviewSourceOptions
): Promise<HtmlPreviewSourceResult | null> {
  const {
    chunks,
    filename,
    isTauriDesktop,
    allowExternalHttps,
    isCancelled,
    invoker,
    createBlobUrl = (blob: Blob) => URL.createObjectURL(blob),
    revokeBlobUrl = (url: string) => URL.revokeObjectURL(url),
  } = options;

  if (isCancelled()) {
    return null;
  }

  const decoded = decodeHtmlChunks(chunks);
  if (isCancelled()) {
    return null;
  }

  if (isTauriDesktop) {
    const registered = await registerDesktopHtmlPreview(
      decoded.html,
      filename,
      invoker,
      allowExternalHttps
    );
    if (isCancelled()) {
      if (registered) {
        await revokeDesktopHtmlPreview(registered.id, invoker);
      }
      return null;
    }

    if (registered) {
      return {
        kind: "ready",
        url: registered.url,
        loadedBytes: decoded.byteLength,
        mode: "tauri-protocol",
        desktopPreviewId: registered.id,
      };
    }

    // Do not silently fall back to blob: on Tauri desktop, because main window CSP
    // (`script-src 'self'`) would block inline scripts inside blob: iframes and stall rendering.
    return {
      kind: "error",
      message: DESKTOP_HTML_PREVIEW_INIT_ERROR,
    };
  }

  const htmlBlob =
    decoded.encoding === "gb18030"
      ? new Blob([decoded.html], { type: "text/html;charset=utf-8" })
      : new Blob([...chunks] as BlobPart[], { type: "text/html;charset=utf-8" });
  const blobUrl = createBlobUrl(htmlBlob);
  if (isCancelled()) {
    revokeBlobUrl(blobUrl);
    return null;
  }

  return {
    kind: "ready",
    url: blobUrl,
    loadedBytes: decoded.byteLength,
    mode: "blob",
    desktopPreviewId: null,
  };
}
