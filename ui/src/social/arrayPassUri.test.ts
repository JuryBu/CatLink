import assert from "node:assert/strict";
import test from "node:test";
import {
  assertNoPipe,
  canonicalJsonString,
  deriveDomainIdFromRootPk,
  deriveDomainSafetyCodeFromRootPk,
  parseArrayPassUriPreview,
  permMaskToPermissions,
  permissionsToPermMask,
  translateArrayErrorMessage,
} from "./arrayPassUri.ts";
import { classifyCatLinkUri, isSupportedCatLinkScanPayload, redactSocialSecretsInText } from "./cardUri.ts";

function toBase64UrlNoPad(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function u16be(v: number): Uint8Array {
  return new Uint8Array([(v >> 8) & 0xff, v & 0xff]);
}

function u32be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function buildTestArrayPassUri(opts: {
  flags?: number;
  withOperator?: boolean;
  operatorPermMask?: number;
  boundUid?: string;
  label?: string;
  domainName?: string;
  trailingBytes?: Uint8Array;
  ipv6Relay?: boolean;
  expSec?: number;
  quotaMb?: number;
} = {}): string {
  const enc = new TextEncoder();
  const rootPk = new Uint8Array(32).fill(0x2a);
  const passId = new Uint8Array(16).fill(0x11);
  const issuedAtSec = 1797336000;
  const expSec = opts.expSec ?? issuedAtSec + 3600;
  let flags = opts.flags ?? 0;
  if (opts.boundUid) flags |= 0x01;
  if (opts.label) flags |= 0x08;
  if (opts.withOperator) flags |= 0x10;
  if (opts.domainName) flags |= 0x20;

  const parts: Uint8Array[] = [
    new Uint8Array([1, flags]),
    rootPk,
    passId,
    u32be(issuedAtSec),
    u32be(expSec),
    u16be(1),
    u32be(opts.quotaMb ?? 256),
  ];

  if (opts.boundUid) {
    const b = enc.encode(opts.boundUid);
    parts.push(new Uint8Array([b.length]), b);
  }
  if (opts.label) {
    const b = enc.encode(opts.label);
    parts.push(new Uint8Array([b.length]), b);
  }
  if (opts.domainName) {
    const b = enc.encode(opts.domainName);
    parts.push(new Uint8Array([b.length]), b);
  }
  if (opts.withOperator) {
    const dlgId = new Uint8Array(8).fill(0x33);
    const delegateePk = new Uint8Array(32).fill(0x44);
    const opPerm = opts.operatorPermMask ?? 0x000f;
    const opSig = new Uint8Array(64).fill(0x55);
    parts.push(
      new Uint8Array([1, 1]),
      dlgId,
      delegateePk,
      u16be(opPerm),
      u32be(issuedAtSec - 60),
      u32be(expSec + 86400),
      opSig
    );
  }

  // relays_bin: 1 node (IPv4 or IPv6)
  const nodeIdBytes = enc.encode("relay-node-01");
  const certBytes = new Uint8Array(32).fill(0xab);
  if (opts.ipv6Relay) {
    const v6 = new Uint8Array([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    parts.push(new Uint8Array([1, nodeIdBytes.length]), nodeIdBytes, new Uint8Array([6]), v6, u16be(443), certBytes, new Uint8Array([0]));
  } else {
    parts.push(
      new Uint8Array([1, nodeIdBytes.length]),
      nodeIdBytes,
      new Uint8Array([4, 198, 51, 100, 20]),
      u16be(443),
      certBytes,
      new Uint8Array([0])
    );
  }

  // 64B pass_sig
  parts.push(new Uint8Array(64).fill(0xee));
  if (opts.trailingBytes) parts.push(opts.trailingBytes);

  return `catlink://a1#${toBase64UrlNoPad(concatBytes(parts))}`;
}

test("canonicalJsonString enforces strict ASCII lexicographical key order (no V8 numeric key hoisting) and rejects floats", () => {
  const input = { "10": 1, "2": 2, b: true, a: [null, "ok", -5] };
  assert.equal(canonicalJsonString(input), '{"10":1,"2":2,"a":[null,"ok",-5],"b":true}');
  assert.throws(() => canonicalJsonString({ x: 1.5 }), /forbids floats/);
  assert.throws(() => canonicalJsonString({ "中文": 1 }), /non-printable-ASCII/);
  assert.throws(() => canonicalJsonString({ "": 1 }), /empty object key/);
  assert.throws(() => canonicalJsonString({ "a\u0001b": 1 }), /non-printable-ASCII/);
  assert.throws(() => assertNoPipe("bad|id", "domain_id"), /DOMAIN_FIELD_INVALID/);
});

test("permMaskToPermissions enforces domain_operator bit6 prohibition and rejects unknown bits", () => {
  assert.deepEqual(permMaskToPermissions(0x000f, "domain_operator"), [
    "issue_pass",
    "kick_tenant",
    "revoke_pass",
    "set_quota",
  ]);
  assert.equal(
    permissionsToPermMask(["issue_pass", "revoke_pass", "set_quota", "kick_tenant"], "domain_operator"),
    0x000f
  );
  assert.throws(() => permMaskToPermissions(0x0041, "domain_operator"), /manage_delegations/);
  assert.throws(() => permMaskToPermissions(0x0080), /unknown permission bits/);
});

test("parseArrayPassUriPreview decodes root-signed and operator-signed a1# URIs with IPv4 and IPv6 relays", () => {
  const rootPk = new Uint8Array(32).fill(0x2a);
  const expectedDomainId = deriveDomainIdFromRootPk(rootPk);
  const expectedSafety = deriveDomainSafetyCodeFromRootPk(rootPk);
  assert.match(expectedDomainId, /^dom_[a-f0-9]{16}$/);
  assert.match(expectedSafety, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

  const uri = buildTestArrayPassUri({
    flags: 0x02, // allow_full_tenant
    withOperator: true,
    boundUid: "u_0123456789abcdef0123",
    label: "给同学体验",
    domainName: "测试逻辑阵列",
    ipv6Relay: true,
    quotaMb: 512,
  });

  assert.equal(isSupportedCatLinkScanPayload(uri), true);
  assert.equal(classifyCatLinkUri(uri).kind, "array_pass");

  const parsed = parseArrayPassUriPreview(uri, 1797336100);
  assert.equal(parsed.valid, true);
  assert.ok(parsed.preview);
  assert.equal(parsed.preview.domain_id, expectedDomainId);
  assert.equal(parsed.preview.domain_safety_code, expectedSafety);
  assert.equal(parsed.preview.domain_name, "测试逻辑阵列");
  assert.equal(parsed.preview.label, "给同学体验");
  assert.equal(parsed.preview.scope, "full_tenant");
  assert.equal(parsed.preview.allow_remote_relay, false);
  assert.equal(parsed.preview.quota_mb, 512);
  assert.equal(parsed.preview.bound_uid, "u_0123456789abcdef0123");
  assert.equal(parsed.preview.signed_by_operator, true);
  assert.equal(parsed.preview.operator_cert?.delegation_id, "dlg_3333333333333333");
  assert.equal(parsed.preview.bootstrap_nodes[0]?.host, "2001:db8::1");
  assert.equal(parsed.preview.bootstrap_nodes[0]?.sni, "catrelay-v1.internal");
  assert.equal(parsed.preview.expired, false);
});

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

test("matches catlink-v3-golden-vectors.json bit-for-bit across JCS-Lite, domain identity, and a1# passes", () => {
  // 1. JCS-Lite golden vector
  const jcsInput = {
    "2": "two",
    "10": "ten",
    z: 1,
    a: [true, null, -42, 9007199254740991],
    nested: { "1": 1, b: 0 },
  };
  assert.equal(
    canonicalJsonString(jcsInput),
    '{"10":"ten","2":"two","a":[true,null,-42,9007199254740991],"nested":{"1":1,"b":0},"z":1}'
  );

  // 2. Domain identity golden vector
  const rootPk = hexToBytes("d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737");
  assert.equal(deriveDomainIdFromRootPk(rootPk), "dom_10ba682c8ad13513");
  assert.equal(deriveDomainSafetyCodeFromRootPk(rootPk), "1A22-C17F-9260");

  // 3. Root-signed bound a1# golden vector (with IPv4 + RFC 5952 compressed IPv6 relay)
  const rootSignedUri =
    "catlink://a1#ASvQSrIydCu0qzoTaL1GFeTm0CJKtxoBa6-FIKMyyXeHN6Gio6SlpqeosbKztLW2t7hrISvAayJ9QAABAAABABZ1X2QzODdkODJlMzdjMDc2MjExMTM3BUFsaWNlEkRlbW8gTG9naWNhbCBBcnJheQIJbm9kZS1zaC0xBMYzZAoBu6qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAAlub2RlLXY2LTIGIAENuAAAAAAAAAAAAAAAAQG7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7u7sPY3VzdG9tLmludGVybmFsxB_CY76Ff4W1uGRpNpmLkj2u4IhKNliCol_YaCfqqV5aH44YQK94dd0R9a48OZAV6jQDhxi_vdJYE_ylqVrTAw";
  const parsedRoot = parseArrayPassUriPreview(rootSignedUri, 1797336100);
  assert.equal(parsedRoot.valid, true);
  assert.ok(parsedRoot.preview);
  assert.equal(parsedRoot.preview.v, 1);
  assert.equal(parsedRoot.preview.flags, 43);
  assert.equal(parsedRoot.preview.domain_id, "dom_10ba682c8ad13513");
  assert.equal(
    parsedRoot.preview.domain_root_pk,
    "d04ab232742bb4ab3a1368bd4615e4e6d0224ab71a016baf8520a332c9778737"
  );
  assert.equal(parsedRoot.preview.domain_safety_code, "1A22-C17F-9260");
  assert.equal(parsedRoot.preview.pass_id, "ap_a1a2a3a4a5a6a7a8b1b2b3b4b5b6b7b8");
  assert.equal(parsedRoot.preview.issued_at_sec, 1797336000);
  assert.equal(parsedRoot.preview.exp_sec, 1797422400);
  assert.equal(parsedRoot.preview.max_uses, 1);
  assert.equal(parsedRoot.preview.quota_mb, 256);
  assert.equal(parsedRoot.preview.scope, "full_tenant");
  assert.equal(parsedRoot.preview.allow_full_tenant, true);
  assert.equal(parsedRoot.preview.allow_remote_relay, false);
  assert.equal(parsedRoot.preview.bound_uid, "u_d387d82e37c076211137");
  assert.equal(parsedRoot.preview.label, "Alice");
  assert.equal(parsedRoot.preview.domain_name, "Demo Logical Array");
  assert.equal(parsedRoot.preview.signed_by_operator, false);
  assert.equal(parsedRoot.preview.operator_cert, null);
  assert.deepEqual(parsedRoot.preview.bootstrap_nodes, [
    {
      node_id: "node-sh-1",
      host: "198.51.100.10",
      port: 443,
      cert_sha256: "a".repeat(64),
      sni: "catrelay-v1.internal",
    },
    {
      node_id: "node-v6-2",
      host: "2001:db8::1",
      port: 443,
      cert_sha256: "b".repeat(64),
      sni: "custom.internal",
    },
  ]);
  assert.equal(
    parsedRoot.preview.pass_sig_hex,
    "c41fc263be857f85b5b8646936998b923daee0884a365882a25fd86827eaa95e5a1f8e1840af7875dd11f5ae3c399015ea34038718bfbdd25813fca5a95ad303"
  );

  // 4. Operator-signed open chat_only a1# golden vector (with compact 116B DomainOperatorCert)
  const opSignedUri =
    "catlink://a1#ATjQSrIydCu0qzoTaL1GFeTm0CJKtxoBa6-FIKMyyXeHN8HCw8TFxsfI0dLT1NXW19hrISwkayE6NAADAAAAAAtPcGVuIEludml0ZRJEZW1vIExvZ2ljYWwgQXJyYXkBAQECAwQFBgcIoJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPAAD2shK8BtAl9AtCI9Eg-fk1t0iU1nu5Xjh-uOJ3oY2eFzEe-U3BWga2J7Y-ecQWxunj1vQlc8iTrLxEgy8xDtLL7QfeFCVPqQBAEJbm9kZS1zaC0xBMYzZAoBu6qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqAClAE_aUUl00mhAz7AhZZv7Wkn48DkY8MTUPSZ9GG-iycwmWODx8hCVLtNDI64ApDDwXzbuSEyjoHBjdQOTEjwY";
  const parsedOp = parseArrayPassUriPreview(opSignedUri, 1797336200);
  assert.equal(parsedOp.valid, true);
  assert.ok(parsedOp.preview);
  assert.equal(parsedOp.preview.v, 1);
  assert.equal(parsedOp.preview.flags, 56);
  assert.equal(parsedOp.preview.domain_id, "dom_10ba682c8ad13513");
  assert.equal(parsedOp.preview.pass_id, "ap_c1c2c3c4c5c6c7c8d1d2d3d4d5d6d7d8");
  assert.equal(parsedOp.preview.issued_at_sec, 1797336100);
  assert.equal(parsedOp.preview.exp_sec, 1797339700);
  assert.equal(parsedOp.preview.max_uses, 3);
  assert.equal(parsedOp.preview.quota_mb, 0);
  assert.equal(parsedOp.preview.scope, "chat_only");
  assert.equal(parsedOp.preview.allow_full_tenant, false);
  assert.equal(parsedOp.preview.allow_remote_relay, false);
  assert.equal(parsedOp.preview.bound_uid, null);
  assert.equal(parsedOp.preview.label, "Open Invite");
  assert.equal(parsedOp.preview.domain_name, "Demo Logical Array");
  assert.equal(parsedOp.preview.signed_by_operator, true);
  assert.deepEqual(parsedOp.preview.operator_cert, {
    v: 1,
    kind_code: 1,
    kind: "domain_operator",
    delegation_id: "dlg_0102030405060708",
    delegatee_pk: "a09aa5f47a6759802ff955f8dc2d2a14a5c99d23be97f864127ff9383455a4f0",
    perm_mask: 15,
    permissions: ["issue_pass", "kick_tenant", "revoke_pass", "set_quota"],
    issued_at_sec: 1797336000,
    exp_sec: 1828872000,
    op_root_sig_hex:
      "b4223d120f9f935b74894d67bb95e387eb8e277a18d9e17311ef94dc15a06b627b63e79c416c6e9e3d6f42573c893acbc44832f310ed2cbed07de14254fa9004",
  });
  assert.equal(
    parsedOp.preview.pass_sig_hex,
    "294013f694525d349a1033ec085966fed6927e3c0e463c31350f499f461be8b2730996383c7c84254bb4d0c8eb80290c3c17cdbb921328e81c18dd40e4c48f06"
  );
});

test("parseArrayPassUriPreview rejects reserved flags, padding, trailing bytes, and bit6 operator escalation", () => {
  const badFlags = buildTestArrayPassUri({ flags: 0x40 });
  assert.equal(parseArrayPassUriPreview(badFlags).error_code, "UNSUPPORTED_A1_FLAGS");

  const trailing = buildTestArrayPassUri({ trailingBytes: new Uint8Array([0x00]) });
  assert.equal(parseArrayPassUriPreview(trailing).valid, false);

  const padded = `${buildTestArrayPassUri()}=`;
  assert.equal(parseArrayPassUriPreview(padded).valid, false);

  const escalatedOp = buildTestArrayPassUri({ withOperator: true, operatorPermMask: 0x0041 });
  assert.equal(parseArrayPassUriPreview(escalatedOp).error_code, "INVALID_PERMISSION_MASK");

  const noIssuePermOp = buildTestArrayPassUri({ withOperator: true, operatorPermMask: 0x0002 });
  assert.equal(parseArrayPassUriPreview(noIssuePermOp).error_code, "DELEGATION_PERMISSION_DENIED");
});

test("redactSocialSecretsInText and translateArrayErrorMessage protect a1#/p3# secrets and localize error codes", () => {
  const uri = buildTestArrayPassUri({ label: "secret" });
  const cleaned = redactSocialSecretsInText(`join ${uri} and catlink://p3#abc123`);
  assert.ok(!cleaned.includes(uri.slice(14)));
  assert.ok(!cleaned.includes("abc123"));
  assert.ok(translateArrayErrorMessage("DELEGATION_REVOKED").includes("挂失吊销"));
  assert.ok(translateArrayErrorMessage("TENANT_PASS_PREDATES_KICK").includes("作废"));
});
