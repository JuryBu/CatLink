import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { UploadProgressSnapshot } from "../api/types.ts";
import { readResponseBlobBounded } from "./offlinePrefetchPlan.ts";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  CHUNK_UPLOAD_CONCURRENCY,
  ChunkedUploadHttpError,
  DEFAULT_CHUNK_PART_BYTES,
  MAX_CHUNK_TOTAL_BYTES,
  MIN_CHUNK_PART_BYTES,
  batchAdoptAndroidSharedInboxItems,
  buildDeterministicOutboxClientUploadId,
  computeBlobSha256Hex,
  computeChunkPlan,
  deleteEphemeralOutboxBlob,
  dispatchAndroidLocalUploadCancel,
  formatUploadSpeed,
  formatUploadTransportBadge,
  getChunkPartByteRange,
  getEphemeralOutboxBlob,
  isLegacyUnsupportedChunkedError,
  isRetryableChunkError,
  mergeMonotonicUploadProgress,
  normalizeUploadProgressEvent,
  parseAndroidSharedInboxIds,
  registerEphemeralOutboxBlob,
  resolveChunkedTransferConfig,
  sha256BytesHex,
  shouldRejectAndroidVaultIdbFallback,
  shouldUseBackgroundOutboxForShare,
  uploadFileChunked,
} from "./chunkedUpload.ts";

function makeDeterministicBytes(length: number, seed = 17): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = (i * 31 + seed) & 0xff;
  }
  return out;
}

function nodeSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...(headers || {}),
    },
  });
}

test("exported chunked upload constants match v3.1.9 contract defaults", () => {
  assert.equal(CHUNKED_UPLOAD_THRESHOLD_BYTES, 16 * 1024 * 1024);
  assert.equal(DEFAULT_CHUNK_PART_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_CHUNK_TOTAL_BYTES, 4 * 1024 * 1024 * 1024);
  assert.equal(CHUNK_UPLOAD_CONCURRENCY, 3);
});

test("computeChunkPlan and getChunkPartByteRange handle boundary sizes accurately", () => {
  assert.deepEqual(computeChunkPlan(0, DEFAULT_CHUNK_PART_BYTES), {
    partSize: DEFAULT_CHUNK_PART_BYTES,
    totalParts: 1,
  });
  assert.deepEqual(computeChunkPlan(1, DEFAULT_CHUNK_PART_BYTES), {
    partSize: DEFAULT_CHUNK_PART_BYTES,
    totalParts: 1,
  });
  assert.deepEqual(computeChunkPlan(16 * 1024 * 1024, DEFAULT_CHUNK_PART_BYTES), {
    partSize: DEFAULT_CHUNK_PART_BYTES,
    totalParts: 2,
  });
  assert.deepEqual(computeChunkPlan(16 * 1024 * 1024 + 1, DEFAULT_CHUNK_PART_BYTES), {
    partSize: DEFAULT_CHUNK_PART_BYTES,
    totalParts: 3,
  });
  assert.deepEqual(computeChunkPlan(100 * 1024 * 1024, 32 * 1024 * 1024, 16 * 1024 * 1024), {
    partSize: 16 * 1024 * 1024,
    totalParts: 7,
  });

  assert.deepEqual(getChunkPartByteRange(10, 4, 0), { start: 0, end: 4, length: 4 });
  assert.deepEqual(getChunkPartByteRange(10, 4, 1), { start: 4, end: 8, length: 4 });
  assert.deepEqual(getChunkPartByteRange(10, 4, 2), { start: 8, end: 10, length: 2 });
  assert.deepEqual(getChunkPartByteRange(0, 4, 0), { start: 0, end: 0, length: 0 });
});

test("sha256BytesHex and computeBlobSha256Hex match NIST vectors and fallback cleanly without crypto.subtle", async () => {
  const vectors: Uint8Array[] = [
    new Uint8Array(0),
    new TextEncoder().encode("abc"),
    makeDeterministicBytes(55, 1),
    makeDeterministicBytes(56, 2),
    makeDeterministicBytes(63, 3),
    makeDeterministicBytes(64, 4),
    makeDeterministicBytes(65, 5),
    makeDeterministicBytes(4099, 9),
  ];

  for (const vec of vectors) {
    const expected = nodeSha256Hex(vec);
    assert.equal(sha256BytesHex(vec), expected);
    const blob = new Blob([vec], { type: "application/octet-stream" });
    assert.equal(await computeBlobSha256Hex(blob), expected);
  }

  // Exercise pure-JS fallback when crypto.subtle is unavailable (e.g. non-secure HTTP origin)
  const payload = makeDeterministicBytes(1025, 42);
  const expected = nodeSha256Hex(payload);
  const originalCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  try {
    Object.defineProperty(globalThis, "crypto", {
      value: {},
      configurable: true,
      writable: true,
    });
    const fallbackDigest = await computeBlobSha256Hex(new Blob([payload]));
    assert.equal(fallbackDigest, expected);
  } finally {
    if (originalCryptoDesc) {
      Object.defineProperty(globalThis, "crypto", originalCryptoDesc);
    }
  }
});

test("uploadFileChunked uploads parts with 3-way concurrency, out-of-order completion, machine pinning, and exact SHA-256", async () => {
  const rawBytes = makeDeterministicBytes(7000, 11);
  const file = new Blob([rawBytes], { type: "video/mp4" });
  const partSize = 1024;
  const totalParts = 7;

  let activePutCount = 0;
  let peakPutCount = 0;
  const receivedMap = new Map<number, Uint8Array>();
  const targetHeaders: string[] = [];
  const progressLog: UploadProgressSnapshot[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("Authorization"), "Bearer test_token_123");

    if (method === "POST" && url.endsWith("/api/v1/files/uploads/init")) {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      assert.equal(body.filename, "demo-clip.mp4");
      assert.equal(body.total_bytes, rawBytes.length);
      assert.equal(body.part_size, partSize);
      assert.equal(body.total_parts, totalParts);
      assert.equal(body.scope, "transfer");
      return jsonResponse(
        {
          ok: true,
          data: {
            upload_id: "upl_parallel_1",
            part_size: partSize,
            total_parts: totalParts,
            received_parts: [],
            handled_machine: "training",
          },
        },
        200,
        { "X-CatLink-Handled-Machine": "training" }
      );
    }

    const partMatch = /\/api\/v1\/files\/uploads\/upl_parallel_1\/parts\/(\d+)$/.exec(url);
    if (method === "PUT" && partMatch) {
      const partIdx = Number(partMatch[1]);
      targetHeaders.push(headers.get("X-CatLink-Target-Machine") || "");
      const bodyBlob = init?.body as Blob;
      const chunkBytes = new Uint8Array(await bodyBlob.arrayBuffer());
      assert.equal(headers.get("X-Part-Sha256"), nodeSha256Hex(chunkBytes));

      activePutCount += 1;
      peakPutCount = Math.max(peakPutCount, activePutCount);
      // Deliberately complete lower-index parts slower so completion order is out-of-order
      const delayMs = partIdx % 3 === 0 ? 35 : partIdx % 3 === 1 ? 18 : 5;
      await new Promise((r) => setTimeout(r, delayMs));
      activePutCount -= 1;

      receivedMap.set(partIdx, chunkBytes);
      return jsonResponse({
        ok: true,
        data: {
          part_index: partIdx,
          received_count: receivedMap.size,
          total_parts: totalParts,
        },
      });
    }

    if (method === "POST" && url.endsWith("/api/v1/files/uploads/upl_parallel_1/complete")) {
      targetHeaders.push(headers.get("X-CatLink-Target-Machine") || "");
      assert.equal(receivedMap.size, totalParts);
      const assembled = new Uint8Array(rawBytes.length);
      for (let i = 0; i < totalParts; i += 1) {
        const part = receivedMap.get(i);
        assert.ok(part);
        assembled.set(part, i * partSize);
      }
      assert.deepEqual(assembled, rawBytes);
      return jsonResponse({
        ok: true,
        data: {
          file_id: "f_chunked_ok",
          name: "demo-clip.mp4",
          bytes: rawBytes.length,
          mime_type: "video/mp4",
          sha256: nodeSha256Hex(assembled),
          scope: "transfer",
          handled_by_machine: "training",
        },
      });
    }

    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const result = await uploadFileChunked({
    baseUrl: "http://127.0.0.1:18443",
    authToken: "test_token_123",
    file,
    fileName: "demo-clip.mp4",
    scope: "transfer",
    partBytes: partSize,
    concurrency: 3,
    transport: "lan",
    onProgress: (snap) => progressLog.push(snap),
    fetchImpl: mockFetch,
  });

  assert.equal(result.file_id, "f_chunked_ok");
  assert.equal(result.handled_by_machine, "training");
  assert.equal(peakPutCount, 3);
  assert.ok(targetHeaders.length === totalParts + 1);
  assert.ok(targetHeaders.every((m) => m === "training"));
  assert.equal(progressLog[0].phase, "init");
  assert.equal(progressLog[progressLog.length - 2].phase, "completing");
  assert.equal(progressLog[progressLog.length - 1].phase, "done");
  assert.equal(progressLog[progressLog.length - 1].uploadedBytes, rawBytes.length);
  assert.equal(progressLog[progressLog.length - 1].confirmedParts, totalParts);
});

