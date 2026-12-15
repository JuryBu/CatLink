import {
  Bot,
  Check,
  Compass,
  Copy,
  ExternalLink,
  FileText,
  Layers,
  Lock,
  MessageSquarePlus,
  Network,
  Package,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { copyTextToClipboard, openExternalUrl } from "../../api/platform";
import { CAPABILITY_CATALOG, type CapabilityDisplayDescriptor } from "../../utils/agentProtocol";
import {
  GITHUB_AGENT_GUIDE_URL,
  GITHUB_CLOUD_ARRAY_GUIDE_URL,
  GITHUB_ECOSYSTEM_REPO_URL,
  buildAgentBootstrapPrompt,
  type AgentBootstrapMode,
  type FeedbackEnvironmentSummary,
} from "../../utils/offlineFeedback";

export interface SettingsAgentGuideSectionProps {
  env: FeedbackEnvironmentSummary;
  onOpenFeedbackModal: () => void;
  onRefreshCapabilities?: () => Promise<void> | void;
  onNotifyTip: (msg: string) => void;
}

const BOOTSTRAP_MODES: Array<{
  mode: AgentBootstrapMode;
  label: string;
  subtitle: string;
}> = [
  {
    mode: "integrate_agent",
    label: "接入本地桌面 Agent",
    subtitle: "Codex / AG / WSF / Claude Code 标准协议直连",
  },
  {
    mode: "cloud_array_join",
    label: "逻辑阵列选型与新朋友接入",
    subtitle: "凭 catlink://a1# 零成本安全接入逻辑阵列，或自租轻量云搭建专属阵列",
  },
  {
    mode: "setup_relay_cloud",
    label: "自建 443 云中继与配对",
    subtitle: "局域网直连、TLS 钉扎与 catlink://p2 配对",
  },
  {
    mode: "troubleshoot_readonly",
    label: "只读体检排障",
    subtitle: "先只读排查连通与能力声明，绝不擅改配置",
  },
];

export function SettingsAgentGuideSection({
  env,
  onOpenFeedbackModal,
  onRefreshCapabilities,
  onNotifyTip,
}: SettingsAgentGuideSectionProps): JSX.Element {
  const [promptMode, setPromptMode] = useState<AgentBootstrapMode>("integrate_agent");
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [refreshingCaps, setRefreshingCaps] = useState(false);

  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const promptPreview = useMemo(
    () => buildAgentBootstrapPrompt(promptMode, env),
    [env, promptMode]
  );

  const { agentCaps, ecosystemCaps, enabledCount } = useMemo(() => {
    const agent: CapabilityDisplayDescriptor[] = [];
    const ecosystem: CapabilityDisplayDescriptor[] = [];
    let enabled = 0;
    for (const item of CAPABILITY_CATALOG) {
      if (env.capabilities[item.key]) {
        enabled += 1;
      }
      if (item.category === "ecosystem") {
        ecosystem.push(item);
      } else {
        agent.push(item);
      }
    }
    return {
      agentCaps: agent,
      ecosystemCaps: ecosystem,
      enabledCount: enabled,
    };
  }, [env.capabilities]);

  const handleCopyBootstrapPrompt = async () => {
    const ok = await copyTextToClipboard(promptPreview);
    if (ok) {
      setCopiedPrompt(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedPrompt(false);
        copyTimerRef.current = null;
      }, 2200);
      onNotifyTip("已复制 Agent 引导提示词，直接发送给你的 AI 助手即可");
    } else {
      onNotifyTip("复制失败，请手动选中上方提示词文本进行复制");
    }
  };

  const handleOpenExternalDoc = async (url: string, label: string) => {
    const ok = await openExternalUrl(url);
    if (!ok) {
      onNotifyTip(`未能自动打开「${label}」，请检查默认浏览器设置`);
    }
  };

  const handleRefreshCaps = async () => {
    if (!onRefreshCapabilities || refreshingCaps) return;
    setRefreshingCaps(true);
    try {
      await onRefreshCapabilities();
      onNotifyTip("已重新探测当前网关开放协议能力");
    } catch (err) {
      const msg =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "重新探测能力失败，请检查网关连通状态";
      onNotifyTip(msg);
    } finally {
      setRefreshingCaps(false);
    }
  };

  const renderCapabilityGroup = (title: string, items: CapabilityDisplayDescriptor[]) => (
    <div className="space-y-2 min-w-0">
      <div className="flex items-center justify-between gap-2 px-0.5 min-w-0">
        <span
          className="text-[11.5px] font-semibold tracking-wide"
          style={{ color: "var(--text-secondary)" }}
        >
          {title}
        </span>
        <span
          className="text-[10.5px] tabular-nums"
          style={{ color: "var(--text-secondary)" }}
        >
          {items.filter((i) => Boolean(env.capabilities[i.key])).length}/{items.length} 已点亮
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
        {items.map((cap) => {
          const active = Boolean(env.capabilities[cap.key]);
          return (
            <div
              key={String(cap.key)}
              className="p-3 rounded-2xl space-y-1.5 min-w-0 box-border transition-colors"
              style={{
                background: active
                  ? "rgba(18, 184, 134, 0.08)"
                  : "rgba(var(--surface-rgb), 0.48)",
                border: active
                  ? "1px solid rgba(18, 184, 134, 0.28)"
                  : "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{
                      background: active ? "var(--ok)" : "var(--text-muted)",
                      boxShadow: active ? "0 0 8px rgba(18, 184, 134, 0.65)" : "none",
                    }}
                    aria-hidden="true"
                  />
                  <span className="text-[12.5px] font-semibold truncate">{cap.label}</span>
                </div>
                <span
                  className="px-2 py-[1px] rounded-full text-[10px] font-semibold shrink-0"
                  style={{
                    background: active
                      ? "rgba(18, 184, 134, 0.16)"
                      : "rgba(var(--surface-muted-rgb), 0.78)",
                    color: active ? "var(--ok)" : "var(--text-secondary)",
                  }}
                >
                  {active ? "已点亮" : "未声明"}
                </span>
              </div>

              <p
                className="text-[11.5px] leading-relaxed break-words"
                style={{ color: "var(--text-secondary)" }}
              >
                {cap.description}
              </p>

              <div
                className="font-mono text-[10px] opacity-65 truncate"
                style={{ color: "var(--text-secondary)" }}
                title={String(cap.key)}
              >
                {String(cap.key)}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <>
      {/* Card 1: Feedback & Offline Image-Compressed Bundle Entry */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-start gap-3 min-w-0">
          <span
            className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 shadow-xs"
            style={{
              background: "linear-gradient(135deg, var(--accent) 0%, #0ea5e9 100%)",
              color: "#ffffff",
            }}
          >
            <MessageSquarePlus className="w-5 h-5" />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <h2 className="text-[15px] font-bold tracking-tight">意见反馈与免外网图文回报</h2>
            <p className="text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              遇到问题、体验建议或 Agent 接入疑问，可直接本地打包脱敏图文 .zip 发 QQ / 微信，无外网环境也能畅通回报。
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenFeedbackModal}
          className="spring-btn w-full max-w-full px-4 py-3 rounded-2xl text-[13px] font-semibold flex items-center justify-center gap-2 cursor-pointer shadow-sm"
          style={{
            background: "linear-gradient(135deg, var(--accent) 0%, #0ea5e9 100%)",
            color: "#ffffff",
          }}
        >
          <Package className="w-4 h-4 shrink-0" />
          <span className="break-words text-center">
            打开意见反馈中心（支持离线压图打包 / GitHub）
          </span>
        </button>

        <div className="flex flex-wrap gap-2 pt-1 border-t border-[var(--border-subtle)]">
          <span
            className="inline-flex items-center gap-1.5 max-w-full px-3 py-1 rounded-full text-[11px] font-semibold"
            style={{
              background: "rgba(18, 184, 134, 0.13)",
              color: "var(--ok)",
              border: "1px solid rgba(18, 184, 134, 0.25)",
            }}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="break-words">本地严滤脱敏 · 零私密上传</span>
          </span>
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium"
            style={{
              background: "rgba(var(--surface-rgb), 0.52)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <Sparkles className="w-3 h-3 shrink-0" style={{ color: "var(--accent)" }} />
            <span>截图自动省流压至 ≤ 260 KB</span>
          </span>
          <span
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium"
            style={{
              background: "rgba(var(--surface-rgb), 0.52)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-secondary)",
            }}
          >
            <Lock className="w-3 h-3 shrink-0" style={{ color: "var(--accent)" }} />
            <span>严滤令牌、IP 与聊天正文</span>
          </span>
        </div>
      </section>

      {/* Card 2: One-Click Agent Bootstrap Prompt */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3.5 min-w-0">
        <div className="flex items-start justify-between gap-2 flex-wrap min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <Bot className="w-4.5 h-4.5 shrink-0" style={{ color: "var(--accent)" }} />
            <h3 className="text-[14px] font-bold truncate">一键复制 Agent 引导提示词</h3>
          </div>
          <span
            className="px-2.5 py-0.5 rounded-full text-[10.5px] font-semibold shrink-0"
            style={{
              background: "var(--accent-soft)",
              color: "var(--accent-strong)",
            }}
          >
            Bootstrap Prompt
          </span>
        </div>

        {/* Highlight notice: zero fork / rebuild needed */}
        <div
          className="px-3 py-2 rounded-2xl flex items-start gap-2 text-[11.5px] leading-snug"
          style={{
            background: "var(--accent-soft)",
            border: "1px solid rgba(47, 155, 244, 0.28)",
            color: "var(--text-primary)",
          }}
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--accent-strong)" }} />
          <span className="break-words">
            无需 fork 或重编客户端，标准协议直连即可自动点亮全部高级能力
          </span>
        </div>

        {/* 3-mode segmented capsules */}
        <div className="flex flex-wrap gap-1.5 min-w-0">
          {BOOTSTRAP_MODES.map((item) => {
            const active = promptMode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                onClick={() => setPromptMode(item.mode)}
                title={item.subtitle}
                className="spring-btn max-w-full px-3 py-1.5 rounded-full text-[11.5px] font-semibold cursor-pointer"
                style={{
                  background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.56)",
                  color: active ? "var(--accent-text)" : "var(--text-secondary)",
                  border: active ? "1px solid var(--accent)" : "1px solid var(--border-subtle)",
                }}
              >
                <span className="break-words">{item.label}</span>
              </button>
            );
          })}
        </div>

        {/* Live prompt preview box */}
        <div
          className="rounded-2xl p-3 max-h-56 overflow-y-auto overflow-x-hidden box-border"
          style={{
            background: "rgba(var(--surface-rgb), 0.60)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <pre
            className="m-0 font-mono text-[11px] sm:text-[11.5px] leading-relaxed whitespace-pre-wrap break-all sm:break-words selectable-text"
            style={{ color: "var(--text-primary)" }}
          >
            {promptPreview}
          </pre>
        </div>

        {/* Copy & Open Guide buttons */}
        <div className="flex flex-wrap items-stretch sm:items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => void handleCopyBootstrapPrompt()}
            className="spring-btn flex-1 min-w-[200px] px-4 py-2.5 rounded-full text-[12.5px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            {copiedPrompt ? (
              <Check className="w-4 h-4 shrink-0" />
            ) : (
              <Copy className="w-4 h-4 shrink-0" />
            )}
            <span className="truncate">
              {copiedPrompt ? "已复制提示词" : "一键复制给你的 AI 助手"}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              void handleOpenExternalDoc(
                GITHUB_CLOUD_ARRAY_GUIDE_URL,
                "云端阵列选型与亲友接入指南"
              )
            }
            className="glass-chrome spring-btn min-w-0 px-3.5 py-2.5 rounded-full text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
            style={{ color: "var(--accent-strong)" }}
          >
            <FileText className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">云端阵列与亲友指南</span>
            <ExternalLink className="w-3 h-3 shrink-0" />
          </button>

          <button
            type="button"
            onClick={() => void handleOpenExternalDoc(GITHUB_AGENT_GUIDE_URL, "AGENT_GUIDE.md 接入指南")}
            className="glass-chrome spring-btn min-w-0 px-3.5 py-2.5 rounded-full text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
            style={{ color: "var(--accent-strong)" }}
          >
            <FileText className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">AGENT_GUIDE.md</span>
            <ExternalLink className="w-3 h-3 shrink-0" />
          </button>
        </div>
      </section>

      {/* Card 3: Gateway Open Protocol Capability Self-Check Matrix */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-4 min-w-0">
        <div className="flex items-start sm:items-center justify-between gap-2.5 flex-wrap min-w-0">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <Compass className="w-4.5 h-4.5 shrink-0" style={{ color: "var(--accent)" }} />
              <h3 className="text-[14px] font-bold">当前网关开放协议能力自检</h3>
              <span
                className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold tabular-nums shrink-0"
                style={{
                  background: enabledCount > 0 ? "rgba(18, 184, 134, 0.14)" : "rgba(var(--surface-muted-rgb), 0.78)",
                  color: enabledCount > 0 ? "var(--ok)" : "var(--text-secondary)",
                }}
              >
                {enabledCount} / {CAPABILITY_CATALOG.length} 已点亮
              </span>
            </div>
            <div
              className="text-[11.5px] flex items-center gap-1.5 flex-wrap"
              style={{ color: "var(--text-secondary)" }}
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ background: env.connected ? "var(--ok)" : "var(--warn)" }}
              />
              <span>{env.connected ? "网关在线" : "网关未连接"}</span>
              {env.bridgeName && (
                <span className="truncate max-w-[200px]">
                  · {env.bridgeName}
                  {env.bridgeVersion ? ` ${env.bridgeVersion}` : ""}
                </span>
              )}
            </div>
          </div>

          {onRefreshCapabilities && (
            <button
              type="button"
              disabled={refreshingCaps}
              onClick={() => void handleRefreshCaps()}
              className="glass-chrome spring-btn px-3.5 py-1.5 rounded-full text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-55"
              style={{ color: "var(--accent-strong)" }}
            >
              <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${refreshingCaps ? "animate-spin" : ""}`} />
              <span>{refreshingCaps ? "探测中…" : "重新探测"}</span>
            </button>
          )}
        </div>

        <div className="space-y-4 min-w-0">
          {renderCapabilityGroup("桌面 Agent 扩展能力", agentCaps)}
          {renderCapabilityGroup("多机生态能力", ecosystemCaps)}
        </div>
      </section>

      {/* Card 4: Security Red Lines & Open-Source Communication Core Ecosystem */}
      <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-3.5 min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <Layers className="w-4.5 h-4.5 shrink-0" style={{ color: "var(--accent)" }} />
          <h3 className="text-[14px] font-bold">安全红线与开源交流核心生态</h3>
        </div>

        {/* Security red lines box */}
        <div
          className="p-3.5 rounded-2xl space-y-2 min-w-0"
          style={{
            background: "rgba(229, 153, 24, 0.10)",
            border: "1px solid rgba(229, 153, 24, 0.30)",
          }}
        >
          <div
            className="flex items-center gap-1.5 text-[12.5px] font-semibold"
            style={{ color: "var(--warn)" }}
          >
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>接入安全红线</span>
          </div>
          <ul
            className="m-0 pl-4 space-y-1.5 text-[11.5px] leading-relaxed list-disc break-words"
            style={{ color: "var(--text-primary)" }}
          >
            <li>
              <strong>只走本机受控回环入口</strong>：所有本地桥接仅对接宿主官方本机回环入口（
              <code className="font-mono text-[11px]">127.0.0.1</code> + 随机 Bearer Token），严禁云端反代、抓包拦截或提取官方登录 Cookie。
            </li>
            <li>
              <strong>零泄密与 Fail-Closed 重试</strong>：严禁回显或外传配对码、令牌与本机隐私路径；发送超时标为未知并查回执，杜绝盲目重发。
            </li>
          </ul>
        </div>

        {/* Open-source ecosystem recommendation box */}
        <div
          className="p-3.5 rounded-2xl space-y-3 min-w-0"
          style={{
            background:
              "linear-gradient(135deg, rgba(47, 155, 244, 0.10) 0%, rgba(18, 184, 134, 0.08) 100%)",
            border: "1px solid rgba(47, 155, 244, 0.28)",
          }}
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <span
              className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <Network className="w-4.5 h-4.5" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[13px] font-bold break-all">
                  JuryBu/MCP-SKILL-RULES_packages
                </span>
                <span
                  className="px-2 py-[1px] rounded-full text-[10px] font-semibold shrink-0"
                  style={{
                    background: "rgba(18, 184, 134, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  开源推荐
                </span>
              </div>
              <p
                className="text-[11.5px] leading-relaxed break-words"
                style={{ color: "var(--text-secondary)" }}
              >
                搭配开源交流核心可一步解锁多宿主跨机协同、协作交流板、事件引擎、离线兜底路由与五段投递追踪，让桌面与手机端无缝协同。
              </p>
            </div>
          </div>

          <div className="flex items-center justify-end">
            <button
              type="button"
              onClick={() =>
                void handleOpenExternalDoc(
                  GITHUB_ECOSYSTEM_REPO_URL,
                  "开源交流核心生态仓库"
                )
              }
              className="spring-btn max-w-full px-4 py-2 rounded-full text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <span className="truncate">查看开源交流核心生态</span>
              <ExternalLink className="w-3.5 h-3.5 shrink-0" />
            </button>
          </div>
        </div>
      </section>
    </>
  );
}
