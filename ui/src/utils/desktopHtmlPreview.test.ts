import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  createHtmlPreviewSource,
  decodeHtmlChunks,
  decodeUtf8Chunks,
  DESKTOP_HTML_PREVIEW_INIT_ERROR,
  isValidDesktopPreviewId,
  isValidDesktopPreviewUrl,
  registerDesktopHtmlPreview,
  revokeDesktopHtmlPreview,
  type DesktopHtmlPreviewInvoker,
} from "../api/desktopPreview.ts";

const VALID_ID = "0123456789abcdef0123456789abcdef";
const WIN_PREVIEW_URL = `http://catlink-preview.localhost/preview/${VALID_ID}`;
const UNIX_PREVIEW_URL = `catlink-preview://localhost/preview/${VALID_ID}`;

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

// GB18030/GBK byte sequences for Chinese characters:
// "猫猫连线" -> C3 A8 C3 A8 C1 AC CF DF
// "三维预览" -> C8 FD CE AC D4 A4 C0 C0
const GBK_CATLINK_BYTES = Uint8Array.from([0xc3, 0xa8, 0xc3, 0xa8, 0xc1, 0xac, 0xcf, 0xdf]);
const GBK_3D_PREVIEW_BYTES = Uint8Array.from([0xc8, 0xfd, 0xce, 0xac, 0xd4, 0xa4, 0xc0, 0xc0]);

test("decodeUtf8Chunks decodes multi-byte Chinese and emoji split across chunk boundaries", () => {
  const original = "<!doctype html><html><body>初始化 WebGL2 着色器 🚀 预览完成</body></html>";
  const encoded = new TextEncoder().encode(original);
  // Split right inside multi-byte UTF-8 sequences
  const chunks = [
    encoded.slice(0, 31),
    encoded.slice(31, 32),
    encoded.slice(32, 49),
    new Uint8Array(0),
    encoded.slice(49),
  ];

  const decoded = decodeUtf8Chunks(chunks);
  assert.equal(decoded.html, original);
  assert.equal(decoded.byteLength, encoded.byteLength);
});

test("decodeHtmlChunks falls back to gb18030 for GBK/GB2312/GB18030 HTML while preserving UTF-8 and BOM", () => {
  const ascii = (s: string) => new TextEncoder().encode(s);

  // 1. GBK HTML without <meta charset>, split right in the middle of a GBK double-byte character
  const gbkNoMeta = concatBytes(
    ascii("<!doctype html><html><body><h1>"),
    GBK_CATLINK_BYTES,
    ascii(" "),
    GBK_3D_PREVIEW_BYTES,
    ascii("</h1></body></html>")
  );
  const splitIdx = "<!doctype html><html><body><h1>".length + 3;
  const decodedNoMeta = decodeHtmlChunks([gbkNoMeta.slice(0, splitIdx), gbkNoMeta.slice(splitIdx)]);
  assert.equal(decodedNoMeta.encoding, "gb18030");
  assert.equal(decodedNoMeta.byteLength, gbkNoMeta.byteLength);
  assert.equal(decodedNoMeta.html, "<!doctype html><html><body><h1>猫猫连线 三维预览</h1></body></html>");

  // 2. Explicit <meta charset="gbk"> / <meta http-equiv="Content-Type" content="text/html; charset=gb2312">
  const gbkWithMeta = concatBytes(
    ascii('<!doctype html><html><head><meta charset="gbk"></head><body><p>'),
    GBK_CATLINK_BYTES,
    ascii("</p></body></html>")
  );
  const decodedWithMeta = decodeHtmlChunks([gbkWithMeta]);
  assert.equal(decodedWithMeta.encoding, "gb18030");
  assert.equal(
    decodedWithMeta.html,
    '<!doctype html><html><head><meta charset="gbk"></head><body><p>猫猫连线</p></body></html>'
  );

  const gb2312HttpEquiv = concatBytes(
    ascii(
      '<!doctype html><html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head><body>'
    ),
    GBK_3D_PREVIEW_BYTES,
    ascii("</body></html>")
  );
  const decodedHttpEquiv = decodeHtmlChunks([gb2312HttpEquiv]);
  assert.equal(decodedHttpEquiv.encoding, "gb18030");
  assert.ok(decodedHttpEquiv.html.includes("三维预览"));

  const gb18030Meta = concatBytes(
    ascii("<!doctype html><html><head><META CHARSET=GB18030></head><body>"),
    GBK_CATLINK_BYTES,
    ascii("</body></html>")
  );
  const decodedGb18030Meta = decodeHtmlChunks([gb18030Meta]);
  assert.equal(decodedGb18030Meta.encoding, "gb18030");
  assert.ok(decodedGb18030Meta.html.includes("猫猫连线"));

  // 3. UTF-8 with BOM stays UTF-8 even if body text mentions <meta charset="gbk">
  const utf8WithBomBody =
    '<!doctype html><html><head><meta charset="gbk"></head><body>UTF-8 优先：猫猫连线 🚀</body></html>';
  const utf8WithBom = concatBytes(
    Uint8Array.from([0xef, 0xbb, 0xbf]),
    new TextEncoder().encode(utf8WithBomBody)
  );
  const decodedBom = decodeHtmlChunks([utf8WithBom.slice(0, 2), utf8WithBom.slice(2)]);
  assert.equal(decodedBom.encoding, "utf-8");
  assert.equal(decodedBom.html, utf8WithBomBody);

  // 4. Valid UTF-8 containing a literal U+FFFD replacement character must not be mis-decoded as GB18030
  const utf8LiteralFffd = "<!doctype html><html><body>保留合法字符：\uFFFD 完成</body></html>";
  const decodedLiteralFffd = decodeHtmlChunks([new TextEncoder().encode(utf8LiteralFffd)]);
  assert.equal(decodedLiteralFffd.encoding, "utf-8");
  assert.equal(decodedLiteralFffd.html, utf8LiteralFffd);
});

