import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OFFLINE_MEDIA_CACHE_MAX_BYTES,
  OFFLINE_MEDIA_CACHE_MAX_ENTRIES,
  OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES,
  clearOfflineMediaCache,
  deleteOfflineMediaItem,
  getOfflineMediaCacheGeneration,
  getOfflineMediaCacheStats,
  hasOfflineMediaItem,
  normalizeOfflineMediaKey,
  normalizeOfflineMediaScope,
  readOfflineFileBlob,
  readOfflineOriginalImage,
  selectOfflineMediaKeysToEvict,
  writeOfflineFileBlob,
  writeOfflineOriginalImage,
  type OfflineMediaCacheEntry,
} from "./offlineMediaCache.ts";

interface FakeIdbOptions {
  failPutWithQuotaOnce?: boolean;
  failOpenWithErrorName?: string;
  openDelayMs?: number;
  onPut?: (entry: OfflineMediaCacheEntry) => void;
}

/**
 * Minimal in-memory IndexedDB mock supporting the exact subset used by offlineMediaCache:
 * open/onupgradeneeded/createObjectStore/createIndex, readonly/readwrite transactions,
 * get, put, delete, clear, and openCursor.
 */
function createFakeIndexedDb(options: FakeIdbOptions = {}) {
  const stores = new Map<string, Map<string, OfflineMediaCacheEntry>>();
  const createdIndexes = new Map<string, string[]>();
  let quotaTriggersLeft = options.failPutWithQuotaOnce ? 1 : 0;
  let putCalls = 0;

  const schedule = (fn: () => void, delayMs = 0) => {
    if (delayMs > 0) {
      setTimeout(fn, delayMs);
    } else {
      queueMicrotask(fn);
    }
  };

  const makeStoreMap = (name: string) => {
    let map = stores.get(name);
    if (!map) {
      map = new Map<string, OfflineMediaCacheEntry>();
      stores.set(name, map);
    }
    return map;
  };

  const makeDb = () => {
    const dbObj = {
      objectStoreNames: {
        contains: (name: string) => stores.has(name),
      },
      onversionchange: null as null | (() => void),
      close: () => {},
      createObjectStore: (name: string) => {
        makeStoreMap(name);
        createdIndexes.set(name, []);
        return {
          createIndex: (idxName: string) => {
            createdIndexes.get(name)?.push(idxName);
          },
        };
      },
      transaction: (storeName: string, _mode: "readonly" | "readwrite") => {
        const map = makeStoreMap(storeName);
        let pendingOps = 0;
        let finished = false;
        let failed = false;

        const txObj: Record<string, unknown> = {
          error: null as { name: string } | null,
          oncomplete: null as null | (() => void),
          onerror: null as null | (() => void),
          onabort: null as null | (() => void),
          abort: () => {
            if (finished) return;
            finished = true;
            failed = true;
            schedule(() => {
              (txObj.onabort as null | (() => void))?.();
            });
          },
          objectStore: () => ({
            get: (key: string) => {
              pendingOps += 1;
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              schedule(() => {
                if (failed) return;
                req.result = map.get(key);
                (req.onsuccess as null | (() => void))?.();
                pendingOps -= 1;
                if (pendingOps === 0 && !finished) {
                  finished = true;
                  schedule(() => (txObj.oncomplete as null | (() => void))?.());
                }
              });
              return req;
            },
            put: (entry: OfflineMediaCacheEntry) => {
              pendingOps += 1;
              putCalls += 1;
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              schedule(() => {
                if (failed) return;
                if (quotaTriggersLeft > 0) {
                  quotaTriggersLeft -= 1;
                  const err = { name: "QuotaExceededError" };
                  req.error = err;
                  txObj.error = err;
                  failed = true;
                  finished = true;
                  (req.onerror as null | (() => void))?.();
                  schedule(() => (txObj.onerror as null | (() => void))?.());
                  return;
                }
                map.set(entry.key, entry);
                options.onPut?.(entry);
                req.result = entry.key;
                (req.onsuccess as null | (() => void))?.();
                pendingOps -= 1;
                if (pendingOps === 0 && !finished) {
                  finished = true;
                  schedule(() => (txObj.oncomplete as null | (() => void))?.());
                }
              });
              return req;
            },
            delete: (key: string) => {
              pendingOps += 1;
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              schedule(() => {
                if (failed) return;
                map.delete(key);
                (req.onsuccess as null | (() => void))?.();
                pendingOps -= 1;
                if (pendingOps === 0 && !finished) {
                  finished = true;
                  schedule(() => (txObj.oncomplete as null | (() => void))?.());
                }
              });
              return req;
            },
            clear: () => {
              pendingOps += 1;
              const req: Record<string, unknown> = {
                result: undefined,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              schedule(() => {
                if (failed) return;
                map.clear();
                (req.onsuccess as null | (() => void))?.();
                pendingOps -= 1;
                if (pendingOps === 0 && !finished) {
                  finished = true;
                  schedule(() => (txObj.oncomplete as null | (() => void))?.());
                }
              });
              return req;
            },
            openCursor: () => {
              pendingOps += 1;
              const req: Record<string, unknown> = {
                result: null,
                error: null,
                onsuccess: null,
                onerror: null,
              };
              const snapshot = Array.from(map.values());
              let idx = 0;

              const emitNext = () => {
                schedule(() => {
                  if (failed) return;
                  if (idx < snapshot.length) {
                    const value = snapshot[idx++];
                    req.result = {
                      value,
                      continue: () => emitNext(),
                    };
                    (req.onsuccess as null | (() => void))?.();
                  } else {
                    req.result = null;
                    (req.onsuccess as null | (() => void))?.();
                    pendingOps -= 1;
                    if (pendingOps === 0 && !finished) {
                      finished = true;
                      schedule(() => (txObj.oncomplete as null | (() => void))?.());
                    }
                  }
                });
              };
              emitNext();
              return req;
            },
          }),
        };
        return txObj;
      },
    };
    return dbObj;
  };

  let openedOnce = false;
  const db = makeDb();

  const factory = {
    open: (_name: string, _version?: number) => {
      const req: Record<string, unknown> = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      schedule(() => {
        if (options.failOpenWithErrorName) {
          req.error = { name: options.failOpenWithErrorName };
          (req.onerror as null | (() => void))?.();
          return;
        }
        if (!openedOnce) {
          openedOnce = true;
          (req.onupgradeneeded as null | (() => void))?.();
        }
        (req.onsuccess as null | (() => void))?.();
      }, options.openDelayMs ?? 0);
      return req;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    stores,
    createdIndexes,
    getPutCalls: () => putCalls,
  };
}

async function withFakeIndexedDb<T>(
  fakeFactory: IDBFactory | undefined,
  fn: () => Promise<T>
): Promise<T> {
  const prev = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (fakeFactory === undefined) {
    delete (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  } else {
    (globalThis as { indexedDB?: IDBFactory }).indexedDB = fakeFactory;
  }
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    } else {
      (globalThis as { indexedDB?: IDBFactory }).indexedDB = prev;
    }
  }
}

describe("offlineMediaCache constants, scope & key normalization", () => {
  it("exports expected capacity constants", () => {
    assert.equal(OFFLINE_MEDIA_CACHE_MAX_BYTES, 160 * 1024 * 1024);
    assert.equal(OFFLINE_MEDIA_CACHE_MAX_ENTRIES, 240);
    assert.equal(OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES, 16 * 1024 * 1024);
  });

  it("normalizes scope identifiers and rejects short or empty scopes", () => {
    assert.equal(normalizeOfflineMediaScope("  Dom:Dom_123:U_Abc  "), "dom:dom_123:u_abc");
    assert.equal(normalizeOfflineMediaScope("peer/with space@1"), "peer_with_space_1");
    assert.equal(normalizeOfflineMediaScope("a".repeat(120))?.length, 96);
    assert.equal(normalizeOfflineMediaScope("x"), null);
    assert.equal(normalizeOfflineMediaScope("   "), null);
    assert.equal(normalizeOfflineMediaScope(null), null);
    assert.equal(normalizeOfflineMediaScope(undefined), null);
  });

  it("strips scheme, host, random port, query params, and fragment while separating orig/file kinds", () => {
    const scope = "Dom:D1:U_Owner";
    const key1 = normalizeOfflineMediaKey(
      "http://127.0.0.1:19800/api/v1/files/f_mxvilxb7_c04e910c?token=tok_a&source_machine=dev&variant=thumb#sec",
      "orig",
      scope
    );
    const key2 = normalizeOfflineMediaKey(
      "https://198.51.100.10:28443/api/v1/files/f_mxvilxb7_c04e910c?token=tok_b&variant=original",
      "orig",
      scope
    );
    const fileKey = normalizeOfflineMediaKey(
      "/api/v1/files/f_mxvilxb7_c04e910c?token=tok_c&source_machine=train",
      "file",
      scope
    );
    const bundleKey = normalizeOfflineMediaKey(
      "https://203.0.113.20:19443/api/v1/bundles/b_123456/entries/report.pdf?token=tok_d#page=2",
      "file",
      scope
    );

    assert.equal(key1, "dom:d1:u_owner::orig::/api/v1/files/f_mxvilxb7_c04e910c");
    assert.equal(key1, key2);
    assert.equal(fileKey, "dom:d1:u_owner::file::/api/v1/files/f_mxvilxb7_c04e910c");
    assert.notEqual(key1, fileKey);
    assert.equal(bundleKey, "dom:d1:u_owner::file::/api/v1/bundles/b_123456/entries/report.pdf");
  });

  it("enforces strict scope isolation and refuses missing/invalid scopes", () => {
    const kA = normalizeOfflineMediaKey("/api/v1/files/f_same_0001", "orig", "dom:a:u_1");
    const kB = normalizeOfflineMediaKey("/api/v1/files/f_same_0001", "orig", "dom:b:u_2");
    assert.notEqual(kA, kB);
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/f_same_0001", "orig", null), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/f_same_0001", "file", undefined), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/f_same_0001", "orig", " "), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/f_same_0001", "orig", "x"), null);
  });

  it("refuses friend E2EE paths, unsafe schemes, path traversal, and unknown endpoints", () => {
    const scope = "peer:P_owner";
    assert.equal(normalizeOfflineMediaKey("/api/v1/social/media/sm_12345678?token=xyz", "orig", scope), null);
    assert.equal(
      normalizeOfflineMediaKey("http://127.0.0.1:19800/api/v1/social/media/bnd_001", "file", scope),
      null
    );
    assert.equal(normalizeOfflineMediaKey("/social-media/sm_12345678", "orig", scope), null);
    assert.equal(
      normalizeOfflineMediaKey("https://appassets.androidplatform.net/social-media/sm_12345678", "orig", scope),
      null
    );
    assert.equal(
      normalizeOfflineMediaKey("http://catlink-social-media.localhost/sm_12345678", "file", scope),
      null
    );
    assert.equal(
      normalizeOfflineMediaKey("catlink-social-media://localhost/sm_12345678", "file", scope),
      null
    );
    assert.equal(normalizeOfflineMediaKey("", "orig", scope), null);
    assert.equal(normalizeOfflineMediaKey("blob:http://localhost/abc", "orig", scope), null);
    assert.equal(normalizeOfflineMediaKey("data:image/png;base64,AAAA", "orig", scope), null);
    assert.equal(normalizeOfflineMediaKey("file:///tmp/demo.png", "file", scope), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/../etc/passwd", "file", scope), null);
    assert.equal(
      normalizeOfflineMediaKey("http://127.0.0.1:19800/api/v1/files/sub/../f_12345", "file", scope),
      null
    );
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/f_1234\\evil", "file", scope), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/bundles/b_1234/entries/%2e%2e", "file", scope), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/bundles/b_1234/entries/a%5cb.txt", "file", scope), null);
    assert.equal(normalizeOfflineMediaKey("/api/v1/files/abc", "orig", scope), null); // id too short (< 4)
    assert.equal(normalizeOfflineMediaKey("https://example.com/pic.png", "orig", scope), null);
  });

  it("evicts oldest LRU entries first while respecting protectedKey", () => {
    const items = [
      { key: "k3", bytes: 500, updatedAtMs: 300 },
      { key: "k1", bytes: 500, updatedAtMs: 100 },
      { key: "k4", bytes: 500, updatedAtMs: 400 },
      { key: "k2", bytes: 500, updatedAtMs: 200 },
    ];
    assert.deepEqual(selectOfflineMediaKeysToEvict(items, 1100, 10), ["k1", "k2"]);
    assert.deepEqual(selectOfflineMediaKeysToEvict(items, 1100, 10, "k1"), ["k2", "k3"]);
    assert.deepEqual(selectOfflineMediaKeysToEvict(items, 10_000, 2), ["k1", "k2"]);
    assert.deepEqual(selectOfflineMediaKeysToEvict(items, 2000, 4), []);
  });
});

