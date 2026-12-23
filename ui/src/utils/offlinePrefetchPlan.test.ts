import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { CleanMessageView } from "../api/types.ts";
import {
  AUTO_PREFETCH_FILE_MAX_BYTES,
  AUTO_PREFETCH_MAX_FILES,
  AUTO_PREFETCH_MAX_ORIGINAL_IMAGES,
  AUTO_PREFETCH_MAX_THUMBS,
  AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES,
  buildOfflinePrefetchPlan,
  isEligibleAutoPrefetchFile,
  readResponseBlobBounded,
} from "./offlinePrefetchPlan.ts";

function makeMessage(
  entityId: string,
  msgId: string,
  createdAtMs: number,
  attachments: Array<Record<string, unknown>>,
  extra: Partial<CleanMessageView> & { voice?: Record<string, unknown> } = {}
): CleanMessageView {
  const { voice, ...rest } = extra;
  const meta: Record<string, unknown> = { attachments };
  if (voice) meta.voice = voice;
  return {
    msg_id: msgId,
    target_entity: entityId,
    from_peer: "P_dev",
    from_machine: "development",
    origin_kind: "agent_peer",
    created_at_ms: createdAtMs,
    op: "chat",
    recipients: [],
    body: "",
    meta,
    sender_display: {
      title: "Agent",
      host: "antigravity",
      machine_id: "development",
    },
    states: [],
    ...rest,
  };
}

