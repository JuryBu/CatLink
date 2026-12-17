import { BellOff, Minus, Palette, Radio, Square, X } from "lucide-react";
import { detectPlatform, getDesktopWindowApi } from "../api/platform";
import type { GatewayStatusSnapshot, ResolvedTheme } from "../api/types";
import {
  formatMachineDisplayName,
  type MachinePresenceState,
} from "../utils/machinePresence";

interface TitleBarProps {
  connected: boolean;
  status: GatewayStatusSnapshot | null;
  machinePresence?: MachinePresenceState;
  resolvedTheme: ResolvedTheme;
  isDnd: boolean;
  onToggleDnd: () => void;
  onToggleCloudDrawer: () => void;
  onOpenAppearancePage: () => void;
}

function getBestLinkSummary(
  connected: boolean,
  status: GatewayStatusSnapshot | null,
  machinePresence?: MachinePresenceState
): {
  tone: "ok" | "warn" | "offline";
  text: string;
  title: string;
} {
  const defaultTitle = "查看云阵列健康度与热插拔控制";

  if (!connected && !status) {
    return { tone: "offline", text: "未连线 · 点击配置", title: defaultTitle };
  }

  if (connected && machinePresence?.known && machinePresence.onlineMachines.length === 0) {
    return {
      tone: "warn",
      text: "云已通 · 电脑离线",
      title: "当前没有在线电脑，发送将自动暂存待发",
    };
  }

  let base: { tone: "ok" | "warn" | "offline"; text: string };
  const activeNodes = (status?.nodes || []).filter((n) => n.state === "ACTIVE" && n.connected !== false);
  if (status?.lan_mesh?.enabled && (status.lan_mesh.connected_peers?.length ?? 0) > 0) {
    const rtt = status.lan_mesh.rtt_ms != null ? `${Math.round(status.lan_mesh.rtt_ms)}ms` : "1ms";
    const cloudTag = activeNodes.length > 1 ? `云阵列(${activeNodes.length})` : "云阵列";
    base = { tone: "ok", text: `局域网 ${rtt} · ${cloudTag}` };
  } else if (activeNodes.length > 0) {
    const bestRtt = activeNodes
      .map((n) => n.ewma_rtt_ms ?? n.last_rtt_ms)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
      .sort((a, b) => a - b)[0];
    const rttLabel = bestRtt != null ? `${Math.round(bestRtt)}ms` : "在线";
    base = {
      tone: "ok",
      text: `${activeNodes.length > 1 ? `云阵列(${activeNodes.length}) 443` : activeNodes[0].node_id} · ${rttLabel}`,
    };
  } else {
    base = connected
      ? { tone: "ok", text: "实时通道已连接" }
      : { tone: "warn", text: "重连中..." };
  }

  if (connected && machinePresence?.known && machinePresence.onlineMachines.length > 0) {
    const onlineCount = machinePresence.onlineMachines.length;
    const onlineNames = machinePresence.onlineMachines
      .map((m) => formatMachineDisplayName(m))
      .filter(Boolean)
      .join("、");
    const shouldAppendCount = onlineCount > 1 || base.text === "实时通道已连接";
    return {
      tone: base.tone,
      text: shouldAppendCount ? `${base.text} · ${onlineCount}台在线` : base.text,
      title: onlineNames
        ? `在线电脑（${onlineCount}台）：${onlineNames} · 点击查看云阵列健康度与热插拔控制`
        : defaultTitle,
    };
  }

  return { ...base, title: defaultTitle };
}

