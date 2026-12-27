import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  canPreviewInWebModal,
  classifyFileAttachment,
  extractAuthTokenFromUrl,
  extractFileExtension,
  inferMimeTypeFromName,
  isGeneratedVoiceRecordingName,
  normalizeAttachmentProgress,
  resolveInlineAudioPreloadMode,
  shouldReloadInlineAudioBeforePlay,
  stripAuthTokenFromUrl,
} from "./fileAttachment.ts";

test("classifyFileAttachment maps HTML and 3D web files accurately", () => {
  for (const name of ["scene.html", "INDEX.HTML", "互动展示_三维模型.htm", "dir/sub/demo.HTM"]) {
    const cls = classifyFileAttachment(name, "text/plain");
    assert.equal(cls.kind, "html");
    assert.equal(cls.label, "3D/网页");
    assert.equal(cls.icon, "code");
    assert.equal(cls.mime, "text/html");
    assert.equal(cls.canPreviewInWebModal, true);
  }
});

test("classifyFileAttachment maps Markdown and PDF files accurately", () => {
  for (const name of ["README.md", "开发说明_终版.MARKDOWN"]) {
    const cls = classifyFileAttachment(name);
    assert.equal(cls.kind, "markdown");
    assert.equal(cls.label, "Markdown");
    assert.equal(cls.mime, "text/markdown");
    assert.equal(cls.canPreviewInWebModal, true);
  }

  const pdf = classifyFileAttachment("季度架构方案_v2.PDF", "application/octet-stream");
  assert.equal(pdf.kind, "pdf");
  assert.equal(pdf.label, "PDF");
  assert.equal(pdf.mime, "application/pdf");
  assert.equal(pdf.canPreviewInWebModal, true);
});

