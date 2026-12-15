import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  bytesToHex,
  classifyCatLinkUri,
  decodeBase64UrlToBytes,
  deriveSafetyCodeFromPublicKeys,
  deriveUidFromEd25519Pk,
  encodeRecoveryCodeFromSeed,
  isSupportedCatLinkScanPayload,
  parseFriendCardUriPreview,
  parseMigrationUriPreview,
  redactSocialSecretsInText,
  sha256BytesSync,
  validateRecoveryCode,
} from "./cardUri.ts";

interface GoldenVectors {
  schema: string;
  account_owner: {
    master_seed_hex: string;
    expected_recovery_code: string;
    expected_uid: string;
    expected_safety_code: string;
    expected_ed25519_pk_hex: string;
    expected_x25519_pk_hex: string;
  };
  account_friend: {
    master_seed_hex: string;
    expected_recovery_code: string;
    expected_uid: string;
    expected_safety_code: string;
    expected_ed25519_pk_hex: string;
    expected_x25519_pk_hex: string;
  };
  friend_card_f1: {
    uri_len: number;
    raw_bytes_len: number;
    expected_raw_hex: string;
    expected_uri: string;
    expected_decoded: {
      v: number;
      flags: number;
      reusable: boolean;
      uid: string;
      safety_code: string;
      account_ed25519_pk: string;
      account_x25519_pk: string;
      card_ver: number;
      cid: string;
      card_exp_sec: number;
      display_name: string;
      home_relays: Array<{
        node_id: string;
        host: string;
        port: number;
        cert_sha256: string;
        sni: string;
      }>;
      admission: {
        v: number;
        tid: string;
        issuer_node_id: string;
        exp_sec: number;
        max_uses: number;
      };
    };
  };
  device_migration_d1: {
    uri_len: number;
    raw_bytes_len: number;
    expected_raw_hex: string;
    expected_uri: string;
    expected_confirm_6: string;
    exp_sec: number;
    expected_decoded: {
      v: number;
      flags: number;
      uid: string;
      exp_sec: number;
      confirm_6: string;
    };
  };
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const GOLDEN_PATH = path.join(REPO_ROOT, "tests/fixtures/catlink-v2-golden-vectors.json");
const GOLDEN: GoldenVectors = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf8")) as GoldenVectors;

function hexToBytes(hex: string): Uint8Array {
  assert.equal(hex.length % 2, 0, "hex length must be even");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function encodeBytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function u16be(val: number): Uint8Array {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, val, false);
  return buf;
}

function u32be(val: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, val, false);
  return buf;
}

function buildCustomFriendCardUri(opts: {
  schemePrefix?: string;
  version?: number;
  reusable?: boolean;
  edPk: Uint8Array;
  xPk: Uint8Array;
  cardVer: number;
  cid8: Uint8Array;
  cardExpSec: number;
  displayName: string;
  relays: Array<
    | { nodeId: string; addrType: 4; ipv4: [number, number, number, number]; port: number; cert32: Uint8Array; sni?: string }
    | { nodeId: string; addrType: 6; ipv6Words: [number, number, number, number, number, number, number, number]; port: number; cert32: Uint8Array; sni?: string }
    | { nodeId: string; addrType: 1; domain: string; port: number; cert32: Uint8Array; sni?: string }
  >;
  admission?: {
    version?: number;
    tid8: Uint8Array;
    issuerNodeId: string;
    expSec: number;
    maxUses: number;
  };
  extraTrailingBytes?: Uint8Array;
}): string {
  const enc = new TextEncoder();
  const flags = (opts.admission ? 0x01 : 0) | (opts.reusable ? 0x02 : 0);
  const nameBytes = enc.encode(opts.displayName);
  const parts: Uint8Array[] = [
    new Uint8Array([opts.version ?? 1, flags]),
    opts.edPk,
    opts.xPk,
    u32be(opts.cardVer),
    opts.cid8,
    u32be(opts.cardExpSec),
    new Uint8Array([nameBytes.length]),
    nameBytes,
    new Uint8Array([opts.relays.length]),
  ];

  for (const r of opts.relays) {
    const idBytes = enc.encode(r.nodeId);
    parts.push(new Uint8Array([idBytes.length]), idBytes, new Uint8Array([r.addrType]));
    if (r.addrType === 4) {
      parts.push(new Uint8Array(r.ipv4));
    } else if (r.addrType === 6) {
      const b = new Uint8Array(16);
      const dv = new DataView(b.buffer);
      for (let i = 0; i < 8; i += 1) dv.setUint16(i * 2, r.ipv6Words[i], false);
      parts.push(b);
    } else {
      const domBytes = enc.encode(r.domain);
      parts.push(new Uint8Array([domBytes.length]), domBytes);
    }
    const sniBytes = r.sni ? enc.encode(r.sni) : new Uint8Array(0);
    parts.push(u16be(r.port), r.cert32, new Uint8Array([sniBytes.length]), sniBytes);
  }

  if (opts.admission) {
    const issuerBytes = enc.encode(opts.admission.issuerNodeId);
    parts.push(
      new Uint8Array([opts.admission.version ?? 1]),
      opts.admission.tid8,
      new Uint8Array([issuerBytes.length]),
      issuerBytes,
      u32be(opts.admission.expSec),
      u16be(opts.admission.maxUses),
      new Uint8Array(64).fill(0xab) // adm_sig placeholder
    );
  }

  parts.push(new Uint8Array(64).fill(0xcd)); // card_sig placeholder
  if (opts.extraTrailingBytes) {
    parts.push(opts.extraTrailingBytes);
  }

  return `${opts.schemePrefix ?? "catlink://f1#"}${encodeBytesToBase64Url(concatBytes(...parts))}`;
}

