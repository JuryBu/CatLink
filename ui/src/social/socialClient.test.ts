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

test("CatLinkSocialClient keeps Android native, shares connected v2 Bridge on Tauri, and falls back to native in standalone mode", () => {
  const restoreAndroid = installMockAndroidBridge(() => ({}));
  try {
    const client = new CatLinkSocialClient({
      baseUrl: "http://127.0.0.1:19800",
      gatewayConnected: true,
      bridgeSupportsSocial: true,
      bridgeAccountUid: "u_owner_pc_001",
      bridgeAccountDisplayName: "示例电脑",
      bridgeAccountSafetyCode: "1111-2222-3333",
    });
    assert.equal(client.shouldPreferNative(), true);
    assert.equal(
      client.resolveSocialMediaUrl("bnd_abc123"),
      "https://appassets.androidplatform.net/social-media/bnd_abc123"
    );
    const hint = client.getBridgeAccountSyncHint(null);
    assert.deepEqual(hint, {
      uid: "u_owner_pc_001",
      display_name: "示例电脑",
      safety_code: "1111-2222-3333",
    });
  } finally {
    restoreAndroid();
  }

  const restoreTauri = installMockTauriWindow();
  try {
    // When Tauri is connected to a v2.0.0 PC Bridge, Bridge is the single source of truth on that PC
    const pairedDesktop = new CatLinkSocialClient({
      baseUrl: "http://127.0.0.1:19800",
      authToken: "tok_demo",
      gatewayConnected: true,
      bridgeSupportsSocial: true,
    });
    assert.equal(pairedDesktop.shouldPreferNative(), false);
    assert.equal(
      pairedDesktop.resolveSocialMediaUrl("bnd_desk01"),
      "http://127.0.0.1:19800/api/v1/social/media/bnd_desk01?token=tok_demo"
    );

    // When Tauri runs standalone (external friend or no v2 Bridge), native Rust engine takes over
    const standaloneDesktop = new CatLinkSocialClient({
      baseUrl: null,
      gatewayConnected: false,
      bridgeSupportsSocial: false,
    });
    assert.equal(standaloneDesktop.shouldPreferNative(), true);
    assert.equal(
      standaloneDesktop.resolveSocialMediaUrl("bnd_desk01"),
      `${TAURI_SOCIAL_MEDIA_ORIGIN}/bnd_desk01`
    );
  } finally {
    restoreTauri();
  }
});

test("CatLinkSocialClient normalizes Bridge v2.0.0 flat identity, devices, card_exp_sec, confirm_6 and exact routes", async () => {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const respond = (data: unknown) =>
      new Response(JSON.stringify({ ok: true, data }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    if (url.endsWith("/api/v1/social/identity")) {
      return respond({
        uid: "u_demo_owner_00010001",
        safety_code: "1111-2222-3333",
        device_id: "d_demo_pc_a_0001",
        account_ed25519_pk: "aa".repeat(32),
        account_x25519_pk: "bb".repeat(32),
        display_name: "示例主机",
        avatar_webp_b64: "UklGRg==",
        profile_ver: 1,
        card_ver: 2,
        allow_direct_add: true,
        show_online_presence: false,
        send_read_receipts: true,
      });
    }
    if (url.endsWith("/api/v1/social/devices")) {
      return respond({
        devices: [
          { device_id: "d_demo_pc_a_0001", label: "主机 A Bridge", platform: "windows", issued_at_ms: 100, online: true, revoked: false },
          { device_id: "d_demo_pc_b_0002", label: "主机 B Bridge", platform: "windows", issued_at_ms: 200, online: true, revoked: false },
        ],
      });
    }
    if (url.endsWith("/api/v1/social/identity/card")) {
      return respond({
        uri: "catlink://f1#demo",
        uid: "u_demo_owner_00010001",
        safety_code: "1111-2222-3333",
        reusable: true,
        card_exp_sec: 1800000000,
        has_admission: true,
        relays_count: 2,
        char_length: 483,
      });
    }
    if (url.endsWith("/api/v1/social/identity/migration-qr")) {
      return respond({ uri: "catlink://d1#demo", confirm_6: "123456", expires_at_ms: 1900000000000 });
    }
    if (url.endsWith("/api/v1/social/identity/export-recovery")) {
      return respond({
        uid: "u_demo_owner_00010001",
        safety_code: "1111-2222-3333",
        recovery_code: "0123456789ABCDEFGHJKMNPQRSTVWXYZ0123456789ABCDEFGHJKMNPQ",
      });
    }
    if (url.endsWith("/api/v1/messages")) {
      return respond({ message: { msg_id: "msg_br_01", body: "hi" } });
    }
    if (url.includes("/api/v1/messages/search")) {
      return respond({
        hits: [
          { msg_id: "m1", entity_id: "dm:u_a:u_b", body: "hello" },
          { msg_id: "m2", entity_id: "conv:dev:antigravity:x", body: "hello" },
        ],
      });
    }
    return respond({ ok: true });
  }) as typeof fetch;

  try {
    const client = new CatLinkSocialClient({
      baseUrl: "http://127.0.0.1:19800",
      authToken: "secret_tok",
      gatewayConnected: true,
      bridgeSupportsSocial: true,
    });
    const idRes = await client.getIdentity();
    assert.equal(idRes.supported, true);
    assert.equal(idRes.profile?.initialized, true);
    assert.equal(idRes.profile?.social_connected, true);
    assert.equal(idRes.profile?.avatar_url, "data:image/webp;base64,UklGRg==");
    assert.equal(idRes.profile?.settings.show_online_presence, false);
    assert.equal(idRes.profile?.devices.length, 2);
    assert.equal(idRes.profile?.devices[0].is_current, true);

    const card = await client.createFriendCard({ reusable: true, ttl_hours: 168, max_uses: 20, rotate: true });
    assert.equal(card.expires_at_ms, 1800000000 * 1000);
    assert.equal(card.has_admission, true);
    assert.ok(calls.some((c) => c.url.endsWith("/api/v1/social/settings") && c.method === "PUT" && (c.body as Record<string, unknown>)?.bump_card_ver === true));
    const cardCall = calls.find((c) => c.url.endsWith("/api/v1/social/identity/card"));
    assert.equal((cardCall?.body as Record<string, unknown>)?.ttl_sec, 168 * 3600);

    const mig = await client.createMigrationQr();
    assert.equal(mig.confirm_code, "123456");

    const rec = await client.exportRecoveryCode();
    assert.equal(rec.word_groups.length, 14);

    await client.applyMigrationQr("catlink://d1#abc");
    assert.ok(calls.some((c) => c.url.endsWith("/api/v1/social/identity/import-migration") && (c.body as Record<string, unknown>)?.uri === "catlink://d1#abc"));

    await client.recallFriendMessage("dm:u_a:u_b", "msg_99");
    assert.ok(calls.some((c) => c.url.endsWith("/api/v1/social/messages/recall") && (c.body as Record<string, unknown>)?.msg_id === "msg_99"));

    await client.updateFriendPref("u_b", { pinned: true }, "dm:u_a:u_b");
    assert.ok(calls.some((c) => c.url.includes("/api/v1/conversations/dm%3Au_a%3Au_b/mute") && c.method === "POST"));

    const sent = await client.sendFriendMessage({ entity_id: "dm:u_a:u_b", body: "hi" });
    assert.equal(sent.msg_id, "msg_br_01");

    const hits = await client.searchFriendMessages("hello");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].entity_id, "dm:u_a:u_b");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
    else (globalThis as Record<string, unknown>).window = prevWindow;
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