test("uploadFileChunked resumes from server received_parts and skips already stored chunks", async () => {
  const rawBytes = makeDeterministicBytes(4500, 23);
  const file = new Blob([rawBytes], { type: "application/octet-stream" });
  const uploadedParts: number[] = [];
  const progressLog: UploadProgressSnapshot[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (method === "POST" && url.endsWith("/init")) {
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      assert.equal(body.client_upload_id, "resume_fixed_id");
      return jsonResponse({
        ok: true,
        data: {
          upload_id: "upl_resume_1",
          part_size: 1024,
          total_parts: 5,
          received_parts: [0, 2, 4],
        },
      });
    }
    const partMatch = /\/parts\/(\d+)$/.exec(url);
    if (method === "PUT" && partMatch) {
      const idx = Number(partMatch[1]);
      uploadedParts.push(idx);
      return jsonResponse({
        ok: true,
        data: { part_index: idx, received_count: 3 + uploadedParts.length, total_parts: 5 },
      });
    }
    if (method === "POST" && url.endsWith("/complete")) {
      return jsonResponse({
        ok: true,
        data: {
          file_id: "f_resumed_1",
          name: "resume.bin",
          bytes: rawBytes.length,
        },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const result = await uploadFileChunked({
    baseUrl: "http://127.0.0.1:18443",
    authToken: "test_token_123",
    file,
    fileName: "resume.bin",
    clientUploadId: "resume_fixed_id",
    partBytes: 1024,
    onProgress: (snap) => progressLog.push(snap),
    fetchImpl: mockFetch,
  });

  assert.equal(result.file_id, "f_resumed_1");
  assert.deepEqual(uploadedParts.sort((a, b) => a - b), [1, 3]);
  // After init, initial resumed progress already reflects parts 0 (1024), 2 (1024), and 4 (404) = 2452 bytes
  assert.equal(progressLog[1].confirmedParts, 3);
  assert.equal(progressLog[1].uploadedBytes, 1024 + 1024 + (4500 - 4096));
});

test("uploadFileChunked retries transient 503 and network errors on a single part and succeeds", async () => {
  const rawBytes = makeDeterministicBytes(3072, 31);
  const file = new Blob([rawBytes]);
  const attemptCounts = new Map<number, number>();

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (method === "POST" && url.endsWith("/init")) {
      return jsonResponse({
        ok: true,
        data: { upload_id: "upl_retry_1", part_size: 1024, total_parts: 3, received_parts: [] },
      });
    }
    const partMatch = /\/parts\/(\d+)$/.exec(url);
    if (method === "PUT" && partMatch) {
      const idx = Number(partMatch[1]);
      const count = (attemptCounts.get(idx) || 0) + 1;
      attemptCounts.set(idx, count);
      if (idx === 1 && count <= 2) {
        return jsonResponse({ ok: false, error_code: "TEMPORARY_OVERLOAD", error_message: "busy" }, 503);
      }
      if (idx === 2 && count === 1) {
        throw new TypeError("Simulated transient socket reset");
      }
      return jsonResponse({ ok: true, data: { part_index: idx, received_count: 3, total_parts: 3 } });
    }
    if (method === "POST" && url.endsWith("/complete")) {
      return jsonResponse({
        ok: true,
        data: { file_id: "f_retried_ok", name: "retry.bin", bytes: rawBytes.length },
      });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  const result = await uploadFileChunked({
    baseUrl: "http://127.0.0.1:18443",
    authToken: "test_token_123",
    file,
    fileName: "retry.bin",
    partBytes: 1024,
    retryBaseDelayMs: 5,
    fetchImpl: mockFetch,
  });

  assert.equal(result.file_id, "f_retried_ok");
  assert.equal(attemptCounts.get(0), 1);
  assert.equal(attemptCounts.get(1), 3);
  assert.equal(attemptCounts.get(2), 2);
});

test("uploadFileChunked fails fast without retrying on deterministic 409 and 507 responses", async () => {
  for (const status of [409, 507]) {
    const rawBytes = makeDeterministicBytes(4096, status);
    const file = new Blob([rawBytes]);
    let part1Attempts = 0;
    let deleteCalls = 0;
    const phases: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "POST" && url.endsWith("/init")) {
        return jsonResponse({
          ok: true,
          data: { upload_id: `upl_fail_${status}`, part_size: 1024, total_parts: 4, received_parts: [] },
        });
      }
      if (method === "DELETE") {
        deleteCalls += 1;
        return jsonResponse({ ok: true, data: {} });
      }
      const partMatch = /\/parts\/(\d+)$/.exec(url);
      if (method === "PUT" && partMatch) {
        const idx = Number(partMatch[1]);
        if (idx === 1) {
          part1Attempts += 1;
          return jsonResponse(
            {
              ok: false,
              error_code: status === 507 ? "INSUFFICIENT_STORAGE" : "PART_CONFLICT",
              error_message: `fail_${status}`,
            },
            status
          );
        }
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse({ ok: true, data: { part_index: idx, received_count: 1, total_parts: 4 } });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    await assert.rejects(
      () =>
        uploadFileChunked({
          baseUrl: "http://127.0.0.1:18443",
          authToken: "test_token_123",
          file,
          fileName: `fail_${status}.bin`,
          partBytes: 1024,
          retryBaseDelayMs: 5,
          onProgress: (snap) => phases.push(snap.phase),
          fetchImpl: mockFetch,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ChunkedUploadHttpError);
        assert.equal(err.status, status);
        return true;
      }
    );

    assert.equal(part1Attempts, 1, `status ${status} must not be retried`);
    assert.equal(deleteCalls, 0);
    assert.equal(phases[phases.length - 1], "error");
  }
});

test("uploadFileChunked aborts remaining parts and issues one best-effort DELETE on AbortSignal", async () => {
  const rawBytes = makeDeterministicBytes(8192, 55);
  const file = new Blob([rawBytes]);
  const controller = new AbortController();
  let startedPuts = 0;
  let deleteCalls = 0;
  let deleteMachineHeader = "";

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    const headers = new Headers(init?.headers);

    if (method === "POST" && url.endsWith("/init")) {
      return jsonResponse({
        ok: true,
        data: {
          upload_id: "upl_abort_1",
          part_size: 1024,
          total_parts: 8,
          received_parts: [],
          handled_machine: "development",
        },
      });
    }
    if (method === "DELETE" && url.endsWith("/api/v1/files/uploads/upl_abort_1")) {
      deleteCalls += 1;
      deleteMachineHeader = headers.get("X-CatLink-Target-Machine") || "";
      return jsonResponse({ ok: true, data: { deleted: true } });
    }
    const partMatch = /\/parts\/(\d+)$/.exec(url);
    if (method === "PUT" && partMatch) {
      startedPuts += 1;
      const idx = Number(partMatch[1]);
      if (idx === 0) {
        // Trigger user cancel while initial batch is in flight
        setTimeout(() => controller.abort(), 15);
      }
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 120);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            const abortErr = new Error("aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          },
          { once: true }
        );
      });
      return jsonResponse({ ok: true, data: { part_index: idx, received_count: 1, total_parts: 8 } });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  await assert.rejects(
    () =>
      uploadFileChunked({
        baseUrl: "http://127.0.0.1:18443",
        authToken: "test_token_123",
        file,
        fileName: "cancel.bin",
        partBytes: 1024,
        concurrency: 3,
        signal: controller.signal,
        fetchImpl: mockFetch,
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, "AbortError");
      return true;
    }
  );

  assert.ok(startedPuts <= 3, `expected <= 3 in-flight parts before abort, got ${startedPuts}`);
  assert.equal(deleteCalls, 1);
  assert.equal(deleteMachineHeader, "development");
});

test("parseAndroidSharedInboxIds, normalizeUploadProgressEvent, and config helpers handle edge cases", () => {
  assert.deepEqual(parseAndroidSharedInboxIds("/shared-inbox/sh_abc/f_1.bin"), {
    batchId: "sh_abc",
    fileId: "f_1",
  });
  assert.deepEqual(
    parseAndroidSharedInboxIds("https://appassets.androidplatform.net/shared-inbox/sh_abc/f_2.mp4?v=1"),
    { batchId: "sh_abc", fileId: "f_2" }
  );
  assert.deepEqual(parseAndroidSharedInboxIds("/shared-inbox/sh_abc/f_3"), {
    batchId: "sh_abc",
    fileId: "f_3",
  });
  assert.equal(parseAndroidSharedInboxIds("https://evil.example/shared-inbox/sh_abc/f_1.bin"), null);
  assert.equal(parseAndroidSharedInboxIds("/shared-inbox/sh_abc/../secret.bin"), null);
  assert.equal(parseAndroidSharedInboxIds("/shared-inbox/sh_abc/sub/f_1.bin"), null);
  assert.equal(parseAndroidSharedInboxIds("/api/v1/files/f_123"), null);

  const norm = normalizeUploadProgressEvent({
    client_upload_id: "sh_u1",
    file_name: "clip.mp4",
    uploaded_bytes: 24 * 1024 * 1024,
    total_bytes: 100 * 1024 * 1024,
    confirmed_parts: 3,
    total_parts: 13,
    speed_bps: 15 * 1024 * 1024,
    transport: "lan",
    phase: "uploading",
  });
  assert.ok(norm);
  assert.equal(norm.clientUploadId, "sh_u1");
  assert.equal(norm.fileName, "clip.mp4");
  assert.equal(norm.confirmedParts, 3);
  assert.equal(norm.totalParts, 13);
  assert.equal(norm.transport, "lan");
  assert.equal(formatUploadTransportBadge("lan"), "局域网秒传");
  assert.equal(formatUploadTransportBadge("5g"), "分片传输");
  assert.equal(formatUploadSpeed(15 * 1024 * 1024), "15.0 MB/s");

  const cfg = resolveChunkedTransferConfig({
    enabled: true,
    chunked_max_total_bytes: 2 * 1024 * 1024 * 1024,
    chunked_default_part_bytes: 8 * 1024 * 1024,
    chunked_max_part_bytes: 16 * 1024 * 1024,
  });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.maxTotalBytes, 2 * 1024 * 1024 * 1024);
  assert.equal(cfg.defaultPartBytes, 8 * 1024 * 1024);
  assert.equal(cfg.maxPartBytes, 16 * 1024 * 1024);
});

test("v0.9.17 P0-1: batchAdoptAndroidSharedInboxItems adopts each batch once, maps by source_file_id, rejects real errors, and rolls back on failure", () => {
  const adoptCalls: Array<{ batchId: string; keptFileIds: string[] }> = [];
  const deletedVaults: string[] = [];

  const items = [
    { id: "f1", name: "a.jpg", url: "/shared-inbox/batch_multi/f1.jpg" },
    { id: "f2", name: "b.mp4", url: "https://appassets.androidplatform.net/shared-inbox/batch_multi/f2.mp4" },
    { id: "f3", name: "c.pdf", url: "/shared-inbox/batch_multi/f3.pdf" },
    { id: "ext1", name: "remote.txt", url: "/api/v1/files/f_remote_1" },
  ];

  // 1. Single batch call with out-of-order source_file_id response maps accurately
  const adopted = batchAdoptAndroidSharedInboxItems(items, {
    adoptBatch(batchId, keptFileIds) {
      adoptCalls.push({ batchId, keptFileIds: [...keptFileIds] });
      return {
        ok: true,
        files: [
          { source_file_id: "f3", vault_id: "v_3", name: "c.pdf", mime_type: "application/pdf", size_bytes: 300, sha256: "h3" },
          { source_file_id: "f1", vault_id: "v_1", name: "a.jpg", mime_type: "image/jpeg", size_bytes: 100, sha256: "h1" },
          { source_file_id: "f2", vault_id: "v_2", name: "b.mp4", mime_type: "video/mp4", size_bytes: 200, sha256: "h2" },
        ],
      };
    },
    deleteVaultFile(vid) {
      deletedVaults.push(vid);
    },
  });

  assert.equal(adoptCalls.length, 1, "must batch-adopt same batchId in one single native call");
  assert.deepEqual(adoptCalls[0], { batchId: "batch_multi", keptFileIds: ["f1", "f2", "f3"] });
  assert.equal(adopted.adoptedBySharedKey.get("batch_multi:f1")?.vault_id, "v_1");
  assert.equal(adopted.adoptedBySharedKey.get("batch_multi:f2")?.vault_id, "v_2");
  assert.equal(adopted.adoptedBySharedKey.get("batch_multi:f3")?.vault_id, "v_3");
  assert.deepEqual(adopted.adoptedVaultIds, ["v_3", "v_1", "v_2"]);
  assert.equal(deletedVaults.length, 0);

  // 2. Real error (error !== "UNSUPPORTED") MUST throw instead of silently falling back
  assert.throws(
    () =>
      batchAdoptAndroidSharedInboxItems(items, {
        adoptBatch() {
          return { ok: false, files: [], error: "本地待发箱空间不足，请先清理待发项" };
        },
        deleteVaultFile(vid) {
          deletedVaults.push(vid);
        },
      }),
    /空间不足/
  );

  // 3. UNSUPPORTED allows graceful fallback with empty map
  const unsupportedRes = batchAdoptAndroidSharedInboxItems(items, {
    adoptBatch() {
      return { ok: false, files: [], error: "UNSUPPORTED" };
    },
    deleteVaultFile(vid) {
      deletedVaults.push(vid);
    },
  });
  assert.equal(unsupportedRes.adoptedBySharedKey.size, 0);
  assert.equal(unsupportedRes.adoptedVaultIds.length, 0);

  // 4. Partial missing or second-batch failure rolls back all previously adopted vault IDs
  const rollbackDeletes: string[] = [];
  const twoBatchItems = [
    { id: "a1", name: "1.bin", url: "/shared-inbox/b_first/a1.bin" },
    { id: "b1", name: "2.bin", url: "/shared-inbox/b_second/b1.bin" },
    { id: "b2", name: "3.bin", url: "/shared-inbox/b_second/b2.bin" },
  ];
  assert.throws(
    () =>
      batchAdoptAndroidSharedInboxItems(twoBatchItems, {
        adoptBatch(batchId) {
          if (batchId === "b_first") {
            return {
              ok: true,
              files: [{ source_file_id: "a1", vault_id: "v_first_1", name: "1.bin", mime_type: "application/octet-stream", size_bytes: 10, sha256: "x" }],
            };
          }
          // Second batch returns only 1 of 2 requested files -> partial failure must roll back both batches
          return {
            ok: true,
            files: [{ source_file_id: "b1", vault_id: "v_second_1", name: "2.bin", mime_type: "application/octet-stream", size_bytes: 20, sha256: "y" }],
          };
        },
        deleteVaultFile(vid) {
          rollbackDeletes.push(vid);
        },
      }),
    /部分分享文件/
  );
  assert.deepEqual(rollbackDeletes, ["v_first_1", "v_second_1"]);
});

test("v0.9.17 P0-2: dispatchAndroidLocalUploadCancel issues best-effort DELETE /_local/uploads/<id> with local secret", async () => {
  const calls: Array<{ url: string; method: string; secret: string | null }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      method: (init?.method || "GET").toUpperCase(),
      secret: headers.get("X-CatLink-Local-Secret"),
    });
    return jsonResponse({ ok: true, data: { cancelled: true } });
  };

  dispatchAndroidLocalUploadCancel(
    "http://127.0.0.1:19443/",
    "sec_local_abc",
    "sh_batch 1/f_1",
    mockFetch
  );
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "DELETE");
  assert.equal(calls[0].url, "http://127.0.0.1:19443/_local/uploads/sh_batch%201%2Ff_1");
  assert.equal(calls[0].secret, "sec_local_abc");

  // Missing secret or clientUploadId must be a safe no-op
  dispatchAndroidLocalUploadCancel("http://127.0.0.1:19443", "", "cu_1", mockFetch);
  dispatchAndroidLocalUploadCancel("http://127.0.0.1:19443", "sec_local_abc", "   ", mockFetch);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(calls.length, 1);
});

