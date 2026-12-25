import { AlertCircle, Power, RefreshCw, ShieldCheck } from "lucide-react";
import type { DesktopAutostartStatus } from "../../api/platform";

interface DesktopAutostartCardProps {
  status: DesktopAutostartStatus | null;
  loading?: boolean;
  saving?: boolean;
  error?: string | null;
  prelogonRescueInstalled?: boolean | null;
  onToggleEnabled: (nextEnabled: boolean) => void;
  onToggleMinimized: (nextMinimized: boolean) => void;
  onSyncCurrentPath: () => void;
  onRetryLoad?: () => void;
}

function MiniToggle({
  checked,
  disabled,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative w-11 h-6 rounded-full transition-colors cursor-pointer shrink-0 disabled:opacity-50"
      style={{
        background: checked ? "var(--accent)" : "rgba(var(--surface-rgb), 0.72)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <span
        className="absolute top-0.5 w-4.5 h-4.5 rounded-full bg-white shadow transition-transform"
        style={{
          left: checked ? "calc(100% - 20px)" : "2px",
        }}
      />
    </button>
  );
}

export function DesktopAutostartCard({
  status,
  loading = false,
  saving = false,
  error = null,
  prelogonRescueInstalled = null,
  onToggleEnabled,
  onToggleMinimized,
  onSyncCurrentPath,
  onRetryLoad,
}: DesktopAutostartCardProps) {
  if (status && !status.supported) return null;

  const readError = status?.error?.trim() || null;
  const activeError = (error && error.trim()) || readError;
  const enabled = Boolean(status?.enabled && !readError);
  const startMinimized = status ? status.start_minimized : true;
  const pathStale = Boolean(status && enabled && !status.path_matches_current);

  return (
    <div
      className="p-3.5 rounded-2xl space-y-3"
      style={{
        background: "rgba(var(--surface-rgb), 0.45)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-0.5 min-w-0">
          <div className="font-semibold text-[12.5px] flex items-center gap-1.5 flex-wrap">
            <Power className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
            <span>允许电脑开机自启动</span>
            {prelogonRescueInstalled ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                style={{
                  background: "rgba(18, 184, 134, 0.14)",
                  color: "var(--ok)",
                  border: "1px solid rgba(18, 184, 134, 0.3)",
                }}
                title="本机后台网桥已配置开机锁屏前救援模式，重启停在输密码界面时也能免第三方工具直接远控解锁"
              >
                <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                <span>锁屏前远控救援已就绪</span>
              </span>
            ) : null}
          </div>
          <div className="text-[11.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            {loading && !status
              ? "正在读取本机开机启动项状态…"
              : readError
                ? "暂未能读取本机开机启动项状态，可点击下方重试"
                : enabled
                  ? startMinimized
                    ? "已开启：登录 Windows 桌面后自动在右下角托盘静默运行，随时点击托盘或双击图标展开"
                    : "已开启：登录 Windows 桌面后自动打开猫猫连线主窗口"
                  : "关闭时每次重启电脑需手动打开猫猫连线；开启后仅写入当前用户启动项，不弹管理员权限框"}
          </div>
        </div>
        <MiniToggle
          checked={enabled}
          disabled={loading || saving || !status || Boolean(readError)}
          onChange={onToggleEnabled}
          ariaLabel="允许电脑开机自启动"
        />
      </div>

      {activeError ? (
        <div
          className="p-2.5 rounded-xl flex items-center justify-between gap-2.5 flex-wrap text-[11.5px]"
          style={{
            background: "rgba(229, 72, 77, 0.12)",
            border: "1px solid rgba(229, 72, 77, 0.32)",
            color: "var(--danger)",
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="break-words">{activeError}</span>
          </div>
          {readError && onRetryLoad ? (
            <button
              type="button"
              disabled={loading || saving}
              onClick={onRetryLoad}
              className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-60"
              style={{ color: "var(--accent-strong)" }}
            >
              <RefreshCw className={loading ? "w-3 h-3 animate-spin" : "w-3 h-3"} />
              <span>重试读取</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {enabled ? (
        <div
          className="pt-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between gap-3"
        >
          <div className="space-y-0.5 min-w-0">
            <div className="text-[12px] font-medium">开机时静默缩入右下角托盘</div>
            <div className="text-[11px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              开机自启时不弹出主窗口打扰，后台保持消息提醒与多机同步
            </div>
          </div>
          <MiniToggle
            checked={startMinimized}
            disabled={loading || saving}
            onChange={onToggleMinimized}
            ariaLabel="开机时静默缩入右下角托盘"
          />
        </div>
      ) : null}

      {pathStale ? (
        <div
          className="p-2.5 rounded-xl flex items-center justify-between gap-2.5 flex-wrap text-[11.5px]"
          style={{
            background: "rgba(245, 158, 11, 0.14)",
            border: "1px solid rgba(245, 158, 11, 0.32)",
            color: "var(--text-primary)",
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />
            <span className="break-words">
              检测到开机启动项仍指向旧目录，建议同步到当前程序位置。
            </span>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onSyncCurrentPath}
            className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-60"
            style={{ color: "var(--accent-strong)" }}
          >
            <RefreshCw className={saving ? "w-3 h-3 animate-spin" : "w-3 h-3"} />
            <span>同步到当前位置</span>
          </button>
        </div>
      ) : null}

      {prelogonRescueInstalled ? (
        <div className="text-[11px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
          本机同时已开启锁屏前远控救援：就算异常重启停在 Windows 输密码界面，手机或其他电脑也能直接经猫猫连线远控进入输密码，无需再借第三方软件过渡。
        </div>
      ) : null}
    </div>
  );
}
