import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeThumbCacheKey,
  normalizeThumbCacheScope,
  resolveThumbLookupKeys,
  selectThumbKeysToEvict,
} from "./thumbDiskCache.ts";

describe("thumbDiskCache helpers & security isolation", () => {
  it("normalizes bridge URLs by stripping host, token, and source_machine while scoping by account/domain", () => {
    assert.equal(
      normalizeThumbCacheKey(
        "http://127.0.0.1:19800/api/v1/files/f_mxvilxb7_c04e910c?variant=thumb&token=secret_abc123&source_machine=development",
        "dom:dom_123:u_abc"
      ),
      "dom:dom_123:u_abc::/api/v1/files/f_mxvilxb7_c04e910c?variant=thumb"
    );

    assert.equal(
      normalizeThumbCacheKey(
        "https://198.51.100.10:19843/api/v1/files/f_mxvilxb7_c04e910c?token=other_token#frag",
        "dom:dom_123:u_abc"
      ),
      "dom:dom_123:u_abc::/api/v1/files/f_mxvilxb7_c04e910c"
    );

    assert.equal(
      normalizeThumbCacheKey(
        "/api/v1/bundles/b_123456/entries/shot.png?token=xyz",
        "peer:P_owner"
      ),
      "peer:p_owner::/api/v1/bundles/b_123456/entries/shot.png"
    );
  });

  it("isolates different accounts/domains and refuses missing scope", () => {
    const keyA = normalizeThumbCacheKey("/api/v1/files/f_same_001?variant=thumb", "dom:a:u_1");
    const keyB = normalizeThumbCacheKey("/api/v1/files/f_same_001?variant=thumb", "dom:b:u_2");
    assert.notEqual(keyA, keyB);
    assert.equal(normalizeThumbCacheKey("/api/v1/files/f_same_001?variant=thumb", null), null);
    assert.equal(normalizeThumbCacheKey("/api/v1/files/f_same_001?variant=thumb", " "), null);
    assert.equal(normalizeThumbCacheScope("x"), null);
  });

  it("refuses plaintext IDB persistence for friend E2EE social media and unsafe URLs", () => {
    assert.equal(normalizeThumbCacheKey("/api/v1/social/media/sm_12345678?token=xyz", "peer:P_owner"), null);
    assert.equal(normalizeThumbCacheKey("blob:http://localhost/123", "peer:P_owner"), null);
    assert.equal(normalizeThumbCacheKey("data:image/png;base64,AAAA", "peer:P_owner"), null);
    assert.equal(normalizeThumbCacheKey("https://example.com/pic.png", "peer:P_owner"), null);
    assert.equal(normalizeThumbCacheKey("/api/v1/files/../etc/passwd", "peer:P_owner"), null);
    assert.equal(normalizeThumbCacheKey("", "peer:P_owner"), null);
  });

  it("prevents bare original lookups from downgrading into ?variant=thumb entries", () => {
    assert.deepEqual(
      resolveThumbLookupKeys("/api/v1/files/f_abc123?variant=thumb", "peer:P_owner"),
      [
        "peer:p_owner::/api/v1/files/f_abc123?variant=thumb",
        "peer:p_owner::/api/v1/files/f_abc123",
      ]
    );
    assert.deepEqual(
      resolveThumbLookupKeys("/api/v1/files/f_abc123", "peer:P_owner"),
      ["peer:p_owner::/api/v1/files/f_abc123"]
    );
  });

  it("evicts oldest LRU entries when exceeding byte or count caps while protecting active key", () => {
    const items = [
      { key: "k1", bytes: 400, updatedAtMs: 100 },
      { key: "k2", bytes: 400, updatedAtMs: 200 },
      { key: "k3", bytes: 400, updatedAtMs: 300 },
      { key: "k4", bytes: 400, updatedAtMs: 400 },
    ];
    assert.deepEqual(selectThumbKeysToEvict(items, 900, 10), ["k1", "k2"]);
    assert.deepEqual(selectThumbKeysToEvict(items, 900, 10, "k1"), ["k2", "k3"]);
    assert.deepEqual(selectThumbKeysToEvict(items, 10_000, 2), ["k1", "k2"]);
    assert.deepEqual(selectThumbKeysToEvict(items, 2000, 4), []);
  });
});
