import {
  Check,
  Copy,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../../api/platform";
import { redactSocialSecretsInText } from "../../social/cardUri";
import type { CatLinkSocialClient } from "../../social/socialClient";
import type {
  SocialFriendCardPayload,
  SocialIdentityProfile,
} from "../../social/socialTypes";
import { formatSyncDateTime } from "../../utils/dateFormat";
import { PairingQrSvg } from "../PairingQrModal";

export interface FriendCardModalProps {
  open: boolean;
  identity: SocialIdentityProfile | null;
  socialClient: CatLinkSocialClient;
  onClose: () => void;
  onIdentityUpdated?: (profile: SocialIdentityProfile) => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document === "undefined") return false;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function isGatewayUpgradeError(rawMsg: string): boolean {
  const lower = rawMsg.toLowerCase();
  return (
    lower.includes("404") ||
    lower.includes("not found") ||
    lower.includes("尚未初始化本地社交引擎") ||
    lower.includes("unsupported")
  );
}

function formatFriendlyError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "操作失败");
  if (isGatewayUpgradeError(raw)) {
    return "升级本机网关至 v2.0.0 后即可生成好友名片";
  }
  return redactSocialSecretsInText(raw) || "暂时无法生成好友名片，请稍后重试";
}

export function FriendCardModal({
  open,
  identity,
  socialClient,
  onClose,
  onIdentityUpdated,
}: FriendCardModalProps): JSX.Element | null {
  const [localIdentity, setLocalIdentity] = useState<SocialIdentityProfile | null>(identity);
  const [backendSupported, setBackendSupported] = useState<boolean>(true);
  const [checkingSupport, setCheckingSupport] = useState<boolean>(false);
  const [reusable, setReusable] = useState<boolean>(false);
  const [card, setCard] = useState<SocialFriendCardPayload | null>(null);
  const [loadingCard, setLoadingCard] = useState<boolean>(false);
  const [cardError, setCardError] = useState<string | null>(null);

  const [initNickname, setInitNickname] = useState<string>("");
  const [initializing, setInitializing] = useState<boolean>(false);
  const [initError, setInitError] = useState<string | null>(null);

  const [copiedCard, setCopiedCard] = useState<boolean>(false);
  const [copiedSafety, setCopiedSafety] = useState<boolean>(false);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const copyCardTimerRef = useRef<number | null>(null);
  const copySafetyTimerRef = useRef<number | null>(null);
  const reqSeqRef = useRef<number>(0);

  useEffect(() => {
    setLocalIdentity(identity);
    if (identity) {
      setBackendSupported(true);
    }
  }, [identity]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(35)) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 35);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyCardTimerRef.current !== null) window.clearTimeout(copyCardTimerRef.current);
      if (copySafetyTimerRef.current !== null) window.clearTimeout(copySafetyTimerRef.current);
    };
  }, []);

  const effectiveIdentity = localIdentity ?? identity;
  const isInitialized = Boolean(effectiveIdentity?.initialized);

  const probeIdentityIfNeeded = useCallback(async () => {
    setCheckingSupport(true);
    setCardError(null);
    try {
      const res = await socialClient.getIdentity();
      setBackendSupported(res.supported);
      if (res.supported && res.profile) {
        setLocalIdentity(res.profile);
        if (res.profile.initialized) {
          onIdentityUpdated?.(res.profile);
        }
      }
    } finally {
      setCheckingSupport(false);
    }
  }, [socialClient, onIdentityUpdated]);

  useEffect(() => {
    if (!open) return;
    if (!identity) {
      void probeIdentityIfNeeded();
    }
  }, [open, identity, probeIdentityIfNeeded]);

  const loadFriendCard = useCallback(
    async (opts: { reusable: boolean; rotate?: boolean }) => {
      const seq = ++reqSeqRef.current;
      setLoadingCard(true);
      setCardError(null);
      try {
        const res = await socialClient.createFriendCard({
          reusable: opts.reusable,
          include_admission: true,
          ttl_hours: opts.reusable ? 168 : 24,
          max_uses: opts.reusable ? 20 : 1,
          ...(opts.rotate ? { rotate: true } : {}),
        });
        if (reqSeqRef.current !== seq) return;
        setCard(res);
        setBackendSupported(true);
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        const raw = err instanceof Error ? err.message : String(err || "");
        if (isGatewayUpgradeError(raw)) {
          setBackendSupported(false);
        }
        setCardError(formatFriendlyError(err));
      } finally {
        if (reqSeqRef.current === seq) {
          setLoadingCard(false);
        }
      }
    },
    [socialClient]
  );

  useEffect(() => {
    if (!open || !isInitialized) return;
    void loadFriendCard({ reusable });
  }, [open, isInitialized, reusable, loadFriendCard]);

  const handleInitIdentity = useCallback(async () => {
    const trimmed = initNickname.trim();
    if (!trimmed) {
      setInitError("请先填写好友看到你的昵称");
      return;
    }
    setInitializing(true);
    setInitError(null);
    try {
      const created = await socialClient.initLocalIdentity(trimmed);
      setLocalIdentity(created);
      setBackendSupported(true);
      onIdentityUpdated?.(created);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err || "");
      if (isGatewayUpgradeError(raw)) {
        setBackendSupported(false);
      }
      setInitError(formatFriendlyError(err));
    } finally {
      setInitializing(false);
    }
  }, [initNickname, socialClient, onIdentityUpdated]);

  const handleCopyCardUri = useCallback(async () => {
    if (!card?.uri) return;
    const ok = await copyTextSafe(card.uri);
    if (ok) {
      setCopiedCard(true);
      if (copyCardTimerRef.current !== null) window.clearTimeout(copyCardTimerRef.current);
      copyCardTimerRef.current = window.setTimeout(() => {
        setCopiedCard(false);
        copyCardTimerRef.current = null;
      }, 1800);
    }
  }, [card?.uri]);

  const handleCopySafetyCode = useCallback(async (code: string) => {
    if (!code) return;
    const ok = await copyTextSafe(code);
    if (ok) {
      setCopiedSafety(true);
      if (copySafetyTimerRef.current !== null) window.clearTimeout(copySafetyTimerRef.current);
      copySafetyTimerRef.current = window.setTimeout(() => {
        setCopiedSafety(false);
        copySafetyTimerRef.current = null;
      }, 1600);
    }
  }, []);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const displayName = card?.display_name || effectiveIdentity?.display_name || "我的名片";
  const safetyCode = card?.safety_code || effectiveIdentity?.safety_code || "";
  const avatarInitial = Array.from(displayName.trim())[0] || "友";

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/70 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="我的好友名片"
        className="anim-pop glass-panel w-full max-w-[396px] max-h-[92dvh] overflow-y-auto overflow-x-hidden rounded-[26px] p-4 sm:p-5 flex flex-col gap-3.5 shadow-2xl min-w-0"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.96)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <QrCode className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold truncate m-0">我的好友名片</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭好友名片弹窗"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-75 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.78)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Uninitialized or Upgrade Required States */}
        {checkingSupport ? (
          <div
            className="rounded-2xl p-6 flex flex-col items-center justify-center gap-2 text-center"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.56)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <RefreshCw className="w-5 h-5 animate-spin" style={{ color: "var(--accent)" }} />
            <p className="m-0 text-[12.5px]" style={{ color: "var(--text-secondary)" }}>
              正在检查你的电子身份证状态…
            </p>
          </div>
        ) : !backendSupported ? (
          <div className="space-y-3 min-w-0">
            <div
              className="rounded-2xl p-4 space-y-2 text-left"
              style={{
                background: "rgba(229, 153, 24, 0.12)",
                border: "1px solid rgba(229, 153, 24, 0.30)",
              }}
            >
              <div className="text-[13px] font-semibold" style={{ color: "var(--warn)" }}>
                升级本机网关后即可使用好友名片
              </div>
              <p className="m-0 text-[12px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
                当前连接的网关暂不支持好友加密聊天功能。升级本机网关至 v2.0.0 后即可创建电子身份证并生成好友名片。
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void probeIdentityIfNeeded()}
                className="spring-btn flex-1 min-w-0 py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                <span>重新检测</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="spring-btn px-4 py-2.5 rounded-full text-[12.5px] font-medium cursor-pointer shrink-0"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.78)",
                  color: "var(--text-primary)",
                }}
              >
                先关闭
              </button>
            </div>
          </div>
        ) : !isInitialized ? (
          <div className="space-y-3 min-w-0">
            <div
              className="rounded-2xl p-4 space-y-2.5 text-left"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.58)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-center gap-1.5 text-[13.5px] font-semibold">
                <UserPlus className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                <span>先创建我的电子身份证</span>
              </div>
              <p className="m-0 text-[12px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                创建后会自动生成专属安全核验码与好友名片二维码，方便朋友扫码直接和你端到端加密聊天。
              </p>
              <div className="space-y-1.5 pt-1">
                <label className="block text-[11.5px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  好友看到的昵称
                </label>
                <input
                  type="text"
                  maxLength={32}
                  value={initNickname}
                  onChange={(e) => {
                    setInitNickname(e.target.value);
                    if (initError) setInitError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleInitIdentity();
                    }
                  }}
                  placeholder="例如：林晚、小猫"
                  className="selectable-text w-full px-3 py-2 rounded-xl text-[13px] outline-none"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.78)",
                    border: "1px solid var(--border-subtle)",
                    color: "var(--text-primary)",
                  }}
                />
              </div>
              {initError && (
                <div
                  className="rounded-xl px-3 py-2 text-[11.5px] break-words"
                  style={{
                    background: "rgba(229, 72, 77, 0.12)",
                    color: "var(--danger)",
                  }}
                >
                  {initError}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={initializing || !initNickname.trim()}
                onClick={() => void handleInitIdentity()}
                className="spring-btn flex-1 min-w-0 py-2.5 px-4 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                {initializing ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                )}
                <span className="truncate">{initializing ? "正在创建…" : "一键创建并生成名片"}</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Identity Summary Strip */}
            <div
              className="rounded-2xl px-3.5 py-2.5 flex items-center gap-3 min-w-0"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.56)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {effectiveIdentity?.avatar_url &&
              /^data:image\/(png|jpe?g|webp|gif|avif);base64,/i.test(effectiveIdentity.avatar_url) ? (
                <img
                  src={effectiveIdentity.avatar_url}
                  alt={displayName}
                  className="w-10 h-10 rounded-full object-cover shrink-0 border border-[var(--border-subtle)]"
                />
              ) : (
                <div
                  className="w-10 h-10 rounded-full flex items-center justify-center text-[15px] font-bold shrink-0"
                  style={{
                    background: "var(--accent-soft)",
                    color: "var(--accent)",
                  }}
                >
                  {avatarInitial}
                </div>
              )}
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold truncate">{displayName}</div>
                {safetyCode && (
                  <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                    <span className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                      安全核验码
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopySafetyCode(safetyCode)}
                      title="点击复制安全核验码"
                      className="selectable-text inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-mono text-[11.5px] font-semibold cursor-pointer"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.72)",
                        color: "var(--text-primary)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <span>{safetyCode}</span>
                      {copiedSafety ? (
                        <Check className="w-3 h-3 shrink-0" style={{ color: "var(--ok)" }} />
                      ) : (
                        <Copy className="w-3 h-3 shrink-0 opacity-60" />
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Card Type Switcher */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
              <button
                type="button"
                onClick={() => setReusable(false)}
                className="spring-btn rounded-2xl px-3 py-2 text-left cursor-pointer min-w-0"
                style={{
                  background: !reusable ? "var(--accent-soft)" : "rgba(var(--surface-muted-rgb), 0.48)",
                  border: !reusable ? "1.5px solid var(--accent)" : "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center gap-1.5 text-[12px] font-semibold min-w-0">
                  <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: !reusable ? "var(--accent)" : "var(--text-secondary)" }} />
                  <span className="truncate">一人一码（推荐）</span>
                </div>
                <div className="text-[10.5px] mt-0.5 leading-snug" style={{ color: "var(--text-secondary)" }}>
                  24 小时有效，防转发扩散
                </div>
              </button>

              <button
                type="button"
                onClick={() => setReusable(true)}
                className="spring-btn rounded-2xl px-3 py-2 text-left cursor-pointer min-w-0"
                style={{
                  background: reusable ? "var(--accent-soft)" : "rgba(var(--surface-muted-rgb), 0.48)",
                  border: reusable ? "1.5px solid var(--accent)" : "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center gap-1.5 text-[12px] font-semibold min-w-0">
                  <Users className="w-3.5 h-3.5 shrink-0" style={{ color: reusable ? "var(--accent)" : "var(--text-secondary)" }} />
                  <span className="truncate">多人可扫名片</span>
                </div>
                <div className="text-[10.5px] mt-0.5 leading-snug" style={{ color: "var(--text-secondary)" }}>
                  7 天有效，适合当面群发
                </div>
              </button>
            </div>

            {/* QR Display Area */}
            <div className="flex flex-col items-center gap-2 py-0.5 min-w-0">
              {loadingCard && !card ? (
                <div
                  className="w-[216px] h-[216px] max-w-full rounded-[20px] flex flex-col items-center justify-center gap-2"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.6)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <RefreshCw className="w-5 h-5 animate-spin" style={{ color: "var(--accent)" }} />
                  <span className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                    正在生成加密好友名片…
                  </span>
                </div>
              ) : cardError ? (
                <div
                  className="w-full rounded-2xl p-4 text-center space-y-2"
                  style={{
                    background: "rgba(229, 72, 77, 0.11)",
                    border: "1px solid rgba(229, 72, 77, 0.26)",
                  }}
                >
                  <div className="text-[12.5px] font-medium break-words" style={{ color: "var(--danger)" }}>
                    {cardError}
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadFriendCard({ reusable })}
                    className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold cursor-pointer"
                    style={{
                      background: "var(--accent)",
                      color: "var(--accent-text)",
                    }}
                  >
                    重新生成
                  </button>
                </div>
              ) : card ? (
                <>
                  <div className={`relative transition-opacity ${loadingCard ? "opacity-60" : "opacity-100"}`}>
                    <PairingQrSvg
                      value={card.uri}
                      size={212}
                      ecc="L"
                      border={2}
                      ariaLabel="猫猫连线好友名片二维码"
                    />
                  </div>
                  <div
                    className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-[11px]"
                    style={{ color: "var(--text-secondary)" }}
                  >
                    {card.expires_at_ms > 0 && (
                      <span>有效期至 {formatSyncDateTime(card.expires_at_ms)}</span>
                    )}
                    {card.has_admission && (
                      <span
                        className="inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-medium"
                        style={{
                          background: "rgba(18, 184, 134, 0.14)",
                          color: "var(--ok)",
                        }}
                      >
                        朋友无需电脑即可直连
                      </span>
                    )}
                  </div>
                </>
              ) : null}
            </div>

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={loadingCard}
                onClick={() => void loadFriendCard({ reusable, rotate: true })}
                className="spring-btn flex-1 min-w-[128px] py-2.5 px-3 rounded-full text-[12.5px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45"
                style={{
                  background: "rgba(var(--surface-muted-rgb), 0.82)",
                  color: "var(--text-primary)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${loadingCard ? "animate-spin" : ""}`} />
                <span className="truncate">换一张新名片</span>
              </button>
              <button
                type="button"
                disabled={!card?.uri || loadingCard}
                onClick={() => void handleCopyCardUri()}
                className="spring-btn flex-1 min-w-[128px] py-2.5 px-3 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-45 shadow-sm"
                style={{
                  background: "var(--accent)",
                  color: "var(--accent-text)",
                }}
              >
                {copiedCard ? <Check className="w-4 h-4 shrink-0" /> : <Copy className="w-4 h-4 shrink-0" />}
                <span className="truncate">{copiedCard ? "已复制名片码" : "复制名片码"}</span>
              </button>
            </div>
          </>
        )}

        {/* Living Room Key Isolation Notice */}
        <div
          className="rounded-2xl px-3 py-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed min-w-0"
          style={{
            background: "rgba(18, 184, 134, 0.11)",
            border: "1px solid rgba(18, 184, 134, 0.28)",
            color: "var(--text-secondary)",
          }}
        >
          <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
          <span className="min-w-0 break-words">
            <strong style={{ color: "var(--text-primary)" }}>客厅钥匙隔离：</strong>
            朋友扫这张名片就能和你端到端加密私聊，完全看不到你的 AI 对话、电脑远控和文件传输助手。
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
}
