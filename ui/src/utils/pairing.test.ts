import assert from "node:assert/strict";
import test from "node:test";
import { parseCatLinkPairingInput } from "./pairing.ts";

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