test("isValidDesktopPreviewId and isValidDesktopPreviewUrl validate strict protocol format", () => {
  assert.equal(isValidDesktopPreviewId(VALID_ID), true);
  assert.equal(isValidDesktopPreviewId("short"), false);
  assert.equal(isValidDesktopPreviewId("../etc/passwd"), false);
  assert.equal(isValidDesktopPreviewId("0123456789ABCDEF0123456789ABCDEF"), false);

  assert.equal(isValidDesktopPreviewUrl(WIN_PREVIEW_URL), true);
  assert.equal(
    isValidDesktopPreviewUrl(`https://catlink-preview.localhost/preview/${VALID_ID}`),
    true
  );
  assert.equal(isValidDesktopPreviewUrl(UNIX_PREVIEW_URL), true);
  assert.equal(isValidDesktopPreviewUrl(`http://evil.example/preview/${VALID_ID}`), false);
  assert.equal(isValidDesktopPreviewUrl("javascript:alert(1)"), false);
  assert.equal(
    isValidDesktopPreviewUrl(`http://catlink-preview.localhost/preview/${VALID_ID}/extra`),
    false
  );
});

test("registerDesktopHtmlPreview and revokeDesktopHtmlPreview invoke Tauri commands and validate responses", async () => {
  const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
  const mockInvoker: DesktopHtmlPreviewInvoker = async <T,>(
    cmd: string,
    args?: Record<string, unknown>
  ): Promise<T> => {
    calls.push({ cmd, args });
    if (cmd === "register_html_preview") {
      return { id: VALID_ID, url: WIN_PREVIEW_URL } as T;
    }
    if (cmd === "revoke_html_preview") {
      return true as T;
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  };

  const registered = await registerDesktopHtmlPreview(
    "<h1>WebGL2</h1>",
    "  CatLink_3D_WebGL2_Showcase_Demo.html  ",
    mockInvoker
  );
  assert.deepEqual(registered, { id: VALID_ID, url: WIN_PREVIEW_URL });
  assert.equal(calls[0]?.cmd, "register_html_preview");
  assert.deepEqual(calls[0]?.args, {
    html: "<h1>WebGL2</h1>",
    filename: "CatLink_3D_WebGL2_Showcase_Demo.html",
  });

  // Opt-in allowExternalHttps forwards camelCase arg cleanly to Rust command
  const registeredExternal = await registerDesktopHtmlPreview(
    "<h1>CDN</h1>",
    "cdn.html",
    mockInvoker,
    true
  );
  assert.deepEqual(registeredExternal, { id: VALID_ID, url: WIN_PREVIEW_URL });
  assert.deepEqual(calls[1]?.args, {
    html: "<h1>CDN</h1>",
    filename: "cdn.html",
    allowExternalHttps: true,
  });

  const revoked = await revokeDesktopHtmlPreview(VALID_ID, mockInvoker);
  assert.equal(revoked, true);
  assert.equal(calls[2]?.cmd, "revoke_html_preview");
  assert.deepEqual(calls[2]?.args, { id: VALID_ID });

  // Invalid ID must be ignored without invoking backend
  const invalidRevoke = await revokeDesktopHtmlPreview("../bad", mockInvoker);
  assert.equal(invalidRevoke, false);
  assert.equal(calls.length, 3);

  // Mismatched URL / ID response is rejected
  const mismatchInvoker: DesktopHtmlPreviewInvoker = async <T,>(): Promise<T> => {
    return {
      id: VALID_ID,
      url: "http://catlink-preview.localhost/preview/fedcba9876543210fedcba9876543210",
    } as T;
  };
  assert.equal(await registerDesktopHtmlPreview("<p>x</p>", undefined, mismatchInvoker), null);
});

test("createHtmlPreviewSource uses isolated protocol on Tauri desktop and returns explicit error instead of blob fallback on failure", async () => {
  const payload = new TextEncoder().encode("<html><script>window.__ok = true;</script></html>");
  const blobCalls: string[] = [];

  const desktopOk = await createHtmlPreviewSource({
    chunks: [payload],
    filename: "demo.html",
    isTauriDesktop: true,
    isCancelled: () => false,
    invoker: async <T,>(cmd: string): Promise<T> => {
      assert.equal(cmd, "register_html_preview");
      return { id: VALID_ID, url: WIN_PREVIEW_URL } as T;
    },
    createBlobUrl: () => {
      blobCalls.push("created");
      return "blob:should-not-be-used";
    },
  });

  assert.deepEqual(desktopOk, {
    kind: "ready",
    url: WIN_PREVIEW_URL,
    loadedBytes: payload.byteLength,
    mode: "tauri-protocol",
    desktopPreviewId: VALID_ID,
  });
  assert.equal(blobCalls.length, 0);

  // GBK offline HTML is decoded before registering on Tauri desktop
  const gbkPayload = concatBytes(
    new TextEncoder().encode("<html><title>"),
    GBK_CATLINK_BYTES,
    new TextEncoder().encode("</title></html>")
  );
  let sentHtml = "";
  const desktopGbk = await createHtmlPreviewSource({
    chunks: [gbkPayload],
    filename: "gbk_demo.html",
    isTauriDesktop: true,
    isCancelled: () => false,
    invoker: async <T,>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
      assert.equal(cmd, "register_html_preview");
      sentHtml = String(args?.html ?? "");
      return { id: VALID_ID, url: WIN_PREVIEW_URL } as T;
    },
  });
  assert.equal(sentHtml, "<html><title>猫猫连线</title></html>");
  assert.deepEqual(desktopGbk, {
    kind: "ready",
    url: WIN_PREVIEW_URL,
    loadedBytes: gbkPayload.byteLength,
    mode: "tauri-protocol",
    desktopPreviewId: VALID_ID,
  });

  // When Tauri command rejects, MUST NOT silently degrade to blob: URL
  const desktopReject = await createHtmlPreviewSource({
    chunks: [payload],
    filename: "demo.html",
    isTauriDesktop: true,
    isCancelled: () => false,
    invoker: async () => {
      throw new Error("command unavailable");
    },
    createBlobUrl: () => {
      blobCalls.push("must-not-create-blob");
      return "blob:forbidden-on-tauri";
    },
  });

  assert.deepEqual(desktopReject, {
    kind: "error",
    message: DESKTOP_HTML_PREVIEW_INIT_ERROR,
  });
  assert.equal(blobCalls.length, 0);

  // When Tauri command returns invalid payload, MUST also return explicit error without blob:
  const desktopInvalid = await createHtmlPreviewSource({
    chunks: [payload],
    filename: "demo.html",
    isTauriDesktop: true,
    isCancelled: () => false,
    invoker: async <T,>(): Promise<T> => ({ id: "bad", url: "http://evil.com/x" }) as T,
    createBlobUrl: () => {
      blobCalls.push("must-not-create-blob-2");
      return "blob:forbidden-on-tauri-2";
    },
  });
  assert.deepEqual(desktopInvalid, {
    kind: "error",
    message: DESKTOP_HTML_PREVIEW_INIT_ERROR,
  });
  assert.equal(blobCalls.length, 0);

  // Non-Tauri web browser skips desktop command and uses blob: URL directly
  let invokedOnWeb = false;
  const webMode = await createHtmlPreviewSource({
    chunks: [payload],
    filename: "demo.html",
    isTauriDesktop: false,
    isCancelled: () => false,
    invoker: async () => {
      invokedOnWeb = true;
      throw new Error("should not invoke");
    },
    createBlobUrl: () => "blob:web-1",
  });
  assert.equal(invokedOnWeb, false);
  assert.deepEqual(webMode, {
    kind: "ready",
    url: "blob:web-1",
    loadedBytes: payload.byteLength,
    mode: "blob",
    desktopPreviewId: null,
  });
});