function buildCustomMigrationUri(opts: {
  version?: number;
  edPk: Uint8Array;
  transferKey16: Uint8Array;
  nonce12: Uint8Array;
  expSec: number;
  enrollToken: string;
  ctLenOverride?: number;
  ctBytes?: Uint8Array;
}): string {
  const tokBytes = new TextEncoder().encode(opts.enrollToken);
  const ct = opts.ctBytes ?? new Uint8Array(32).fill(0x55);
  const raw = concatBytes(
    new Uint8Array([opts.version ?? 1, 0]),
    opts.edPk,
    opts.transferKey16,
    opts.nonce12,
    u32be(opts.expSec),
    new Uint8Array([tokBytes.length]),
    tokBytes,
    u16be(opts.ctLenOverride ?? ct.length),
    ct
  );
  return `catlink://d1#${encodeBytesToBase64Url(raw)}`;
}

test("golden vectors: account_owner & account_friend recovery codes, uid, and safety codes match bit-for-bit", () => {
  assert.equal(GOLDEN.schema, "catlink-relay-v2-golden-v1");

  for (const acct of [GOLDEN.account_owner, GOLDEN.account_friend]) {
    const seed = hexToBytes(acct.master_seed_hex);
    const encoded = encodeRecoveryCodeFromSeed(seed);
    assert.equal(encoded, acct.expected_recovery_code);

    const validated = validateRecoveryCode(encoded);
    assert.equal(validated.valid, true);
    assert.equal(validated.formatted, acct.expected_recovery_code);
    assert.equal(validated.normalized, acct.expected_recovery_code.replace(/-/g, ""));
    assert.ok(validated.seed);
    if (!validated.seed) throw new Error("expected validated seed");
    assert.equal(bytesToHex(validated.seed), acct.master_seed_hex);

    const edPk = hexToBytes(acct.expected_ed25519_pk_hex);
    const xPk = hexToBytes(acct.expected_x25519_pk_hex);
    assert.equal(deriveUidFromEd25519Pk(edPk), acct.expected_uid);
    assert.equal(deriveSafetyCodeFromPublicKeys(edPk, xPk), acct.expected_safety_code);
  }
});

