import { Cloud, Cpu, Monitor, RefreshCw, Smartphone, Sparkles, Wifi } from "lucide-react";
import type { GatewayStatusSnapshot } from "../api/types";
import { formatBytes } from "../utils/themeSchedule";

interface DevicesPageProps {
  connected: boolean;
  status: GatewayStatusSnapshot | null;
  onSyncNow: () => Promise<void>;
}

function formatMachineLabel(machineId?: string): string {
  if (!machineId) return "未连接";
  if (machineId === "development") return "开发机";
  if (machineId === "training") return "训练机";
  return machineId;
}

function formatNodeState(state: string): string {
  switch (state) {
    case "ACTIVE":
      return "在线";
    case "DRAINING":
      return "排空中";
    case "IDLE":
      return "待命";
    case "JOINING":
      return "接入中";
    case "RETIRED":
      return "已退场";
    default:
      return state;
  }
}

export function DevicesPage({ connected, status, onSyncNow }: DevicesPageProps) {
  return (
    <main
      className="catlink-mobile-page-fade flex-1 overflow-y-auto px-4 md:px-6 pb-28 md:pb-6"
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <div className="max-w-3xl mx-auto space-y-4">
        <div className="glass-panel rounded-[24px] p-5 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <h1 className="text-[17px] font-bold flex items-center gap-2">
              <Monitor className="w-5 h-5" style={{ color: "var(--accent)" }} />
              <span>我的设备、多云阵列与二期远控</span>
            </h1>
            <p className="text-[12px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
              实时查看开发机、训练机与双云 443 链路健康度；已为二期高刷原画远控与手机电脑协同预留统一设备底座。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void onSyncNow()}
            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] flex items-center gap-1.5 cursor-pointer shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>立即对账</span>
          </button>
        </div>

        {/* Active Machine & Cloud Topology */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[13px] font-semibold">在线设备与局域网快道</span>
            <span
              className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-full"
              style={{
                background: connected ? "rgba(18, 184, 134, 0.16)" : "rgba(229, 72, 77, 0.16)",
                color: connected ? "var(--ok)" : "var(--danger)",
              }}
            >
              {connected ? `Epoch ${status?.epoch ?? 1} · 实时在线` : "未连接网关"}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div
              className="p-3.5 rounded-2xl space-y-1.5"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[13px] flex items-center gap-1.5">
                  <Cpu className="w-4 h-4" style={{ color: "var(--accent)" }} />
                  <span>当前接入机 · {formatMachineLabel(status?.machine_id)}</span>
                </span>
                <span className="text-[11px] opacity-75">{connected ? "已认证" : "离线"}</span>
              </div>
              <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                订阅频道：{status?.subscribed_entities?.length ?? 0} 个 ｜ 90 天环库：
                {status?.ring_stats
                  ? `${status.ring_stats.envelopes} 条 / ${formatBytes(status.ring_stats.totalBytes)}`
                  : "-"}
              </div>
            </div>

            <div
              className="p-3.5 rounded-2xl space-y-1.5"
              style={{
                background: "rgba(var(--surface-rgb), 0.45)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[13px] flex items-center gap-1.5">
                  <Wifi className="w-4 h-4" style={{ color: "var(--ok)" }} />
                  <span>局域网加密快道</span>
                </span>
                <span className="text-[11px] font-semibold" style={{ color: "var(--ok)" }}>
                  {status?.lan_mesh?.enabled ? `:${status.lan_mesh.port ?? 19443}` : "异网自动切 443"}
                </span>
              </div>
              <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                已直连设备：{status?.lan_mesh?.connected_peers?.join("、") || "暂未检测到同网段设备"}
              </div>
            </div>
          </div>

          {/* Cloud nodes */}
          <div className="space-y-2 pt-1">
            <div className="text-[12px] font-medium opacity-80 flex items-center gap-1.5">
              <Cloud className="w-3.5 h-3.5" />
              <span>多云中转节点阵列（支持无感热插拔）</span>
            </div>
            {(status?.nodes || []).length === 0 ? (
              <div className="text-[12px] opacity-65 py-3">暂无已上报的云节点指标</div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {(status?.nodes || []).map((n) => (
                  <div
                    key={n.node_id}
                    className="p-3 rounded-2xl flex items-center justify-between"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.42)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div>
                      <div className="font-semibold text-[12.5px]">{n.node_id}</div>
                      <div className="text-[11px] opacity-70">
                        {formatNodeState(n.state)}
                        {n.high_bandwidth ? " · 443 满速通道" : ""}
                      </div>
                    </div>
                    <div className="text-right">
                      <div
                        className="text-[13px] font-bold tabular-nums"
                        style={{ color: n.state === "ACTIVE" ? "var(--ok)" : "var(--warn)" }}
                      >
                        {n.ewma_rtt_ms != null ? `${Math.round(n.ewma_rtt_ms)} ms` : "--"}
                      </div>
                      <div className="text-[10.5px] opacity-65">成功 {n.success_count ?? 0}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* Phase 2 Remote Desktop & Phone-PC Synergy Reserved Card */}
        <section
          className="glass-panel rounded-[24px] p-5 space-y-2.5"
          style={{ borderStyle: "dashed" }}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="flex items-center gap-2 font-bold text-[14px]">
              <Smartphone className="w-4 h-4" style={{ color: "var(--accent)" }} />
              <span>二期预留：高刷原画远控 & 手机电脑协同</span>
            </div>
            <span
              className="px-2.5 py-0.5 rounded-full text-[11px] font-medium flex items-center gap-1"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <Sparkles className="w-3 h-3" />
              <span>架构已预留</span>
            </span>
          </div>
          <p className="text-[12px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            设备永久身份号、局域网加密快道与双云 443 兜底底座已打通。二期将直接在此卡片内挂载 GPU 硬编解码高刷串流画面、手机端办公快捷键栏、双向剪贴板秒同步、隐私黑屏与虚拟屏一键切换，无需重装新应用。
          </p>
        </section>
      </div>
    </main>
  );
}
