import {
  ArrowRight,
  KeyRound,
  Laptop,
  QrCode,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import type { JSX } from "react";

export interface FriendOnboardingCardProps {
  onScanFriendCard: () => void;
  onPairMyComputer: () => void;
  onRestoreAccount: () => void;
  onOpenAddFriendInput?: () => void;
}

export function FriendOnboardingCard({
  onScanFriendCard,
  onPairMyComputer,
  onRestoreAccount,
  onOpenAddFriendInput,
}: FriendOnboardingCardProps): JSX.Element {
  return (
    <section className="glass-panel rounded-[26px] p-4 sm:p-6 space-y-4 min-w-0 overflow-hidden">
      {/* Header */}
      <div className="space-y-1.5 min-w-0">
        <div
          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold"
          style={{
            background: "var(--accent-soft)",
            color: "var(--accent)",
          }}
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0" />
          <span>欢迎来到猫猫连线</span>
        </div>
        <h2
          className="m-0 text-[17px] sm:text-[18px] font-bold tracking-tight break-words"
          style={{ color: "var(--text-primary)" }}
        >
          选择你的开启方式
        </h2>
        <p
          className="m-0 text-[12.5px] leading-relaxed break-words"
          style={{ color: "var(--text-secondary)" }}
        >
          无论是直接和朋友端到端加密聊天，还是接入自己的电脑与 AI 助手，都可以随时自由启用。
        </p>
      </div>

      {/* Three-Choice Adaptive Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 min-w-0">
        {/* Card 1: Primary Highlight - Friend Scan */}
        <div
          className="rounded-2xl p-4 flex flex-col justify-between gap-3.5 min-w-0 relative"
          style={{
            background:
              "linear-gradient(155deg, var(--accent-soft) 0%, rgba(var(--surface-rgb), 0.62) 100%)",
            border: "1.5px solid var(--accent)",
          }}
        >
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <div
                className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                <QrCode className="w-4 h-4" />
              </div>
              <span
                className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                免电脑直连
              </span>
            </div>
            <h3
              className="m-0 text-[14px] font-bold leading-snug break-words"
              style={{ color: "var(--text-primary)" }}
            >
              我是朋友：扫好友名片直接开聊
            </h3>
            <p
              className="m-0 text-[12px] leading-relaxed break-words"
              style={{ color: "var(--text-secondary)" }}
            >
              免电脑部署，扫一下朋友的好友名片二维码就能端到端加密聊天、发图发语音。
            </p>
          </div>

          <div className="space-y-1.5 min-w-0">
            <button
              type="button"
              onClick={onScanFriendCard}
              className="spring-btn w-full py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
              style={{
                background: "var(--accent)",
                color: "var(--accent-text)",
              }}
            >
              <span className="truncate">扫好友名片开聊</span>
              <ArrowRight className="w-3.5 h-3.5 shrink-0" />
            </button>
            {onOpenAddFriendInput && (
              <button
                type="button"
                onClick={onOpenAddFriendInput}
                className="spring-btn w-full py-1.5 px-3 rounded-full text-[11.5px] font-medium cursor-pointer"
                style={{
                  color: "var(--accent)",
                  background: "transparent",
                }}
              >
                或手动粘贴好友名片码
              </button>
            )}
          </div>
        </div>

        {/* Card 2: Pair Own Computer */}
        <div
          className="rounded-2xl p-4 flex flex-col justify-between gap-3.5 min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.56)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="space-y-2 min-w-0">
            <div
              className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.9)",
                color: "var(--accent)",
              }}
            >
              <Laptop className="w-4 h-4" />
            </div>
            <h3
              className="m-0 text-[14px] font-bold leading-snug break-words"
              style={{ color: "var(--text-primary)" }}
            >
              连接我自己的电脑
            </h3>
            <p
              className="m-0 text-[12px] leading-relaxed break-words"
              style={{ color: "var(--text-secondary)" }}
            >
              接入自己的 AI 对话、协作交流板、高刷远控与文件传输助手。
            </p>
          </div>

          <button
            type="button"
            onClick={onPairMyComputer}
            className="spring-btn w-full py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.86)",
              color: "var(--text-primary)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <span className="truncate">配对我的电脑</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" />
          </button>
        </div>

        {/* Card 3: Restore Existing Account */}
        <div
          className="rounded-2xl p-4 flex flex-col justify-between gap-3.5 min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.56)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="space-y-2 min-w-0">
            <div
              className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.9)",
                color: "var(--ok)",
              }}
            >
              <KeyRound className="w-4 h-4" />
            </div>
            <h3
              className="m-0 text-[14px] font-bold leading-snug break-words"
              style={{ color: "var(--text-primary)" }}
            >
              我已有账号：老设备迁移 / 应急恢复码
            </h3>
            <p
              className="m-0 text-[12px] leading-relaxed break-words"
              style={{ color: "var(--text-secondary)" }}
            >
              换新机或添设备时，扫码迁移或输入应急恢复码，一键迁入全部好友身份。
            </p>
          </div>

          <button
            type="button"
            onClick={onRestoreAccount}
            className="spring-btn w-full py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.86)",
              color: "var(--text-primary)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <span className="truncate">迁入已有账号</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" />
          </button>
        </div>
      </div>

      {/* Bottom Privacy Assurance */}
      <div
        className="rounded-2xl px-3.5 py-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed min-w-0"
        style={{
          background: "rgba(18, 184, 134, 0.10)",
          border: "1px solid rgba(18, 184, 134, 0.25)",
          color: "var(--text-secondary)",
        }}
      >
        <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
        <span className="min-w-0 break-words">
          <strong style={{ color: "var(--text-primary)" }}>客厅钥匙隔离保护：</strong>
          好友聊天与你的个人电脑通道彼此隔离，你的 AI 对话、电脑远控和文件传输助手不会对任何好友暴露。
        </span>
      </div>
    </section>
  );
}