test("recovery code validation tolerates lowercase, whitespace, hyphens, I/L/O confusion and rejects single-char tampering", () => {
  const ownerCode = GOLDEN.account_owner.expected_recovery_code;

  // Lowercase + mixed spaces/newlines/underscores + I/L -> 1 and O -> 0 tolerance
  const noisy = ownerCode
    .toLowerCase()
    .replace(/1/g, "i")
    .replace(/0/g, "o")
    .replace(/-/g, "  _\n ");
  const noisyRes = validateRecoveryCode(noisy);
  assert.equal(noisyRes.valid, true);
  assert.equal(noisyRes.formatted, ownerCode);
  assert.ok(noisyRes.seed);
  if (!noisyRes.seed) throw new Error("expected noisyRes seed");
  assert.equal(bytesToHex(noisyRes.seed), GOLDEN.account_owner.master_seed_hex);

  // Also check 'L' maps cleanly to '1'
  const withL = ownerCode.replace(/1/g, "L");
  assert.equal(validateRecoveryCode(withL).valid, true);
  assert.equal(validateRecoveryCode(withL).formatted, ownerCode);

  // Tamper 1 char in payload -> checksum must reject
  const raw56 = ownerCode.replace(/-/g, "");
  const flipChar = (ch: string) => (ch === "A" ? "B" : "A");
  const tamperedPayload = raw56.slice(0, 10) + flipChar(raw56[10]) + raw56.slice(11);
  const tamperedPayloadRes = validateRecoveryCode(tamperedPayload);
  assert.equal(tamperedPayloadRes.valid, false);
  assert.match(tamperedPayloadRes.error || "", /校验失败/);

  // Tamper 1 char in trailing checksum -> checksum must reject
  const tamperedChk = raw56.slice(0, 55) + flipChar(raw56[55]);
  assert.equal(validateRecoveryCode(tamperedChk).valid, false);

  // Wrong length & invalid alphabet char ('U')
  assert.equal(validateRecoveryCode(raw56.slice(0, 55)).valid, false);
  assert.equal(validateRecoveryCode(`${raw56}0`).valid, false);
  const invalidCharCode = `U${raw56.slice(1)}`;
  const invalidCharRes = validateRecoveryCode(invalidCharCode);
  assert.equal(invalidCharRes.valid, false);
  assert.match(invalidCharRes.error || "", /无效字符/);

  // Invalid seed length throws
  assert.throws(() => encodeRecoveryCodeFromSeed(new Uint8Array(31)));
  assert.throws(() => encodeRecoveryCodeFromSeed(new Uint8Array(33)));
});

test("golden vector: friend_card_f1 expected_uri parses with 100% bit-exact field fidelity", () => {
  const f1 = GOLDEN.friend_card_f1;
  assert.equal(f1.expected_uri.length, f1.uri_len);

  const b64Part = f1.expected_uri.slice("catlink://f1#".length);
  const decodedRaw = decodeBase64UrlToBytes(b64Part);
  assert.ok(decodedRaw);
  if (!decodedRaw) throw new Error("expected decoded friend card bytes");
  assert.equal(decodedRaw.length, f1.raw_bytes_len);
  assert.equal(bytesToHex(decodedRaw), f1.expected_raw_hex);

  const expMs = f1.expected_decoded.card_exp_sec * 1000;
  const activePreview = parseFriendCardUriPreview(f1.expected_uri, expMs - 1000);
  assert.equal(activePreview.valid, true);
  assert.equal(activePreview.version, f1.expected_decoded.v);
  assert.equal(activePreview.reusable, f1.expected_decoded.reusable);
  assert.equal(activePreview.has_admission, true);
  assert.equal(activePreview.uid, f1.expected_decoded.uid);
  assert.equal(activePreview.safety_code, f1.expected_decoded.safety_code);
  assert.equal(activePreview.ed25519_pk_hex, f1.expected_decoded.account_ed25519_pk);
  assert.equal(activePreview.x25519_pk_hex, f1.expected_decoded.account_x25519_pk);
  assert.equal(activePreview.card_ver, f1.expected_decoded.card_ver);
  assert.equal(activePreview.cid_hex, f1.expected_decoded.cid);
  assert.equal(activePreview.expires_at_ms, expMs);
  assert.equal(activePreview.expired, false);
  assert.equal(activePreview.display_name, f1.expected_decoded.display_name);
  assert.deepEqual(activePreview.relays, f1.expected_decoded.home_relays);
  assert.deepEqual(activePreview.admission, {
    tid_hex: f1.expected_decoded.admission.tid,
    issuer_node_id: f1.expected_decoded.admission.issuer_node_id,
    expires_at_ms: f1.expected_decoded.admission.exp_sec * 1000,
    max_uses: f1.expected_decoded.admission.max_uses,
  });

  // Expired boundary check
  const expiredPreview = parseFriendCardUriPreview(f1.expected_uri, expMs + 1000);
  assert.equal(expiredPreview.valid, true);
  assert.equal(expiredPreview.expired, true);
});