test("createHtmlPreviewSource immediately revokes Rust preview entry if cancelled mid-flight", async () => {
  const payload = new TextEncoder().encode("<html><body>race</body></html>");
  let cancelled = false;
  const revokedIds: string[] = [];

  const invoker: DesktopHtmlPreviewInvoker = async <T,>(
    cmd: string,
    args?: Record<string, unknown>
  ): Promise<T> => {
    if (cmd === "register_html_preview") {
      // Simulate user closing modal / switching files while IPC call is in flight
      cancelled = true;
      return { id: VALID_ID, url: UNIX_PREVIEW_URL } as T;
    }
    if (cmd === "revoke_html_preview") {
      revokedIds.push(String(args?.id ?? ""));
      return true as T;
    }
    throw new Error(`unexpected cmd: ${cmd}`);
  };

  const result = await createHtmlPreviewSource({
    chunks: [payload],
    filename: "race.html",
    isTauriDesktop: true,
    isCancelled: () => cancelled,
    invoker,
  });

  assert.equal(result, null);
  assert.deepEqual(revokedIds, [VALID_ID]);
});

test("FileAttachmentModal and HtmlWidgetBlockCard HTML preview iframes enforce sandbox='allow-scripts' and forbid allow-same-origin", () => {
  const modalSource = readFileSync(
    new URL("../components/FileAttachmentModal.tsx", import.meta.url),
    "utf8"
  );

  // Hard security invariant: never allow same-origin in FileAttachmentModal (prevents __TAURI_INTERNALS__ access)
  assert.equal(modalSource.includes("allow-same-origin"), false);

  const htmlPreviewBlock = modalSource.match(
    /preview\.status\s*===\s*"html"(?:\s*&&\s*!showRichSource)?\s*&&\s*\(\s*<iframe\b([\s\S]*?)\/>\s*\)/
  );
  assert.ok(htmlPreviewBlock, "HTML preview <iframe> block must exist in FileAttachmentModal.tsx");
  const iframeAttrs = htmlPreviewBlock[1] ?? "";
  assert.match(iframeAttrs, /\bsandbox="allow-scripts"/);
  assert.equal(iframeAttrs.includes("allow-same-origin"), false);

  // Also enforce identical zero-same-origin sandbox invariant on inline/fullscreen HtmlWidgetBlockCard
  const widgetSource = readFileSync(
    new URL("../components/rich/HtmlWidgetBlockCard.tsx", import.meta.url),
    "utf8"
  );
  assert.equal(widgetSource.includes("allow-same-origin"), false);
  assert.equal(widgetSource.includes("allow-top-navigation"), false);
  assert.equal(widgetSource.includes("allow-popups"), false);
  const widgetIframes = [...widgetSource.matchAll(/<iframe\b([\s\S]*?)\/>/g)];
  assert.ok(widgetIframes.length >= 2, "HtmlWidgetBlockCard must render both inline and fullscreen iframes");
  for (const m of widgetIframes) {
    assert.match(m[1] ?? "", /\bsandbox="allow-scripts"/);
  }
});