export function TitleBar({
  connected,
  status,
  machinePresence,
  resolvedTheme,
  isDnd,
  onToggleDnd,
  onToggleCloudDrawer,
  onOpenAppearancePage,
}: TitleBarProps) {
  const isTauri = detectPlatform() === "tauri";
  const link = getBestLinkSummary(connected, status, machinePresence);

  const themeBadge =
    resolvedTheme === "light"
      ? "清透日间"
      : resolvedTheme === "warm-dark"
        ? "暖夜微光"
        : "深夜星蓝";

  const handleMinimize = async () => {
    const win = await getDesktopWindowApi();
    await win?.minimize();
  };

  const handleToggleMax = async () => {
    const win = await getDesktopWindowApi();
    await win?.toggleMaximize();
  };

  const handleCloseToTray = async () => {
    const win = await getDesktopWindowApi();
    await win?.close();
  };

  return (
    <header
      data-tauri-drag-region
      onDoubleClick={isTauri ? handleToggleMax : undefined}
      className="hidden md:flex items-center justify-between gap-3 px-3 pt-2.5 pb-1.5 shrink-0 select-none z-20"
    >
      {/* Left floating brand capsule */}
      <div
        data-tauri-drag-region
        className="glass-chrome flex items-center gap-2.5 px-3.5 py-1.5 rounded-full shrink-0"
      >
        <svg viewBox="0 0 36 36" className="w-5 h-5 shrink-0 pointer-events-none" aria-hidden="true">
          <path
            d="M7 13L9.5 5.5L15 10.2C16.8 9.6 19.2 9.6 21 10.2L26.5 5.5L29 13C30.8 15.2 32 18 32 21C32 27.6 25.8 32 18 32C10.2 32 4 27.6 4 21C4 18 5.2 15.2 7 13Z"
            fill="rgba(24, 34, 54, 0.88)"
            stroke="var(--accent)"
            strokeWidth="1.6"
          />
          <circle cx="14.2" cy="21" r="3.6" fill="none" stroke="#f8be6e" strokeWidth="2.3" />
          <circle cx="21.8" cy="21" r="3.6" fill="none" stroke="#66d6ff" strokeWidth="2.3" />
        </svg>
        <span className="font-semibold tracking-tight text-[13.5px] pointer-events-none">猫猫连线</span>
        <span className="text-[11.5px] opacity-65 font-medium pointer-events-none">CatLink</span>
      </div>

      {/* Right floating status & appearance capsules + window controls */}
      <div className="flex items-center gap-1.5 lg:gap-2 min-w-0 shrink">
        {isDnd && (
          <button
            type="button"
            onClick={onToggleDnd}
            className="glass-chrome spring-btn flex items-center gap-1 px-2.5 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer shrink-0"
            style={{ color: "#c4b5fd" }}
            title="全局勿扰中，点击恢复正常提醒"
          >
            <BellOff className="w-3.5 h-3.5 shrink-0" />
            <span>勿扰中</span>
          </button>
        )}

        <button
          type="button"
          onClick={onToggleCloudDrawer}
          className="glass-chrome spring-btn flex items-center gap-1.5 lg:gap-2 px-2.5 lg:px-3 py-1.5 rounded-full text-[11.5px] lg:text-[12px] font-medium cursor-pointer truncate max-w-[180px] lg:max-w-none"
          title={link.title}
        >
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{
              background:
                link.tone === "ok"
                  ? "var(--ok)"
                  : link.tone === "warn"
                    ? "var(--warn)"
                    : "var(--danger)",
              boxShadow: link.tone === "ok" ? "0 0 8px var(--ok)" : undefined,
            }}
          />
          <Radio className="w-3.5 h-3.5 opacity-75 shrink-0" />
          <span className="truncate">{link.text}</span>
        </button>

        <button
          type="button"
          onClick={onOpenAppearancePage}
          className="glass-chrome spring-btn flex items-center gap-1.5 px-2.5 lg:px-3 py-1.5 rounded-full text-[11.5px] lg:text-[12px] font-medium cursor-pointer shrink-0"
          title="打开全局外观、壁纸与实时预览实验室"
        >
          <Palette className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
          <span className="hidden sm:inline">{themeBadge}</span>
        </button>

        {isTauri && (
          <div className="glass-chrome flex items-center rounded-full px-1 py-0.5 ml-0.5 shrink-0">
            <button
              type="button"
              onClick={handleMinimize}
              aria-label="最小化"
              className="spring-btn p-1.5 rounded-full hover:bg-black/10 cursor-pointer"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={handleToggleMax}
              aria-label="最大化"
              className="spring-btn p-1.5 rounded-full hover:bg-black/10 cursor-pointer"
            >
              <Square className="w-3 h-3" />
            </button>
            <button
              type="button"
              onClick={handleCloseToTray}
              aria-label="隐藏到系统托盘"
              title="隐藏到托盘（保持极低内存后台收信）"
              className="spring-btn p-1.5 rounded-full hover:bg-red-500/80 hover:text-white cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