test("parseFriendCardUriPreview handles IPv4/IPv6/domain relays, reusable cards without admission, and malformed frames", () => {
  const edPk = hexToBytes(GOLDEN.account_friend.expected_ed25519_pk_hex);
  const xPk = hexToBytes(GOLDEN.account_friend.expected_x25519_pk_hex);
  const cid8 = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x10, 0x20]);
  const certA = new Uint8Array(32).fill(0x33);
  const certB = new Uint8Array(32).fill(0x44);
  const certC = new Uint8Array(32).fill(0x55);

  const customUri = buildCustomFriendCardUri({
    schemePrefix: "catlink://friend#",
    reusable: true,
    edPk,
    xPk,
    cardVer: 7,
    cid8,
    cardExpSec: 1800000000,
    displayName: "",
    relays: [
      { nodeId: "cn-ipv4", addrType: 4, ipv4: [203, 0, 113, 9], port: 8443, cert32: certA },
      { nodeId: "jp-dom", addrType: 1, domain: "relay.example.net", port: 443, cert32: certB, sni: "custom.sni.local" },
      { nodeId: "eu-v6", addrType: 6, ipv6Words: [0x2001, 0x0db8, 0, 0, 0, 0, 0, 1], port: 443, cert32: certC },
    ],
  });

  const parsed = parseFriendCardUriPreview(customUri, 1799999000 * 1000);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.reusable, true);
  assert.equal(parsed.has_admission, false);
  assert.equal(parsed.admission, undefined);
  assert.equal(parsed.uid, GOLDEN.account_friend.expected_uid);
  assert.equal(parsed.safety_code, GOLDEN.account_friend.expected_safety_code);
  assert.equal(parsed.card_ver, 7);
  assert.equal(parsed.cid_hex, "cp_aabbccddeeff1020");
  assert.equal(parsed.display_name, `好友 · ${GOLDEN.account_friend.expected_uid.slice(2, 8).toUpperCase()}`);
  assert.equal(parsed.relays.length, 3);
  assert.deepEqual(parsed.relays[0], {
    node_id: "cn-ipv4",
    host: "203.0.113.9",
    port: 8443,
    cert_sha256: bytesToHex(certA),
    sni: "catrelay-v1.internal",
  });
  assert.deepEqual(parsed.relays[1], {
    node_id: "jp-dom",
    host: "relay.example.net",
    port: 443,
    cert_sha256: bytesToHex(certB),
    sni: "custom.sni.local",
  });
  assert.equal(parsed.relays[2].host, "2001:db8:0:0:0:0:0:1");

  // Extra trailing bytes rejected
  const withTrailing = buildCustomFriendCardUri({
    edPk,
    xPk,
    cardVer: 1,
    cid8,
    cardExpSec: 1800000000,
    displayName: "测试",
    relays: [{ nodeId: "n1", addrType: 4, ipv4: [198, 51, 100, 1], port: 443, cert32: certA }],
    extraTrailingBytes: new Uint8Array([0x99]),
  });
  assert.equal(parseFriendCardUriPreview(withTrailing).valid, false);

  // Unsupported version & bad prefix & truncated body
  const badVer = buildCustomFriendCardUri({
    version: 2,
    edPk,
    xPk,
    cardVer: 1,
    cid8,
    cardExpSec: 1800000000,
    displayName: "测试",
    relays: [{ nodeId: "n1", addrType: 4, ipv4: [198, 51, 100, 1], port: 443, cert32: certA }],
  });
  assert.equal(parseFriendCardUriPreview(badVer).valid, false);
  assert.equal(parseFriendCardUriPreview("https://example.com").valid, false);
  assert.equal(parseFriendCardUriPreview("catlink://f1#AQID").valid, false);
});

