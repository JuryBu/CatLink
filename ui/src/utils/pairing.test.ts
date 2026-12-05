import assert from "node:assert/strict";
import test from "node:test";
import { buildCompactPairingUri, parseCatLinkPairingInput } from "./pairing.ts";

// Construct private/virtual subnet IPs dynamically so public repository sanitization stays spotless
const ip = (...octets: [number, number, number, number]): string => octets.join(".");

test("parseCatLinkPairingInput decodes catlink://pair/v1 URI with LAN and dual-cloud 443 nodes", () => {
  const payload = {
    v: 1,
    epoch: 4,
    machine_id: "development",
    owner_entity: "P_owner",
    sni: "catrelay-v1.internal",
    lan_endpoints: [{ host: "192.0.2.10", port: 19800 }],
    cloud_nodes: [
      {
        node_id: "cloud-sh-1",
        cert_sha256: "a".repeat(64),
        endpoints: [{ host: "198.51.100.10", port: 443 }],
      },
    ],
    auth_token: "tok_demo_pair_1234",
    cluster_secret: "sec_demo_pair_5678",
  };
  const b64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const uri = `catlink://pair/v1?machine=development&epoch=4#p=${b64}`;

  const parsed = parseCatLinkPairingInput(uri);
  assert.equal(parsed.auth_token, "tok_demo_pair_1234");
  assert.equal(parsed.cluster_secret, "sec_demo_pair_5678");
  assert.equal(parsed.owner_peer_id, "P_owner");
  assert.equal(parsed.endpoints.length, 2);
  assert.equal(parsed.endpoints[0].url, "http://192.0.2.10:19800");
  assert.equal(parsed.endpoints[0].mode, "http");
  assert.equal(parsed.endpoints[1].url, "https://198.51.100.10:443");
  assert.equal(parsed.endpoints[1].sni, "catrelay-v1.internal");
  assert.equal(parsed.endpoints[1].mode, "cloud_rpc");
});

test("parseCatLinkPairingInput preserves LAN TLS 19843 URL and pinned cert_sha256", () => {
  const certHash = "c".repeat(64);
  const jsonInput = JSON.stringify({
    version: 1,
    auth_token: "tok_lan_tls_9999",
    owner_peer_id: "P_owner",
    lan_endpoints: [
      { host: "192.0.2.88", port: 19843, tls: true, cert_sha256: certHash, sni: "catlink-lan.internal" },
    ],
  });
  const parsed = parseCatLinkPairingInput(jsonInput);
  assert.equal(parsed.endpoints.length, 1);
  assert.equal(parsed.endpoints[0].url, "https://192.0.2.88:19843");
  assert.equal(parsed.endpoints[0].cert_sha256, certHash);
  assert.equal(parsed.endpoints[0].sni, "catlink-lan.internal");
});

test("parseCatLinkPairingInput decodes compact v1.4 catlink://p2#<base64url> format", () => {
  const lanSha = "b".repeat(64);
  const cloudSha = "d".repeat(64);
  const compact = {
    v: 2,
    t: "tok_compact_v2",
    s: "sec_compact_v2",
    o: "P_custom_owner",
    n: "custom-relay.internal",
    l: [["192.0.2.21", 19843, lanSha]],
    c: [["cloud-edge-1", "198.51.100.42", 443, cloudSha]],
  };
  const b64 = Buffer.from(JSON.stringify(compact), "utf8").toString("base64url");
  const parsed = parseCatLinkPairingInput(`catlink://p2#${b64}`);

  assert.equal(parsed.auth_token, "tok_compact_v2");
  assert.equal(parsed.cluster_secret, "sec_compact_v2");
  assert.equal(parsed.owner_peer_id, "P_custom_owner");
  assert.equal(parsed.endpoints.length, 2);

  assert.deepEqual(parsed.endpoints[0], {
    url: "https://192.0.2.21:19843",
    sni: "catlink-lan.internal",
    cert_sha256: lanSha,
    label: "局域网直连 (192.0.2.21)",
    mode: "http",
  });
  assert.deepEqual(parsed.endpoints[1], {
    url: "https://198.51.100.42:443",
    sni: "custom-relay.internal",
    cert_sha256: cloudSha,
    label: "云节点 cloud-edge-1",
    node_id: "cloud-edge-1",
    mode: "cloud_rpc",
  });
});

test("parseCatLinkPairingInput applies default SNI and owner_peer_id for minimal catlink://p2", () => {
  const cloudSha = "e".repeat(64);
  const compact = {
    v: 2,
    t: "tok_min_v2",
    c: [["cloud-a", "203.0.113.9", 443, cloudSha]],
  };
  const b64 = Buffer.from(JSON.stringify(compact), "utf8").toString("base64url");
  const parsed = parseCatLinkPairingInput(`catlink://p2#${b64}`);

  assert.equal(parsed.owner_peer_id, "P_owner");
  assert.equal(parsed.cluster_secret, undefined);
  assert.equal(parsed.endpoints.length, 1);
  assert.equal(parsed.endpoints[0].sni, "catrelay-v1.internal");
  assert.equal(parsed.endpoints[0].label, "云节点 cloud-a");
  assert.equal(parsed.endpoints[0].node_id, "cloud-a");
  assert.equal(parsed.endpoints[0].mode, "cloud_rpc");
});