test("classifyFileAttachment maps Office documents (Word / Excel / PPT)", () => {
  const doc = classifyFileAttachment("需求说明书.doc");
  assert.equal(doc.kind, "word");
  assert.equal(doc.label, "Word");
  assert.equal(doc.mime, "application/msword");
  assert.equal(doc.canPreviewInWebModal, false);

  const docx = classifyFileAttachment("项目评审报告.DOCX");
  assert.equal(docx.kind, "word");
  assert.equal(docx.label, "Word");
  assert.equal(
    docx.mime,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );

  const xls = classifyFileAttachment("预算明细.xls");
  assert.equal(xls.kind, "excel");
  assert.equal(xls.label, "表格");
  assert.equal(xls.mime, "application/vnd.ms-excel");

  const xlsx = classifyFileAttachment("测试数据汇总.XLSX");
  assert.equal(xlsx.kind, "excel");
  assert.equal(xlsx.label, "表格");
  assert.equal(
    xlsx.mime,
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );

  const csv = classifyFileAttachment("metrics_export.csv");
  assert.equal(csv.kind, "excel");
  assert.equal(csv.label, "表格");
  assert.equal(csv.mime, "text/csv");

  const ppt = classifyFileAttachment("方案汇报.ppt");
  assert.equal(ppt.kind, "ppt");
  assert.equal(ppt.label, "演示");
  assert.equal(ppt.mime, "application/vnd.ms-powerpoint");

  const pptx = classifyFileAttachment("产品路线图.PPTX");
  assert.equal(pptx.kind, "ppt");
  assert.equal(pptx.label, "演示");
  assert.equal(
    pptx.mime,
    "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  );
});

test("classifyFileAttachment maps all code/text extensions to text/plain", () => {
  const codeExts = [
    "txt",
    "json",
    "xml",
    "yaml",
    "yml",
    "py",
    "js",
    "ts",
    "tsx",
    "jsx",
    "kt",
    "rs",
    "c",
    "cpp",
    "h",
    "css",
    "shader",
    "glsl",
    "log",
  ];
  for (const ext of codeExts) {
    const lower = classifyFileAttachment(`sample.${ext}`);
    const upper = classifyFileAttachment(`中文脚本_样例.${ext.toUpperCase()}`);
    for (const cls of [lower, upper]) {
      assert.equal(cls.kind, "code", `failed for .${ext}`);
      assert.equal(cls.label, "文本/代码", `failed label for .${ext}`);
      assert.equal(cls.mime, "text/plain", `failed mime for .${ext}`);
      assert.equal(cls.canPreviewInWebModal, true, `failed preview flag for .${ext}`);
    }
  }
});

test("classifyFileAttachment maps archives, 3D models, and unknown files", () => {
  const archiveCases: Array<[string, string]> = [
    ["backup.zip", "application/zip"],
    ["assets.7z", "application/x-7z-compressed"],
    ["资料包.RAR", "application/vnd.rar"],
    ["bundle.tar", "application/x-tar"],
    ["dump.tar.gz", "application/gzip"],
  ];
  for (const [name, expectedMime] of archiveCases) {
    const cls = classifyFileAttachment(name);
    assert.equal(cls.kind, "archive");
    assert.equal(cls.label, "压缩包");
    assert.equal(cls.mime, expectedMime);
    assert.equal(cls.canPreviewInWebModal, false);
  }

  const modelCases: Array<[string, string]> = [
    ["character.glb", "model/gltf-binary"],
    ["scene.GLTF", "model/gltf+json"],
    ["mesh_中文.obj", "model/obj"],
    ["rigged.fbx", "application/octet-stream"],
    ["print_part.STL", "model/stl"],
  ];
  for (const [name, expectedMime] of modelCases) {
    const cls = classifyFileAttachment(name);
    assert.equal(cls.kind, "model3d");
    assert.equal(cls.label, "3D模型");
    assert.equal(cls.mime, expectedMime);
    assert.equal(cls.canPreviewInWebModal, false);
  }

  const unknown = classifyFileAttachment("firmware.bin");
  assert.equal(unknown.kind, "other");
  assert.equal(unknown.mime, "application/octet-stream");
  assert.equal(unknown.shortBadge, "BIN");
  assert.equal(unknown.canPreviewInWebModal, false);

  const noExt = classifyFileAttachment("Makefile");
  assert.equal(noExt.kind, "other");
  assert.equal(noExt.mime, "application/octet-stream");
  assert.equal(noExt.shortBadge, "FILE");
});

test("inferMimeTypeFromName and MIME fallback work when extension is absent or unknown", () => {
  assert.equal(inferMimeTypeFromName("page.html", "text/plain"), "text/html");
  assert.equal(inferMimeTypeFromName("no_extension", "application/pdf; charset=utf-8"), "application/pdf");
  assert.equal(inferMimeTypeFromName("no_extension", "invalid mime!!"), "application/octet-stream");
  assert.equal(inferMimeTypeFromName("", ""), "application/octet-stream");

  const byMimeHtml = classifyFileAttachment("attachment_without_ext", "text/html; charset=utf-8");
  assert.equal(byMimeHtml.kind, "html");
  assert.equal(byMimeHtml.mime, "text/html");

  const byMimeDocx = classifyFileAttachment(
    "remote_doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
  assert.equal(byMimeDocx.kind, "word");

  const byMimeJson = classifyFileAttachment("payload", "application/json; charset=utf-8");
  assert.equal(byMimeJson.kind, "code");
});

test("extractFileExtension handles hidden files, paths, query strings, and Chinese names", () => {
  assert.equal(extractFileExtension(".env"), "");
  assert.equal(extractFileExtension("archive.tar.gz"), "gz");
  assert.equal(extractFileExtension("C:\\folder\\演示_3D.HTML"), "html");
  assert.equal(extractFileExtension("/api/files/报告.pdf?token=abc#page=1"), "pdf");
  assert.equal(extractFileExtension("trailingdot."), "");
});

test("canPreviewInWebModal matches supported previewable kinds", () => {
  assert.equal(canPreviewInWebModal("html"), true);
  assert.equal(canPreviewInWebModal("markdown"), true);
  assert.equal(canPreviewInWebModal("pdf"), true);
  assert.equal(canPreviewInWebModal("code"), true);
  assert.equal(canPreviewInWebModal("word"), false);
  assert.equal(canPreviewInWebModal("excel"), false);
  assert.equal(canPreviewInWebModal("ppt"), false);
  assert.equal(canPreviewInWebModal("archive"), false);
  assert.equal(canPreviewInWebModal("model3d"), false);
  assert.equal(canPreviewInWebModal("other"), false);
});

test("extractAuthTokenFromUrl and stripAuthTokenFromUrl handle full, relative, and multi-param URLs", () => {
  const fullWithOnlyToken = "http://127.0.0.1:19800/api/v1/files/f_123?token=tok_demo_999";
  assert.equal(extractAuthTokenFromUrl(fullWithOnlyToken), "tok_demo_999");
  assert.equal(
    stripAuthTokenFromUrl(fullWithOnlyToken),
    "http://127.0.0.1:19800/api/v1/files/f_123"
  );

  const multiParam =
    "http://127.0.0.1:19800/api/v1/files/f_123?variant=original&token=abc%2Fdef%2B1&dl=1#top";
  assert.equal(extractAuthTokenFromUrl(multiParam), "abc/def+1");
  assert.equal(
    stripAuthTokenFromUrl(multiParam),
    "http://127.0.0.1:19800/api/v1/files/f_123?variant=original&dl=1#top"
  );

  const relUrl = "/api/v1/bundles/b1/entries/demo.html?token=rel_tok&raw=1";
  assert.equal(extractAuthTokenFromUrl(relUrl), "rel_tok");
  assert.equal(stripAuthTokenFromUrl(relUrl), "/api/v1/bundles/b1/entries/demo.html?raw=1");

  const noToken = "https://example.com/files/report.pdf?download=1";
  assert.equal(extractAuthTokenFromUrl(noToken), "");
  assert.equal(stripAuthTokenFromUrl(noToken), noToken);

  assert.equal(extractAuthTokenFromUrl(""), "");
  assert.equal(stripAuthTokenFromUrl(""), "");
});

test("normalizeAttachmentProgress validates phases and clamps percentages", () => {
  assert.equal(normalizeAttachmentProgress(null), null);
  assert.equal(normalizeAttachmentProgress({ phase: "invalid", percent: 50 }), null);

  const ok = normalizeAttachmentProgress({
    url: "http://127.0.0.1:19800/api/v1/files/f1",
    name: "scene.html",
    phase: "downloading",
    percent: 120.7,
    downloaded_bytes: 5242880,
    total_bytes: 10485760,
    message: "正在下载...",
  });
  assert.deepEqual(ok, {
    url: "http://127.0.0.1:19800/api/v1/files/f1",
    name: "scene.html",
    phase: "downloading",
    percent: 100,
    downloaded_bytes: 5242880,
    total_bytes: 10485760,
    message: "正在下载...",
  });
});

test("classifyFileAttachment maps audio/voice files accurately and detects generated recording names", () => {
  const audioCases: Array<[string, string | undefined, string, string]> = [
    ["live_check_warm_bright_spd.wav", undefined, "audio/wav", "WAV"],
    ["02_daily_long.WAV", "audio/wav", "audio/wav", "WAV"],
    ["bgm.mp3", undefined, "audio/mpeg", "MP3"],
    ["memo.m4a", undefined, "audio/mp4", "M4A"],
    ["clip.ogg", undefined, "audio/ogg", "OGG"],
    ["note.opus", undefined, "audio/opus", "OPUS"],
    ["track.flac", undefined, "audio/flac", "FLAC"],
    ["voice-1797095600000.webm", "audio/webm;codecs=opus", "audio/webm", "WEBM"],
  ];
  for (const [name, mimeHint, expectedMime, expectedBadge] of audioCases) {
    const cls = classifyFileAttachment(name, mimeHint);
    assert.equal(cls.kind, "audio", `failed kind for ${name}`);
    assert.equal(cls.label, "音频/语音", `failed label for ${name}`);
    assert.equal(cls.mime, expectedMime, `failed mime for ${name}`);
    assert.equal(cls.shortBadge, expectedBadge, `failed badge for ${name}`);
    assert.equal(cls.canPreviewInWebModal, true, `failed previewable for ${name}`);
  }
  assert.equal(canPreviewInWebModal("audio"), true);
  assert.equal(inferMimeTypeFromName("live_check_warm_bright_spd.wav"), "audio/wav");

  assert.equal(isGeneratedVoiceRecordingName("voice-1797095600000.webm"), true);
  assert.equal(isGeneratedVoiceRecordingName("语音消息.webm"), true);
  assert.equal(isGeneratedVoiceRecordingName(""), true);
  assert.equal(isGeneratedVoiceRecordingName("live_check_warm_bright_spd.wav"), false);
  assert.equal(isGeneratedVoiceRecordingName("02_daily_long.wav"), false);
});

test("v0.5.16 voice/audio attachments expose full external share, reveal, save, and single-item forward parity", () => {
  const srcDir = path.resolve(import.meta.dirname, "..");
  const bubbleTsx = fs.readFileSync(path.join(srcDir, "components", "MessageBubble.tsx"), "utf8");
  assert.match(bubbleTsx, /onOpenFileMenu=\{onOpenFileMenu\}/);
  assert.match(bubbleTsx, /更多语音操作：/);
  assert.match(bubbleTsx, /preload=\{effectivePreload\}/);
  assert.match(bubbleTsx, /resolveInlineAudioPreloadMode/);

  const modalTsx = fs.readFileSync(path.join(srcDir, "components", "FileAttachmentModal.tsx"), "utf8");
  assert.match(modalTsx, /preview\.status === "audio"/);
  assert.match(modalTsx, /onShareOrReveal\?: \(file: FileAttachmentDescriptor\) => void/);

  const shareModalTsx = fs.readFileSync(path.join(srcDir, "components", "ShareTargetModal.tsx"), "utf8");
  assert.match(shareModalTsx, /onShareFileExternal\?:/);
  assert.match(shareModalTsx, /转发给微信\/QQ等应用/);

  const chatViewTsx = fs.readFileSync(path.join(srcDir, "components", "ChatView.tsx"), "utf8");
  assert.match(chatViewTsx, /onShareOrReveal=\{\(file\) => void handleShareOrRevealFile\(file\)\}/);
});

test("classifyFileAttachment maps video files accurately while preserving voice .webm as audio", () => {
  const videoCases: Array<[string, string | undefined, string, string]> = [
    ["demo.mp4", undefined, "video/mp4", "MP4"],
    ["实机演示_120fps.MOV", undefined, "video/quicktime", "MOV"],
    ["screen_capture.webm", undefined, "video/webm", "WEBM"],
    ["clip.webm", "video/webm;codecs=vp9", "video/webm", "WEBM"],
    ["render.mkv", undefined, "video/x-matroska", "MKV"],
    ["preview.m4v", undefined, "video/x-m4v", "M4V"],
    ["stream_without_ext", "video/mp4", "video/mp4", "MP4"],
  ];
  for (const [name, mimeHint, expectedMime, expectedBadge] of videoCases) {
    const cls = classifyFileAttachment(name, mimeHint);
    assert.equal(cls.kind, "video", `failed kind for ${name}`);
    assert.equal(cls.label, "视频", `failed label for ${name}`);
    assert.equal(cls.icon, "video", `failed icon for ${name}`);
    assert.equal(cls.mime, expectedMime, `failed mime for ${name}`);
    assert.equal(cls.shortBadge, expectedBadge, `failed badge for ${name}`);
    assert.equal(cls.canPreviewInWebModal, true, `failed previewable for ${name}`);
  }
  assert.equal(canPreviewInWebModal("video"), true);
  assert.equal(inferMimeTypeFromName("capture.webm"), "video/webm");
  assert.equal(inferMimeTypeFromName("voice-1797095600000.webm"), "audio/webm");
  assert.equal(inferMimeTypeFromName("clip.webm", "audio/webm"), "audio/webm");

  const voiceWebm = classifyFileAttachment("voice-1797095600000.webm");
  assert.equal(voiceWebm.kind, "audio");
  assert.equal(voiceWebm.mime, "audio/webm");
});

test("v0.9.23 inline audio preload and error recovery helpers protect 5G and revive cached playback", () => {
  // Cached audio always preloads metadata (0ms from local disk proxy even when autoDownloadMedia=false)
  assert.equal(
    resolveInlineAudioPreloadMode({ autoDownloadMedia: false, isCached: true, bytes: 35 * 1024 * 1024 }),
    "metadata"
  );
  assert.equal(
    resolveInlineAudioPreloadMode({ autoDownloadMedia: true, isCached: true, bytes: 9_997_484 }),
    "metadata"
  );
  // Uncached compact voice clips (<= 4 MiB) respect autoDownloadMedia
  assert.equal(
    resolveInlineAudioPreloadMode({ autoDownloadMedia: true, isCached: false, bytes: 120_000 }),
    "metadata"
  );
  assert.equal(
    resolveInlineAudioPreloadMode({ autoDownloadMedia: false, isCached: false, bytes: 120_000 }),
    "none"
  );
  // Uncached large audio (> 4 MiB, e.g. 9.53 MB MP3 / 35.6 MB FLAC) stays preload="none" to avoid 5G flood
  assert.equal(
    resolveInlineAudioPreloadMode({ autoDownloadMedia: true, isCached: false, bytes: 9_997_484 }),
    "none"
  );
  assert.equal(
    resolveInlineAudioPreloadMode({ autoDownloadMedia: true, isCached: false, bytes: 37_300_000 }),
    "none"
  );

  // Playback recovery reloads element whenever prior load errored or element is unloaded
  assert.equal(shouldReloadInlineAudioBeforePlay({ hasError: true, readyState: 2, networkState: 1 }), true);
  assert.equal(shouldReloadInlineAudioBeforePlay({ hasError: false, readyState: 0, networkState: 0 }), true);
  assert.equal(shouldReloadInlineAudioBeforePlay({ hasError: false, readyState: 1, networkState: 3 }), true);
  assert.equal(shouldReloadInlineAudioBeforePlay({ hasError: false, readyState: 4, networkState: 1 }), false);
});