test("golden vector: device_migration_d1 expected_uri parses bit-for-bit with exact CATLINK-D1-CONFIRM-V1 confirm_6", () => {
  const d1 = GOLDEN.device_migration_d1;
  assert.equal(d1.expected_uri.length, d1.uri_len);

  const b64Part = d1.expected_uri.slice("catlink://d1#".length);
  const decodedRaw = decodeBase64UrlToBytes(b64Part);
  assert.ok(decodedRaw);
  if (!decodedRaw) throw new Error("expected decoded migration bytes");
  assert.equal(decodedRaw.length, d1.raw_bytes_len);
  assert.equal(bytesToHex(decodedRaw), d1.expected_raw_hex);

  const expMs = d1.exp_sec * 1000;
  const parsedActive = parseMigrationUriPreview(d1.expected_uri, expMs - 1000);
  assert.equal(parsedActive.valid, true);
  assert.equal(parsedActive.version, d1.expected_decoded.v);
  assert.equal(parsedActive.expires_at_ms, expMs);
  assert.equal(parsedActive.expired, false);
  assert.equal(parsedActive.confirm_code, d1.expected_confirm_6);
  assert.equal(parsedActive.confirm_code, d1.expected_decoded.confirm_6);

  const parsedExpired = parseMigrationUriPreview(d1.expected_uri, expMs + 1000);
  assert.equal(parsedExpired.valid, true);
  assert.equal(parsedExpired.expired, true);
  assert.equal(parsedExpired.confirm_code, d1.expected_confirm_6);
});

test("parseMigrationUriPreview independently derives 6-digit confirm code and rejects malformed frames", () => {
  const edPk = hexToBytes(GOLDEN.account_friend.expected_ed25519_pk_hex);
  const transferKey16 = hexToBytes("00112233445566778899aabbccddeeff");
  const nonce12 = hexToBytes("a1b2c3d4e5f60718293a4b5c");
  const enrollToken = "enr_custom_test_token_99";
  const expSec = 1800000180;

  const uri = buildCustomMigrationUri({
    edPk,
    transferKey16,
    nonce12,
    expSec,
    enrollToken,
  });

  // Independently compute expected confirm_6 per contract:
  // String(UInt32BE(SHA256("CATLINK-D1-CONFIRM-V1|" || transfer_key_16B || enroll_tok_utf8)[0..4]) % 1000000).padStart(6, "0")
  const prefix = new TextEncoder().encode("CATLINK-D1-CONFIRM-V1|");
  const tokBytes = new TextEncoder().encode(enrollToken);
  const digest = sha256BytesSync(concatBytes(prefix, transferKey16, tokBytes));
  const expectedCode = String(new DataView(digest.buffer).getUint32(0, false) % 1000000).padStart(6, "0");

  const parsed = parseMigrationUriPreview(uri, (expSec - 10) * 1000);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.expires_at_ms, expSec * 1000);
  assert.equal(parsed.expired, false);
  assert.equal(parsed.confirm_code, expectedCode);

  // Malformed cases: wrong prefix, unsupported version, mismatched ct_len, too-short ct (<16B tag)
  assert.equal(parseMigrationUriPreview("catlink://f1#abc").valid, false);
  assert.equal(
    parseMigrationUriPreview(
      buildCustomMigrationUri({ version: 2, edPk, transferKey16, nonce12, expSec, enrollToken })
    ).valid,
    false
  );
  assert.equal(
    parseMigrationUriPreview(
      buildCustomMigrationUri({ edPk, transferKey16, nonce12, expSec, enrollToken, ctLenOverride: 999 })
    ).valid,
    false
  );
  assert.equal(
    parseMigrationUriPreview(
      buildCustomMigrationUri({ edPk, transferKey16, nonce12, expSec, enrollToken, ctBytes: new Uint8Array(15) })
    ).valid,
    false
  );
});