describe("offlinePrefetchPlan constants & file eligibility filter", () => {
  it("exports expected thresholds and queue caps", () => {
    assert.equal(AUTO_PREFETCH_ORIGINAL_IMAGE_MAX_BYTES, 8 * 1024 * 1024);
    assert.equal(AUTO_PREFETCH_FILE_MAX_BYTES, 4 * 1024 * 1024);
    assert.equal(AUTO_PREFETCH_MAX_THUMBS, 24);
    assert.equal(AUTO_PREFETCH_MAX_ORIGINAL_IMAGES, 16);
    assert.equal(AUTO_PREFETCH_MAX_FILES, 12);
  });

  it("allows reading materials, office docs, source code, SVG, and audio/voice within size cap", () => {
    const allowed: Array<[string, string, number]> = [
      ["notes.md", "text/markdown", 12_000],
      ["README.markdown", "", 4_000],
      ["report.pdf", "application/pdf", 2 * 1024 * 1024],
      ["paper.pdf", "application/octet-stream", 512_000],
      ["preview.html", "text/html", 30_000],
      ["diagram.svg", "image/svg+xml", 45_000],
      ["spec.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 300_000],
      ["sheet.xlsx", "", 500_000],
      ["slides.pptx", "", 1_500_000],
      ["table.csv", "text/csv", 20_000],
      ["main.ts", "text/plain", 8_000],
      ["lib.rs", "", 15_000],
      ["script.ps1", "", 2_000],
      ["query.sql", "", 3_000],
      ["voice.mp3", "audio/mpeg", 120_000],
      ["clip.ogg", "audio/ogg", 90_000],
      ["clip.m4a", "", 90_000],
      ["clip.flac", "", 1_000_000],
      ["voice-123.webm", "audio/webm", 40_000],
      ["voice-456.webm", "audio/webm; codecs=opus", 40_000],
      ["no-ext-text", "text/plain; charset=utf-8", 1_024],
      ["no-ext-json", "application/json", 2_048],
      ["no-ext-audio", "audio/opus", 24_000],
      // Unknown size (<= 0) is allowed to enter candidate list for bounded streaming check
      ["unknown-size.pdf", "application/pdf", 0],
      ["unknown-neg.md", "text/markdown", -1],
    ];
    for (const [name, mime, bytes] of allowed) {
      assert.equal(
        isEligibleAutoPrefetchFile(name, mime, bytes),
        true,
        `expected eligible: ${name} (${mime}, ${bytes})`
      );
    }
  });

  it("rejects raster images, videos, non-audio webm, installers, archives, unknown binaries, and oversized files", () => {
    const rejected: Array<[string, string, number]> = [
      // Raster images go through originalImages, not files
      ["photo.png", "image/png", 100_000],
      ["shot.jpg", "image/jpeg", 100_000],
      ["anim.gif", "image/gif", 100_000],
      ["pic.webp", "image/webp", 100_000],
      ["pic.avif", "", 100_000],
      ["no-ext-img", "image/jpeg", 100_000],
      // Video and non-audio webm
      ["clip.mp4", "video/mp4", 500_000],
      ["clip.mkv", "", 500_000],
      ["clip.mov", "video/quicktime", 500_000],
      ["clip.avi", "", 500_000],
      ["clip.m4v", "", 500_000],
      ["clip.3gp", "", 500_000],
      ["screen.webm", "video/webm", 500_000],
      ["ambiguous.webm", "", 40_000],
      ["ambiguous2.webm", "application/octet-stream", 40_000],
      ["no-ext-video", "video/mp4", 40_000],
      // Installers & disk images (even if spoofed with text MIME)
      ["app.apk", "application/vnd.android.package-archive", 500_000],
      ["app.apk", "text/plain", 500_000],
      ["bundle.aab", "", 500_000],
      ["pack.xapk", "", 500_000],
      ["setup.exe", "", 500_000],
      ["setup.msi", "", 500_000],
      ["mac.dmg", "", 500_000],
      ["disk.iso", "", 500_000],
      ["flash.img", "", 500_000],
      // Binary archives & compiled libraries
      ["archive.zip", "application/zip", 100_000],
      ["archive.7z", "", 100_000],
      ["archive.rar", "", 100_000],
      ["archive.tar", "", 100_000],
      ["archive.gz", "", 100_000],
      ["archive.tgz", "", 100_000],
      ["archive.xz", "", 100_000],
      ["archive.bz2", "", 100_000],
      ["raw.bin", "application/octet-stream", 100_000],
      ["native.dll", "", 100_000],
      ["libfoo.so", "", 100_000],
      // Unknown binary extension
      ["mystery.dat", "application/octet-stream", 10_000],
      // Oversized file (> 4 MiB default)
      ["huge.pdf", "application/pdf", AUTO_PREFETCH_FILE_MAX_BYTES + 1],
    ];
    for (const [name, mime, bytes] of rejected) {
      assert.equal(
        isEligibleAutoPrefetchFile(name, mime, bytes),
        false,
        `expected rejected: ${name} (${mime}, ${bytes})`
      );
    }

    // Custom maxBytes override
    assert.equal(isEligibleAutoPrefetchFile("notes.md", "text/markdown", 1024, 512), false);
    assert.equal(isEligibleAutoPrefetchFile("notes.md", "text/markdown", 512, 512), true);
  });
});

describe("buildOfflinePrefetchPlan entity prioritization, deduplication, and caps", () => {
  it("prioritizes selected -> transfer -> top 3 recent extra non-friend entities and excludes friends", () => {
    const isFriendEntity = (eid: string) => eid.startsWith("dm:") || eid.startsWith("friend:");

    const messagesByEntity: Record<string, CleanMessageView[]> = {
      "conv:selected": [
        makeMessage("conv:selected", "m_sel_1", 1000, [
          { file_id: "f_sel_img", name: "sel.png", mime_type: "image/png", bytes: 200_000, kind: "image" },
          {
            file_id: "f_sel_pdf",
            name: "sel.pdf",
            mime_type: "application/pdf",
            bytes: 300_000,
            source_machine: "training",
          },
        ]),
      ],
      "owner:transfer": [
        makeMessage("owner:transfer", "m_tr_1", 500, [
          // Duplicate of f_sel_img should be deduplicated
          { file_id: "f_sel_img", name: "sel.png", mime_type: "image/png", bytes: 200_000, kind: "image" },
          { file_id: "f_tr_img", name: "tr.jpg", mime_type: "image/jpeg", bytes: 9 * 1024 * 1024, kind: "image" },
          { file_id: "f_tr_svg", name: "arch.svg", mime_type: "image/svg+xml", bytes: 15_000 },
        ]),
      ],
      "dm:friend_1": [
        makeMessage("dm:friend_1", "m_fr_1", 99999, [
          { file_id: "f_friend_secret", name: "secret.png", mime_type: "image/png", bytes: 1000, kind: "image" },
        ]),
      ],
      "conv:extra_old": [
        makeMessage("conv:extra_old", "m_e_old", 100, [
          { file_id: "f_extra_old", name: "old.md", mime_type: "text/markdown", bytes: 1000 },
        ]),
      ],
      "conv:extra_1": [
        makeMessage("conv:extra_1", "m_e_1", 5000, [
          { file_id: "f_extra_1", name: "e1.md", mime_type: "text/markdown", bytes: 1000 },
        ]),
      ],
      "conv:extra_2": [
        makeMessage("conv:extra_2", "m_e_2", 4000, [
          { file_id: "f_extra_2", name: "e2.md", mime_type: "text/markdown", bytes: 1000 },
        ]),
      ],
      "conv:extra_3": [
        makeMessage("conv:extra_3", "m_e_3", 3000, [
          { file_id: "f_extra_3", name: "e3.md", mime_type: "text/markdown", bytes: 1000 },
        ]),
      ],
    };

    const plan = buildOfflinePrefetchPlan({
      messagesByEntity,
      selectedEntityId: "conv:selected",
      transferEntityId: "owner:transfer",
      isFriendEntity,
    });

    // Thumbs: selected first, then transfer (including 9 MiB image thumb!), no friend, deduplicated
    assert.deepEqual(
      plan.thumbs.map((t) => t.fid),
      ["f_sel_img", "f_tr_img"]
    );
    // Original images: 9 MiB image excluded (> 8 MiB), only f_sel_img included
    assert.deepEqual(plan.originalImages, [
      {
        fid: "f_sel_img",
        name: "sel.png",
        mime: "image/png",
        bytes: 200_000,
        sourceMachine: "development",
      },
    ]);
    // Files: selected -> transfer (svg) -> extra_1 (5000) -> extra_2 (4000) -> extra_3 (3000); extra_old (100) dropped
    assert.deepEqual(
      plan.files.map((f) => ({ fid: f.fid, sm: f.sourceMachine })),
      [
        { fid: "f_sel_pdf", sm: "training" },
        { fid: "f_tr_svg", sm: "development" },
        { fid: "f_extra_1", sm: "development" },
        { fid: "f_extra_2", sm: "development" },
        { fid: "f_extra_3", sm: "development" },
      ]
    );
  });

  it("excludes friend-media attachments even inside non-friend entities and ignores messages beyond latest 16", () => {
    const msgs: CleanMessageView[] = [];
    // 18 messages: m_0 and m_1 are outside the latest 16 window
    for (let i = 0; i < 18; i += 1) {
      msgs.push(
        makeMessage("conv:main", `m_${i}`, 1000 + i * 10, [
          {
            file_id: `f_msg_${String(i).padStart(2, "0")}`,
            name: `doc_${i}.txt`,
            mime_type: "text/plain",
            bytes: 100,
          },
        ])
      );
    }
    // Latest message also contains friend E2EE media attachment and invalid file_id
    msgs.push(
      makeMessage("conv:main", "m_latest", 5000, [
        {
          file_id: "sm_e2ee_001",
          name: "friend.png",
          mime_type: "image/png",
          bytes: 500,
          preview_url: "/api/v1/social/media/sm_e2ee_001",
        },
        {
          file_id: "sm_e2ee_002",
          name: "friend.pdf",
          mime_type: "application/pdf",
          bytes: 500,
          url: "https://appassets.androidplatform.net/social-media/sm_e2ee_002",
        },
        {
          file_id: "../escape",
          name: "evil.txt",
          mime_type: "text/plain",
          bytes: 100,
        },
      ])
    );

    const plan = buildOfflinePrefetchPlan({
      messagesByEntity: { "conv:main": msgs },
      selectedEntityId: "conv:main",
      transferEntityId: "owner:transfer",
      isFriendEntity: () => false,
    });

    // Latest 16 messages are m_3..m_17 + m_latest (reverse order), capped at 12 files -> m_17 down to m_6
    assert.equal(plan.thumbs.length, 0);
    assert.equal(plan.files.length, AUTO_PREFETCH_MAX_FILES);
    assert.equal(plan.files[0].fid, "f_msg_17");
    assert.equal(plan.files[plan.files.length - 1].fid, "f_msg_06");
  });

  it("enforces independent caps (24 thumbs / 16 origs / 12 files) without starving other queues", () => {
    const imgMsgs: CleanMessageView[] = [];
    for (let i = 0; i < 15; i += 1) {
      imgMsgs.push(
        makeMessage("conv:imgs", `mi_${i}`, 1000 + i, [
          { file_id: `f_img_a_${String(i).padStart(2, "0")}`, name: "a.png", mime_type: "image/png", bytes: 1000 },
          { file_id: `f_img_b_${String(i).padStart(2, "0")}`, name: "b.png", mime_type: "image/png", bytes: 1000 },
        ])
      );
    }
    const fileMsgs: CleanMessageView[] = [];
    for (let i = 0; i < 15; i += 1) {
      fileMsgs.push(
        makeMessage("owner:transfer", `mf_${i}`, 500 + i, [
          { file_id: `f_doc_${String(i).padStart(2, "0")}`, name: `d${i}.md`, mime_type: "text/markdown", bytes: 500 },
        ])
      );
    }

    const plan = buildOfflinePrefetchPlan({
      messagesByEntity: {
        "conv:imgs": imgMsgs,
        "owner:transfer": fileMsgs,
      },
      selectedEntityId: "conv:imgs",
      transferEntityId: "owner:transfer",
      isFriendEntity: () => false,
    });

    // Thumbs capped at 24, originalImages capped at 16, and transfer files STILL collected up to 12
    assert.equal(plan.thumbs.length, AUTO_PREFETCH_MAX_THUMBS);
    assert.equal(plan.originalImages.length, AUTO_PREFETCH_MAX_ORIGINAL_IMAGES);
    assert.equal(plan.files.length, AUTO_PREFETCH_MAX_FILES);
  });

  it("skips selected entity when it is a friend and falls back to transfer + recent non-friend entities", () => {
    const plan = buildOfflinePrefetchPlan({
      messagesByEntity: {
        "dm:alice": [
          makeMessage("dm:alice", "m1", 9000, [
            { file_id: "f_alice_1", name: "a.png", mime_type: "image/png", bytes: 1000 },
          ]),
        ],
        "owner:transfer": [
          makeMessage("owner:transfer", "m2", 1000, [
            { file_id: "f_tr_001", name: "note.md", mime_type: "text/markdown", bytes: 500 },
          ], { from_machine: "" }),
        ],
      },
      selectedEntityId: "dm:alice",
      transferEntityId: "owner:transfer",
      isFriendEntity: (eid) => eid.startsWith("dm:"),
    });

    assert.equal(plan.thumbs.length, 0);
    assert.equal(plan.originalImages.length, 0);
    assert.deepEqual(plan.files, [
      {
        fid: "f_tr_001",
        name: "note.md",
        mime: "text/markdown",
        bytes: 500,
        sourceMachine: undefined,
      },
    ]);
  });

  it("includes standalone meta.voice messages and blocks catlink-social-media:// attachments", () => {
    const plan = buildOfflinePrefetchPlan({
      messagesByEntity: {
        "conv:dev:ag:voice-room": [
          makeMessage(
            "conv:dev:ag:voice-room",
            "m_voice_1",
            1000,
            [
              {
                file_id: "f_social_mac_01",
                name: "secret.md",
                mime_type: "text/markdown",
                bytes: 1200,
                url: "catlink-social-media://localhost/sm_mac_01",
              },
            ],
            {
              voice: {
                file_id: "f_voice_only_99",
                mime_type: "audio/ogg",
                bytes: 42000,
              },
            }
          ),
        ],
      },
      selectedEntityId: "conv:dev:ag:voice-room",
      transferEntityId: "owner:transfer",
      isFriendEntity: (eid) => eid.startsWith("dm:") || eid.startsWith("room:"),
    });

    assert.equal(plan.files.length, 1);
    assert.equal(plan.files[0].fid, "f_voice_only_99");
    assert.ok(plan.files[0].name.endsWith(".ogg"));
  });
});

describe("readResponseBlobBounded", () => {
  it("streams chunks within limit and preserves Content-Type", async () => {
    const chunks = [new Uint8Array([1, 2, 3, 4]), new Uint8Array([5, 6, 7, 8])];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(c);
        controller.close();
      },
    });
    const resp = new Response(stream, {
      headers: {
        "content-type": "application/pdf",
        "content-length": "8",
      },
    });

    const result = await readResponseBlobBounded(resp, 8);
    assert.equal(result.exceeded, false);
    assert.ok(result.blob);
    assert.equal(result.blob.size, 8);
    assert.equal(result.blob.type, "application/pdf");
    assert.deepEqual(Array.from(new Uint8Array(await result.blob.arrayBuffer())), [1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("cancels immediately when Content-Length exceeds maxBytes without reading body chunks", async () => {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const resp = new Response(stream, {
      headers: {
        "content-type": "image/jpeg",
        "content-length": String(50 * 1024 * 1024),
      },
    });

    const result = await readResponseBlobBounded(resp, 1024);
    assert.deepEqual(result, { blob: null, exceeded: true });
    assert.equal(cancelled, true);
    assert.equal(pulls, 0);
  });

  it("aborts and cancels stream mid-flight when chunked stream exceeds maxBytes", async () => {
    let chunksSent = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksSent += 1;
        if (chunksSent <= 100) {
          controller.enqueue(new Uint8Array(512));
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    });
    // No Content-Length header (chunked transfer)
    const resp = new Response(stream, {
      headers: { "content-type": "application/octet-stream" },
    });

    const result = await readResponseBlobBounded(resp, 1024);
    assert.deepEqual(result, { blob: null, exceeded: true });
    assert.equal(cancelled, true);
    // Should stop at chunk 3 (512 + 512 + 512 = 1536 > 1024), never draining all 100 chunks
    assert.ok(chunksSent <= 4, `expected early abort, got ${chunksSent} chunks`);
  });

  it("handles synthetic fallback Response without ReadableStream body", async () => {
    const smallBlob = new Blob(["abcde"], { type: "text/markdown" });
    const fakeSmallResp = {
      headers: new Headers({ "content-type": "text/markdown" }),
      body: null,
      blob: async () => smallBlob,
    } as unknown as Response;

    const okRes = await readResponseBlobBounded(fakeSmallResp, 10);
    assert.equal(okRes.exceeded, false);
    assert.equal(await okRes.blob?.text(), "abcde");

    const bigRes = await readResponseBlobBounded(fakeSmallResp, 4);
    assert.deepEqual(bigRes, { blob: null, exceeded: true });
  });
});
