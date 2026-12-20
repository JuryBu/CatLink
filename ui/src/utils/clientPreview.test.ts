import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  deriveLastMessagePreview,
  resolveValidClientCreatedAtMs,
  sanitizeOutgoingMetaContextRefs,
  stripContextRefPreviewItems,
} from "./messagePreview.ts";
import { mergeDirectoryEntitiesPreservingFresherRealtime } from "./foregroundSync.ts";
import type { DirectoryEntity } from "../api/types.ts";

describe("deriveLastMessagePreview & wire sanitization", () => {
  it("prefers explicit preview or non-empty body text", () => {
    assert.equal(deriveLastMessagePreview({ body: "hello" }, "explicit"), "explicit");
    assert.equal(deriveLastMessagePreview({ body: "  你好世界  " }), "你好世界");
  });

  it("derives image, audio extension, sticker, bundle, and has_bundle fallbacks safely", () => {
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        meta: {
          attachments: [{ file_id: "f_1", kind: "image", name: "image.png", mime_type: "image/png" }],
        },
      }),
      "[图片]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "   ",
        meta: {
          attachments: [
            { file_id: "f_1", name: "a.jpg" },
            { file_id: "f_2", name: "b.webp" },
            { file_id: "f_3", name: "c.png" },
          ],
        },
      }),
      "[3 张图片]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        meta: { attachments: [{ file_id: "f_a", name: "memo.m4a" }] },
      }),
      "[语音]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        meta: { attachments: [{ file_id: "f_s", kind: "sticker", name: "cat.webp" }] },
      }),
      "[表情包]"
    );
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        has_bundle: true,
      }),
      "[附件]"
    );
    // Malformed non-string bundle entry name must not throw
    assert.equal(
      deriveLastMessagePreview({
        body: "",
        bundle_ref: { entries: [{ name: 12345 as unknown as string }] },
      }),
      "[附件]"
    );
    assert.equal(deriveLastMessagePreview({ body: "" }), undefined);
  });

  it("preserves client-derived pure-image preview across directory refreshes with matching timestamp", () => {
    const ts = 1_797_700_000_000;
    const prev: DirectoryEntity[] = [
      {
        entity_id: "owner:transfer",
        kind: "transfer",
        title: "文件传输助手",
        last_preview: "[图片]",
        last_message_at_ms: ts,
        last_activity_ms: ts,
        online: true,
      },
    ];
    const incomingFromRealBridge: DirectoryEntity[] = [
      {
        entity_id: "owner:transfer",
        kind: "transfer",
        title: "文件传输助手",
        last_preview: undefined,
        last_message_at_ms: ts,
        last_activity_ms: ts,
        online: true,
      },
    ];
    const merged = mergeDirectoryEntitiesPreservingFresherRealtime(prev, incomingFromRealBridge, null);
    assert.equal(merged[0]?.last_preview, "[图片]");
  });

  it("strips client-only preview_items from both top-level context_refs and nested meta.context_refs", () => {
    const rawRefs = [
      {
        id: "r1",
        kind: "transfer",
        file_ids: ["f_1"],
        preview_items: [{ id: "p1", kind: "image", text: "secret-memo-preview" }],
      },
    ];
    const stripped = stripContextRefPreviewItems(rawRefs);
    assert.equal(stripped?.length, 1);
    assert.equal("preview_items" in (stripped![0] as Record<string, unknown>), false);

    const cleanedMeta = sanitizeOutgoingMetaContextRefs({
      logical_entity: "owner:transfer",
      context_refs: rawRefs,
    });
    const nested = cleanedMeta?.context_refs as Array<Record<string, unknown>>;
    assert.equal(nested.length, 1);
    assert.equal("preview_items" in nested[0], false);

    const friendMeta = sanitizeOutgoingMetaContextRefs(
      { context_refs: rawRefs, sticker: { id: "s1" } },
      { dropContextRefs: true }
    );
    assert.equal("context_refs" in (friendMeta || {}), false);
    assert.deepEqual(friendMeta?.sticker, { id: "s1" });
  });

  it("validates client_created_at_ms strictly as safe integer within [2020-01-01, now+5m]", () => {
    const now = 1_797_700_000_000;
    const fallback = now - 10_000;
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: now - 3600_000 }, fallback, undefined, now),
      now - 3600_000
    );
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: "1797690000000" }, fallback, undefined, now),
      fallback
    );
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: 1797690000 }, fallback, undefined, now),
      fallback
    );
    assert.equal(
      resolveValidClientCreatedAtMs({ client_created_at_ms: now + 60 * 60 * 1000 }, fallback, undefined, now),
      fallback
    );
    assert.equal(
      resolveValidClientCreatedAtMs({}, fallback, now - 120_000, now),
      now - 120_000
    );
  });
});