test("Rust html_preview.rs preserves isolated CSP, 48 MiB total byte cap, Arc<[u8]> storage and host validation", () => {
  const rustSource = readFileSync(
    new URL("../../../src-tauri/src/html_preview.rs", import.meta.url),
    "utf8"
  );

  const cspMatch = rustSource.match(/pub const PREVIEW_CSP:\s*&str\s*=\s*"([^"]+)";/);
  assert.ok(cspMatch, "PREVIEW_CSP constant must be defined in html_preview.rs");
  const csp = cspMatch[1] ?? "";

  assert.equal(
    csp,
    "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; style-src 'self' 'unsafe-inline' data: blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; connect-src data: blob:; worker-src blob: data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://tauri.localhost https://tauri.localhost tauri://localhost http://localhost:* http://127.0.0.1:*;"
  );

  const connectSrc = csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("connect-src "));
  assert.equal(connectSrc, "connect-src data: blob:");
  assert.equal(connectSrc.includes("http:"), false);
  assert.equal(connectSrc.includes("https:"), false);
  assert.equal(connectSrc.includes("ws:"), false);
  assert.equal(connectSrc.includes("wss:"), false);
  assert.equal(connectSrc.includes("ipc.localhost"), false);

  assert.match(
    rustSource,
    /pub const MAX_PREVIEW_TOTAL_BYTES:\s*usize\s*=\s*48\s*\*\s*1024\s*\*\s*1024;/
  );
  assert.match(rustSource, /html:\s*Arc<\[u8\]>/);
  assert.match(rustSource, /max_total_bytes:\s*usize/);
  assert.match(rustSource, /is_valid_preview_authority/);
});