test("v0.9.17 P1-4: ChunkedUploadHttpError records stage, mid-flight 404 UPLOAD_NOT_FOUND is not legacy unsupported, and 409 PART_IN_PROGRESS/UPLOAD_COMPLETING retry", async () => {
  // 1. Legacy unsupported classifier strictly requires stage === "init" and code !== "UPLOAD_NOT_FOUND"
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("not found", 404, "NOT_FOUND", undefined, "init")),
    true
  );
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("method not allowed", 405, undefined, undefined, "init")),
    true
  );
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("not implemented", 501, undefined, undefined, "init")),
    true
  );
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("session gone", 404, "UPLOAD_NOT_FOUND", undefined, "init")),
    false
  );
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("session gone", 404, "UPLOAD_NOT_FOUND", undefined, "part")),
    false
  );
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("session gone", 404, "UPLOAD_NOT_FOUND", undefined, "complete")),
    false
  );
  assert.equal(
    isLegacyUnsupportedChunkedError(new ChunkedUploadHttpError("missing stage", 404, undefined, undefined, undefined)),
    false
  );

  // 2. Retryable 409 conflict codes vs deterministic 409 conflict codes
  assert.equal(
    isRetryableChunkError(new ChunkedUploadHttpError("in progress", 409, "PART_IN_PROGRESS", undefined, "part")),
    true
  );
  assert.equal(
    isRetryableChunkError(new ChunkedUploadHttpError("completing", 409, "UPLOAD_COMPLETING", undefined, "complete")),
    true
  );
  assert.equal(
    isRetryableChunkError(new ChunkedUploadHttpError("conflict", 409, "UPLOAD_CONFLICT", undefined, "part")),
    false
  );
  assert.equal(
    isRetryableChunkError(new ChunkedUploadHttpError("conflict", 409, "PART_CONFLICT", undefined, "part")),
    false
  );

  // 3. End-to-end uploadFileChunked retries 409 PART_IN_PROGRESS on part and 409 UPLOAD_COMPLETING on complete
  const rawBytes = makeDeterministicBytes(2048, 77);
  let part0Attempts = 0;
  let completeAttempts = 0;

  const res = await uploadFileChunked({
    baseUrl: "http://127.0.0.1:18443",
    authToken: "tok_p14",
    file: new Blob([rawBytes]),
    fileName: "retry409.bin",
    partBytes: 1024,
    retryBaseDelayMs: 5,
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = (init?.method || "GET").toUpperCase();
      if (method === "POST" && url.endsWith("/init")) {
        return jsonResponse({
          ok: true,
          data: { upload_id: "upl_409_retry", part_size: 1024, total_parts: 2, received_parts: [] },
        });
      }
      const pm = /\/parts\/(\d+)$/.exec(url);
      if (method === "PUT" && pm) {
        const idx = Number(pm[1]);
        if (idx === 0) {
          part0Attempts += 1;
          if (part0Attempts === 1) {
            return jsonResponse({ ok: false, error_code: "PART_IN_PROGRESS", error_message: "part busy" }, 409);
          }
        }
        return jsonResponse({ ok: true, data: { part_index: idx, received_count: 2, total_parts: 2 } });
      }
      if (method === "POST" && url.endsWith("/complete")) {
        completeAttempts += 1;
        if (completeAttempts === 1) {
          return jsonResponse({ ok: false, error_code: "UPLOAD_COMPLETING", error_message: "merging" }, 409);
        }
        return jsonResponse({
          ok: true,
          data: { file_id: "f_409_recovered", name: "retry409.bin", bytes: rawBytes.length },
        });
      }
      throw new Error(`Unexpected ${method} ${url}`);
    },
  });
  assert.equal(res.file_id, "f_409_recovered");
  assert.equal(part0Attempts, 2);
  assert.equal(completeAttempts, 2);

  // 4. Mid-flight 404 UPLOAD_NOT_FOUND carries stage === "part" and is NOT classified as legacy unsupported
  await assert.rejects(
    () =>
      uploadFileChunked({
        baseUrl: "http://127.0.0.1:18443",
        authToken: "tok_p14",
        file: new Blob([rawBytes]),
        fileName: "gone.bin",
        partBytes: 1024,
        retryBaseDelayMs: 5,
        fetchImpl: async (input, init) => {
          const url = String(input);
          const method = (init?.method || "GET").toUpperCase();
          if (method === "POST" && url.endsWith("/init")) {
            return jsonResponse({
              ok: true,
              data: { upload_id: "upl_gone", part_size: 1024, total_parts: 2, received_parts: [] },
            });
          }
          if (method === "PUT") {
            return jsonResponse({ ok: false, error_code: "UPLOAD_NOT_FOUND", error_message: "expired" }, 404);
          }
          throw new Error(`Unexpected ${method} ${url}`);
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof ChunkedUploadHttpError);
      assert.equal(err.status, 404);
      assert.equal(err.code, "UPLOAD_NOT_FOUND");
      assert.equal(err.stage, "part");
      assert.equal(isLegacyUnsupportedChunkedError(err), false);
      return true;
    }
  );
});

