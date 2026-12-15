import assert from "node:assert/strict";
import test from "node:test";
import {
  CatLinkLogicalArrayClient,
  LogicalArrayApiError,
  normalizeDomainAdminOverview,
  normalizeLogicalArrayStatus,
} from "./logicalArrayClient.ts";

test("normalizeLogicalArrayStatus and normalizeDomainAdminOverview normalize fields safely", () => {
  const status = normalizeLogicalArrayStatus({
    domain_id: "dom_0123456789abcdef",
    display_name: "测试阵列",
    domain_safety_code: "1234-5678-9ABC",
    scope: "full_tenant",
    allow_remote_relay: false,
    quota_bytes: 268435456,
    used_bytes: 1048576,
    admin_role: "domain_operator",
    admin_permissions: ["issue_pass", "kick_tenant", "invalid_perm"],
    nodes: [{ node_id: "node-a", state: "ACTIVE", connected: true, rtt_ms: 28 }],
  });
  assert.equal(status.joined, true);
  assert.equal(status.scope, "full_tenant");
  assert.equal(status.admin_role, "domain_operator");
  assert.deepEqual(status.admin_permissions, ["issue_pass", "kick_tenant"]);
  assert.equal(status.nodes.length, 1);

  const overview = normalizeDomainAdminOverview({
    domain_id: "dom_0123456789abcdef",
    epoch: 7,
    admin_role: "domain_root",
    default_routing_policy: "home_first_failover",
    active_tenants_count: 3,
    active_passes_count: 2,
    active_delegations_count: 1,
  });
  assert.equal(overview.domain_epoch, 7);
  assert.equal(overview.active_tenants_count, 3);
  assert.equal(overview.default_routing_policy, "home_first_failover");
});

test("CatLinkLogicalArrayClient degrades gracefully on 404/501 and translates v3 errors", async () => {
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method || "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.endsWith("/api/v1/array/status")) {
      return new Response(JSON.stringify({ ok: false, error_code: "NOT_FOUND" }), { status: 404 });
    }
    if (url.endsWith("/api/v1/admin/domain/passes")) {
      return new Response(
        JSON.stringify({ ok: false, error_code: "DELEGATION_REVOKED", error_message: "revoked" }),
        { status: 403 }
      );
    }
    if (url.endsWith("/api/v1/array/leave")) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: { ok: true, local_history_preserved: true, cleared_msgs: 12, cleared_bundles: 2 },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as typeof fetch;

  try {
    const client = new CatLinkLogicalArrayClient();
    client.updateContext({
      baseUrl: "http://127.0.0.1:19800",
      authToken: "tok_test_array",
      gatewayConnected: true,
      bridgeSupportsLogicalArray: true,
    });

    const st = await client.getArrayStatus();
    assert.equal(st.joined, false);

    await assert.rejects(
      () => client.issuePass({ scope: "full_tenant", quota_mb: 256 }),
      (err: unknown) =>
        err instanceof LogicalArrayApiError &&
        err.errorCode === "DELEGATION_REVOKED" &&
        err.message.includes("挂失吊销")
    );

    const leaveRes = await client.leaveArray(true);
    assert.equal(leaveRes.local_history_preserved, true);
    assert.equal(leaveRes.cleared_msgs, 12);
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("normalizeDomainAdminOverview & listTenants parse real relay-server v3 nested payloads accurately", async () => {
  const nestedOverview = normalizeDomainAdminOverview({
    domain_id: "dom_10ba682c8ad13513",
    display_name: "Demo Logical Array",
    epoch: 9,
    admin_role: "domain_operator",
    stats: {
      tenants: 4,
      passes: 3,
      delegations: 2,
      guest_pool_used_bytes: 52_428_800,
      guest_pool_quota_bytes: 536_870_912,
    },
  });
  assert.equal(nestedOverview.domain_epoch, 9);
  assert.equal(nestedOverview.active_tenants_count, 4);
  assert.equal(nestedOverview.active_passes_count, 3);
  assert.equal(nestedOverview.active_delegations_count, 2);
  assert.equal(nestedOverview.guest_pool_used_bytes, 52_428_800);
  assert.equal(nestedOverview.guest_pool_quota_bytes, 536_870_912);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/api/v1/admin/domain/tenants")) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            tenants: [
              {
                tenant: {
                  uid: "u_d387d82e37c076211137",
                  scope: "full_tenant",
                  allow_remote_relay: false,
                  quota_bytes: 268435456,
                  rejoin_epoch: 2,
                  status: "active",
                },
                quota_usage: {
                  msg_bytes: 1_000_000,
                  bundle_bytes: 2_500_000,
                },
              },
            ],
          },
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/api/v1/array/leave")) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: { uid: "u_d387d82e37c076211137", status: "left", purged_bytes: 4_194_304 },
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 });
  }) as typeof fetch;

  try {
    const client = new CatLinkLogicalArrayClient();
    client.updateContext({
      baseUrl: "http://127.0.0.1:19800",
      authToken: "tok_test_nested",
      gatewayConnected: true,
      bridgeSupportsLogicalArray: true,
    });
    const list = await client.listTenants();
    assert.equal(list.length, 1);
    assert.equal(list[0]?.uid, "u_d387d82e37c076211137");
    assert.equal(list[0]?.used_bytes, 3_500_000);
    assert.equal(list[0]?.rejoin_epoch, 2);
    assert.equal(list[0]?.quota_bytes, 268435456);

    const leave = await client.leaveArray(true);
    assert.equal(leave.purged_bytes, 4_194_304);
    assert.equal(leave.local_history_preserved, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});
