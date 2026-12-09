import { Power, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useState, type JSX } from "react";
import {
  formatAdbCountdown,
  formatAdbMachineLabel,
  type AdbActiveSessionView,
} from "../utils/phoneAdb";

export interface AdbActiveBannerProps {
  session: AdbActiveSessionView;
  onRevoke: (sessionId: string) => void;
  revoking?: boolean;
}

export function AdbActiveBanner({
  session,
  onRevoke,
  revoking = false,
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

  return (
    <div
      role="status"
      aria-live="polite"
      className="glass-header-pill w-full max-w-full min-w-0 rounded-full px-3 py-1.5 sm:px-3.5 sm:py-2 flex items-center justify-between gap-2"
      style={{
        border: "1px solid rgba(16, 185, 129, 0.42)",
        color: "var(--text-primary)",
      }}
    >
      {/* Left: Live Pulse + Status Title + Optional Node/Port Detail */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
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

        <span className="text-[12px] sm:text-[12.5px] font-semibold truncate min-w-0">
          无线 ADB 已连接 · {machineLabel}
        </span>

        {detailBadge && (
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

      {/* Right: Countdown + One-Tap Revoke */}
      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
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
          <span>{revoking ? "断开中…" : "立即断开"}</span>
        </button>
      </div>
    </div>
  );
}