test("v0.9.17 P1-5 & P2-8 & P2-11: vault IDB fallback guard, chunked_transfer min_part_bytes/max_concurrent_parts alignment, deterministic clientUploadId, and bounded stream read", async () => {
  // P1-5: shouldRejectAndroidVaultIdbFallback
  assert.equal(shouldRejectAndroidVaultIdbFallback(CHUNKED_UPLOAD_THRESHOLD_BYTES + 1, new Error("network")), true);
  assert.equal(shouldRejectAndroidVaultIdbFallback(1024, Object.assign(new Error("full"), { status: 507 })), true);
  assert.equal(shouldRejectAndroidVaultIdbFallback(1024, Object.assign(new Error("big"), { status: 413 })), true);
  assert.equal(shouldRejectAndroidVaultIdbFallback(1024, Object.assign(new Error("err"), { code: "INSUFFICIENT_STORAGE" })), true);
  assert.equal(shouldRejectAndroidVaultIdbFallback(1024, new Error("本地待发箱空间不足，请清理")), true);
  assert.equal(shouldRejectAndroidVaultIdbFallback(1024, new TypeError("Failed to fetch")), false);

  // P2-8: align max_concurrent_parts and min_part_bytes >= 1 MiB
  const cfg = resolveChunkedTransferConfig({
    enabled: true,
    chunked_transfer: {
      enabled: true,
      min_part_bytes: 256 * 1024, // below 1 MiB must clamp up to 1 MiB
      default_part_bytes: 512 * 1024, // below minPartBytes must clamp up to 1 MiB
      max_part_bytes: 16 * 1024 * 1024,
      max_concurrent_parts: 4,
    },
  });
  assert.equal(cfg.minPartBytes, MIN_CHUNK_PART_BYTES);
  assert.equal(cfg.defaultPartBytes, MIN_CHUNK_PART_BYTES);
  assert.equal(cfg.concurrency, 4);

  const cfgCustomMin = resolveChunkedTransferConfig({
    enabled: true,
    chunked_transfer: {
      enabled: true,
      min_part_bytes: 2 * 1024 * 1024,
      default_part_bytes: 1 * 1024 * 1024,
      max_part_bytes: 8 * 1024 * 1024,
      max_concurrent_parts: 2,
    },
  });
  assert.equal(cfgCustomMin.minPartBytes, 2 * 1024 * 1024);
  assert.equal(cfgCustomMin.defaultPartBytes, 2 * 1024 * 1024);
  assert.equal(cfgCustomMin.concurrency, 2);

  // Multi-part plan for files > 1 MiB must enforce >= 1 MiB floor
  assert.deepEqual(computeChunkPlan(5 * 1024 * 1024, 256 * 1024, 16 * 1024 * 1024), {
    partSize: MIN_CHUNK_PART_BYTES,
    totalParts: 5,
  });
  assert.deepEqual(computeChunkPlan(5 * 1024 * 1024, 512 * 1024, 16 * 1024 * 1024, 2 * 1024 * 1024), {
    partSize: 2 * 1024 * 1024,
    totalParts: 3,
  });

  // P2-11: deterministic clientUploadId from blobKey
  const id1 = buildDeterministicOutboxClientUploadId("obxi_abc_att_123");
  const id2 = buildDeterministicOutboxClientUploadId("obxi_abc_att_123");
  assert.equal(id1, id2);
  assert.equal(id1, "outbox_obxi_abc_att_123");
  assert.match(buildDeterministicOutboxClientUploadId("bad key/with spaces!@#"), /^[A-Za-z0-9_.-]{1,128}$/);

  // P2-11: bounded unknown-length stream stops early when exceeding cap
  let chunksPulled = 0;
  let streamCancelled = false;
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled += 1;
      if (chunksPulled > 20) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      streamCancelled = true;
    },
  });
  const syntheticResp = new Response(bigStream, {
    status: 200,
    headers: { "Content-Type": "application/octet-stream" },
  });
  const bounded = await readResponseBlobBounded(syntheticResp, 3 * 1024);
  assert.equal(bounded.exceeded, true);
  assert.equal(bounded.blob, null);
  assert.equal(streamCancelled, true);
  assert.ok(chunksPulled <= 5, `stream must stop early after cap exceeded, pulled ${chunksPulled} chunks`);
});

