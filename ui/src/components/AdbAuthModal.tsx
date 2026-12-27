import {
  AlertCircle,
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Cloud,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Wifi,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import {
  formatAdbAuthTimeoutHint,
  formatAdbMachineLabel,
  formatAdbModeLabel,
  normalizeAdbPairCode,
  type AndroidAdbStateSnapshot,
} from "../utils/phoneAdb";

export interface AdbAuthModalProps {
  state: AndroidAdbStateSnapshot;
  busy?: boolean;
  onApprove: (sessionId: string, opts?: { connectPort?: number; pairPort?: number; pairCode?: string }) => void;
  onStartPairAssist?: (sessionId: string) => void;
  onDeny: (sessionId: string) => void;
  onRefreshDiscovery: () => void;
  onOpenWirelessSettings: () => void;
}

function parseOptionalAdbPortInput(raw: string): { valid: boolean; port?: number; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: true };
  }
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, error: "端口号必须为纯数字（1024–65535）" };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1024 || num > 65535) {
    return { valid: false, error: "端口号需在 1024–65535 之间" };
  }
  return { valid: true, port: num };
}

export function AdbAuthModal({
  state,
  busy = false,
  onApprove,
  onStartPairAssist,
  onDeny,
  onRefreshDiscovery,
  onOpenWirelessSettings,
}: AdbAuthModalProps): JSX.Element | null {
  const req = state.pending_request;
  const isVisible = Boolean(
    req && (state.status === "pending_approval" || state.status === "connecting")
  );
  const isSubmitting = Boolean(busy || state.status === "connecting");

  const [manualOpen, setManualOpen] = useState(false);
  const [connectPortInput, setConnectPortInput] = useState("");
  const [pairPortInput, setPairPortInput] = useState("");
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [portInputError, setPortInputError] = useState<string | null>(null);
  const [pairCodeError, setPairCodeError] = useState<string | null>(null);

  const isSubmittingRef = useRef(isSubmitting);
  isSubmittingRef.current = isSubmitting;
  const sessionIdRef = useRef(req?.session_id ?? "");
  sessionIdRef.current = req?.session_id ?? "";
  const onDenyRef = useRef(onDeny);
  onDenyRef.current = onDeny;
  const manualOpenRef = useRef(manualOpen);
  manualOpenRef.current = manualOpen;

  useEffect(() => {
    setManualOpen(false);
    setConnectPortInput("");
    setPairPortInput("");
    setPairCodeInput("");
    setPortInputError(null);
    setPairCodeError(null);
  }, [req?.session_id]);

  useEffect(() => {
    if (!isVisible) return;
    const handleDismissStep = () => {
      if (manualOpenRef.current) {
        setManualOpen(false);
        return;
      }
      if (isSubmittingRef.current) {
        return;
      }
      const sid = sessionIdRef.current;
      if (sid) {
        onDenyRef.current(sid);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(90)) return;
      e.preventDefault();
      e.stopPropagation();
      handleDismissStep();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      handleDismissStep();
      return true;
    }, 90);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [isVisible]);

  if (!isVisible || !req) {
    return null;
  }

  const machineLabel = formatAdbMachineLabel(req.requester_machine);
  const rawMachineId = (req.requester_machine || "").trim();
  const showRawMachineBadge = Boolean(rawMachineId && rawMachineId !== machineLabel);
  const modeLabel = formatAdbModeLabel(req.mode);
  const durationMinutes = Math.max(1, Math.round(req.duration_sec / 60));
  const relayNodes = Array.isArray(req.relay_nodes) ? req.relay_nodes : [];
  const nodeCount = Math.max(1, req.relay_node_count, relayNodes.length);

  const discovery = state.discovery;
  const detectedConnectPort =
    discovery?.best_connect_port ??
    discovery?.connect_ports[0] ??
    (discovery?.tcpip_5555_open ? 5555 : null);
  const detectedPairPort = discovery?.best_pair_port ?? discovery?.pair_ports[0] ?? null;
  const isPairMode = req.mode === "pair";
  const isPairAssistActive = Boolean(isPairMode && state.pair_assist_active);
  const authTimeoutHint = formatAdbAuthTimeoutHint(discovery);
  const hasDetectedTargetPort = isPairMode
    ? Boolean(detectedPairPort)
    : Boolean(detectedConnectPort);

  const onlyTcpip5555Ready = Boolean(
    !isPairMode &&
      detectedConnectPort === 5555 &&
      discovery?.tcpip_5555_open &&
      !discovery.connect_ports.some((p) => p !== 5555)
  );

  const handleApproveClick = () => {
    if (isSubmitting) return;
    const connectParsed = parseOptionalAdbPortInput(connectPortInput);
    if (!connectParsed.valid) {
      setManualOpen(true);
      setPortInputError(connectParsed.error || "连接端口无效");
      return;
    }
    const pairParsed = isPairMode ? parseOptionalAdbPortInput(pairPortInput) : { valid: true as const };
    if (!pairParsed.valid) {
      setManualOpen(true);
      setPortInputError(pairParsed.error || "配对端口无效");
      return;
    }
    let normalizedPairCode: string | undefined;
    if (isPairMode && pairCodeInput.trim().length > 0) {
      const code = normalizeAdbPairCode(pairCodeInput);
      if (!code) {
        setPairCodeError("配对码必须为 6 位纯数字");
        return;
      }
      normalizedPairCode = code;
    }

    setPortInputError(null);
    setPairCodeError(null);
    const opts: { connectPort?: number; pairPort?: number; pairCode?: string } = {};
    if (connectParsed.port !== undefined) {
      opts.connectPort = connectParsed.port;
    }
    if (pairParsed.port !== undefined) {
      opts.pairPort = pairParsed.port;
    }
    if (normalizedPairCode !== undefined) {
      opts.pairCode = normalizedPairCode;
    }
    if (
      opts.connectPort !== undefined ||
      opts.pairPort !== undefined ||
      opts.pairCode !== undefined
    ) {
      onApprove(req.session_id, opts);
    } else {
      onApprove(req.session_id);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[140] flex items-center justify-center p-3 sm:p-4"
      style={{
        background: "rgba(9, 13, 24, 0.58)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label="电脑请求无线调试授权（ADB）"
    >
      <div
        className="anim-pop glass-panel w-full max-w-[440px] max-h-[88vh] overflow-y-auto rounded-[26px] p-5 space-y-3.5 shadow-2xl"
        style={{
          border: "1px solid rgba(56, 189, 248, 0.34)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex items-center gap-3 min-w-0">
            <div
              className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-sm"
              style={{
                background: "linear-gradient(135deg, #0ea5e9 0%, #10b981 100%)",
                color: "#ffffff",
              }}
            >
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15.5px] sm:text-[16px] font-bold tracking-tight leading-snug">
                电脑请求无线调试授权（ADB）
              </h2>
              <p
                className="text-[11.5px] mt-0.5 leading-snug"
                style={{ color: "var(--text-secondary)" }}
              >
                需你亲自确认后才建立临时加密调试隧道
              </p>
            </div>
          </div>

          {!isSubmitting && (
            <button
              type="button"
              onClick={() => onDeny(req.session_id)}
              aria-label="拒绝并关闭"
              className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 hover:bg-black/10 transition cursor-pointer"
              style={{ color: "var(--text-secondary)" }}
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Request Details Card */}
        <div
          className="rounded-2xl p-3.5 space-y-2.5 text-[12.5px]"
          style={{
            background: "rgba(var(--surface-rgb), 0.62)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <span className="shrink-0 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              请求方设备
            </span>
            <div className="flex items-center justify-end gap-1.5 flex-wrap min-w-0 text-right">
              <span className="font-semibold break-all">{machineLabel}</span>
              {showRawMachineBadge && (
                <span
                  className="px-1.5 py-0.5 rounded-md text-[10.5px] font-mono break-all"
                  style={{
                    background: "var(--accent-soft)",
                    color: "var(--accent-strong)",
                  }}
                >
                  {rawMachineId}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-start justify-between gap-3">
            <span className="shrink-0 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              连接目的
            </span>
            <span className="font-medium text-right break-words min-w-0">
              {req.purpose}
            </span>
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="shrink-0 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              调试模式
            </span>
            <span
              className="px-2 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap"
              style={{
                background: isPairMode ? "rgba(229, 153, 24, 0.16)" : "var(--accent-soft)",
                color: isPairMode ? "var(--warn)" : "var(--accent-strong)",
              }}
            >
              {modeLabel}
            </span>
          </div>

          <div className="flex items-start justify-between gap-3">
            <span className="shrink-0 text-[12px]" style={{ color: "var(--text-secondary)" }}>
              有效期
            </span>
            <span className="text-right text-[12px] leading-relaxed min-w-0">
              默认 {durationMinutes} 分钟自动断开 · 随时可一键切断
            </span>
          </div>

          <div
            className="pt-2 flex items-start gap-2 text-[11.5px] leading-relaxed"
            style={{
              borderTop: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <Cloud className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--accent-strong)" }} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="break-words">
                经云阵列 :443 加密转发（{nodeCount} 个动态节点）· 仅限本机回环 ADB 端口
              </p>
              {relayNodes.length > 0 && (
                <div className="flex items-center gap-1 flex-wrap">
                  {relayNodes.slice(0, 4).map((node) => (
                    <span
                      key={node.node_id}
                      className="px-1.5 py-0.5 rounded-md text-[10px] font-mono max-w-full truncate"
                      style={{
                        background: "rgba(var(--surface-muted-rgb), 0.78)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {node.node_id}
                    </span>
                  ))}
                  {relayNodes.length > 4 && (
                    <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                      +{relayNodes.length - 4}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Android 7-Day Authorization Timeout Tip */}
        {authTimeoutHint && (
          <div
            className="rounded-2xl px-3 py-2.5 flex items-start justify-between gap-2 text-[11.5px] leading-snug"
            style={{
              background: "rgba(56, 189, 248, 0.12)",
              border: "1px solid rgba(56, 189, 248, 0.34)",
              color: "var(--text-primary)",
            }}
          >
            <div className="min-w-0 flex-1 break-words">{authTimeoutHint}</div>
            <button
              type="button"
              disabled={isSubmitting}
              onClick={onOpenWirelessSettings}
              className="spring-btn shrink-0 px-2.5 py-1 rounded-full text-[11px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
              style={{
                background: "rgba(var(--surface-rgb), 0.85)",
                border: "1px solid rgba(56, 189, 248, 0.42)",
                color: "var(--accent-strong)",
              }}
            >
              去开启
            </button>
          </div>
        )}

        {/* Shizuku-Style Zero-Switch Pairing Assist Card (Pair Mode) */}
        {isPairMode && onStartPairAssist && (
          <div
            className="rounded-2xl p-3.5 space-y-2.5"
            style={{
              background: isPairAssistActive
                ? "rgba(16, 185, 129, 0.13)"
                : "rgba(14, 165, 233, 0.11)",
              border: isPairAssistActive
                ? "1px solid rgba(16, 185, 129, 0.38)"
                : "1px solid rgba(14, 165, 233, 0.34)",
            }}
          >
            <div className="flex items-start gap-2">
              <BellRing
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: isPairAssistActive ? "var(--ok)" : "var(--accent-strong)" }}
              />
              <div className="min-w-0 space-y-1 text-[11.5px] leading-relaxed">
                <p className="text-[12.5px] font-semibold leading-snug">
                  {isPairAssistActive
                    ? "已开启免切屏配对监听（正在监测配对端口）"
                    : "推荐：免切屏自动配对（无需切回本应用）"}
                </p>
                <p style={{ color: "var(--text-secondary)" }}>
                  1. 点下方按钮去「开发者选项 → 无线调试 → 使用配对码配对设备」；
                  <br />
                  2. <strong>停在系统配对弹窗别切走</strong>，顶部通知会自动弹出输入框；
                  <br />
                  3. 直接在通知里敲 6 位配对码发送，电脑自动完成配对并连上。
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => onStartPairAssist(req.session_id)}
              className="spring-btn w-full min-h-[40px] px-3 py-2 rounded-xl text-[12.5px] font-semibold flex items-center justify-center gap-1.5 text-center leading-snug cursor-pointer disabled:opacity-55 shadow-sm"
              style={{
                background: isPairAssistActive
                  ? "rgba(16, 185, 129, 0.2)"
                  : "var(--accent)",
                border: isPairAssistActive
                  ? "1px solid rgba(16, 185, 129, 0.48)"
                  : "1px solid transparent",
                color: isPairAssistActive ? "var(--ok)" : "var(--accent-text)",
              }}
            >
              <Sliders className="w-3.5 h-3.5 shrink-0" />
              <span className="min-w-0 break-words">
                {isPairAssistActive
                  ? "再次跳去系统「无线调试」"
                  : "去无线调试配对（通知栏输 6 位码）"}
              </span>
            </button>
          </div>
        )}

        {/* Inline 6-Digit Pair Code Input (for split-screen or when pair port is already visible) */}
        {isPairMode && (hasDetectedTargetPort || manualOpen) && (
          <div
            className="rounded-2xl p-3 space-y-1.5"
            style={{
              background: "rgba(var(--surface-rgb), 0.62)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <label className="block space-y-1.5 min-w-0">
              <span className="flex items-center gap-1.5 text-[12px] font-semibold">
                <KeyRound className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
                <span>6 位无线配对码（填后电脑自动完成配对并连接）</span>
              </span>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                disabled={isSubmitting}
                value={pairCodeInput}
                onChange={(e) => {
                  setPairCodeInput(e.target.value.replace(/[^\d]/g, "").slice(0, 6));
                  if (pairCodeError) setPairCodeError(null);
                  if (portInputError) setPortInputError(null);
                }}
                placeholder="输入 6 位数字（可留空走手动配对）"
                className="w-full min-w-0 rounded-xl px-3 py-2 text-[14px] font-mono tracking-[0.2em] placeholder:tracking-normal placeholder:text-[12px] placeholder:font-sans tabular-nums outline-none"
                style={{
                  background: "rgba(var(--surface-elevated-rgb), 0.92)",
                  border: pairCodeError
                    ? "1px solid rgba(229, 72, 77, 0.56)"
                    : "1px solid var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              />
            </label>
            {pairCodeError && (
              <p className="text-[11px] font-medium" style={{ color: "var(--danger)" }}>
                {pairCodeError}
              </p>
            )}
          </div>
        )}

        {/* Local Wireless ADB Discovery Card */}
        {hasDetectedTargetPort ? (
          <div
            className="rounded-2xl p-3 space-y-1.5"
            style={{
              background: "rgba(16, 185, 129, 0.12)",
              border: "1px solid rgba(16, 185, 129, 0.34)",
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: "var(--ok)" }} />
                <span className="text-[12.5px] font-semibold truncate" style={{ color: "var(--ok)" }}>
                  已就绪 · 本机无线调试端口已发现
                </span>
              </div>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onRefreshDiscovery}
                className="spring-btn inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium shrink-0 whitespace-nowrap cursor-pointer disabled:opacity-50"
                style={{
                  background: "rgba(var(--surface-rgb), 0.72)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              >
                <RefreshCw className="w-3 h-3 shrink-0" />
                <span>刷新</span>
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap text-[11.5px]">
              {isPairMode && detectedPairPort !== null && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold tabular-nums"
                  style={{
                    background: "rgba(16, 185, 129, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  <Wifi className="w-3 h-3 shrink-0" />
                  <span>配对 :{detectedPairPort}</span>
                </span>
              )}
              {detectedConnectPort !== null && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold tabular-nums"
                  style={{
                    background: "rgba(16, 185, 129, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  <Wifi className="w-3 h-3 shrink-0" />
                  <span>
                    {onlyTcpip5555Ready
                      ? ":5555 纯 5G 待命"
                      : `连接 :${detectedConnectPort}`}
                  </span>
                </span>
              )}
              {!onlyTcpip5555Ready && discovery?.tcpip_5555_open && detectedConnectPort !== 5555 && (
                <span
                  className="px-2 py-0.5 rounded-full text-[10.5px] font-medium tabular-nums"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.6)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                >
                  :5555 待命可用
                </span>
              )}
            </div>
          </div>
        ) : (
          <div
            className="rounded-2xl p-3 space-y-2.5"
            style={{
              background: "rgba(229, 153, 24, 0.13)",
              border: "1px solid rgba(229, 153, 24, 0.36)",
            }}
          >
            <div className="flex items-start gap-2">
              <AlertCircle
                className="w-4 h-4 shrink-0 mt-0.5"
                style={{ color: "var(--warn)" }}
              />
              <div className="min-w-0 space-y-1">
                <p
                  className="text-[12px] font-semibold leading-snug break-words"
                  style={{ color: "var(--text-primary)" }}
                >
                  {isPairMode
                    ? "未检测到系统无线配对端口，请前往「无线调试 → 使用配对码配对设备」或手动输入配对端口"
                    : "未检测到本机无线调试端口，请先开启系统无线调试或预开 5555 端口"}
                </p>
                {discovery?.error && (
                  <p
                    className="text-[11px] leading-snug break-words"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {discovery.error}
                  </p>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onOpenWirelessSettings}
                className="spring-btn inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl text-[12px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
                style={{
                  background: "rgba(var(--surface-rgb), 0.84)",
                  border: "1px solid rgba(229, 153, 24, 0.42)",
                  color: "var(--text-primary)",
                }}
              >
                <Sliders className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />
                <span>打开无线调试</span>
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={onRefreshDiscovery}
                className="spring-btn inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-xl text-[12px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50"
                style={{
                  background: "rgba(var(--surface-rgb), 0.84)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                <span>刷新检测</span>
              </button>
            </div>
          </div>
        )}

        {/* Collapsible Manual Port Override */}
        <div
          className="rounded-2xl overflow-hidden"
          style={{
            background: "rgba(var(--surface-rgb), 0.48)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <button
            type="button"
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-[12px] font-medium cursor-pointer hover:bg-black/5 transition"
            style={{ color: "var(--text-secondary)" }}
          >
            <span className="truncate">手动指定端口（可选）</span>
            {manualOpen ? (
              <ChevronUp className="w-4 h-4 shrink-0" />
            ) : (
              <ChevronDown className="w-4 h-4 shrink-0" />
            )}
          </button>

          {manualOpen && (
            <div
              className="px-3.5 pb-3 pt-2 space-y-2"
              style={{ borderTop: "1px solid var(--border-subtle)" }}
            >
              <div className={isPairMode ? "grid grid-cols-2 gap-2" : "space-y-1.5"}>
                <label className="block space-y-1 min-w-0">
                  <span className="block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                    连接端口（1024–65535）
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={5}
                    disabled={isSubmitting}
                    value={connectPortInput}
                    onChange={(e) => {
                      setConnectPortInput(e.target.value.replace(/[^\d]/g, ""));
                      if (portInputError) setPortInputError(null);
                    }}
                    placeholder={detectedConnectPort ? `自动 :${detectedConnectPort}` : "例如 5555"}
                    className="w-full min-w-0 rounded-xl px-2.5 py-2 text-[12.5px] tabular-nums outline-none"
                    style={{
                      background: "rgba(var(--surface-elevated-rgb), 0.9)",
                      border: "1px solid var(--border-subtle)",
                      color: "var(--text-primary)",
                    }}
                  />
                </label>

                {isPairMode && (
                  <label className="block space-y-1 min-w-0">
                    <span className="block text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      配对端口（1024–65535）
                    </span>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={5}
                      disabled={isSubmitting}
                      value={pairPortInput}
                      onChange={(e) => {
                        setPairPortInput(e.target.value.replace(/[^\d]/g, ""));
                        if (portInputError) setPortInputError(null);
                      }}
                      placeholder={detectedPairPort ? `自动 :${detectedPairPort}` : "系统配对端口"}
                      className="w-full min-w-0 rounded-xl px-2.5 py-2 text-[12.5px] tabular-nums outline-none"
                      style={{
                        background: "rgba(var(--surface-elevated-rgb), 0.9)",
                        border: "1px solid var(--border-subtle)",
                        color: "var(--text-primary)",
                      }}
                    />
                  </label>
                )}
              </div>

              {portInputError && (
                <p className="text-[11px] font-medium" style={{ color: "var(--danger)" }}>
                  {portInputError}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Last Error Banner */}
        {state.last_error && (
          <div
            className="rounded-2xl px-3 py-2.5 flex items-start gap-2 text-[11.5px] leading-snug"
            style={{
              background: "rgba(229, 72, 77, 0.12)",
              border: "1px solid rgba(229, 72, 77, 0.38)",
              color: "var(--danger)",
            }}
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">{state.last_error}</span>
          </div>
        )}

        {/* Bottom Equal-Height Action Buttons */}
        <div className="grid grid-cols-2 gap-2.5 pt-1">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => onDeny(req.session_id)}
            className="spring-btn min-h-[44px] px-3 py-2.5 rounded-2xl text-[13px] font-semibold flex items-center justify-center whitespace-nowrap cursor-pointer disabled:opacity-55"
            style={{
              background: "rgba(229, 72, 77, 0.08)",
              border: "1px solid rgba(229, 72, 77, 0.42)",
              color: "var(--danger)",
            }}
          >
            拒绝
          </button>

          <button
            type="button"
            disabled={isSubmitting}
            onClick={handleApproveClick}
            className="spring-btn min-h-[44px] px-2.5 py-2.5 rounded-2xl text-[12.5px] sm:text-[13px] font-semibold flex items-center justify-center gap-1.5 whitespace-nowrap cursor-pointer disabled:opacity-65 shadow-sm"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {isSubmitting && <RefreshCw className="w-3.5 h-3.5 shrink-0 animate-spin" />}
            <span>
              {isSubmitting
                ? "正在穿云建链…"
                : isPairMode
                  ? pairCodeInput.trim().length === 6
                    ? "自动配对并连接"
                    : "允许配对连接"
                  : `允许连接（${durationMinutes} 分钟）`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