describe("offlineMediaCache graceful fallback without IndexedDB", () => {
  it("degrades safely without throwing when indexedDB is unavailable", async () => {
    await withFakeIndexedDb(undefined, async () => {
      const genBefore = getOfflineMediaCacheGeneration();
      const blob = new Blob(["hello"], { type: "text/plain" });

      assert.equal(await writeOfflineOriginalImage("/api/v1/files/f_no_idb", blob, "peer:p1"), false);
      assert.equal(await readOfflineOriginalImage("/api/v1/files/f_no_idb", "peer:p1"), null);
      assert.equal(await writeOfflineFileBlob("/api/v1/files/f_no_idb", blob, "peer:p1"), false);
      assert.equal(await readOfflineFileBlob("/api/v1/files/f_no_idb", "peer:p1"), null);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_no_idb", "orig", "peer:p1"), false);
      await deleteOfflineMediaItem("f_no_idb", "peer:p1");
      assert.deepEqual(await getOfflineMediaCacheStats(), {
        count: 0,
        approxBytes: 0,
        origCount: 0,
        fileCount: 0,
      });

      await clearOfflineMediaCache();
      assert.equal(getOfflineMediaCacheGeneration(), genBefore + 1);
    });
  });

  it("degrades safely when indexedDB.open fails with SecurityError (private mode)", async () => {
    const fake = createFakeIndexedDb({ failOpenWithErrorName: "SecurityError" });
    await withFakeIndexedDb(fake.factory, async () => {
      const blob = new Blob(["secret"], { type: "image/png" });
      assert.equal(await writeOfflineOriginalImage("/api/v1/files/f_priv_01", blob, "peer:p1"), false);
      assert.equal(await readOfflineOriginalImage("/api/v1/files/f_priv_01", "peer:p1"), null);
      assert.deepEqual(await getOfflineMediaCacheStats(), {
        count: 0,
        approxBytes: 0,
        origCount: 0,
        fileCount: 0,
      });
    });
  });
});

