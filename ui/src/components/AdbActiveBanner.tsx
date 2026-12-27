import { AlertTriangle, KeyRound, Power, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useState, type JSX } from "react";
import {
  formatAdbCountdown,
  formatAdbMachineLabel,
  type AdbActiveSessionView,
} from "../utils/phoneAdb";

export interface AdbActiveBannerProps {
  session: AdbActiveSessionView;
  onRevoke: (sessionId: string) => void;
  onUpgradeToPair?: (sessionId: string) => void;
  revoking?: boolean;
  upgrading?: boolean;
}

export function AdbActiveBanner({
  session,
  onRevoke,
  onUpgradeToPair,
  revoking = false,
  upgrading = false,
}: AdbActiveBannerProps): JSX.Element | null {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [session.session_id, session.expires_at_ms]);

  if (!session || !session.session_id) {
    return null;
  }

  const remainingMs = Math.max(0, session.expires_at_ms - nowMs);
  const countdownText = formatAdbCountdown(remainingMs);
  const isExpiringSoon = remainingMs > 0 && remainingMs <= 120_000;
  const isKeyExpired = Boolean(session.key_expired_need_pair && session.mode === "connect");
  const isPairFailed = session.auto_paired === false;
  const machineLabel = formatAdbMachineLabel(session.requester_machine);

  const portBadge =
    session.adb_port !== null
      ? `:${session.adb_port}`
      : session.adb_pair_port !== null
        ? `配对 :${session.adb_pair_port}`
        : "";
  const nodeBadge = (session.relay_node_id || "").trim();
  const detailBadge =
    nodeBadge && portBadge
      ? `${nodeBadge} · ${portBadge}`
      : nodeBadge || portBadge;

  const titleLabel = isKeyExpired
    ? "旧 ADB 授权已过期"
    : isPairFailed
      ? "无线自动配对未通过"
      : session.auto_paired && session.auto_connected
        ? `ADB 已配对连通 · ${machineLabel}`
        : `无线 ADB 已连接 · ${machineLabel}`;

  return (
    <div
      role="status"
      aria-live="polite"
      className="glass-header-pill w-full max-w-full min-w-0 rounded-full px-3 py-1.5 sm:px-3.5 sm:py-2 flex items-center justify-between gap-2"
      style={{
        border:
          isKeyExpired || isPairFailed
            ? "1px solid rgba(229, 153, 24, 0.56)"
            : "1px solid rgba(16, 185, 129, 0.42)",
        background:
          isKeyExpired || isPairFailed
            ? "rgba(229, 153, 24, 0.14)"
            : undefined,
        color: "var(--text-primary)",
      }}
    >
      {/* Left: Live Pulse + Status Title + Optional Node/Port Detail */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        {isKeyExpired || isPairFailed ? (
          <AlertTriangle
            className="w-4 h-4 shrink-0"
            style={{ color: "var(--warn)" }}
            aria-hidden="true"
          />
        ) : (
          <>
            <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden="true">
              <span
                className="animate-ping absolute inline-flex h-full w-full rounded-full opacity-75"
                style={{ background: "var(--ok)" }}
              />
              <span
                className="relative inline-flex rounded-full h-2.5 w-2.5"
                style={{ background: "var(--ok)" }}
              />
            </span>

            <ShieldCheck
              className="hidden sm:block w-3.5 h-3.5 shrink-0"
              style={{ color: "var(--ok)" }}
              aria-hidden="true"
            />
          </>
        )}

        <span
          className="text-[12px] sm:text-[12.5px] font-semibold truncate min-w-0"
          title={session.status_hint || titleLabel}
        >
          {titleLabel}
        </span>

        {detailBadge && !isKeyExpired && (
          <span
            className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-medium font-mono shrink-0 max-w-[180px] truncate"
            style={{
              background: "rgba(16, 185, 129, 0.14)",
              color: "var(--ok)",
              border: "1px solid rgba(16, 185, 129, 0.28)",
            }}
            title={detailBadge}
          >
            {detailBadge}
          </span>
        )}
      </div>

      {/* Right: One-Tap Upgrade / Countdown + One-Tap Revoke */}
      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        {isKeyExpired && onUpgradeToPair ? (
          <button
            type="button"
            disabled={revoking || upgrading}
            onClick={() => onUpgradeToPair(session.session_id)}
            className="spring-btn inline-flex items-center gap-1 px-2.5 sm:px-3 py-1 rounded-full text-[11.5px] sm:text-[12px] font-semibold shrink-0 whitespace-nowrap cursor-pointer disabled:opacity-65 shadow-sm"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {upgrading ? (
              <RefreshCw className="w-3 h-3 shrink-0 animate-spin" />
            ) : (
              <KeyRound className="w-3 h-3 shrink-0" />
            )}
            <span>{upgrading ? "切换中…" : "一键重配"}</span>
          </button>
        ) : (
          <span
            className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] sm:text-[11.5px] font-semibold tabular-nums shrink-0 whitespace-nowrap"
            style={{
              background: isExpiringSoon
                ? "rgba(229, 153, 24, 0.16)"
                : "rgba(var(--surface-muted-rgb), 0.85)",
              border: isExpiringSoon
                ? "1px solid rgba(229, 153, 24, 0.38)"
                : "1px solid var(--border-subtle)",
              color: isExpiringSoon ? "var(--warn)" : "var(--text-primary)",
            }}
            aria-label={`剩余授权时间 ${countdownText}`}
          >
            {countdownText}
          </span>
        )}

        <button
          type="button"
          disabled={revoking}
          onClick={() => onRevoke(session.session_id)}
          className="spring-btn inline-flex items-center gap-1 px-2.5 sm:px-3 py-1 rounded-full text-[11.5px] sm:text-[12px] font-semibold shrink-0 whitespace-nowrap cursor-pointer disabled:opacity-65 shadow-sm"
          style={{
            background: "var(--danger)",
            color: "#ffffff",
          }}
        >
          {revoking ? (
            <RefreshCw className="w-3 h-3 shrink-0 animate-spin" />
          ) : (
            <Power className="w-3 h-3 shrink-0" />
          )}
          <span>{revoking ? "断开中…" : isKeyExpired ? "断开" : "立即断开"}</span>
        </button>
      </div>
    </div>
  );
}
