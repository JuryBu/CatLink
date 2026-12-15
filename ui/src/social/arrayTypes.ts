import type { SocialRelayNodeInfo } from "./socialTypes.ts";

export type ArrayTenantScope = "chat_only" | "full_tenant";

export type DomainAdminRole =
  | "domain_root"
  | "domain_operator"
  | "delegated_admin"
  | "none";

export type DomainAdminPermission =
  | "issue_pass"
  | "revoke_pass"
  | "set_quota"
  | "kick_tenant"
  | "manage_nodes"
  | "manage_federation"
  | "manage_delegations";

export const DOMAIN_PERM_BITS: Record<DomainAdminPermission, number> = {
  issue_pass: 0x0001,
  revoke_pass: 0x0002,
  set_quota: 0x0004,
  kick_tenant: 0x0008,
  manage_nodes: 0x0010,
  manage_federation: 0x0020,
  manage_delegations: 0x0040,
};

export const DEFAULT_OPERATOR_PERM_MASK = 0x000f;
export const DOMAIN_PERM_KNOWN_MASK = 0x007f;

export interface AdminDelegationCert {
  v: number;
  delegation_id: string;
  domain_id: string;
  delegator_root_pk: string;
  delegatee_pk: string;
  kind: "domain_operator" | "cross_domain_delegate";
  label?: string;
  scope_nodes: string[];
  perm_mask: number;
  permissions: DomainAdminPermission[];
  issued_at_sec: number;
  exp_sec: number;
  root_sig_hex: string;
  revoked?: boolean;
  revoked_at_ms?: number;
}

export interface CompactOperatorCertInfo {
  v: number;
  kind_code: number;
  kind: "domain_operator" | "cross_domain_delegate";
  delegation_id: string;
  delegatee_pk: string;
  perm_mask: number;
  permissions: DomainAdminPermission[];
  issued_at_sec: number;
  exp_sec: number;
  op_root_sig_hex: string;
}

export interface ParsedArrayPassPreview {
  v: number;
  flags: number;
  domain_id: string;
  domain_root_pk: string;
  domain_safety_code: string;
  domain_name: string;
  pass_id: string;
  scope: ArrayTenantScope;
  allow_full_tenant: boolean;
  allow_remote_relay: boolean;
  issued_at_sec: number;
  exp_sec: number;
  issued_at_ms: number;
  expires_at_ms: number;
  max_uses: number;
  quota_mb: number;
  quota_bytes: number;
  bound_uid: string | null;
  label: string;
  signed_by_operator: boolean;
  operator_cert: CompactOperatorCertInfo | null;
  bootstrap_nodes: SocialRelayNodeInfo[];
  bootstrap_nodes_count: number;
  pass_sig_hex: string;
  raw_uri: string;
  expired: boolean;
}

export interface ArrayNodeHealth {
  node_id: string;
  state: string;
  connected: boolean;
  rtt_ms?: number | null;
  priority?: number;
  endpoints_count?: number;
}

export interface ArraySummaryInfo {
  domain_id: string;
  display_name: string;
  domain_safety_code: string;
  admin_role: DomainAdminRole;
  admin_permissions: DomainAdminPermission[];
  scope: ArrayTenantScope;
  allow_remote_relay: boolean;
  connected_nodes_count: number;
}

export interface LogicalArrayStatus {
  initialized: boolean;
  joined: boolean;
  domain_id: string;
  display_name: string;
  domain_safety_code: string;
  scope: ArrayTenantScope;
  allow_remote_relay: boolean;
  quota_bytes: number;
  used_bytes: number;
  msg_bytes: number;
  bundle_bytes: number;
  admin_role: DomainAdminRole;
  admin_permissions: DomainAdminPermission[];
  grant_expires_at_ms: number | null;
  nodes: ArrayNodeHealth[];
  domain_epoch?: number;
  routing_policy?: "home_first_failover" | "full_mesh";
}

export interface ArrayPassInspectResult {
  valid: boolean;
  error_code?: string;
  error_message?: string;
  domain_id: string;
  domain_safety_code: string;
  display_name: string;
  pass_id: string;
  scope: ArrayTenantScope;
  allow_remote_relay: boolean;
  quota_bytes: number;
  max_uses: number;
  bound_uid: string | null;
  label?: string;
  issued_at_ms: number;
  expires_at_ms: number;
  signed_by_operator: boolean;
  bootstrap_nodes_count: number;
}

export interface ArrayLeaveResult {
  ok: boolean;
  local_history_preserved: boolean;
  cleared_msgs: number;
  cleared_bundles: number;
  purged_bytes?: number;
}

export interface DomainAdminOverview {
  initialized: boolean;
  domain_id: string;
  display_name: string;
  domain_safety_code: string;
  domain_epoch: number;
  admin_role: DomainAdminRole;
  admin_permissions: DomainAdminPermission[];
  default_routing_policy: "home_first_failover" | "full_mesh";
  default_tenant_quota_bytes: number;
  guest_pool_quota_bytes: number;
  guest_pool_used_bytes: number;
  active_tenants_count: number;
  active_passes_count: number;
  active_delegations_count: number;
  nodes: ArrayNodeHealth[];
  expires_at_ms?: number | null;
}

export interface DomainIssuedPassRecord {
  pass_id: string;
  uri?: string;
  label: string;
  scope: ArrayTenantScope;
  allow_remote_relay: boolean;
  quota_bytes: number;
  max_uses: number;
  used_count: number;
  bound_uid: string | null;
  issued_at_ms: number;
  expires_at_ms: number;
  revoked: boolean;
  revoked_at_ms?: number | null;
  signed_by_operator?: boolean;
}

export interface DomainTenantRecord {
  uid: string;
  display_name?: string;
  alias?: string;
  scope: ArrayTenantScope;
  allow_remote_relay: boolean;
  quota_bytes: number;
  used_bytes: number;
  msg_bytes?: number;
  bundle_bytes?: number;
  online_devices: number;
  rejoin_epoch?: number;
  status: "active" | "kicked" | "left";
  pass_id?: string;
  joined_at_ms?: number;
  updated_at_ms?: number;
}

export interface IssueDomainPassRequest {
  label?: string;
  scope: ArrayTenantScope;
  allow_remote_relay?: boolean;
  quota_mb?: number;
  quota_bytes?: number;
  max_uses?: number;
  ttl_sec?: number;
  bound_uid?: string | null;
}

export interface UpdateDomainTenantRequest {
  scope?: ArrayTenantScope;
  allow_remote_relay?: boolean;
  quota_bytes?: number;
  quota_mb?: number;
}

export interface IssueDomainOperatorRequest {
  device_id?: string;
  delegatee_pk?: string;
  label?: string;
  permissions?: DomainAdminPermission[];
  ttl_days?: number;
}

export interface InitDomainRequest {
  display_name?: string;
  default_tenant_quota_mb?: number;
  guest_pool_quota_mb?: number;
}
