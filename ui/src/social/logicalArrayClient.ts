import {
  translateArrayErrorMessage,
  parseArrayPassUriPreview,
} from "./arrayPassUri.ts";
import { DOMAIN_PERM_BITS } from "./arrayTypes.ts";
import type {
  AdminDelegationCert,
  ArrayLeaveResult,
  ArrayNodeHealth,
  ArrayPassInspectResult,
  ArraySummaryInfo,
  ArrayTenantScope,
  DomainAdminOverview,
  DomainAdminPermission,
  DomainAdminRole,
  DomainIssuedPassRecord,
  DomainTenantRecord,
  InitDomainRequest,
  IssueDomainOperatorRequest,
  IssueDomainPassRequest,
  LogicalArrayStatus,
  UpdateDomainTenantRequest,
} from "./arrayTypes.ts";
import { invokeAndroidSocial, type SocialEndpointContext } from "./socialClient.ts";

function detectPlatform(): "android" | "tauri" | "web" {
  if (typeof window === "undefined") return "web";
  const w = window as unknown as Record<string, unknown>;
  if (w.CatLinkAndroid && typeof w.CatLinkAndroid === "object") return "android";
  if (w.__TAURI_INTERNALS__ || w.__TAURI__) return "tauri";
  return "web";
}

function getAndroidBridgeUrl(): string {
  if (typeof window === "undefined") return "";
  const bridge = (window as unknown as {
    CatLinkAndroid?: { getLocalBridgeUrl?: () => string };
  }).CatLinkAndroid;
  try {
    return (bridge?.getLocalBridgeUrl?.() || "").trim();
  } catch {
    return "";
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function normalizeAdminRole(raw: unknown): DomainAdminRole {
  const s = String(raw ?? "none").trim();
  if (s === "domain_root" || s === "domain_operator" || s === "delegated_admin") {
    return s;
  }
  return "none";
}

function normalizeScope(raw: unknown): ArrayTenantScope {
  const s = String(raw ?? "").trim();
  return s === "full_tenant" || s === "owner" ? "full_tenant" : "chat_only";
}

function normalizePermissions(raw: unknown, permMask?: number): DomainAdminPermission[] {
  const valid = new Set<DomainAdminPermission>([
    "issue_pass",
    "revoke_pass",
    "set_quota",
    "kick_tenant",
    "manage_nodes",
    "manage_federation",
    "manage_delegations",
  ]);
  const out: DomainAdminPermission[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const s = String(item ?? "").trim() as DomainAdminPermission;
      if (valid.has(s) && !out.includes(s)) out.push(s);
    }
  }
  if (out.length === 0 && typeof permMask === "number" && permMask > 0) {
    for (const [perm, bit] of Object.entries(DOMAIN_PERM_BITS) as Array<[DomainAdminPermission, number]>) {
      if ((permMask & bit) !== 0 && !out.includes(perm)) {
        out.push(perm);
      }
    }
  }
  return out;
}

function normalizeNodeHealthList(raw: unknown): ArrayNodeHealth[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((n) => ({
      node_id: String(n.node_id ?? "").trim() || "unknown",
      state: String(n.state ?? "ACTIVE").trim(),
      connected: Boolean(n.connected),
      rtt_ms: typeof n.rtt_ms === "number" && Number.isFinite(n.rtt_ms) ? n.rtt_ms : null,
      priority: typeof n.priority === "number" ? n.priority : undefined,
      endpoints_count: typeof n.endpoints_count === "number" ? n.endpoints_count : undefined,
    }));
}

export function normalizeLogicalArrayStatus(rawInput: unknown): LogicalArrayStatus {
  const r = asRecord(rawInput);
  const quotaUsage = asRecord(r.quota_usage);
  const domainId = String(r.domain_id ?? "").trim();
  const statusStr = String(r.status ?? "").trim();
  const quotaBytes = Number(r.quota_bytes ?? quotaUsage.quota_bytes ?? 0) || 0;
  const msgBytes = Number(r.msg_bytes ?? quotaUsage.msg_bytes ?? 0) || 0;
  const bundleBytes = Number(r.bundle_bytes ?? quotaUsage.bundle_bytes ?? 0) || 0;
  const usedBytes =
    Number(r.used_bytes ?? quotaUsage.total_bytes ?? msgBytes + bundleBytes) || 0;
  const nodes = normalizeNodeHealthList(r.nodes ?? r.active_nodes);
  const adminRole = normalizeAdminRole(r.admin_role ?? r.role);
  const grantExpRaw =
    r.grant_expires_at_ms ?? r.grant_cert_expires_at_ms ?? r.grant_exp_ms;
  const epochRaw = r.domain_epoch ?? r.topology_epoch ?? r.epoch;
  const initRaw = typeof r.initialized === "boolean" ? r.initialized : r.domain_initialized;
  const joined =
    typeof r.joined === "boolean"
      ? r.joined
      : Boolean(domainId) &&
        statusStr !== "left" &&
        statusStr !== "kicked" &&
        statusStr !== "unjoined";
  const scopeRaw = String(r.scope ?? "").trim();
  const scope: ArrayTenantScope =
    scopeRaw === "chat_only"
      ? "chat_only"
      : scopeRaw === "full_tenant" || scopeRaw === "owner" || adminRole === "domain_root"
        ? "full_tenant"
        : "chat_only";
  return {
    initialized: typeof initRaw === "boolean" ? initRaw : Boolean(domainId),
    joined,
    domain_id: domainId,
    display_name:
      String(r.display_name ?? r.domain_name ?? "").trim() ||
      (domainId ? `逻辑阵列 ${domainId.slice(4, 10)}` : "未接入逻辑阵列"),
    domain_safety_code: String(r.domain_safety_code ?? "").trim(),
    scope,
    allow_remote_relay: Boolean(r.allow_remote_relay),
    quota_bytes: quotaBytes,
    used_bytes: usedBytes,
    msg_bytes: msgBytes,
    bundle_bytes: bundleBytes,
    admin_role: adminRole,
    admin_permissions: normalizePermissions(r.admin_permissions),
    grant_expires_at_ms:
      typeof grantExpRaw === "number" && Number.isFinite(grantExpRaw) ? grantExpRaw : null,
    nodes,
    domain_epoch: typeof epochRaw === "number" ? epochRaw : undefined,
    routing_policy:
      r.routing_policy === "full_mesh" || r.routing_policy === "home_first_failover"
        ? r.routing_policy
        : undefined,
  };
}

export function normalizeDomainAdminOverview(rawInput: unknown): DomainAdminOverview {
  const r = asRecord(rawInput);
  const topo = asRecord(r.domain_topology);
  const cloudOverview = asRecord(r.cloud_overview);
  const stats = asRecord(r.stats ?? cloudOverview.stats);
  const localDelegations = Array.isArray(r.local_delegations) ? r.local_delegations : null;
  const activeLocalDelegations = localDelegations
    ? localDelegations.filter((d) => !asRecord(d).revoked).length
    : 0;
  const domainId = String(r.domain_id ?? topo.domain_id ?? "").trim();
  const activeTenants =
    Number(r.active_tenants_count ?? stats.tenants ?? stats.active_tenants ?? 0) || 0;
  const activePasses =
    Number(r.active_passes_count ?? stats.passes ?? stats.active_passes ?? 0) || 0;
  const activeDelegations =
    Number(
      r.active_delegations_count ??
        stats.delegations ??
        stats.active_delegations ??
        activeLocalDelegations
    ) || 0;
  const guestPoolQuota =
    Number(
      r.guest_pool_quota_bytes ??
        stats.guest_pool_quota_bytes ??
        topo.guest_pool_quota_bytes ??
        512 * 1024 * 1024
    ) || 512 * 1024 * 1024;
  const guestPoolUsed =
    Number(r.guest_pool_used_bytes ?? stats.guest_pool_used_bytes ?? 0) || 0;
  const routingPolicyRaw = r.default_routing_policy ?? topo.default_routing_policy;
  const expRaw = r.expires_at_ms ?? r.topology_expires_at_ms ?? topo.expires_at_ms;
  return {
    initialized: typeof r.initialized === "boolean" ? r.initialized : Boolean(domainId),
    domain_id: domainId,
    display_name:
      String(r.display_name ?? r.domain_name ?? topo.display_name ?? "").trim() || "我的逻辑阵列",
    domain_safety_code: String(r.domain_safety_code ?? "").trim(),
    domain_epoch: Number(r.domain_epoch ?? r.epoch ?? topo.epoch ?? 0) || 0,
    admin_role: normalizeAdminRole(r.admin_role ?? r.role),
    admin_permissions: normalizePermissions(r.admin_permissions),
    default_routing_policy:
      routingPolicyRaw === "full_mesh" ? "full_mesh" : "home_first_failover",
    default_tenant_quota_bytes:
      Number(
        r.default_tenant_quota_bytes ??
          topo.default_tenant_quota_bytes ??
          256 * 1024 * 1024
      ) || 256 * 1024 * 1024,
    guest_pool_quota_bytes: guestPoolQuota,
    guest_pool_used_bytes: guestPoolUsed,
    active_tenants_count: activeTenants,
    active_passes_count: activePasses,
    active_delegations_count: activeDelegations,
    nodes: normalizeNodeHealthList(r.nodes),
    expires_at_ms:
      typeof expRaw === "number" && Number.isFinite(expRaw) ? expRaw : null,
  };
}

export interface LogicalArrayEndpointContext extends SocialEndpointContext {
  bridgeSupportsLogicalArray?: boolean;
}

export class LogicalArrayApiError extends Error {
  public readonly status: number;
  public readonly errorCode: string;

  constructor(status: number, errorCode: string, message: string) {
    super(translateArrayErrorMessage(errorCode, message));
    this.name = "LogicalArrayApiError";
    this.status = status;
    this.errorCode = errorCode;
  }
}

export class CatLinkLogicalArrayClient {
  private ctx: LogicalArrayEndpointContext = {};

  updateContext(next: LogicalArrayEndpointContext): void {
    this.ctx = { ...this.ctx, ...next };
  }

  private resolveTransport(): {
    mode: "bridge" | "android_native" | "android_local" | "tauri_native";
    baseUrl: string;
    token: string;
  } {
    const plat = detectPlatform();
    const baseUrl = (this.ctx.baseUrl || "").trim().replace(/\/+$/, "");
    const token = (this.ctx.authToken || "").trim();

    if (plat === "android") {
      // On Android, prefer the in-process authenticated JSBridge (zero loopback Origin exposure)
      const w = typeof window !== "undefined" ? (window as unknown as { CatLinkAndroid?: { socialInvokeAsync?: unknown; socialInvoke?: unknown } }) : null;
      if (w?.CatLinkAndroid && (typeof w.CatLinkAndroid.socialInvokeAsync === "function" || typeof w.CatLinkAndroid.socialInvoke === "function")) {
        return { mode: "android_native", baseUrl: "", token };
      }
      const localUrl = getAndroidBridgeUrl();
      if (localUrl) {
        return { mode: "android_local", baseUrl: localUrl.replace(/\/+$/, ""), token };
      }
      if (baseUrl) {
        return { mode: "bridge", baseUrl, token };
      }
      return { mode: "android_native", baseUrl: "", token };
    }

    if (baseUrl && this.ctx.gatewayConnected && this.ctx.bridgeSupportsLogicalArray !== false) {
      return { mode: "bridge", baseUrl, token };
    }

    if (plat === "tauri") {
      return { mode: "tauri_native", baseUrl, token };
    }

    return { mode: "bridge", baseUrl, token };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    const transport = this.resolveTransport();

    if (transport.mode === "android_native") {
      const nativeRes = await invokeAndroidSocial<Record<string, unknown>>("array_http_invoke", {
        method,
        path,
        body: body ?? null,
      });
      if (!nativeRes) {
        throw new LogicalArrayApiError(503, "BRIDGE_UNAVAILABLE", "Android 原生逻辑阵列桥接未就绪");
      }
      const status =
        typeof nativeRes.status === "number" && Number.isFinite(nativeRes.status)
          ? nativeRes.status
          : typeof nativeRes.http_status === "number" && Number.isFinite(nativeRes.http_status)
            ? nativeRes.http_status
            : 200;
      const innerPayload =
        typeof nativeRes.body_json === "string"
          ? JSON.parse(nativeRes.body_json)
          : nativeRes.body !== undefined
            ? nativeRes.body
            : nativeRes;
      if (status >= 400) {
        const rec = asRecord(innerPayload);
        const code = String(rec.error_code ?? rec.code ?? `HTTP_${status}`);
        const msg = String(rec.error_message ?? rec.error ?? rec.message ?? `HTTP ${status}`);
        throw new LogicalArrayApiError(status, code, msg);
      }
      return this.unwrapEnvelope<T>(innerPayload, status);
    }

    if (transport.mode === "tauri_native") {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: {
          invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
        };
      };
      if (typeof w.__TAURI_INTERNALS__?.invoke === "function") {
        const res = await w.__TAURI_INTERNALS__.invoke("social_local_http_proxy", {
          method,
          path,
          body: body ? JSON.stringify(body) : null,
        });
        const parsed = asRecord(typeof res === "string" ? JSON.parse(res) : res);
        const httpStatus =
          typeof parsed.http_status === "number" && Number.isFinite(parsed.http_status)
            ? parsed.http_status
            : typeof parsed.status === "number" && Number.isFinite(parsed.status)
              ? parsed.status
              : 200;
        const inner = parsed.body !== undefined ? parsed.body : parsed;
        if (httpStatus >= 400) {
          const rec = asRecord(inner);
          const code = String(rec.error_code ?? rec.code ?? `HTTP_${httpStatus}`);
          const msg = String(rec.error_message ?? rec.error ?? rec.message ?? `HTTP ${httpStatus}`);
          throw new LogicalArrayApiError(httpStatus, code, msg);
        }
        return this.unwrapEnvelope<T>(inner, httpStatus);
      }
    }

    if (!transport.baseUrl) {
      throw new LogicalArrayApiError(503, "BRIDGE_UNAVAILABLE", "当前尚未连接到逻辑阵列网关");
    }

    const headers: Record<string, string> = {};
    if (transport.token) {
      headers.Authorization = `Bearer ${transport.token}`;
    }
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(`${transport.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: unknown = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        throw new LogicalArrayApiError(res.status, "INVALID_RESPONSE", text.slice(0, 160));
      }
    }
    if (!res.ok) {
      const rec = asRecord(json);
      const code = String(rec.error_code ?? rec.code ?? `HTTP_${res.status}`);
      const msg = String(rec.error_message ?? rec.error ?? rec.message ?? `HTTP ${res.status}`);
      throw new LogicalArrayApiError(res.status, code, msg);
    }
    return this.unwrapEnvelope<T>(json, res.status);
  }

  private unwrapEnvelope<T>(raw: unknown, status: number): T {
    const rec = asRecord(raw);
    if (rec.ok === false) {
      const code = String(rec.error_code ?? rec.code ?? "API_ERROR");
      const msg = String(rec.error_message ?? rec.error ?? "请求失败");
      throw new LogicalArrayApiError(status >= 400 ? status : 400, code, msg);
    }
    if ("data" in rec && rec.data !== undefined) {
      return rec.data as T;
    }
    return raw as T;
  }

  // ---- Guest / Tenant Member Endpoints (/api/v1/array/*) ----

  async getArrayStatus(): Promise<LogicalArrayStatus> {
    try {
      const data = await this.requestJson<unknown>("GET", "/api/v1/array/status");
      return normalizeLogicalArrayStatus(data);
    } catch (err) {
      if (err instanceof LogicalArrayApiError && (err.status === 404 || err.status === 501)) {
        return normalizeLogicalArrayStatus({ initialized: false, joined: false });
      }
      throw err;
    }
  }

  async inspectArrayPass(uri: string): Promise<ArrayPassInspectResult> {
    const localCheck = parseArrayPassUriPreview(uri);
    if (!localCheck.valid || !localCheck.preview) {
      return {
        valid: false,
        error_code: localCheck.error_code || "A1_INVALID",
        error_message: translateArrayErrorMessage(localCheck.error_code, localCheck.error),
        domain_id: "",
        domain_safety_code: "",
        display_name: "",
        pass_id: "",
        scope: "chat_only",
        allow_remote_relay: false,
        quota_bytes: 0,
        max_uses: 0,
        bound_uid: null,
        issued_at_ms: 0,
        expires_at_ms: 0,
        signed_by_operator: false,
        bootstrap_nodes_count: 0,
      };
    }

    try {
      const remote = asRecord(
        await this.requestJson<unknown>("POST", "/api/v1/array/pass/inspect", { uri: uri.trim() })
      );
      const remoteQuotaBytes =
        Number(
          remote.quota_bytes ??
            (typeof remote.quota_mb === "number" && remote.quota_mb > 0
              ? remote.quota_mb * 1024 * 1024
              : undefined) ??
            localCheck.preview.quota_bytes
        ) || localCheck.preview.quota_bytes;
      const remoteIssuedAtMs =
        Number(
          remote.issued_at_ms ??
            (typeof remote.issued_at_sec === "number" ? remote.issued_at_sec * 1000 : undefined) ??
            localCheck.preview.issued_at_ms
        ) || localCheck.preview.issued_at_ms;
      const remoteExpiresAtMs =
        Number(
          remote.expires_at_ms ??
            (typeof remote.exp_sec === "number" ? remote.exp_sec * 1000 : undefined) ??
            localCheck.preview.expires_at_ms
        ) || localCheck.preview.expires_at_ms;
      const remoteNodesCount =
        Number(
          remote.bootstrap_nodes_count ??
            (Array.isArray(remote.bootstrap_nodes) ? remote.bootstrap_nodes.length : undefined) ??
            localCheck.preview.bootstrap_nodes_count
        ) || localCheck.preview.bootstrap_nodes_count;
      return {
        valid: Boolean(remote.valid ?? true),
        error_code: remote.error_code ? String(remote.error_code) : undefined,
        error_message: remote.error_message ? String(remote.error_message) : undefined,
        domain_id: String(remote.domain_id ?? localCheck.preview.domain_id),
        domain_safety_code: String(remote.domain_safety_code ?? localCheck.preview.domain_safety_code),
        display_name: String(remote.display_name ?? remote.domain_name ?? localCheck.preview.domain_name),
        pass_id: String(remote.pass_id ?? localCheck.preview.pass_id),
        scope: normalizeScope(remote.scope ?? localCheck.preview.scope),
        allow_remote_relay: Boolean(remote.allow_remote_relay ?? localCheck.preview.allow_remote_relay),
        quota_bytes: remoteQuotaBytes,
        max_uses: Number(remote.max_uses ?? localCheck.preview.max_uses) || localCheck.preview.max_uses,
        bound_uid: remote.bound_uid !== undefined ? (remote.bound_uid ? String(remote.bound_uid) : null) : localCheck.preview.bound_uid,
        label: String(remote.label ?? localCheck.preview.label ?? ""),
        issued_at_ms: remoteIssuedAtMs,
        expires_at_ms: remoteExpiresAtMs,
        signed_by_operator: Boolean(remote.signed_by_operator ?? localCheck.preview.signed_by_operator),
        bootstrap_nodes_count: remoteNodesCount,
      };
    } catch (err) {
      // Fallback to structural preview if running against an older bridge that lacks /pass/inspect
      if (err instanceof LogicalArrayApiError && (err.status === 404 || err.status === 501)) {
        const p = localCheck.preview;
        return {
          valid: !p.expired,
          error_code: p.expired ? "PASS_EXPIRED" : undefined,
          error_message: p.expired ? translateArrayErrorMessage("PASS_EXPIRED") : undefined,
          domain_id: p.domain_id,
          domain_safety_code: p.domain_safety_code,
          display_name: p.domain_name,
          pass_id: p.pass_id,
          scope: p.scope,
          allow_remote_relay: p.allow_remote_relay,
          quota_bytes: p.quota_bytes,
          max_uses: p.max_uses,
          bound_uid: p.bound_uid,
          label: p.label,
          issued_at_ms: p.issued_at_ms,
          expires_at_ms: p.expires_at_ms,
          signed_by_operator: p.signed_by_operator,
          bootstrap_nodes_count: p.bootstrap_nodes_count,
        };
      }
      throw err;
    }
  }

  async joinArrayWithPass(uri: string): Promise<ArraySummaryInfo> {
    const raw = asRecord(
      await this.requestJson<unknown>("POST", "/api/v1/array/join", { uri: uri.trim() })
    );
    const summary = asRecord(raw.array_summary ?? raw);
    return {
      domain_id: String(summary.domain_id ?? ""),
      display_name: String(summary.display_name ?? ""),
      domain_safety_code: String(summary.domain_safety_code ?? ""),
      admin_role: normalizeAdminRole(summary.admin_role),
      admin_permissions: normalizePermissions(summary.admin_permissions),
      scope: normalizeScope(summary.scope),
      allow_remote_relay: Boolean(summary.allow_remote_relay),
      connected_nodes_count: Number(summary.connected_nodes_count ?? 0) || 0,
    };
  }

  async leaveArray(purgeCloudData = true): Promise<ArrayLeaveResult> {
    const raw = asRecord(
      await this.requestJson<unknown>("POST", "/api/v1/array/leave", {
        confirm: true,
        purge_cloud_data: purgeCloudData,
      })
    );
    return {
      ok: Boolean(raw.ok ?? true),
      local_history_preserved: Boolean(raw.local_history_preserved ?? true),
      cleared_msgs: Number(raw.cleared_msgs ?? 0) || 0,
      cleared_bundles: Number(raw.cleared_bundles ?? 0) || 0,
      purged_bytes: typeof raw.purged_bytes === "number" ? raw.purged_bytes : undefined,
    };
  }

  // ---- Domain Admin Console Endpoints (/api/v1/admin/domain/*) ----

  async initDomain(req: InitDomainRequest): Promise<DomainAdminOverview> {
    const defaultQuotaMb = req.default_tenant_quota_mb ?? 256;
    const guestPoolMb = req.guest_pool_quota_mb ?? 512;
    const data = await this.requestJson<unknown>("POST", "/api/v1/admin/domain/init", {
      display_name: req.display_name,
      default_tenant_quota_mb: defaultQuotaMb,
      guest_pool_quota_mb: guestPoolMb,
      default_tenant_quota_bytes: Math.round(defaultQuotaMb * 1024 * 1024),
      guest_pool_quota_bytes: Math.round(guestPoolMb * 1024 * 1024),
    });
    return normalizeDomainAdminOverview(data);
  }

  async getAdminOverview(): Promise<DomainAdminOverview> {
    const data = await this.requestJson<unknown>("GET", "/api/v1/admin/domain/overview");
    return normalizeDomainAdminOverview(data);
  }

  async syncDomainTopology(): Promise<DomainAdminOverview> {
    const data = await this.requestJson<unknown>("POST", "/api/v1/admin/domain/topology/sync", {});
    return normalizeDomainAdminOverview(data);
  }

  async issuePass(req: IssueDomainPassRequest): Promise<DomainIssuedPassRecord> {
    const raw = asRecord(
      await this.requestJson<unknown>("POST", "/api/v1/admin/domain/passes", {
        label: req.label?.trim() || undefined,
        scope: req.scope,
        allow_remote_relay: Boolean(req.allow_remote_relay),
        quota_mb: req.quota_mb,
        quota_bytes: req.quota_bytes,
        max_uses: req.max_uses ?? 1,
        ttl_sec: req.ttl_sec ?? 3600,
        bound_uid: req.bound_uid || null,
      })
    );
    const passObj = asRecord(raw.pass ?? raw);
    const issuedQuotaBytes =
      Number(
        passObj.quota_bytes ??
          (typeof passObj.quota_mb === "number" && passObj.quota_mb > 0
            ? passObj.quota_mb * 1024 * 1024
            : undefined) ??
          (req.quota_mb ?? 256) * 1024 * 1024
      ) || 0;
    const issuedAtMs =
      Number(
        passObj.issued_at_ms ??
          (typeof passObj.issued_at_sec === "number" ? passObj.issued_at_sec * 1000 : undefined) ??
          Date.now()
      ) || Date.now();
    const expiresAtMs =
      Number(
        passObj.expires_at_ms ??
          (typeof passObj.exp_sec === "number" ? passObj.exp_sec * 1000 : undefined) ??
          0
      ) || 0;
    return {
      pass_id: String(passObj.pass_id ?? ""),
      uri: String(raw.uri ?? passObj.uri ?? ""),
      label: String(passObj.label ?? req.label ?? ""),
      scope: normalizeScope(passObj.scope ?? req.scope),
      allow_remote_relay: Boolean(passObj.allow_remote_relay ?? req.allow_remote_relay),
      quota_bytes: issuedQuotaBytes,
      max_uses: Number(passObj.max_uses ?? req.max_uses ?? 1) || 1,
      used_count: Number(passObj.used_count ?? 0) || 0,
      bound_uid: passObj.bound_uid ? String(passObj.bound_uid) : null,
      issued_at_ms: issuedAtMs,
      expires_at_ms: expiresAtMs,
      revoked: Boolean(passObj.revoked),
      revoked_at_ms: typeof passObj.revoked_at_ms === "number" ? passObj.revoked_at_ms : null,
      signed_by_operator: Boolean(passObj.signed_by_operator),
    };
  }

  async listPasses(): Promise<DomainIssuedPassRecord[]> {
    const raw = await this.requestJson<unknown>("GET", "/api/v1/admin/domain/passes");
    const arr = Array.isArray(raw) ? raw : Array.isArray(asRecord(raw).passes) ? (asRecord(raw).passes as unknown[]) : [];
    return arr
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map((p) => {
        const quotaBytes =
          Number(p.quota_bytes ?? (typeof p.quota_mb === "number" ? p.quota_mb * 1024 * 1024 : 0)) || 0;
        const issuedAtMs =
          Number(p.issued_at_ms ?? (typeof p.issued_at_sec === "number" ? p.issued_at_sec * 1000 : 0)) || 0;
        const expiresAtMs =
          Number(p.expires_at_ms ?? (typeof p.exp_sec === "number" ? p.exp_sec * 1000 : 0)) || 0;
        return {
          pass_id: String(p.pass_id ?? ""),
          uri: typeof p.uri === "string" ? p.uri : undefined,
          label: String(p.label ?? ""),
          scope: normalizeScope(p.scope),
          allow_remote_relay: Boolean(p.allow_remote_relay),
          quota_bytes: quotaBytes,
          max_uses: Number(p.max_uses ?? 1) || 1,
          used_count: Number(p.used_count ?? 0) || 0,
          bound_uid: p.bound_uid ? String(p.bound_uid) : null,
          issued_at_ms: issuedAtMs,
          expires_at_ms: expiresAtMs,
          revoked: Boolean(p.revoked),
          revoked_at_ms: typeof p.revoked_at_ms === "number" ? p.revoked_at_ms : null,
          signed_by_operator: Boolean(p.signed_by_operator),
        };
      });
  }

  async revokePass(passId: string): Promise<void> {
    await this.requestJson<unknown>(
      "POST",
      `/api/v1/admin/domain/passes/${encodeURIComponent(passId)}/revoke`,
      {}
    );
  }

  async listTenants(): Promise<DomainTenantRecord[]> {
    const raw = await this.requestJson<unknown>("GET", "/api/v1/admin/domain/tenants");
    const arr = Array.isArray(raw) ? raw : Array.isArray(asRecord(raw).tenants) ? (asRecord(raw).tenants as unknown[]) : [];
    return arr
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map((item) => {
        // Support both flat Bridge REST items and nested relay-server 0x60 `{ tenant, quota_usage }` records
        const t = item.tenant && typeof item.tenant === "object" ? asRecord(item.tenant) : item;
        const usage = item.quota_usage && typeof item.quota_usage === "object" ? asRecord(item.quota_usage) : {};
        const msgBytes =
          typeof t.msg_bytes === "number"
            ? t.msg_bytes
            : typeof usage.msg_bytes === "number"
              ? usage.msg_bytes
              : undefined;
        const bundleBytes =
          typeof t.bundle_bytes === "number"
            ? t.bundle_bytes
            : typeof usage.bundle_bytes === "number"
              ? usage.bundle_bytes
              : undefined;
        const computedUsed =
          Number(t.used_bytes ?? item.used_bytes ?? ((msgBytes ?? 0) + (bundleBytes ?? 0))) || 0;
        return {
          uid: String(t.uid ?? item.uid ?? ""),
          display_name: (t.display_name ?? item.display_name) ? String(t.display_name ?? item.display_name) : undefined,
          alias: (t.alias ?? item.alias) ? String(t.alias ?? item.alias) : undefined,
          scope: normalizeScope(t.scope ?? item.scope),
          allow_remote_relay: Boolean(t.allow_remote_relay ?? item.allow_remote_relay),
          quota_bytes: Number(t.quota_bytes ?? item.quota_bytes ?? 0) || 0,
          used_bytes: computedUsed,
          msg_bytes: msgBytes,
          bundle_bytes: bundleBytes,
          online_devices: Number(t.online_devices ?? item.online_devices ?? 0) || 0,
          rejoin_epoch:
            typeof (t.rejoin_epoch ?? item.rejoin_epoch) === "number" &&
            Number.isFinite(Number(t.rejoin_epoch ?? item.rejoin_epoch))
              ? Number(t.rejoin_epoch ?? item.rejoin_epoch)
              : 0,
          status:
            (t.status ?? item.status) === "kicked" || (t.status ?? item.status) === "left"
              ? ((t.status ?? item.status) as "kicked" | "left")
              : "active",
          pass_id: (t.pass_id ?? item.pass_id) ? String(t.pass_id ?? item.pass_id) : undefined,
          joined_at_ms:
            typeof (t.joined_at_ms ?? item.joined_at_ms) === "number"
              ? Number(t.joined_at_ms ?? item.joined_at_ms)
              : undefined,
          updated_at_ms:
            typeof (t.updated_at_ms ?? item.updated_at_ms) === "number"
              ? Number(t.updated_at_ms ?? item.updated_at_ms)
              : undefined,
        };
      });
  }

  async updateTenantPolicy(uid: string, patch: UpdateDomainTenantRequest): Promise<DomainTenantRecord> {
    const data = asRecord(
      await this.requestJson<unknown>(
        "PATCH",
        `/api/v1/admin/domain/tenants/${encodeURIComponent(uid)}`,
        patch as Record<string, unknown>
      )
    );
    const t = asRecord(data.tenant ?? data);
    return {
      uid: String(t.uid ?? uid),
      display_name: t.display_name ? String(t.display_name) : undefined,
      alias: t.alias ? String(t.alias) : undefined,
      scope: normalizeScope(t.scope ?? patch.scope),
      allow_remote_relay: Boolean(t.allow_remote_relay ?? patch.allow_remote_relay),
      quota_bytes: Number(t.quota_bytes ?? patch.quota_bytes ?? 0) || 0,
      used_bytes: Number(t.used_bytes ?? 0) || 0,
      online_devices: Number(t.online_devices ?? 0) || 0,
      status: t.status === "kicked" || t.status === "left" ? t.status : "active",
    };
  }

  async kickTenant(uid: string, purgeCloudData = true, rejoinEpoch?: number): Promise<void> {
    const payload: Record<string, unknown> = { purge_cloud_data: purgeCloudData };
    if (typeof rejoinEpoch === "number" && Number.isInteger(rejoinEpoch) && rejoinEpoch >= 1) {
      payload.rejoin_epoch = rejoinEpoch;
    }
    await this.requestJson<unknown>(
      "POST",
      `/api/v1/admin/domain/tenants/${encodeURIComponent(uid)}/kick`,
      payload
    );
  }

  async listDelegations(): Promise<AdminDelegationCert[]> {
    const raw = await this.requestJson<unknown>("GET", "/api/v1/admin/domain/delegations");
    const arr = Array.isArray(raw)
      ? raw
      : Array.isArray(asRecord(raw).delegations)
        ? (asRecord(raw).delegations as unknown[])
        : [];
    return arr
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map((d) => ({
        v: Number(d.v ?? 1) || 1,
        delegation_id: String(d.delegation_id ?? ""),
        domain_id: String(d.domain_id ?? ""),
        delegator_root_pk: String(d.delegator_root_pk ?? ""),
        delegatee_pk: String(d.delegatee_pk ?? ""),
        kind: d.kind === "cross_domain_delegate" ? "cross_domain_delegate" : "domain_operator",
        label: d.label ? String(d.label) : undefined,
        scope_nodes: Array.isArray(d.scope_nodes) ? d.scope_nodes.map(String) : ["*"],
        perm_mask: Number(d.perm_mask ?? 0) || 0,
        permissions: normalizePermissions(d.permissions, Number(d.perm_mask ?? 0) || 0),
        issued_at_sec: Number(d.issued_at_sec ?? 0) || 0,
        exp_sec: Number(d.exp_sec ?? 0) || 0,
        root_sig_hex: String(d.root_sig_hex ?? ""),
        revoked: Boolean(d.revoked),
        revoked_at_ms: typeof d.revoked_at_ms === "number" ? d.revoked_at_ms : undefined,
      }));
  }

  async issueOperatorDelegation(req: IssueDomainOperatorRequest): Promise<AdminDelegationCert> {
    const ttlDays = req.ttl_days ?? 365;
    const raw = asRecord(
      await this.requestJson<unknown>("POST", "/api/v1/admin/domain/delegations", {
        device_id: req.device_id,
        delegatee_pk: req.delegatee_pk,
        label: req.label,
        permissions: req.permissions ?? ["issue_pass", "revoke_pass", "set_quota", "kick_tenant"],
        ttl_days: ttlDays,
        ttl_sec: Math.round(ttlDays * 86_400),
      })
    );
    const d = asRecord(raw.delegation ?? raw.cert ?? raw);
    return {
      v: Number(d.v ?? 1) || 1,
      delegation_id: String(d.delegation_id ?? ""),
      domain_id: String(d.domain_id ?? ""),
      delegator_root_pk: String(d.delegator_root_pk ?? ""),
      delegatee_pk: String(d.delegatee_pk ?? ""),
      kind: d.kind === "cross_domain_delegate" ? "cross_domain_delegate" : "domain_operator",
      label: d.label ? String(d.label) : req.label,
      scope_nodes: Array.isArray(d.scope_nodes) ? d.scope_nodes.map(String) : ["*"],
      perm_mask: Number(d.perm_mask ?? 15) || 15,
      permissions: normalizePermissions(d.permissions, Number(d.perm_mask ?? 15) || 15),
      issued_at_sec: Number(d.issued_at_sec ?? 0) || 0,
      exp_sec: Number(d.exp_sec ?? 0) || 0,
      root_sig_hex: String(d.root_sig_hex ?? ""),
      revoked: Boolean(d.revoked),
    };
  }

  async revokeDelegation(delegationId: string): Promise<void> {
    await this.requestJson<unknown>(
      "POST",
      `/api/v1/admin/domain/delegations/${encodeURIComponent(delegationId)}/revoke`,
      {}
    );
  }
}

export const catLinkLogicalArrayClient = new CatLinkLogicalArrayClient();