test("v0.9.17 UI regression contracts: ShareTargetModal runSeq, App/client/platform/ChatView/useOutboxController wiring", () => {
  const uiRoot = path.resolve(import.meta.dirname, "..");
  const readUi = (rel: string) => fs.readFileSync(path.join(uiRoot, rel), "utf8");

  const shareModal = readUi("components/ShareTargetModal.tsx");
  const appTsx = readUi("App.tsx");
  const clientTs = readUi("api/client.ts");
  const platformTs = readUi("api/platform.ts");
  const chatView = readUi("components/ChatView.tsx");
  const outboxHook = readUi("hooks/useOutboxController.ts");

  // P0-1: App.tsx batch adopts in handleFillIncomingShareToComposer and rolls back adoptedVaultIds
  assert.match(appTsx, /batchAdoptAndroidSharedInboxItems\(/);
  assert.match(appTsx, /for\s*\(\s*const\s+vid\s+of\s+adoptedVaultIds\s*\)\s*\{\s*deleteAndroidOutboxVaultFile\(vid\)/);

  // P0-2: ShareTargetModal monotonic activeRunSeqRef guards progress, catch & finally; App checks binding identity; platform calls DELETE /_local/uploads
  assert.match(shareModal, /activeRunSeqRef\s*=\s*useRef\(0\)/);
  assert.match(shareModal, /runSeq\s*!==\s*activeRunSeqRef\.current/);
  assert.match(shareModal, /runSeq\s*===\s*activeRunSeqRef\.current/);
  assert.match(appTsx, /uploadProgressTargetRef\.current\.get\(clientUploadId\)\s*===\s*progressBinding/);
  assert.match(platformTs, /dispatchAndroidLocalUploadCancel\(/);

  // P1-3: handleUploadFile checks friend + room 32 MiB cap and passes allowChunked: false; client.ts honors allowChunked
  assert.match(appTsx, /isFriendEntityId\(effectiveTarget\)\s*\|\|\s*isRoomEntityId\(effectiveTarget\)/);
  assert.match(appTsx, /allowChunked:\s*false/);
  assert.match(clientTs, /allowChunked\?:\s*boolean/);
  assert.match(clientTs, /const\s+allowChunked\s*=\s*options\?\.allowChunked\s*!==\s*false/);

  // P1-4: client.ts delegates legacy unsupported check to isLegacyUnsupportedChunkedError
  assert.match(clientTs, /isLegacyUnsupportedChunkedError\(err\)/);

  // P1-5: handleEnqueueOfflineShare rejects non-UNSUPPORTED adopt failure; useOutboxController checks shouldRejectAndroidVaultIdbFallback
  assert.match(appTsx, /adoptRes\.error\s*!==\s*"UNSUPPORTED"/);
  assert.match(outboxHook, /shouldRejectAndroidVaultIdbFallback\(fallbackSize,\s*vaultErr\)/);

  // P2-9: App.tsx skips init progress snapshot for small native share files (<= 16 MiB)
  assert.match(appTsx, /if\s*\(\s*item\.size_bytes\s*>\s*CHUNKED_UPLOAD_THRESHOLD_BYTES\s*\)/);

  // P2-10: ShareTargetModal errorMsg wrap & independent shrink-0 batchSuffix; ChatView includes isRoomEntity(entity) & independent shrink-0 batchSuffix
  assert.match(shareModal, /min-w-0 break-words \[overflow-wrap:anywhere\]/);
  assert.match(shareModal, /\{batchSuffix\s*&&\s*\([\s\S]{0,260}shrink-0[\s\S]{0,260}\{batchSuffix\}/);
  assert.match(chatView, /isFriendEntity\(entity\)\s*\|\|\s*isRoomEntity\(entity\)/);
  assert.match(chatView, /\{batchSuffix\s*&&\s*\([\s\S]{0,260}shrink-0[\s\S]{0,260}\{batchSuffix\}/);

  // P2-11: useOutboxController passes deterministic clientUploadId; App.tsx bounds friend share fetch to FRIEND_MAX_UPLOAD_BYTES
  assert.match(outboxHook, /buildDeterministicOutboxClientUploadId\(blobKey\)/);
  assert.match(appTsx, /maxBytes:\s*FRIEND_MAX_UPLOAD_BYTES/);
});

test("v0.9.18: shouldUseBackgroundOutboxForShare, ephemeralOutboxBlobRegistry, and extended upload_progress normalization", () => {
  // 1. shouldUseBackgroundOutboxForShare distinguishes non-friend local uploads from friend/text/file_id fast paths
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [{ url: "/shared-inbox/b1/video.mp4", size_bytes: 784 * 1024 * 1024 }],
    }),
    true
  );
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [{ url: "blob:https://app.local/clip-1", size_bytes: 50 * 1024 * 1024 }],
    }),
    true
  );
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [
        { file_id: "f_reusable", url: "/api/v1/files/f_reusable", source_scope: "uploads" },
        { url: "/shared-inbox/b1/extra.mov", size_bytes: 20 * 1024 * 1024 },
      ],
    }),
    true
  );
  // Social media forwarded to non-friend cannot reuse social file_id and must upload in background
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [{ file_id: "sf_1", url: "/social-media/sf_1", source_scope: "social" }],
    }),
    true
  );
  // Transfer cross-scope forward requires re-upload
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      targetEntityId: "owner:transfer",
      files: [{ file_id: "f_1", url: "/api/v1/files/f_1", source_scope: "uploads" }],
    }),
    true
  );
  // External friend E2EE always stays out of bridge outbox
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: true,
      files: [{ url: "/shared-inbox/b1/photo.jpg", size_bytes: 1024 }],
    }),
    false
  );
  // Pure text share and reusable file_id forwards now ALSO route through non-blocking Outbox (v0.9.29)
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [],
    }),
    true
  );
  // Pure reusable file_id forward to normal conversation routes through non-blocking Outbox (never locks modal)
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      targetEntityId: "conv:dev:agent:c1",
      files: [{ file_id: "f_fast_1", url: "/api/v1/files/f_fast_1", source_scope: "uploads" }],
    }),
    true
  );
  // Individual batch payloads (both pure text/reusable and mixed) route through non-blocking Outbox
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [],
      individualPayloads: [
        { files: [] },
        { files: [{ file_id: "f_fast_2", source_scope: "uploads" }] },
      ],
    }),
    true
  );
  assert.equal(
    shouldUseBackgroundOutboxForShare({
      targetIsFriend: false,
      files: [],
      individualPayloads: [
        { files: [{ file_id: "f_fast_2", source_scope: "uploads" }] },
        { files: [{ url: "/shared-inbox/b2/f2.mp4" }] },
      ],
    }),
    true
  );

  // 2. Ephemeral outbox blob registry lifecycle
  const memKey = "mem_test_784mb_handle";
  const sampleBlob = new Blob(["zero-copy-slice-handle"], { type: "video/mp4" });
  assert.equal(getEphemeralOutboxBlob(memKey), null);
  registerEphemeralOutboxBlob(memKey, sampleBlob);
  assert.equal(getEphemeralOutboxBlob(memKey), sampleBlob);
  assert.equal(deleteEphemeralOutboxBlob(memKey), true);
  assert.equal(getEphemeralOutboxBlob(memKey), null);
  assert.equal(deleteEphemeralOutboxBlob(memKey), false);
  // Blank keys are safe no-ops
  registerEphemeralOutboxBlob("   ", sampleBlob);
  assert.equal(getEphemeralOutboxBlob("   "), null);

  // 3. Extended upload_progress normalization (snake_case & camelCase) + cloud_5g transport badge
  const bgProg = normalizeUploadProgressEvent({
    client_upload_id: "outbox_bg_1",
    outbox_item_id: "obxi_video_1",
    entity_id: "owner:transfer",
    file_name: "outdoor_clip.mp4",
    file_index: 2,
    file_count: 3,
    uploaded_bytes: 376_500_000,
    total_bytes: 784_300_000,
    confirmed_parts: 48,
    total_parts: 99,
    speed_bps: 4_300_000,
    transport: "cloud_5g",
    phase: "uploading",
  });
  assert.ok(bgProg);
  assert.equal(bgProg.outboxItemId, "obxi_video_1");
  assert.equal(bgProg.entityId, "owner:transfer");
  assert.equal(bgProg.fileIndex, 2);
  assert.equal(bgProg.fileCount, 3);
  assert.equal(bgProg.transport, "cloud_5g");
  assert.equal(formatUploadTransportBadge("cloud_5g"), "5G 分片");

  const camelProg = normalizeUploadProgressEvent({
    clientUploadId: "outbox_bg_2",
    outboxItemId: "obxi_video_2",
    entityId: "conv:dev:ag:1",
    fileName: "demo.mov",
    fileIndex: 1,
    fileCount: 1,
    uploadedBytes: 100,
    totalBytes: 200,
    confirmedParts: 1,
    totalParts: 2,
    speedBps: 50,
    phase: "completing",
  });
  assert.ok(camelProg);
  assert.equal(camelProg.outboxItemId, "obxi_video_2");
  assert.equal(camelProg.entityId, "conv:dev:ag:1");
  assert.equal(camelProg.fileIndex, 1);
  assert.equal(camelProg.fileCount, 1);
  assert.equal(camelProg.phase, "completing");
});