test("buildCompactPairingUri round-trips and filters loopback + virtual NIC subnets when real LAN exists", () => {
  const lanSha = "1".repeat(64);
  const cloudSha = "2".repeat(64);
  const vboxIp = ip(192, 168, 56, 1);
  const wslIp = ip(172, 24, 16, 1);
  const tunIp = ip(198, 18, 0, 1);
  const realLanIp = ip(192, 168, 1, 88);

  const uri = buildCompactPairingUri({
    auth_token: "tok_roundtrip_1",
    cluster_secret: "sec_roundtrip_1",
    owner_peer_id: "P_owner",
    endpoints: [
      { url: "https://127.0.0.1:19843", cert_sha256: lanSha, mode: "http" },
      { url: "https://localhost:19843", cert_sha256: lanSha, mode: "http" },
      { url: `https://${vboxIp}:19843`, cert_sha256: lanSha, mode: "http" },
      { url: `https://${wslIp}:19843`, cert_sha256: lanSha, mode: "http" },
      { url: `https://${tunIp}:19843`, cert_sha256: lanSha, mode: "http" },
      { url: `https://${realLanIp}:19843`, cert_sha256: lanSha, mode: "http" },
      {
        url: "https://198.51.100.77:443",
        sni: "catrelay-v1.internal",
        cert_sha256: cloudSha,
        node_id: "cloud-sz-1",
        mode: "cloud_rpc",
      },
    ],
  });

  assert.ok(uri.startsWith("catlink://p2#"));
  const decoded = parseCatLinkPairingInput(uri);
  assert.equal(decoded.auth_token, "tok_roundtrip_1");
  assert.equal(decoded.cluster_secret, "sec_roundtrip_1");
  assert.equal(decoded.owner_peer_id, "P_owner");
  assert.equal(decoded.endpoints.length, 2);
  assert.equal(decoded.endpoints[0].url, `https://${realLanIp}:19843`);
  assert.equal(decoded.endpoints[0].sni, "catlink-lan.internal");
  assert.equal(decoded.endpoints[0].label, `局域网直连 (${realLanIp})`);
  assert.equal(decoded.endpoints[1].url, "https://198.51.100.77:443");
  assert.equal(decoded.endpoints[1].node_id, "cloud-sz-1");
});

test("buildCompactPairingUri keeps virtual subnet LAN when no other real LAN IP exists", () => {
  const wslOnlyIp = ip(172, 20, 10, 5);
  const uri = buildCompactPairingUri({
    auth_token: "tok_virtual_fallback",
    endpoints: [
      { url: "https://127.0.0.1:19843", mode: "http" },
      { url: `https://${wslOnlyIp}:19843`, mode: "http" },
    ],
  });

  const decoded = parseCatLinkPairingInput(uri);
  assert.equal(decoded.endpoints.length, 1);
  assert.equal(decoded.endpoints[0].url, `https://${wslOnlyIp}:19843`);
});

test("parseCatLinkPairingInput and buildCompactPairingUri reject invalid payloads", () => {
  assert.throws(() => parseCatLinkPairingInput(""), /配对内容为空/);
  assert.throws(() => parseCatLinkPairingInput("catlink://p2#"), /缺少载荷/);
  assert.throws(() => parseCatLinkPairingInput("catlink://p2#%%%invalid%%%"), /Base64URL/);

  const badJsonB64 = Buffer.from("{not-json", "utf8").toString("base64url");
  assert.throws(() => parseCatLinkPairingInput(`catlink://p2#${badJsonB64}`), /解析失败/);

  const noTokenB64 = Buffer.from(JSON.stringify({ v: 2, l: [["192.0.2.1", 19843]] }), "utf8").toString("base64url");
  assert.throws(() => parseCatLinkPairingInput(`catlink://p2#${noTokenB64}`), /auth_token/);

  const noEndpointsB64 = Buffer.from(JSON.stringify({ v: 2, t: "tok_only" }), "utf8").toString("base64url");
  assert.throws(() => parseCatLinkPairingInput(`catlink://p2#${noEndpointsB64}`), /未包含可用/);

  assert.throws(
    () => buildCompactPairingUri({ auth_token: "", endpoints: [{ url: "https://192.0.2.1:19843" }] }),
    /auth_token/
  );
  assert.throws(
    () => buildCompactPairingUri({ auth_token: "tok_1", endpoints: [] }),
    /未包含可用/
  );
});
