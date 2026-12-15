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

test("CatLinkLogicalArrayClient aligns 100% with Bridge v3.0 domain-service nested schemas & unit conversions", async () => {
  // 1. Owner root status with nested quota_usage & scope="owner"
  const ownerStatus = normalizeLogicalArrayStatus({
    initialized: true,
    mode: "owner_root",
    domain_id: "dom_9988776655443322",
    display_name: "主逻辑阵列",
    domain_safety_code: "1122-3344-5566",
    epoch: 3,
    admin_role: "domain_root",
    admin_permissions: ["issue_pass", "revoke_pass", "set_quota", "kick_tenant", "manage_nodes", "manage_delegations"],
    status: "active",
    scope: "owner",
    allow_remote_relay: true,
    quota_usage: {
      msg_count: 10,
      msg_bytes: 4096,
      bundle_count: 2,
      bundle_bytes: 2_000_000,
      total_bytes: 2_004_096,
      quota_bytes: 268_435_456,
    },
    grant_cert_expires_at_ms: 1_900_000_000_000,
  });
  assert.equal(ownerStatus.joined, true);
  assert.equal(ownerStatus.scope, "full_tenant");
  assert.equal(ownerStatus.used_bytes, 2_004_096);
  assert.equal(ownerStatus.quota_bytes, 268_435_456);
  assert.equal(ownerStatus.msg_bytes, 4096);
  assert.equal(ownerStatus.bundle_bytes, 2_000_000);
  assert.equal(ownerStatus.grant_expires_at_ms, 1_900_000_000_000);

  // Left tenant keeps historical domain_id but joined must be false
  const leftStatus = normalizeLogicalArrayStatus({
    initialized: true,
    domain_id: "dom_9988776655443322",
    status: "left",
    scope: "chat_only",
  });
  assert.equal(leftStatus.joined, false);

  // 2. Bridge v3.0 getDomainOverview nested cloud_overview + domain_topology + local_delegations
  const bridgeOverview = normalizeDomainAdminOverview({
    initialized: true,
    domain_id: "dom_9988776655443322",
    display_name: "主逻辑阵列",
    epoch: 5,
    admin_role: "domain_root",
    topology_expires_at_ms: 1_950_000_000_000,
    domain_topology: {
      default_routing_policy: "full_mesh",
      default_tenant_quota_bytes: 536_870_912,
      guest_pool_quota_bytes: 1_073_741_824,
      expires_at_ms: 1_950_000_000_000,
    },
    local_delegations: [
      { delegation_id: "dlg_1", revoked: false },
      { delegation_id: "dlg_2", revoked: true },
    ],
    cloud_overview: {
      stats: {
        tenants: 3,
        passes: 4,
        guest_pool_used_bytes: 12_345_678,
        guest_pool_quota_bytes: 1_073_741_824,
      },
    },
  });
  assert.equal(bridgeOverview.active_tenants_count, 3);
  assert.equal(bridgeOverview.active_passes_count, 4);
  assert.equal(bridgeOverview.active_delegations_count, 1);
  assert.equal(bridgeOverview.default_routing_policy, "full_mesh");
  assert.equal(bridgeOverview.default_tenant_quota_bytes, 536_870_912);
  assert.equal(bridgeOverview.guest_pool_quota_bytes, 1_073_741_824);
  assert.equal(bridgeOverview.guest_pool_used_bytes, 12_345_678);
  assert.equal(bridgeOverview.expires_at_ms, 1_950_000_000_000);

  // 3. initDomain / issuePass / issueOperatorDelegation unit conversions
  const origFetch = globalThis.fetch;
  const sentBodies: Record<string, Record<string, unknown>> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    if (url.endsWith("/api/v1/admin/domain/init")) {
      sentBodies.init = body;
      return new Response(JSON.stringify({ ok: true, data: { initialized: true, domain_id: "dom_init1234567890" } }), { status: 200 });
    }
    if (url.endsWith("/api/v1/admin/domain/passes")) {
      sentBodies.pass = body;
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            uri: "catlink://a1#demo",
            pass_id: "ap_0123456789abcdef",
            scope: "full_tenant",
            quota_mb: 384,
            issued_at_sec: 1_800_000_000,
            exp_sec: 1_800_003_600,
          },
        }),
        { status: 200 }
      );
    }
    if (url.endsWith("/api/v1/admin/domain/delegations")) {
      sentBodies.delegation = body;
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            delegation: {
              delegation_id: "dlg_0123456789abcdef",
              domain_id: "dom_init1234567890",
              kind: "domain_operator",
              perm_mask: 15,
              permissions: ["issue_pass", "revoke_pass", "set_quota", "kick_tenant"],
              issued_at_sec: 1_800_000_000,
              exp_sec: 1_802_592_000,
            },
          },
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
      authToken: "tok_test_bridge_v3",
      gatewayConnected: true,
      bridgeSupportsLogicalArray: true,
    });
    await client.initDomain({ display_name: "新阵列", default_tenant_quota_mb: 384, guest_pool_quota_mb: 768 });
    assert.equal(sentBodies.init?.default_tenant_quota_bytes, 384 * 1024 * 1024);
    assert.equal(sentBodies.init?.guest_pool_quota_bytes, 768 * 1024 * 1024);

    const issued = await client.issuePass({ scope: "full_tenant", quota_mb: 384, ttl_sec: 3600 });
    assert.equal(issued.quota_bytes, 384 * 1024 * 1024);
    assert.equal(issued.issued_at_ms, 1_800_000_000_000);
    assert.equal(issued.expires_at_ms, 1_800_003_600_000);

    await client.issueOperatorDelegation({ device_id: "d_phone", label: "RedMagic", ttl_days: 30 });
    assert.equal(sentBodies.delegation?.ttl_sec, 30 * 86_400);

    // Derive readable permission names from perm_mask when Bridge returns bitmask without string array
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            delegations: [
              {
                delegation_id: "dlg_mask_only",
                domain_id: "dom_init1234567890",
                kind: "domain_operator",
                perm_mask: 15,
                revoked: false,
              },
            ],
          },
        }),
        { status: 200 }
      )) as typeof fetch;
    const dlgs = await client.listDelegations();
    assert.equal(dlgs.length, 1);
    assert.deepEqual(dlgs[0]?.permissions, ["issue_pass", "revoke_pass", "set_quota", "kick_tenant"]);
  } finally {
    globalThis.fetch = origFetch;
  }
});
