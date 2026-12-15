import test from "node:test";
import assert from "node:assert/strict";
import {
  CatLinkSocialClient,
  resolveAndroidSocialInvokeResult,
  TAURI_SOCIAL_MEDIA_ORIGIN,
} from "./socialClient.ts";
import { isOwnerMessage } from "../utils/entityHelpers.ts";
import { redactSensitiveText } from "../utils/diagLog.ts";
import { redactSocialSecretsInText } from "./cardUri.ts";

function installMockAndroidBridge(
  handler: (method: string, params: Record<string, unknown>) => unknown,
  opts: { asyncMode?: boolean } = {}
) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    CatLinkAndroid: opts.asyncMode
      ? {
          socialInvokeAsync(reqId: string, method: string, paramsJson: string) {
            const params = JSON.parse(paramsJson || "{}") as Record<string, unknown>;
            const raw = JSON.stringify({ ok: true, data: handler(method, params) });
            setTimeout(() => resolveAndroidSocialInvokeResult(reqId, raw), 2);
          },
          getSocialLocalBaseUrl() {
            return "";
          },
        }
      : {
          socialInvoke(method: string, paramsJson: string) {
            const params = JSON.parse(paramsJson || "{}") as Record<string, unknown>;
            return JSON.stringify({ ok: true, data: handler(method, params) });
          },
          getSocialLocalBaseUrl() {
            return "";
          },
        },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  };
}

function installMockTauriWindow() {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  };
}

test("CatLinkSocialClient keeps native SQLite as single source of truth on Android & Tauri to avoid split-brain", () => {
  const restoreAndroid = installMockAndroidBridge(() => ({}));
  try {
    const client = new CatLinkSocialClient({
      baseUrl: "http://127.0.0.1:19800",
      gatewayConnected: true,
      bridgeSupportsSocial: true,
    });
    assert.equal(client.shouldPreferNative(), true);
    assert.equal(
      client.resolveSocialMediaUrl("bnd_abc123"),
      "https://appassets.androidplatform.net/social-media/bnd_abc123"
    );
  } finally {
    restoreAndroid();
  }

  const restoreTauri = installMockTauriWindow();
  try {
    const client = new CatLinkSocialClient({
      baseUrl: "http://127.0.0.1:19800",
      gatewayConnected: true,
      bridgeSupportsSocial: true,
    });
    assert.equal(client.shouldPreferNative(), true);
    assert.equal(
      client.resolveSocialMediaUrl("bnd_desk01"),
      `${TAURI_SOCIAL_MEDIA_ORIGIN}/bnd_desk01`
    );
  } finally {
    restoreTauri();
  }
});

test("CatLinkSocialClient supports non-blocking Android socialInvokeAsync bridge", async () => {
  const restore = installMockAndroidBridge(
    (method, params) => ({ echo: method, peer: params.peer_uid }),
    { asyncMode: true }
  );
  try {
    const client = new CatLinkSocialClient();
    const res = await client.updateFriendPref("u_peer1234", { pinned: true, muted: false });
    assert.deepEqual(res, { echo: "update_friend_pref", peer: "u_peer1234" });
  } finally {
    restore();
  }
});

test("CatLinkSocialClient stages inline E2EE attachments, enforces 32MiB cap, and releases after send", async () => {
  let capturedSendParams: Record<string, unknown> | null = null;
  const restore = installMockAndroidBridge((method, params) => {
    if (method === "send_message") {
      capturedSendParams = params;
      return { msg_id: "msg_social_01" };
    }
    return {};
  });
  const prevFileReader = (globalThis as Record<string, unknown>).FileReader;
  (globalThis as Record<string, unknown>).FileReader = class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((buf) => {
        const b64 = Buffer.from(buf).toString("base64");
        this.result = `data:${blob.type || "application/octet-stream"};base64,${b64}`;
        this.onload?.();
      });
    }
  };
  try {
    const client = new CatLinkSocialClient({ baseUrl: null, gatewayConnected: false, bridgeSupportsSocial: false });

    await assert.rejects(
      () => client.stageSocialUploadFile(new Blob([]), "empty.bin"),
      /空文件/
    );

    const fakeOversizeBlob = { size: 33 * 1024 * 1024, type: "application/octet-stream" } as Blob;
    await assert.rejects(
      () => client.stageSocialUploadFile(fakeOversizeBlob, "huge.zip"),
      /32 MB/
    );

    const voiceBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/mp4" });
    const staged = await client.stageSocialUploadFile(voiceBlob, "clip.m4a");
    assert.match(staged.file_id, /^social_local_/);
    assert.equal(client.hasStagedAttachment(staged.file_id), true);

    const sent = await client.sendFriendMessage({
      entity_id: "dm:u_aaa:u_bbb",
      body: "[语音消息]",
      file_ids: [staged.file_id],
      voice: { duration_ms: 4200, mime_type: "audio/mp4" },
    });
    assert.equal(sent.msg_id, "msg_social_01");
    assert.equal(client.hasStagedAttachment(staged.file_id), false);

    assert.ok(capturedSendParams);
    const params = capturedSendParams as Record<string, unknown>;
    assert.equal(params.file_ids, undefined);
    const atts = params.attachments as Array<Record<string, unknown>>;
    assert.equal(atts.length, 1);
    assert.equal(atts[0].name, "clip.m4a");
    assert.equal(atts[0].kind, "voice");
    assert.equal(atts[0].data_b64, "AQIDBA==");
    assert.equal(atts[0].duration_ms, 4200);
  } finally {
    restore();
    if (prevFileReader === undefined) {
      delete (globalThis as Record<string, unknown>).FileReader;
    } else {
      (globalThis as Record<string, unknown>).FileReader = prevFileReader;
    }
  }
});

test("isOwnerMessage rejects spoofed origin_kind=human_owner in external friend chats", () => {
  assert.equal(
    isOwnerMessage(
      {
        target_entity: "dm:u_alice:u_bob",
        origin_kind: "human_owner",
        from_peer: "P_owner",
      },
      "P_owner",
      "u_alice"
    ),
    false
  );
  assert.equal(
    isOwnerMessage(
      {
        target_entity: "dm:u_alice:u_bob",
        origin_kind: "human_peer",
        from_peer: "u_alice:d_1",
        sender_uid: "u_alice",
      },
      "P_owner",
      "u_alice"
    ),
    true
  );
});

test("redaction strips contiguous and space-separated 56-char recovery codes and social seeds", () => {
  const contiguous = "0123456789ABCDEFGHJKMNPQRSTVWXYZ0123456789ABCDEFGHJKMNPQ";
  const spaced = contiguous.match(/.{4}/g)!.join(" ");
  const sample = `code=${contiguous} spaced=${spaced} master_seed=deadbeef12345678 device_ed25519_seed=cafebabe00112233 account_sync_key=99887766`;
  const diag = redactSensitiveText(sample);
  assert.ok(!diag.includes(contiguous), "diagLog must redact contiguous 56-char recovery code");
  assert.ok(!diag.includes(spaced), "diagLog must redact space-separated 56-char recovery code");
  assert.ok(!diag.includes("deadbeef12345678"), "diagLog must redact master_seed");
  assert.ok(!diag.includes("cafebabe00112233"), "diagLog must redact device_ed25519_seed");
  assert.ok(!diag.includes("99887766"), "diagLog must redact account_sync_key");

  const cardRedacted = redactSocialSecretsInText(`${contiguous} / ${spaced}`);
  assert.ok(!cardRedacted.includes(contiguous));
  assert.ok(!cardRedacted.includes(spaced));
});