test("classifyCatLinkUri and isSupportedCatLinkScanPayload distinguish f1, d1, p2/pair, recovery_code, and unknown", () => {
  const f1Cls = classifyCatLinkUri(GOLDEN.friend_card_f1.expected_uri, GOLDEN.friend_card_f1.expected_decoded.card_exp_sec * 1000 - 1000);
  assert.equal(f1Cls.kind, "friend_card");
  if (f1Cls.kind === "friend_card") {
    assert.equal(f1Cls.preview?.valid, true);
    assert.equal(f1Cls.preview?.uid, GOLDEN.account_owner.expected_uid);
  }

  const d1Cls = classifyCatLinkUri(GOLDEN.device_migration_d1.expected_uri, GOLDEN.device_migration_d1.exp_sec * 1000 - 1000);
  assert.equal(d1Cls.kind, "device_migration");
  if (d1Cls.kind === "device_migration") {
    assert.equal(d1Cls.preview?.valid, true);
    assert.equal(d1Cls.preview?.confirm_code, GOLDEN.device_migration_d1.expected_confirm_6);
  }

  const p2Cls = classifyCatLinkUri("catlink://p2#eyJ2IjoyfQ");
  assert.equal(p2Cls.kind, "gateway_pairing");

  const pairCls = classifyCatLinkUri("catlink://pair/legacy-token-123");
  assert.equal(pairCls.kind, "gateway_pairing");

  const recCls = classifyCatLinkUri(GOLDEN.account_friend.expected_recovery_code.toLowerCase());
  assert.equal(recCls.kind, "recovery_code");
  if (recCls.kind === "recovery_code") {
    assert.equal(recCls.normalized, GOLDEN.account_friend.expected_recovery_code);
  }

  const unkCls = classifyCatLinkUri("https://catlink.invalid/hello");
  assert.equal(unkCls.kind, "unknown");

  assert.equal(isSupportedCatLinkScanPayload(GOLDEN.friend_card_f1.expected_uri), true);
  assert.equal(isSupportedCatLinkScanPayload(GOLDEN.device_migration_d1.expected_uri), true);
  assert.equal(isSupportedCatLinkScanPayload("catlink://p2#demo"), true);
  assert.equal(isSupportedCatLinkScanPayload(GOLDEN.account_owner.expected_recovery_code), true);
  assert.equal(isSupportedCatLinkScanPayload('{"url":"http://127.0.0.1:8787","token":"abc"}'), true);
  assert.equal(isSupportedCatLinkScanPayload("hello plain text"), false);
  assert.equal(isSupportedCatLinkScanPayload("   "), false);
});

test("redactSocialSecretsInText strips f1, friend, d1, p2, pair URIs and 56-char recovery codes completely", () => {
  const sample = [
    `card=${GOLDEN.friend_card_f1.expected_uri}`,
    `friend=catlink://friend#AbCdEf123456_xyz`,
    `mig=(${GOLDEN.device_migration_d1.expected_uri})`,
    `pair1="catlink://p2#superSecretPairingPayload"`,
    `pair2='catlink://pair/legacy_secret_path?t=1'`,
    `recOwner=${GOLDEN.account_owner.expected_recovery_code}`,
    `recFriend=${GOLDEN.account_friend.expected_recovery_code.toLowerCase()}`,
    `normal=欢迎使用猫猫连线好友功能`,
  ].join("\n");

  const redacted = redactSocialSecretsInText(sample);

  assert.equal(redacted.includes("AQFWu_dib"), false);
  assert.equal(redacted.includes("AbCdEf123456_xyz"), false);
  assert.equal(redacted.includes("AQBWu_dib"), false);
  assert.equal(redacted.includes("superSecretPairingPayload"), false);
  assert.equal(redacted.includes("legacy_secret_path"), false);
  assert.equal(redacted.includes(GOLDEN.account_owner.expected_recovery_code), false);
  assert.equal(redacted.includes("000G-40R4"), false);
  assert.equal(redacted.includes("y3rz-5wzm"), false);

  assert.match(redacted, /card=catlink:\/\/<redacted>/);
  assert.match(redacted, /mig=\(catlink:\/\/<redacted>\)/);
  assert.match(redacted, /recOwner=<redacted-recovery-code>/);
  assert.match(redacted, /recFriend=<redacted-recovery-code>/);
  assert.match(redacted, /normal=欢迎使用猫猫连线好友功能/);
  assert.equal(redactSocialSecretsInText(""), "");
});
