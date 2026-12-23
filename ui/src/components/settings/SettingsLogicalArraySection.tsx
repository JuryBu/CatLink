import {
  AlertTriangle,
  Check,
  Cloud,
  Copy,
  KeyRound,
  Loader2,
  LogOut,
  Monitor,
  Plus,
  QrCode,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserX,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { copyTextToClipboard, detectPlatform, registerCatLinkBackHandler } from "../../api/platform";
import { formatDomainPermissionLabel } from "../../social/arrayPassUri";
import type {
  AdminDelegationCert,
  ArrayTenantScope,
  DomainAdminOverview,
  DomainIssuedPassRecord,
  DomainTenantRecord,
  LogicalArrayStatus,
} from "../../social/arrayTypes";
import type { CatLinkLogicalArrayClient } from "../../social/logicalArrayClient";
import type { SocialFriendRecord, SocialIdentityProfile } from "../../social/socialTypes";
import { formatSyncDateTime } from "../../utils/dateFormat";
import { formatBytes } from "../../utils/themeSchedule";
import { PairingQrSvg } from "../PairingQrModal";

export interface SettingsLogicalArraySectionProps {
  arrayClient: CatLinkLogicalArrayClient;
  socialIdentity?: SocialIdentityProfile | null;
  friends?: SocialFriendRecord[];
  gatewayConnected: boolean;
  supportsLogicalArrayV3: boolean;
  refreshNonce?: number;
  onOpenJoinPassModal: (initialUri?: string) => void;
  onAfterLeaveArray?: () => Promise<void> | void;
  onNotifyTip: (msg: string) => void;
}

type AdminSubTab = "passes" | "tenants" | "operators";

const ROLE_LABELS: Record<string, { label: string; tone: "ok" | "accent" | "muted" }> = {
  domain_root: { label: "主力电脑总管理员", tone: "ok" },
  domain_operator: { label: "手机日常运维", tone: "accent" },
  delegated_admin: { label: "受托协管员", tone: "accent" },
  none: { label: "逻辑阵列成员", tone: "muted" },
};

export function SettingsLogicalArraySection({
  arrayClient,
  socialIdentity,
  friends = [],
  gatewayConnected,
  supportsLogicalArrayV3,
  refreshNonce = 0,
  onOpenJoinPassModal,
  onAfterLeaveArray,
  onNotifyTip,
}: SettingsLogicalArraySectionProps): JSX.Element {
  const platform = detectPlatform();
  const isDesktopLoopbackHost = platform === "tauri" || platform === "web";

  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<LogicalArrayStatus | null>(null);
  const [overview, setOverview] = useState<DomainAdminOverview | null>(null);
  const [passes, setPasses] = useState<DomainIssuedPassRecord[]>([]);
  const [tenants, setTenants] = useState<DomainTenantRecord[]>([]);
  const [delegations, setDelegations] = useState<AdminDelegationCert[]>([]);
  const [adminTab, setAdminTab] = useState<AdminSubTab>("passes");
  const [showArchivedPasses, setShowArchivedPasses] = useState(false);
  const [showArchivedTenants, setShowArchivedTenants] = useState(false);
  const [showRevokedDelegations, setShowRevokedDelegations] = useState(false);
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [confirmLeaveOpen, setConfirmLeaveOpen] = useState(false);

  useEffect(() => {
    if (!confirmLeaveOpen) return;
    return registerCatLinkBackHandler(() => {
      setConfirmLeaveOpen(false);
      return true;
    }, 18);
  }, [confirmLeaveOpen]);

  // Domain init form (desktop root only)
  const [initName, setInitName] = useState("我的逻辑阵列");
  const [initDefaultQuotaMb, setInitDefaultQuotaMb] = useState(256);
  const [initGuestPoolMb, setInitGuestPoolMb] = useState(512);

  // Issue pass form
  const [passLabel, setPassLabel] = useState("");
  const [passScope, setPassScope] = useState<ArrayTenantScope>("full_tenant");
  const [passAllowRemote, setPassAllowRemote] = useState(false);
  const [passQuotaMb, setPassQuotaMb] = useState(256);
  const [passTtlSec, setPassTtlSec] = useState(3600);
  const [passMaxUses, setPassMaxUses] = useState(1);
  const [passBoundUid, setPassBoundUid] = useState("");
  const [latestIssuedPass, setLatestIssuedPass] = useState<DomainIssuedPassRecord | null>(null);
  const [copiedPassId, setCopiedPassId] = useState<string | null>(null);

  const isAdmin = Boolean(
    status && status.admin_role !== "none"
  ) || Boolean(overview && overview.admin_role !== "none");
  const isRootAdmin = status?.admin_role === "domain_root" || overview?.admin_role === "domain_root";

  const onNotifyTipRef = useRef(onNotifyTip);
  onNotifyTipRef.current = onNotifyTip;
  const refreshInFlightRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);

  const refreshAll = useCallback(async (options?: { silent?: boolean }) => {
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    const showSpinner = !options?.silent || !hasLoadedOnceRef.current;
    if (showSpinner) setLoading(true);
    try {
      const nextStatus = await arrayClient.getArrayStatus();
      setStatus(nextStatus);

      const shouldFetchOverview =
        nextStatus.admin_role !== "none" ||
        (!nextStatus.joined && isDesktopLoopbackHost && gatewayConnected && supportsLogicalArrayV3);
      if (shouldFetchOverview) {
        try {
          const ov = await arrayClient.getAdminOverview();
          setOverview(ov);
          if (ov.initialized && ov.admin_role !== "none") {
            const [pList, tList, dList] = await Promise.all([
              arrayClient.listPasses().catch(() => null),
              arrayClient.listTenants().catch(() => null),
              ov.admin_role === "domain_root"
                ? arrayClient.listDelegations().catch(() => null)
                : Promise.resolve([]),
            ]);
            if (pList !== null) setPasses(pList);
            if (tList !== null) setTenants(tList);
            if (dList !== null) setDelegations(dList);
            if (pList === null || tList === null || dList === null) {
              if (!options?.silent) {
                onNotifyTipRef.current("部分逻辑阵列清单拉取超时，已保留当前列表，请稍后刷新");
              }
            }
          }
        } catch {
          // Non-admin or pre-v3 bridge: cleanly keep overview hidden
          setOverview(null);
        }
      } else {
        setOverview(null);
      }
      hasLoadedOnceRef.current = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "加载逻辑阵列状态失败";
      onNotifyTipRef.current(msg);
    } finally {
      refreshInFlightRef.current = false;
      if (showSpinner) setLoading(false);
    }
  }, [arrayClient, supportsLogicalArrayV3, isDesktopLoopbackHost, gatewayConnected]);

  useEffect(() => {
    void refreshAll({ silent: hasLoadedOnceRef.current });
  }, [refreshAll, refreshNonce]);

  const quotaRatio = useMemo(() => {
    if (!status || status.quota_bytes <= 0) return 0;
    return Math.min(100, Math.round((status.used_bytes / status.quota_bytes) * 100));
  }, [status]);

  const guestPoolRatio = useMemo(() => {
    if (!overview || overview.guest_pool_quota_bytes <= 0) return 0;
    return Math.min(
      100,
      Math.round((overview.guest_pool_used_bytes / overview.guest_pool_quota_bytes) * 100)
    );
  }, [overview]);

  const handleLeaveArray = async () => {
    setActionBusy("leave");
    try {
      const res = await arrayClient.leaveArray(true);
      setConfirmLeaveOpen(false);
      await onAfterLeaveArray?.();
      onNotifyTip(
        res.purged_bytes && res.purged_bytes > 0
          ? `已安全退出该逻辑阵列（清理云端缓存 ${formatBytes(res.purged_bytes)}，本地历史已完整保留）`
          : `已安全退出该逻辑阵列（清理云端缓存 ${res.cleared_msgs} 条消息 / ${res.cleared_bundles} 个附件，本地历史已完整保留）`
      );
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "退出逻辑阵列失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleInitDomain = async () => {
    setActionBusy("init");
    try {
      await arrayClient.initDomain({
        display_name: initName.trim() || "我的逻辑阵列",
        default_tenant_quota_mb: initDefaultQuotaMb,
        guest_pool_quota_mb: initGuestPoolMb,
      });
      onNotifyTip("逻辑阵列管理域初始化成功，已锚定到所有活跃云节点");
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "初始化管理域失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleIssuePass = async () => {
    setActionBusy("issue_pass");
    try {
      const issued = await arrayClient.issuePass({
        label: passLabel.trim() || undefined,
        scope: passScope,
        allow_remote_relay: passAllowRemote,
        quota_mb: passQuotaMb,
        max_uses: passMaxUses,
        ttl_sec: passTtlSec,
        bound_uid: passBoundUid || null,
      });
      setLatestIssuedPass(issued);
      setPassLabel("");
      onNotifyTip("已签发逻辑阵列分享通行证，可让亲友扫码或粘贴接入");
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "签发通行证失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleCopyPassUri = async (passId: string, uri?: string) => {
    if (!uri) return;
    const ok = await copyTextToClipboard(uri);
    if (ok) {
      setCopiedPassId(passId);
      window.setTimeout(() => setCopiedPassId((cur) => (cur === passId ? null : cur)), 2000);
      onNotifyTip("已复制逻辑阵列通行证，发给亲友即可一键接入");
    } else {
      onNotifyTip("复制失败，请手动复制");
    }
  };

  const handleRevokePass = async (passId: string) => {
    setActionBusy(`revoke_pass:${passId}`);
    try {
      await arrayClient.revokePass(passId);
      if (latestIssuedPass?.pass_id === passId) setLatestIssuedPass(null);
      onNotifyTip("已撤销该通行证");
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "撤销通行证失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleToggleTenantRemote = async (tenant: DomainTenantRecord) => {
    setActionBusy(`tenant:${tenant.uid}`);
    try {
      await arrayClient.updateTenantPolicy(tenant.uid, {
        allow_remote_relay: !tenant.allow_remote_relay,
      });
      onNotifyTip(
        !tenant.allow_remote_relay
          ? "已为该成员放行 5G 远控中继转发（含单次流量熔断保护）"
          : "已关闭该成员的 5G 远控中继转发"
      );
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "更新成员权限失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleChangeTenantQuota = async (tenant: DomainTenantRecord, quotaMb: number) => {
    setActionBusy(`tenant:${tenant.uid}`);
    try {
      await arrayClient.updateTenantPolicy(tenant.uid, {
        quota_mb: quotaMb,
        quota_bytes: quotaMb * 1024 * 1024,
      });
      onNotifyTip(`已将该成员配额调整为 ${quotaMb} MiB`);
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "调整配额失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleKickTenant = async (tenant: DomainTenantRecord) => {
    setActionBusy(`kick:${tenant.uid}`);
    try {
      const nextRejoinEpoch = Math.max(1, (tenant.rejoin_epoch ?? 0) + 1);
      await arrayClient.kickTenant(tenant.uid, true, nextRejoinEpoch);
      onNotifyTip("已将该成员移出逻辑阵列，其全部设备已立即断开该阵列");
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "移出成员失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleGrantOperatorToDevice = async (deviceId: string, label: string) => {
    setActionBusy(`grant_op:${deviceId}`);
    try {
      await arrayClient.issueOperatorDelegation({
        device_id: deviceId,
        label: `${label} · 日常运维证`,
        permissions: ["issue_pass", "revoke_pass", "set_quota", "kick_tenant"],
        ttl_days: 365,
      });
      onNotifyTip(`已为「${label}」签发日常运维证并静默加密同步，丢失时可在此 1 秒挂失`);
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "签发日常运维证失败");
    } finally {
      setActionBusy(null);
    }
  };

  const handleRevokeDelegation = async (delegationId: string) => {
    setActionBusy(`revoke_dlg:${delegationId}`);
    try {
      await arrayClient.revokeDelegation(delegationId);
      onNotifyTip("已 1 秒挂失吊销该设备运维证并同步全阵列节点");
      await refreshAll();
    } catch (err) {
      onNotifyTip(err instanceof Error ? err.message : "吊销运维证失败");
    } finally {
      setActionBusy(null);
    }
  };

  const roleBadge = ROLE_LABELS[status?.admin_role || "none"] || ROLE_LABELS.none;
  const nowMs = Date.now();
  const activePasses = useMemo(
    () =>
      passes.filter(
        (p) =>
          !p.revoked &&
          (!p.expires_at_ms || p.expires_at_ms > nowMs) &&
          (p.max_uses <= 0 || p.used_count < p.max_uses)
      ),
    [passes, nowMs]
  );
  const archivedPasses = useMemo(
    () =>
      passes.filter(
        (p) =>
          p.revoked ||
          (p.expires_at_ms > 0 && p.expires_at_ms <= nowMs) ||
          (p.max_uses > 0 && p.used_count >= p.max_uses)
      ),
    [passes, nowMs]
  );
  const activeTenants = useMemo(() => tenants.filter((t) => t.status === "active"), [tenants]);
  const archivedTenants = useMemo(() => tenants.filter((t) => t.status !== "active"), [tenants]);
  const activeDelegations = useMemo(() => delegations.filter((d) => !d.revoked), [delegations]);
  const revokedDelegations = useMemo(() => delegations.filter((d) => Boolean(d.revoked)), [delegations]);
  const candidateDevices = (socialIdentity?.devices || []).filter((d) => !d.revoked && !d.is_current);

  return (
    <div className="space-y-4 min-w-0">
      {/* Card 1: Current Logical Array Membership View (clean, zero admin clutter for guest members) */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 min-w-0">
          <div className="flex items-start gap-3 min-w-0 flex-1">
            <span
              className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-xs"
              style={{
                background: "linear-gradient(135deg, var(--accent) 0%, #0ea5e9 100%)",
                color: "#ffffff",
              }}
            >
              <Cloud className="w-5 h-5" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-[15px] font-bold tracking-tight break-words">
                  {status?.joined ? status.display_name : "逻辑阵列连接与权限"}
                </h2>
                <span
                  className="px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
                  style={{
                    background:
                      roleBadge.tone === "ok"
                        ? "rgba(18, 184, 134, 0.16)"
                        : roleBadge.tone === "accent"
                          ? "var(--accent-soft)"
                          : "rgba(var(--surface-muted-rgb), 0.78)",
                    color:
                      roleBadge.tone === "ok"
                        ? "var(--ok)"
                        : roleBadge.tone === "accent"
                          ? "var(--accent-strong)"
                          : "var(--text-secondary)",
                  }}
                >
                  {roleBadge.label}
                </span>
              </div>
              <p className="text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
                面向逻辑阵列（不绑死单台服务器）：同账户多机互通，不同人端到端零知识隔离、绝不互看对方电脑与 AI。
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 min-w-0 max-w-full">
            <button
              type="button"
              disabled={loading}
              onClick={() => void refreshAll()}
              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-55"
              style={{ color: "var(--accent-strong)" }}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenJoinPassModal()}
              className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <Plus className="w-3.5 h-3.5" />
              <span>凭通行证接入</span>
            </button>
          </div>
        </div>

        {!status?.joined ? (
          <div
            className="p-3.5 rounded-2xl space-y-2.5 text-[12px] min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.50)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div className="font-semibold">
              {supportsLogicalArrayV3
                ? "尚未通过逻辑阵列通行证接入外部阵列"
                : "当前网关尚未开启新版逻辑阵列分享能力（老版本完全兼容）"}
            </div>
            <p className="m-0 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              收到亲友管理员发来的 <code className="font-mono text-[11px]">catlink://a1#</code> 分享通行证后，点击右上角「凭通行证接入」即可免买服务器接入逻辑阵列，用自己的端到端加密空间安全聊天或挂载自家电脑 AI。
            </p>
          </div>
        ) : (
          <div className="space-y-3 min-w-0">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
              <div
                className="p-3 rounded-2xl space-y-1 min-w-0"
                style={{ background: "rgba(var(--surface-rgb), 0.52)", border: "1px solid var(--border-subtle)" }}
              >
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  管理员安全核验码
                </div>
                <div className="font-mono text-[13px] font-bold tracking-wide truncate">
                  {status.domain_safety_code || "—"}
                </div>
              </div>
              <div
                className="p-3 rounded-2xl space-y-1 min-w-0"
                style={{ background: "rgba(var(--surface-rgb), 0.52)", border: "1px solid var(--border-subtle)" }}
              >
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  我的接入档位
                </div>
                <div className="text-[12.5px] font-semibold truncate">
                  {isRootAdmin
                    ? "主管理员（全部功能）"
                    : status.scope === "full_tenant"
                      ? "全功能个人空间"
                      : "仅好友聊天"}{" "}
                  · {status.allow_remote_relay ? "含 5G 远控" : "未开 5G 远控"}
                </div>
              </div>
              <div
                className="p-3 rounded-2xl space-y-1 min-w-0"
                style={{ background: "rgba(var(--surface-rgb), 0.52)", border: "1px solid var(--border-subtle)" }}
              >
                <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  凭证自动续签
                </div>
                <div className="text-[12px] font-semibold truncate">
                  {status.grant_expires_at_ms
                    ? `至 ${formatSyncDateTime(status.grant_expires_at_ms)}`
                    : "本域主账号常驻"}
                </div>
              </div>
            </div>

            {/* Quota progress bar */}
            {status.quota_bytes > 0 && (
              <div
                className="p-3 rounded-2xl space-y-2 min-w-0"
                style={{ background: "rgba(var(--surface-rgb), 0.48)", border: "1px solid var(--border-subtle)" }}
              >
                <div className="flex items-center justify-between gap-2 text-[11.5px] flex-wrap">
                  <span className="font-semibold">云端临时密文暂存配额</span>
                  <span className="tabular-nums" style={{ color: "var(--text-secondary)" }}>
                    {formatBytes(status.used_bytes)} / {formatBytes(status.quota_bytes)}（{quotaRatio}%）
                  </span>
                </div>
                <div
                  className="h-2 rounded-full overflow-hidden"
                  style={{ background: "rgba(var(--surface-muted-rgb), 0.8)" }}
                >
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${quotaRatio}%`,
                      background:
                        quotaRatio >= 85
                          ? "var(--danger)"
                          : quotaRatio >= 65
                            ? "var(--warn)"
                            : "var(--accent)",
                    }}
                  />
                </div>
              </div>
            )}

            {/* Active / draining logical array nodes (hide retired/idle ghosts) */}
            {status.nodes.filter((n) => {
              const st = (n.state || "ACTIVE").toUpperCase();
              return st !== "RETIRED" && st !== "IDLE";
            }).length > 0 && (
              <div className="flex flex-wrap gap-2 min-w-0">
                {status.nodes
                  .filter((n) => {
                    const st = (n.state || "ACTIVE").toUpperCase();
                    return st !== "RETIRED" && st !== "IDLE";
                  })
                  .map((n) => {
                    const isDraining = (n.state || "").toUpperCase() === "DRAINING";
                    return (
                      <span
                        key={n.node_id}
                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium max-w-full"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.55)",
                          border: isDraining
                            ? "1px solid rgba(245, 158, 11, 0.45)"
                            : "1px solid var(--border-subtle)",
                        }}
                      >
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{
                            background: isDraining
                              ? "var(--warn)"
                              : n.connected
                                ? "var(--ok)"
                                : "var(--text-muted)",
                          }}
                        />
                        <span className="truncate">{n.node_id}</span>
                        {isDraining && (
                          <span
                            className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full"
                            style={{
                              background: "rgba(245, 158, 11, 0.16)",
                              color: "var(--warn)",
                            }}
                          >
                            排空中
                          </span>
                        )}
                        {typeof n.rtt_ms === "number" && (
                          <span className="tabular-nums opacity-70">{Math.round(n.rtt_ms)}ms</span>
                        )}
                      </span>
                    );
                  })}
              </div>
            )}

            {/* Leave logical array (ONLY for guest members with admin_role === "none"; never risk admin operator self-kick) */}
            {status.admin_role === "none" && (
              <div className="pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                  退出仅清理云端暂存并断开连接，本地永久历史与账号 100% 保留。
                </span>
                {!confirmLeaveOpen ? (
                  <button
                    type="button"
                    onClick={() => setConfirmLeaveOpen(true)}
                    className="glass-chrome spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    style={{ color: "var(--danger)" }}
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>退出此逻辑阵列</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setConfirmLeaveOpen(false)}
                      className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold cursor-pointer"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy === "leave"}
                      onClick={() => void handleLeaveArray()}
                      className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                      style={{ background: "var(--danger)", color: "#ffffff" }}
                    >
                      {actionBusy === "leave" && <Loader2 className="w-3 h-3 animate-spin" />}
                      <span>确认退出并清云端缓存</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Card 2: Domain Initialization Card (only for unjoined desktop host when domain not yet initialized) */}
      {isDesktopLoopbackHost &&
        gatewayConnected &&
        supportsLogicalArrayV3 &&
        !status?.joined &&
        overview &&
        !overview.initialized && (
          <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3.5 min-w-0">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4.5 h-4.5 shrink-0" style={{ color: "var(--accent)" }} />
              <h3 className="text-[14px] font-bold">在主力电脑启用逻辑阵列分享管理</h3>
            </div>
            <p className="text-[12px] leading-relaxed m-0" style={{ color: "var(--text-secondary)" }}>
              初始化后，管理总钥匙将加密保存在本机（绝不上传云端），随后你可以一键给手机签发日常运维证，或按人签发可撤销的亲友分享通行证。
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <label className="space-y-1 text-[11.5px]">
                <span style={{ color: "var(--text-secondary)" }}>逻辑阵列名称</span>
                <input
                  type="text"
                  value={initName}
                  onChange={(e) => setInitName(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl text-[12.5px] outline-none box-border"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.6)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                />
              </label>
              <label className="space-y-1 text-[11.5px]">
                <span style={{ color: "var(--text-secondary)" }}>亲友默认单人配额 (MiB)</span>
                <input
                  type="number"
                  min={32}
                  max={4096}
                  value={initDefaultQuotaMb}
                  onChange={(e) => setInitDefaultQuotaMb(Number(e.target.value) || 256)}
                  className="w-full px-3 py-2 rounded-xl text-[12.5px] outline-none box-border"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.6)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                />
              </label>
              <label className="space-y-1 text-[11.5px]">
                <span style={{ color: "var(--text-secondary)" }}>访客总配额池上限 (MiB)</span>
                <input
                  type="number"
                  min={64}
                  max={16384}
                  value={initGuestPoolMb}
                  onChange={(e) => setInitGuestPoolMb(Number(e.target.value) || 512)}
                  className="w-full px-3 py-2 rounded-xl text-[12.5px] outline-none box-border"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.6)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                />
              </label>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                disabled={actionBusy === "init"}
                onClick={() => void handleInitDomain()}
                className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                {actionBusy === "init" && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>初始化逻辑阵列并绑定云节点</span>
              </button>
            </div>
          </section>
        )}

      {/* Card 3: Admin Console (visible ONLY to domain_root / domain_operator / delegated_admin) */}
      {isAdmin && overview && overview.initialized && (
        <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4 min-w-0">
          <div className="flex items-start justify-between gap-2.5 flex-wrap min-w-0">
            <div className="space-y-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <Shield className="w-4.5 h-4.5 shrink-0" style={{ color: "var(--accent)" }} />
                <h3 className="text-[14px] font-bold">逻辑阵列管理员控制台</h3>
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold tabular-nums"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  配置版本 v{overview.domain_epoch}
                </span>
              </div>
              <div className="text-[11.5px] flex items-center gap-2 flex-wrap" style={{ color: "var(--text-secondary)" }}>
                <span>成员 {activeTenants.length} 人</span>
                <span>·</span>
                <span>有效通行证 {activePasses.length} 张</span>
                <span>·</span>
                <span>
                  访客池 {formatBytes(overview.guest_pool_used_bytes)} / {formatBytes(overview.guest_pool_quota_bytes)}（{guestPoolRatio}%）
                </span>
              </div>
            </div>

            {isRootAdmin && (
              <button
                type="button"
                disabled={actionBusy === "sync_topo"}
                onClick={async () => {
                  setActionBusy("sync_topo");
                  try {
                    await arrayClient.syncDomainTopology();
                    onNotifyTip("已完成逻辑阵列多云拓扑对账与同步");
                    await refreshAll();
                  } catch (err) {
                    onNotifyTip(err instanceof Error ? err.message : "同步拓扑失败");
                  } finally {
                    setActionBusy(null);
                  }
                }}
                className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                style={{ color: "var(--accent-strong)" }}
              >
                <RefreshCw className={`w-3.5 h-3.5 ${actionBusy === "sync_topo" ? "animate-spin" : ""}`} />
                <span>同步云节点配置</span>
              </button>
            )}
          </div>

          {/* Admin sub-tabs */}
          <div className="flex flex-wrap gap-1.5 min-w-0">
            {(
              [
                { id: "passes" as const, label: `分享通行证 (${activePasses.length})`, icon: <QrCode className="w-3.5 h-3.5" /> },
                { id: "tenants" as const, label: `已接入成员 (${activeTenants.length})`, icon: <Users className="w-3.5 h-3.5" /> },
                ...(isRootAdmin
                  ? [
                      {
                        id: "operators" as const,
                        label: `手机日常运维证 (${activeDelegations.length})`,
                        icon: <Smartphone className="w-3.5 h-3.5" />,
                      },
                    ]
                  : []),
              ]
            ).map((tab) => {
              const active = adminTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setAdminTab(tab.id)}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer max-w-full"
                  style={{
                    background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.56)",
                    color: active ? "var(--accent-text)" : "var(--text-secondary)",
                    border: active ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                  }}
                >
                  {tab.icon}
                  <span className="truncate">{tab.label}</span>
                </button>
              );
            })}
          </div>

          {/* Sub-tab 1: Issue & Manage Access Passes */}
          {adminTab === "passes" && (
            <div className="space-y-3.5 min-w-0">
              <div
                className="p-3.5 rounded-2xl space-y-3 min-w-0"
                style={{ background: "rgba(var(--surface-rgb), 0.50)", border: "1px solid var(--border-subtle)" }}
              >
                <div className="text-[12.5px] font-bold">签发亲友逻辑阵列通行证（catlink://a1#）</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                  <label className="space-y-1 text-[11.5px]">
                    <span style={{ color: "var(--text-secondary)" }}>备注名称（可选）</span>
                    <input
                      type="text"
                      value={passLabel}
                      onChange={(e) => setPassLabel(e.target.value)}
                      placeholder="例如：给同学体验"
                      className="w-full px-3 py-2 rounded-xl text-[12px] outline-none box-border"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.66)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    />
                  </label>
                  <label className="space-y-1 text-[11.5px]">
                    <span style={{ color: "var(--text-secondary)" }}>定向绑定好友（推荐，防转发抢注）</span>
                    <select
                      value={passBoundUid}
                      onChange={(e) => setPassBoundUid(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl text-[12px] outline-none box-border"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.66)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <option value="">不限账号（短效开放体验券）</option>
                      {friends
                        .filter((f) => !f.blocked && Boolean(f.peer_uid || (f as unknown as { uid?: string }).uid))
                        .map((f) => {
                          const uid = String(f.peer_uid || (f as unknown as { uid?: string }).uid || "");
                          return (
                            <option key={uid} value={uid}>
                              {f.alias || f.display_name || "好友"}（{uid.slice(0, 10)}…）
                            </option>
                          );
                        })}
                    </select>
                  </label>
                </div>

                {/* Scope & Remote Relay */}
                <div className="flex flex-wrap gap-2 min-w-0">
                  {(
                    [
                      { id: "full_tenant" as const, title: "全功能个人空间", desc: "聊天 + 自己电脑/AI/文件（彼此零共享）" },
                      { id: "chat_only" as const, title: "仅好友聊天", desc: "只连阵加密聊天，不挂载电脑 AI" },
                    ]
                  ).map((opt) => {
                    const active = passScope === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setPassScope(opt.id);
                          if (opt.id === "chat_only") setPassAllowRemote(false);
                        }}
                        className="flex-1 min-w-[180px] p-2.5 rounded-xl text-left cursor-pointer transition-colors"
                        style={{
                          background: active ? "var(--accent-soft)" : "rgba(var(--surface-rgb), 0.48)",
                          border: active ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                        }}
                      >
                        <div className="text-[12px] font-semibold">{opt.title}</div>
                        <div className="text-[10.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                          {opt.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[11.5px]">
                  <label className="space-y-1">
                    <span style={{ color: "var(--text-secondary)" }}>云端暂存配额</span>
                    <select
                      value={passQuotaMb}
                      onChange={(e) => setPassQuotaMb(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-xl text-[12px] outline-none box-border"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.66)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <option value={128}>128 MiB</option>
                      <option value={256}>256 MiB（默认）</option>
                      <option value={512}>512 MiB</option>
                      <option value={1024}>1 GiB</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: "var(--text-secondary)" }}>兑换有效期</span>
                    <select
                      value={passTtlSec}
                      onChange={(e) => setPassTtlSec(Number(e.target.value))}
                      className="w-full px-3 py-2 rounded-xl text-[12px] outline-none box-border"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.66)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <option value={900}>15 分钟</option>
                      <option value={3600}>1 小时（推荐）</option>
                      <option value={86400}>24 小时</option>
                    </select>
                  </label>
                  <label className="space-y-1">
                    <span style={{ color: "var(--text-secondary)" }}>可用次数</span>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={passMaxUses}
                      onChange={(e) => setPassMaxUses(Math.max(1, Number(e.target.value) || 1))}
                      className="w-full px-3 py-2 rounded-xl text-[12px] outline-none box-border"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.66)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    />
                  </label>
                </div>

                <label
                  className={`flex items-start gap-2.5 text-[11.5px] pt-0.5 ${passScope === "chat_only" ? "opacity-55 cursor-not-allowed" : "cursor-pointer"}`}
                >
                  <input
                    type="checkbox"
                    disabled={passScope === "chat_only"}
                    checked={passScope === "full_tenant" && passAllowRemote}
                    onChange={(e) => setPassAllowRemote(e.target.checked)}
                    className="mt-0.5 accent-[var(--accent)]"
                  />
                  <span className="leading-snug" style={{ color: "var(--text-secondary)" }}>
                    <strong style={{ color: "var(--text-primary)" }}>单独放行 5G 远控视频转发</strong>
                    {passScope === "chat_only"
                      ? "（仅好友聊天档位不挂载电脑，无法开启 5G 远控）"
                      : "（默认关闭防刷爆带宽，仅对特别放心的亲友勾开；跨好友远程协助另须被控方每次弹窗批准）"}
                  </span>
                </label>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={actionBusy === "issue_pass"}
                    onClick={() => void handleIssuePass()}
                    className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    {actionBusy === "issue_pass" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <QrCode className="w-3.5 h-3.5" />
                    )}
                    <span>生成逻辑阵列通行证</span>
                  </button>
                </div>
              </div>

              {/* Latest issued pass QR preview */}
              {latestIssuedPass?.uri && (
                <div
                  className="p-4 rounded-2xl flex flex-col sm:flex-row items-center gap-4 min-w-0"
                  style={{
                    background: "rgba(18, 184, 134, 0.08)",
                    border: "1px solid rgba(18, 184, 134, 0.28)",
                  }}
                >
                  <div className="p-2.5 rounded-2xl bg-white shrink-0">
                    <PairingQrSvg value={latestIssuedPass.uri} size={156} />
                  </div>
                  <div className="flex-1 min-w-0 space-y-2 w-full">
                    <div className="text-[13px] font-bold flex items-center gap-1.5">
                      <Check className="w-4 h-4" style={{ color: "var(--ok)" }} />
                      <span>通行证已签发{latestIssuedPass.label ? ` · ${latestIssuedPass.label}` : ""}</span>
                    </div>
                    <p className="text-[11px] m-0 break-words" style={{ color: "var(--text-secondary)" }}>
                      让亲友在 CatLink 设置页「逻辑阵列」或扫一扫直接扫码/粘贴即可接入，同号加第 2 台设备自动继承免重领券。
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCopyPassUri(latestIssuedPass.pass_id, latestIssuedPass.uri)}
                        className="spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        <Copy className="w-3.5 h-3.5" />
                        <span>{copiedPassId === latestIssuedPass.pass_id ? "已复制通行证" : "复制通行证链接"}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRevokePass(latestIssuedPass.pass_id)}
                        className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                        style={{ color: "var(--danger)" }}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>立即作废</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Active issued passes */}
              {activePasses.length > 0 && (
                <div className="space-y-2 min-w-0">
                  <div className="text-[11.5px] font-semibold" style={{ color: "var(--text-secondary)" }}>
                    当前有效通行证（{activePasses.length}）
                  </div>
                  {activePasses.map((p) => (
                    <div
                      key={p.pass_id}
                      className="p-3 rounded-2xl flex items-center justify-between gap-2.5 flex-wrap min-w-0"
                      style={{ background: "rgba(var(--surface-rgb), 0.48)", border: "1px solid var(--border-subtle)" }}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="text-[12.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                          <span className="truncate">{p.label || p.pass_id}</span>
                          <span
                            className="px-2 py-0.5 rounded-full text-[10px]"
                            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                          >
                            {p.scope === "full_tenant" ? "全功能空间" : "仅聊天"}
                          </span>
                        </div>
                        <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                          已用 {p.used_count}/{p.max_uses} · 配额 {formatBytes(p.quota_bytes)} · 截止 {formatSyncDateTime(p.expires_at_ms)}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={actionBusy === `revoke_pass:${p.pass_id}`}
                        onClick={() => void handleRevokePass(p.pass_id)}
                        className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11px] font-semibold cursor-pointer shrink-0"
                        style={{ color: "var(--danger)" }}
                      >
                        撤销
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {/* Collapsible archived/revoked passes */}
              {archivedPasses.length > 0 && (
                <div className="space-y-2 min-w-0 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowArchivedPasses((v) => !v)}
                    className="text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer opacity-80 hover:opacity-100"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <span>
                      {showArchivedPasses ? "收起" : "查看"}已撤销 / 已失效通行证记录（{archivedPasses.length}）
                    </span>
                  </button>
                  {showArchivedPasses &&
                    archivedPasses.map((p) => {
                      const statusText = p.revoked
                        ? "已撤销"
                        : p.max_uses > 0 && p.used_count >= p.max_uses
                          ? "已用完"
                          : "已过期";
                      return (
                        <div
                          key={p.pass_id}
                          className="p-2.5 rounded-2xl flex items-center justify-between gap-2 flex-wrap min-w-0 opacity-75"
                          style={{ background: "rgba(var(--surface-rgb), 0.36)", border: "1px solid var(--border-subtle)" }}
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="text-[12px] font-semibold flex items-center gap-1.5 flex-wrap">
                              <span className="truncate">{p.label || p.pass_id}</span>
                              <span
                                className="px-2 py-0.5 rounded-full text-[10px]"
                                style={{ background: "rgba(239,68,68,0.12)", color: "var(--danger)" }}
                              >
                                {statusText}
                              </span>
                            </div>
                            <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                              已用 {p.used_count}/{p.max_uses} · 配额 {formatBytes(p.quota_bytes)} · 截止 {formatSyncDateTime(p.expires_at_ms)}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          )}

          {/* Sub-tab 2: Active Tenants & Quota Governance */}
          {adminTab === "tenants" && (
            <div className="space-y-2.5 min-w-0">
              {activeTenants.length === 0 ? (
                <div
                  className="p-4 rounded-2xl text-center text-[12px]"
                  style={{ background: "rgba(var(--surface-rgb), 0.45)", color: "var(--text-secondary)" }}
                >
                  当前还没有外部亲友接入你的逻辑阵列
                </div>
              ) : (
                activeTenants.map((t) => {
                  const pct = t.quota_bytes > 0 ? Math.min(100, Math.round((t.used_bytes / t.quota_bytes) * 100)) : 0;
                  return (
                    <div
                      key={t.uid}
                      className="p-3.5 rounded-2xl space-y-2.5 min-w-0"
                      style={{ background: "rgba(var(--surface-rgb), 0.50)", border: "1px solid var(--border-subtle)" }}
                    >
                      <div className="flex items-start justify-between gap-2 flex-wrap min-w-0">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-[13px] font-bold flex items-center gap-1.5 flex-wrap">
                            <span className="truncate">{t.alias || t.display_name || t.uid}</span>
                            <span className="font-mono text-[10.5px] opacity-65">{(t.uid || "").slice(0, 12)}…</span>
                            <span
                              className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                            >
                              {t.scope === "full_tenant" ? "全功能空间" : "仅聊天"}
                            </span>
                          </div>
                          <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                            在线设备 {t.online_devices} 台 · 已用 {formatBytes(t.used_bytes)} / {formatBytes(t.quota_bytes)}（{pct}%）
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy === `kick:${t.uid}`}
                          onClick={() => void handleKickTenant(t)}
                          className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                          style={{ color: "var(--danger)" }}
                        >
                          <UserX className="w-3.5 h-3.5" />
                          <span>移出阵列</span>
                        </button>
                      </div>

                      <div className="flex items-center gap-2 flex-wrap text-[11px]">
                        <button
                          type="button"
                          disabled={actionBusy === `tenant:${t.uid}` || t.scope === "chat_only"}
                          onClick={() => void handleToggleTenantRemote(t)}
                          title="仅限本人设备自用；好友远程协助另须每次弹窗审批"
                          className="glass-chrome spring-btn px-2.5 py-1 rounded-full font-semibold cursor-pointer disabled:opacity-50"
                          style={{ color: t.allow_remote_relay ? "var(--ok)" : "var(--text-secondary)" }}
                        >
                          <Monitor className="w-3 h-3 inline mr-1" />
                          5G 远控：{t.allow_remote_relay ? "已放行（本人）" : "已关闭"}
                        </button>
                        {[128, 256, 512].map((mb) => (
                          <button
                            key={mb}
                            type="button"
                            disabled={actionBusy === `tenant:${t.uid}`}
                            onClick={() => void handleChangeTenantQuota(t, mb)}
                            className="glass-chrome spring-btn px-2.5 py-1 rounded-full font-medium cursor-pointer"
                            style={{
                              color:
                                Math.round(t.quota_bytes / (1024 * 1024)) === mb
                                  ? "var(--accent-strong)"
                                  : "var(--text-secondary)",
                            }}
                          >
                            {mb}M
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })
              )}

              {/* Collapsible historical left/kicked tenant records (audit tombstones) */}
              {archivedTenants.length > 0 && (
                <div className="space-y-2 min-w-0 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowArchivedTenants((v) => !v)}
                    className="text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer opacity-80 hover:opacity-100"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    <span>
                      {showArchivedTenants ? "收起" : "查看"}已移出 / 已退出成员历史记录（{archivedTenants.length}）
                    </span>
                  </button>
                  {showArchivedTenants &&
                    archivedTenants.map((t) => (
                      <div
                        key={t.uid}
                        className="p-2.5 rounded-2xl flex items-center justify-between gap-2 flex-wrap min-w-0 opacity-75"
                        style={{ background: "rgba(var(--surface-rgb), 0.36)", border: "1px solid var(--border-subtle)" }}
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="text-[12px] font-semibold flex items-center gap-1.5 flex-wrap">
                            <span className="truncate">{t.alias || t.display_name || t.uid}</span>
                            <span
                              className="px-2 py-0.5 rounded-full text-[10px]"
                              style={{ background: "rgba(239,68,68,0.12)", color: "var(--danger)" }}
                            >
                              {t.status === "left" ? "已主动退出" : "已移出阵列"}
                            </span>
                          </div>
                          <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                            云端缓存已清 · 账号 {(t.uid || "").slice(0, 14)}…
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {/* Sub-tab 3: Mobile Daily Operator Certs (Root Desktop Only) */}
          {adminTab === "operators" && isRootAdmin && (
            <div className="space-y-3 min-w-0">
              <div
                className="p-3 rounded-2xl flex items-start gap-2 text-[11.5px] leading-relaxed"
                style={{
                  background: "rgba(47, 155, 244, 0.10)",
                  border: "1px solid rgba(47, 155, 244, 0.25)",
                }}
              >
                <KeyRound className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--accent-strong)" }} />
                <div className="break-words" style={{ color: "var(--text-secondary)" }}>
                  管理总钥匙稳锁在本台主力电脑。给你的手机一键授予「日常运维证」后，手机就能随时发分享码、调配额和踢人；万一手机丢失，在此点 <strong style={{ color: "var(--danger)" }}>1 秒挂失</strong> 即可全云彻底止血。
                </div>
              </div>

              {candidateDevices.length > 0 && (
                <div className="space-y-2">
                  <div className="text-[11.5px] font-semibold" style={{ color: "var(--text-secondary)" }}>
                    我的其他已绑定设备（一键静默授权）
                  </div>
                  {candidateDevices.map((dev) => {
                    const alreadyAuthorized = activeDelegations.some(
                      (d) =>
                        (dev.device_ed25519_pk && d.delegatee_pk === dev.device_ed25519_pk) ||
                        (d.label && dev.label && (d.label === dev.label || d.label.startsWith(`${dev.label} `)))
                    );
                    return (
                      <div
                        key={dev.device_id}
                        className="p-3 rounded-2xl flex items-center justify-between gap-2 flex-wrap"
                        style={{ background: "rgba(var(--surface-rgb), 0.48)", border: "1px solid var(--border-subtle)" }}
                      >
                        <div className="min-w-0">
                          <div className="text-[12.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                            <span className="truncate">{dev.label}</span>
                            {alreadyAuthorized && (
                              <span
                                className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                                style={{ background: "rgba(18, 184, 134, 0.16)", color: "var(--ok)" }}
                              >
                                已授权
                              </span>
                            )}
                          </div>
                          <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                            {dev.platform} · {dev.online ? "在线" : "离线"}
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy === `grant_op:${dev.device_id}`}
                          onClick={() => void handleGrantOperatorToDevice(dev.device_id, dev.label)}
                          className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-semibold cursor-pointer shrink-0"
                          style={{
                            background: alreadyAuthorized ? "rgba(var(--surface-rgb), 0.72)" : "var(--accent)",
                            color: alreadyAuthorized ? "var(--accent-strong)" : "var(--accent-text)",
                            border: alreadyAuthorized ? "1px solid var(--border-subtle)" : "none",
                          }}
                        >
                          {alreadyAuthorized ? "重新下发运维证" : "授予日常运维证"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="space-y-2">
                <div className="text-[11.5px] font-semibold" style={{ color: "var(--text-secondary)" }}>
                  已授权手机运维列表（{activeDelegations.length}）
                </div>
                {activeDelegations.length === 0 ? (
                  <div
                    className="p-3.5 rounded-2xl text-center text-[12px]"
                    style={{ background: "rgba(var(--surface-rgb), 0.45)", color: "var(--text-secondary)" }}
                  >
                    暂未签发任何生效中的手机日常运维证
                  </div>
                ) : (
                  activeDelegations.map((dlg) => (
                    <div
                      key={dlg.delegation_id}
                      className="p-3 rounded-2xl flex items-center justify-between gap-2.5 flex-wrap"
                      style={{ background: "rgba(var(--surface-rgb), 0.48)", border: "1px solid var(--border-subtle)" }}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="text-[12.5px] font-semibold flex items-center gap-1.5 flex-wrap">
                          <span className="truncate">{dlg.label || dlg.delegation_id}</span>
                        </div>
                        <div className="text-[11px] break-words" style={{ color: "var(--text-secondary)" }}>
                          权限：{(dlg.permissions || []).map(formatDomainPermissionLabel).join("、") || "日常运维基础权限"}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={actionBusy === `revoke_dlg:${dlg.delegation_id}`}
                        onClick={() => void handleRevokeDelegation(dlg.delegation_id)}
                        className="spring-btn px-3 py-1.5 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer shrink-0"
                        style={{ background: "var(--danger)", color: "#ffffff" }}
                      >
                        <ShieldAlert className="w-3.5 h-3.5" />
                        <span>1 秒挂失</span>
                      </button>
                    </div>
                  ))
                )}

                {revokedDelegations.length > 0 && (
                  <div className="space-y-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setShowRevokedDelegations((v) => !v)}
                      className="text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer opacity-80 hover:opacity-100"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <span>
                        {showRevokedDelegations ? "收起" : "查看"}已挂失吊销历史记录（{revokedDelegations.length}）
                      </span>
                    </button>
                    {showRevokedDelegations &&
                      revokedDelegations.map((dlg) => (
                        <div
                          key={dlg.delegation_id}
                          className="p-2.5 rounded-2xl flex items-center justify-between gap-2 flex-wrap opacity-75"
                          style={{ background: "rgba(var(--surface-rgb), 0.36)", border: "1px solid var(--border-subtle)" }}
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="text-[12px] font-semibold flex items-center gap-1.5 flex-wrap">
                              <span className="truncate">{dlg.label || dlg.delegation_id}</span>
                              <span
                                className="px-2 py-0.5 rounded-full text-[10px]"
                                style={{ background: "rgba(239,68,68,0.12)", color: "var(--danger)" }}
                              >
                                已挂失吊销
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Helpful notice when mobile operator lacks root controls */}
      {status?.admin_role === "domain_operator" && (
        <div
          className="px-3.5 py-2.5 rounded-2xl flex items-start gap-2 text-[11.5px]"
          style={{
            background: "rgba(229, 153, 24, 0.10)",
            border: "1px solid rgba(229, 153, 24, 0.25)",
            color: "var(--text-secondary)",
          }}
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--warn)" }} />
          <span>
            当前手机持「日常运维证」，可直接发分享码、调配额与移出成员；修改管理总钥匙、删云或挂失运维证请回到主力电脑操作。
          </span>
        </div>
      )}
    </div>
  );
}