test("v0.9.18 UI & native bridge wiring contracts: non-blocking share/chat, OutboxBubbleList progress card, ConversationList badge, and App/platform/client hooks", () => {
  const uiRoot = path.resolve(import.meta.dirname, "..");
  const readUi = (rel: string) => fs.readFileSync(path.join(uiRoot, rel), "utf8");

  const bubbleList = readUi("components/OutboxBubbleList.tsx");
  const convList = readUi("components/ConversationList.tsx");
  const shareModal = readUi("components/ShareTargetModal.tsx");
  const chatView = readUi("components/ChatView.tsx");
  const appTsx = readUi("App.tsx");
  const platformTs = readUi("api/platform.ts");
  const clientTs = readUi("api/client.ts");
  const outboxHook = readUi("hooks/useOutboxController.ts");

  // OutboxBubbleList: no animate-pulse on sending bubble, Film icon, progress card, hide Retry while sending
  assert.doesNotMatch(bubbleList, /isSending\s*\?\s*"animate-pulse"/);
  assert.match(bubbleList, /\bFilm\b/);
  assert.match(bubbleList, /uploadProgressByItemId\?:/);
  assert.match(bubbleList, /activeUploadProgress\?:/);
  assert.match(bubbleList, /后台上传中，切走或放后台不中断/);
  assert.match(bubbleList, /上传中，可切走看其他消息/);
  assert.match(bubbleList, /\{!isSending\s*&&\s*\(/);
  assert.match(bubbleList, /data-outbox-upload-progress="1"/);
  assert.match(bubbleList, /min-w-0\s+max-w-full\s+overflow-hidden/);

  // ConversationList: uploadProgressByEntity prop + blue dynamic upload badge
  assert.match(convList, /uploadProgressByEntity\?:/);
  assert.match(convList, /data-entity-upload-badge="1"/);
  assert.match(convList, /`上传 \$\{uploadPct\}%`/);
  assert.match(convList, /校验中/);
  assert.match(convList, /准备中/);
  assert.match(convList, /shrink-0\s+tabular-nums\s+whitespace-nowrap/);

  // ShareTargetModal: non-blocking background enqueue using shouldUseBackgroundOutboxForShare
  assert.match(shareModal, /shouldUseBackgroundOutboxForShare\(/);
  assert.match(shareModal, /backgroundUpload:\s*isBackgroundOnlineMode/);

  // ChatView: deferredLocalFile for >16 MiB non-friend files + pass progress props to OutboxBubbleList
  assert.match(chatView, /deferredLocalFile\?:\s*File/);
  assert.match(chatView, /uploadProgressByItemId\?:/);
  assert.match(chatView, /uploadProgressByItemId=\{uploadProgressByItemId\}/);
  assert.match(chatView, /activeUploadProgress=\{activeUploadProgress\}/);
  assert.match(chatView, /发送后后台上传/);

  // App.tsx: aggregates uploadProgressByItemId & uploadProgressByEntity, routes outbox_bg_task_update & app_resumed
  assert.match(appTsx, /outbox_bg_task_update/);
  assert.match(appTsx, /applyNativeBackgroundTask/);
  assert.match(appTsx, /reconcileNativeBackgroundTasks/);
  assert.match(appTsx, /uploadProgressByItemId/);
  assert.match(appTsx, /uploadProgressByEntity=\{uploadProgressByEntity\}/);
  assert.match(appTsx, /已开始后台上传，可放心切走看消息或放后台/);
  assert.match(appTsx, /largeDeferredFiles/);
  assert.match(appTsx, /deferredLocalFile/);

  // platform.ts & client.ts & useOutboxController.ts
  assert.match(platformTs, /export interface AndroidBackgroundOutboxTask/);
  assert.match(platformTs, /export function supportsAndroidBackgroundOutboxDispatch/);
  assert.match(platformTs, /export async function dispatchAndroidBackgroundOutboxTask/);
  assert.match(platformTs, /export async function listAndroidBackgroundOutboxTasks/);
  assert.match(platformTs, /export async function cancelAndroidBackgroundOutboxTask/);
  assert.match(platformTs, /export async function ackAndroidBackgroundOutboxTask/);
  assert.match(platformTs, /\/_local\/outbox\/dispatch/);
  assert.match(platformTs, /\/_local\/outbox\/tasks/);
  assert.match(clientTs, /"outbox_bg_task_update"/);
  assert.match(outboxHook, /storageKind:\s*"memory_blob"/);
  assert.match(outboxHook, /registerEphemeralOutboxBlob\(/);
  assert.match(outboxHook, /engine\.recoverOnBoot\(\)/);
  assert.match(outboxHook, /reconcileNativeBackgroundTasks/);
  assert.match(outboxHook, /applyNativeBackgroundTask/);
});

test("v0.9.18 small-file honest transport badge, ephemeral blob bulk clear, and smooth 5G background download invariants", async () => {
  const {
    formatUploadTransportBadge,
    registerEphemeralOutboxBlob,
    getEphemeralOutboxBlob,
    clearAllEphemeralOutboxBlobs,
  } = await import("./chunkedUpload.ts");

  assert.equal(formatUploadTransportBadge("5g", 1), "5G 上传");
  assert.equal(formatUploadTransportBadge("cloud_5g", 1), "5G 上传");
  assert.equal(formatUploadTransportBadge("lan", 1), "局域网直传");
  assert.equal(formatUploadTransportBadge("5g", 4), "5G 分片");
  assert.equal(formatUploadTransportBadge("lan", 4), "局域网秒传");
  assert.equal(formatUploadTransportBadge("cloud_5g"), "5G 分片");
  assert.equal(formatUploadTransportBadge("5g"), "分片传输");

  registerEphemeralOutboxBlob("k_clear_1", new Blob(["a"]));
  registerEphemeralOutboxBlob("k_clear_2", new Blob(["b"]));
  assert.ok(getEphemeralOutboxBlob("k_clear_1"));
  clearAllEphemeralOutboxBlobs();
  assert.equal(getEphemeralOutboxBlob("k_clear_1"), null);
  assert.equal(getEphemeralOutboxBlob("k_clear_2"), null);

  const androidBase = path.resolve(
    process.cwd(),
    "android/app/src/main/java/io/github/jurybu/catlink"
  );
  const pinnedKt = fs.readFileSync(path.resolve(androidBase, "PinnedTlsClient.kt"), "utf8");
  const relay5gKt = fs.readFileSync(path.resolve(androidBase, "CloudRelay5gTransport.kt"), "utf8");
  const attMgrKt = fs.readFileSync(path.resolve(androidBase, "files/CatLinkAttachmentManager.kt"), "utf8");
  const viewerKt = fs.readFileSync(path.resolve(androidBase, "files/AttachmentViewerActivity.kt"), "utf8");
  const pushSvcKt = fs.readFileSync(path.resolve(androidBase, "RelayPushService.kt"), "utf8");

  // 14:00 incident root fixes: ClientWriteTrackingOutputStream + proactive 4 MiB 5G chunked download + 94% lock fix
  assert.match(pinnedKt, /ClientWriteTrackingOutputStream/);
  assert.match(pinnedKt, /PROACTIVE_CHUNKED_5G_DOWNLOAD_THRESHOLD_BYTES = 4L \* 1024L \* 1024L/);
  assert.match(pinnedKt, /x-catlink-expected-bytes/);
  assert.match(relay5gKt, /computeDownloadRangeChunkBytes/);
  assert.match(relay5gKt, /awaitConnectedForDownloadRetry/);
  assert.match(attMgrKt, /X-CatLink-Expected-Bytes/);
  assert.match(attMgrKt, /fun startOrAttachViewerDownload/);
  assert.match(attMgrKt, /fun activeBackgroundDownloadCount/);
  assert.match(viewerKt, /后台继续下载/);
  assert.match(viewerKt, /moveDownloadToBackgroundAndFinish/);
  assert.match(pushSvcKt, /NOTIF_ID_DOWNLOAD = 1004/);
  assert.match(pushSvcKt, /NOTIF_ID_DOWNLOAD_DONE = 1005/);
  assert.match(pushSvcKt, /NOTIF_ID_UPLOAD_FAIL = 1006/);
  assert.match(pushSvcKt, /ACTION_CANCEL_BG_DOWNLOAD/);
  assert.match(pushSvcKt, /transferNotifLock/);
  assert.doesNotMatch(pushSvcKt, /WakeLock/);
  assert.doesNotMatch(attMgrKt, /WakeLock/);
});

test("v0.9.22: mergeMonotonicUploadProgress and native monotonic download guards prevent backward progress jumps", () => {
  const mk = (overrides: Partial<UploadProgressSnapshot>): UploadProgressSnapshot => ({
    clientUploadId: "up_demo_1",
    fileName: "video.mp4",
    uploadedBytes: 0,
    totalBytes: 40_000_000,
    confirmedParts: 0,
    totalParts: 5,
    speedBps: 1_000_000,
    transport: "5g",
    phase: "uploading",
    ...overrides,
  });

  const s1 = mk({ uploadedBytes: 24_000_000, confirmedParts: 3, phase: "uploading" });
  // Out-of-order / part-retry smaller tick for same clientUploadId must never pull progress backward
  const regressed = mergeMonotonicUploadProgress(
    s1,
    mk({ uploadedBytes: 18_000_000, confirmedParts: 2, phase: "init", speedBps: 0 })
  );
  assert.equal(regressed.uploadedBytes, 24_000_000);
  assert.equal(regressed.confirmedParts, 3);
  assert.equal(regressed.phase, "uploading");
  assert.equal(regressed.speedBps, 1_000_000);

  // Forward tick and phase progression apply cleanly
  const s2 = mergeMonotonicUploadProgress(
    regressed,
    mk({ uploadedBytes: 32_000_000, confirmedParts: 4, phase: "completing", speedBps: 2_000_000 })
  );
  assert.equal(s2.uploadedBytes, 32_000_000);
  assert.equal(s2.confirmedParts, 4);
  assert.equal(s2.phase, "completing");

  // Different clientUploadId starts fresh without inheriting previous file's high-water mark
  const nextFile = mergeMonotonicUploadProgress(
    s2,
    mk({ clientUploadId: "up_demo_2", uploadedBytes: 1024, confirmedParts: 0, phase: "uploading" })
  );
  assert.equal(nextFile.uploadedBytes, 1024);
  assert.equal(nextFile.confirmedParts, 0);

  // Verify Android native monotonic download tracker and viewer UI guards remain wired
  const androidBase = path.resolve(
    process.cwd(),
    "android/app/src/main/java/io/github/jurybu/catlink/files"
  );
  const helpersKt = fs.readFileSync(path.resolve(androidBase, "AttachmentFileHelpers.kt"), "utf8");
  const attMgrKt = fs.readFileSync(path.resolve(androidBase, "CatLinkAttachmentManager.kt"), "utf8");
  const viewerKt = fs.readFileSync(path.resolve(androidBase, "AttachmentViewerActivity.kt"), "utf8");
  const chunkKt = fs.readFileSync(path.resolve(androidBase, "ChunkedTransferEngine.kt"), "utf8");
  assert.match(helpersKt, /class MonotonicDownloadProgressTracker/);
  assert.match(helpersKt, /fun computeViewerProgressPermille/);
  assert.match(attMgrKt, /MonotonicDownloadProgressTracker/);
  assert.match(viewerKt, /uiHighWaterPermille/);
  assert.match(chunkKt, /highWaterUploadedBytes/);
});

test("v0.9.26: Android background download notification prevents onCreate 1% freeze and trailing-edge drops", () => {
  const androidBase = path.resolve(
    process.cwd(),
    "android/app/src/main/java/io/github/jurybu/catlink"
  );
  const helpersKt = fs.readFileSync(path.resolve(androidBase, "files/AttachmentFileHelpers.kt"), "utf8");
  const attMgrKt = fs.readFileSync(path.resolve(androidBase, "files/CatLinkAttachmentManager.kt"), "utf8");
  const viewerKt = fs.readFileSync(path.resolve(androidBase, "files/AttachmentViewerActivity.kt"), "utf8");
  const pushSvcKt = fs.readFileSync(path.resolve(androidBase, "RelayPushService.kt"), "utf8");
  const relay5gKt = fs.readFileSync(path.resolve(androidBase, "CloudRelay5gTransport.kt"), "utf8");

  assert.match(helpersKt, /fun formatBytesCompact/);
  assert.match(helpersKt, /fun formatBackgroundDownloadNotification/);
  assert.match(helpersKt, /fun computeDownloadNotificationKey/);
  assert.match(helpersKt, /正在后台准备下载/);
  assert.match(viewerKt, /setViewerForegroundActive\(true\)\s*\n\s*startLoadAndRender\(forceRedownload = false\)/);
  assert.match(viewerKt, /private fun setViewerForegroundActive/);
  assert.match(viewerKt, /override fun onStop\(\)/);
  assert.match(attMgrKt, /fun buildCurrentDownloadNotificationSnapshot/);
  assert.match(attMgrKt, /fun refreshDownloadNotification/);
  assert.match(attMgrKt, /syncPowerSaveModeForUiForeground/);
  assert.match(attMgrKt, /effectiveExpectedBytes/);
  assert.match(pushSvcKt, /downloadNotifFlushRunnable/);
  assert.match(pushSvcKt, /uploadNotifFlushRunnable/);
  assert.match(pushSvcKt, /updateBackgroundDownloadNotificationLocked/);
  assert.match(pushSvcKt, /updateBackgroundUploadNotificationLocked/);
  assert.match(pushSvcKt, /powerSaveDebounceRunnable/);
  assert.match(pushSvcKt, /indeterminateChanged/);
  assert.match(pushSvcKt, /applyPowerSaveForCurrentUiForeground/);
  assert.match(relay5gKt, /onSliceByteProgress = sliceProgressCb/);
  assert.match(relay5gKt, /onFileTotalKnown/);
  assert.doesNotMatch(pushSvcKt, /WakeLock/);
  assert.doesNotMatch(attMgrKt, /WakeLock/);
});