describe("offlineMediaCache IndexedDB lifecycle, LRU touch, quota recovery & generation guard", () => {
  it("reads/writes orig & file blobs across volatile URLs, tracks stats, and deletes both variants", async () => {
    const fake = createFakeIndexedDb();
    await withFakeIndexedDb(fake.factory, async () => {
      const scope = "dom:d1:u_owner";
      const origBlob = new Blob(["orig-image-bytes"], { type: "image/webp" });
      const fileBlob = new Blob(["pdf-content-bytes-12345"], { type: "application/pdf" });

      assert.equal(
        await writeOfflineOriginalImage(
          "http://127.0.0.1:19800/api/v1/files/f_item_0001?token=tok1&source_machine=dev",
          origBlob,
          scope
        ),
        true
      );
      assert.equal(
        await writeOfflineFileBlob(
          "https://198.51.100.10:19443/api/v1/files/f_item_0001?token=tok2",
          fileBlob,
          scope
        ),
        true
      );

      // Verify updatedAtMs index was created on objectStore
      assert.deepEqual(fake.createdIndexes.get("media"), ["updatedAtMs"]);

      // Cross-endpoint & stripped-param hit
      const gotOrig = await readOfflineOriginalImage("/api/v1/files/f_item_0001?variant=original", scope);
      assert.ok(gotOrig);
      assert.equal(await gotOrig.text(), "orig-image-bytes");

      const gotFile = await readOfflineFileBlob("/api/v1/files/f_item_0001", scope);
      assert.ok(gotFile);
      assert.equal(await gotFile.text(), "pdf-content-bytes-12345");

      // Other scope cannot read
      assert.equal(await readOfflineOriginalImage("/api/v1/files/f_item_0001", "dom:d2:u_other"), null);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_item_0001", "orig", scope), true);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_item_0001", "file", scope), true);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_item_0001", "orig", "dom:d2:u_other"), false);

      // Stats breakdown
      assert.deepEqual(await getOfflineMediaCacheStats(), {
        count: 2,
        approxBytes: origBlob.size + fileBlob.size,
        origCount: 1,
        fileCount: 1,
      });

      // Empty or oversized blobs are rejected
      assert.equal(
        await writeOfflineOriginalImage("/api/v1/files/f_empty_01", new Blob([]), scope),
        false
      );
      const oversized = { size: OFFLINE_MEDIA_CACHE_MAX_SINGLE_BYTES + 1 } as Blob;
      assert.equal(await writeOfflineFileBlob("/api/v1/files/f_huge_01", oversized, scope), false);

      // Delete by raw fileId removes BOTH orig and file variants
      await deleteOfflineMediaItem("f_item_0001", scope);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_item_0001", "orig", scope), false);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_item_0001", "file", scope), false);
      assert.deepEqual(await getOfflineMediaCacheStats(), {
        count: 0,
        approxBytes: 0,
        origCount: 0,
        fileCount: 0,
      });
    });
  });

  it("touches updatedAtMs when reading an entry older than 5 minutes", async () => {
    const fake = createFakeIndexedDb();
    await withFakeIndexedDb(fake.factory, async () => {
      const scope = "peer:p_touch";
      const url = "/api/v1/files/f_old_entry_01";
      const blob = new Blob(["stale-image"], { type: "image/png" });
      assert.equal(await writeOfflineOriginalImage(url, blob, scope), true);

      const mediaStore = fake.stores.get("media")!;
      const key = normalizeOfflineMediaKey(url, "orig", scope)!;
      const staleTs = Date.now() - 10 * 60 * 1000;
      mediaStore.set(key, { ...mediaStore.get(key)!, updatedAtMs: staleTs });

      // hasOfflineMediaItem must NOT mutate updatedAtMs
      assert.equal(await hasOfflineMediaItem(url, "orig", scope), true);
      assert.equal(mediaStore.get(key)?.updatedAtMs, staleTs);

      // readOfflineOriginalImage triggers async single-tx touch
      const got = await readOfflineOriginalImage(url, scope);
      assert.ok(got);
      await new Promise((r) => setTimeout(r, 20));
      const refreshedTs = mediaStore.get(key)?.updatedAtMs ?? 0;
      assert.ok(refreshedTs > staleTs + 5 * 60 * 1000);
    });
  });

  it("recovers once from QuotaExceededError by reclaiming 35% of entries and retrying", async () => {
    const fake = createFakeIndexedDb({ failPutWithQuotaOnce: true });
    await withFakeIndexedDb(fake.factory, async () => {
      const scope = "peer:p_quota";
      // Open DB first via stats so we can seed existing older entries directly into the store
      await getOfflineMediaCacheStats();
      const mediaStore = fake.stores.get("media")!;
      for (let i = 0; i < 10; i += 1) {
        const k = `peer:p_quota::file::/api/v1/files/f_seed_${String(i).padStart(2, "0")}`;
        const b = new Blob([new Uint8Array(1024)], { type: "application/pdf" });
        mediaStore.set(k, {
          key: k,
          kind: "file",
          blob: b,
          bytes: b.size,
          updatedAtMs: 1_000 + i * 100,
        });
      }

      const freshBlob = new Blob([new Uint8Array(2048)], { type: "image/jpeg" });
      const ok = await writeOfflineOriginalImage("/api/v1/files/f_new_after_quota", freshBlob, scope);
      assert.equal(ok, true);

      // Wait briefly for scheduled prune to settle
      await new Promise((r) => setTimeout(r, 20));

      // At least 35% of the 10 seeded entries (4 oldest) should have been evicted, while new item survives
      assert.equal(mediaStore.has("peer:p_quota::file::/api/v1/files/f_seed_00"), false);
      assert.equal(mediaStore.has("peer:p_quota::file::/api/v1/files/f_seed_01"), false);
      assert.equal(mediaStore.has("peer:p_quota::file::/api/v1/files/f_seed_02"), false);
      assert.equal(mediaStore.has("peer:p_quota::file::/api/v1/files/f_seed_03"), false);
      assert.equal(mediaStore.has("peer:p_quota::orig::/api/v1/files/f_new_after_quota"), true);
      assert.equal(fake.getPutCalls(), 2);
    });
  });

  it("schedules single-tx LRU prune when entry count exceeds OFFLINE_MEDIA_CACHE_MAX_ENTRIES while protecting active key", async () => {
    const fake = createFakeIndexedDb();
    await withFakeIndexedDb(fake.factory, async () => {
      const scope = "peer:p_prune";
      await getOfflineMediaCacheStats();
      const mediaStore = fake.stores.get("media")!;
      for (let i = 0; i < OFFLINE_MEDIA_CACHE_MAX_ENTRIES; i += 1) {
        const k = `peer:p_prune::file::/api/v1/files/f_fill_${String(i).padStart(3, "0")}`;
        const b = new Blob(["x"], { type: "text/plain" });
        mediaStore.set(k, {
          key: k,
          kind: "file",
          blob: b,
          bytes: b.size,
          updatedAtMs: 10_000 + i,
        });
      }

      const ok = await writeOfflineFileBlob("/api/v1/files/f_overflow_new", new Blob(["fresh"]), scope);
      assert.equal(ok, true);
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(mediaStore.size, OFFLINE_MEDIA_CACHE_MAX_ENTRIES);
      assert.equal(mediaStore.has("peer:p_prune::file::/api/v1/files/f_fill_000"), false);
      assert.equal(mediaStore.has("peer:p_prune::file::/api/v1/files/f_overflow_new"), true);
    });
  });

  it("prevents in-flight writes from resurrecting stale entries after clearOfflineMediaCache", async () => {
    const fake = createFakeIndexedDb({ openDelayMs: 30 });
    await withFakeIndexedDb(fake.factory, async () => {
      const scope = "peer:p_gen";
      const genStart = getOfflineMediaCacheGeneration();
      const blob = new Blob(["stale-inflight"], { type: "image/png" });

      // Start write while DB open is still pending
      const writePromise = writeOfflineOriginalImage("/api/v1/files/f_inflight_01", blob, scope);
      // Clear immediately before open completes
      const clearPromise = clearOfflineMediaCache();

      const [wrote] = await Promise.all([writePromise, clearPromise]);
      assert.equal(wrote, false);
      assert.equal(getOfflineMediaCacheGeneration(), genStart + 1);
      assert.equal(await hasOfflineMediaItem("/api/v1/files/f_inflight_01", "orig", scope), false);
    });
  });
});
