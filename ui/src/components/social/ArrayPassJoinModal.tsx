import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ClipboardPaste,
  Cloud,
  KeyRound,
  Loader2,
  Lock,
  Monitor,
  ShieldCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import {
  hasCatLinkBackHandlerAbove,
  readNativeClipboardText,
  registerCatLinkBackHandler,
} from "../../api/platform";
import {
  parseArrayPassUriPreview,
  translateArrayErrorMessage,
} from "../../social/arrayPassUri";
import type { ArrayPassInspectResult, ArraySummaryInfo } from "../../social/arrayTypes";
import { classifyCatLinkUri, redactSocialSecretsInText } from "../../social/cardUri";
import type { CatLinkLogicalArrayClient } from "../../social/logicalArrayClient";
import { formatSyncDateTime } from "../../utils/dateFormat";
import { formatBytes } from "../../utils/themeSchedule";

export interface ArrayPassJoinModalProps {
  open: boolean;
  initialUri?: string;
  arrayClient: CatLinkLogicalArrayClient;
  onClose: () => void;
  onOpenScanner?: () => void;
  onJoined: (summary: ArraySummaryInfo) => void;
}

export function ArrayPassJoinModal({
  open,
  initialUri,
  arrayClient,
  onClose,
  onOpenScanner,
  onJoined,
}: ArrayPassJoinModalProps): JSX.Element | null {
  const [uriInput, setUriInput] = useState<string>(initialUri ?? "");
  const [inspecting, setInspecting] = useState<boolean>(false);
  const [inspectResult, setInspectResult] = useState<ArrayPassInspectResult | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [clipboardHint, setClipboardHint] = useState<string | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setUriInput(initialUri ?? "");
    setInspectResult(null);
    setSubmitError(null);
    setClipboardHint(null);
  }, [open, initialUri]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(36)) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 36);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [open]);

  const trimmedUri = uriInput.trim();
  const localPreview = useMemo(() => {
    if (!trimmedUri) return null;
    return parseArrayPassUriPreview(trimmedUri);
  }, [trimmedUri]);

  const wrongKindHint = useMemo(() => {
    if (!trimmedUri || localPreview?.valid) return null;
    const classified = classifyCatLinkUri(trimmedUri);
    if (classified.kind === "friend_card") {
      return "这是「好友名片码」，请通过消息页「+ → 添加好友」使用。";
    }
    if (classified.kind === "device_migration") {
      return "这是「设备迁移码」，请前往设置中的「电子身份证与名片」换机恢复。";
    }
    if (classified.kind === "gateway_pairing") {
      return "这是「电脑配对码」，请前往设置中的「我的电脑连接与配对」使用。";
    }
    return null;
  }, [trimmedUri, localPreview?.valid]);

  useEffect(() => {
    if (!open || !trimmedUri || !localPreview?.valid) {
      setInspectResult(null);
      setInspecting(false);
      return;
    }
    let cancelled = false;
    setInspecting(true);
    setSubmitError(null);
    arrayClient
      .inspectArrayPass(trimmedUri)
      .then((res) => {
        if (!cancelled) setInspectResult(res);
      })
      .catch((err) => {
        if (!cancelled) {
          const msg = err instanceof Error ? err.message : String(err || "离线验签失败");
          setSubmitError(redactSocialSecretsInText(msg));
        }
      })
      .finally(() => {
        if (!cancelled) setInspecting(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, trimmedUri, localPreview?.valid, arrayClient]);

  const handlePaste = useCallback(async () => {
    setClipboardHint(null);
    setSubmitError(null);
    try {
      const text = await readNativeClipboardText();
      if (text && text.trim()) {
        setUriInput(text.trim());
      } else {
        setClipboardHint("剪贴板里还没有通行证，请先复制管理员发来的逻辑阵列通行证");
      }
    } catch {
      setClipboardHint("未能读取剪贴板，请直接长按下方输入框粘贴");
    }
  }, []);

  const canConfirm = Boolean(
    localPreview?.valid &&
      !localPreview.preview?.expired &&
      !inspecting &&
      Boolean(inspectResult?.valid) &&
      !submitting
  );

  const handleConfirmJoin = useCallback(async () => {
    if (!canConfirm) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const summary = await arrayClient.joinArrayWithPass(trimmedUri);
      onJoined(summary);
      onCloseRef.current();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || "接入逻辑阵列失败");
      setSubmitError(redactSocialSecretsInText(msg));
    } finally {
      setSubmitting(false);
    }
  }, [canConfirm, arrayClient, trimmedUri, onJoined]);

  if (!open) return null;

  const p = localPreview?.preview;
  const displayName = inspectResult?.display_name || p?.domain_name || "逻辑阵列";
  const safetyCode = inspectResult?.domain_safety_code || p?.domain_safety_code || "";
  const scope = inspectResult?.scope || p?.scope || "chat_only";
  const allowRemote = inspectResult?.allow_remote_relay ?? p?.allow_remote_relay ?? false;
  const quotaBytes = inspectResult?.quota_bytes || p?.quota_bytes || 256 * 1024 * 1024;
  const expiresAtMs = inspectResult?.expires_at_ms || p?.expires_at_ms || 0;
  const bootstrapCount = inspectResult?.bootstrap_nodes_count || p?.bootstrap_nodes_count || 0;
  const signedByOp = inspectResult?.signed_by_operator ?? p?.signed_by_operator ?? false;
  const label = inspectResult?.label || p?.label || "";

  const modal = (
    <div
      className="fixed inset-0 z-[1350] flex items-center justify-center p-3 sm:p-4"
      style={{ background: "rgba(10, 14, 24, 0.54)", backdropFilter: "blur(10px)" }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        className="glass-panel rounded-[26px] w-full max-w-[460px] max-h-[90dvh] flex flex-col overflow-hidden shadow-2xl min-w-0"
        role="dialog"
        aria-modal="true"
        aria-label="接入逻辑阵列"
      >
        <div className="flex items-center justify-between gap-2 px-5 py-4 border-b border-[var(--border-subtle)] min-w-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <Cloud className="w-4.5 h-4.5" />
            </span>
            <div className="min-w-0">
              <h3 className="text-[15px] font-bold truncate">接入逻辑阵列</h3>
              <p className="text-[11px] truncate" style={{ color: "var(--text-secondary)" }}>
                凭逻辑阵列通行证安全接入，随时可一键退出
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onCloseRef.current()}
            className="w-8 h-8 rounded-full flex items-center justify-center hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer shrink-0"
            aria-label="关闭"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3.5 min-w-0">
          <div className="space-y-2 min-w-0">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label className="text-[12px] font-semibold" style={{ color: "var(--text-secondary)" }}>
                逻辑阵列通行证（catlink://a1#...）
              </label>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => void handlePaste()}
                  className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                  style={{ color: "var(--accent-strong)" }}
                >
                  <ClipboardPaste className="w-3 h-3" />
                  <span>粘贴</span>
                </button>
                {onOpenScanner && (
                  <button
                    type="button"
                    onClick={() => {
                      onCloseRef.current();
                      onOpenScanner();
                    }}
                    className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                    style={{ color: "var(--accent-strong)" }}
                  >
                    <Camera className="w-3 h-3" />
                    <span>扫一扫</span>
                  </button>
                )}
              </div>
            </div>
            <textarea
              value={uriInput}
              onChange={(e) => {
                setUriInput(e.target.value);
                setSubmitError(null);
              }}
              rows={3}
              placeholder="在此粘贴管理员分享的 catlink://a1#... 通行证"
              className="w-full rounded-2xl px-3.5 py-2.5 text-[12px] font-mono outline-none resize-none break-all box-border"
              style={{
                background: "rgba(var(--surface-rgb), 0.62)",
                border: "1px solid var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            />
            {clipboardHint && (
              <p className="text-[11px]" style={{ color: "var(--warn)" }}>
                {clipboardHint}
              </p>
            )}
          </div>

          {wrongKindHint && (
            <div
              className="p-3 rounded-2xl flex items-start gap-2 text-[11.5px]"
              style={{
                background: "rgba(229, 153, 24, 0.12)",
                border: "1px solid rgba(229, 153, 24, 0.30)",
                color: "var(--warn)",
              }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="break-words">{wrongKindHint}</span>
            </div>
          )}

          {trimmedUri && localPreview && !localPreview.valid && !wrongKindHint && (
            <div
              className="p-3 rounded-2xl flex items-start gap-2 text-[11.5px]"
              style={{
                background: "rgba(239, 68, 68, 0.10)",
                border: "1px solid rgba(239, 68, 68, 0.28)",
                color: "var(--danger)",
              }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="break-words">
                {translateArrayErrorMessage(localPreview.error_code, localPreview.error)}
              </span>
            </div>
          )}

          {p && (
            <div
              className="p-3.5 rounded-2xl space-y-2.5 min-w-0"
              style={{
                background: "rgba(var(--surface-rgb), 0.56)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <div className="flex items-start justify-between gap-2 min-w-0">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-[13.5px] font-bold break-words">{displayName}</span>
                    {signedByOp && (
                      <span
                        className="px-2 py-0.5 rounded-full text-[10px] font-semibold"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        经授权运维设备签发
                      </span>
                    )}
                  </div>
                  {label && (
                    <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                      备注：{label}
                    </div>
                  )}
                </div>
                {inspecting ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" style={{ color: "var(--accent)" }} />
                ) : inspectResult && !inspectResult.valid ? (
                  <AlertTriangle className="w-4 h-4 shrink-0" style={{ color: "var(--danger)" }} />
                ) : (
                  <CheckCircle2 className="w-4 h-4 shrink-0" style={{ color: "var(--ok)" }} />
                )}
              </div>

              {safetyCode && (
                <div
                  className="px-3 py-1.5 rounded-xl flex items-center justify-between gap-2 text-[11px]"
                  style={{ background: "rgba(var(--surface-muted-rgb), 0.7)" }}
                >
                  <span className="inline-flex items-center gap-1" style={{ color: "var(--text-secondary)" }}>
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>管理员安全核验码</span>
                  </span>
                  <span className="font-mono font-bold tracking-wider">{safetyCode}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11.5px]">
                <div
                  className="p-2.5 rounded-xl flex items-center gap-2 min-w-0"
                  style={{ background: "rgba(var(--surface-rgb), 0.48)", border: "1px solid var(--border-subtle)" }}
                >
                  <Monitor className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                  <div className="min-w-0">
                    <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                      获授能力档位
                    </div>
                    <div className="font-semibold truncate">
                      {scope === "full_tenant" ? "全功能个人空间" : "仅好友聊天"}
                    </div>
                  </div>
                </div>
                <div
                  className="p-2.5 rounded-xl flex items-center gap-2 min-w-0"
                  style={{ background: "rgba(var(--surface-rgb), 0.48)", border: "1px solid var(--border-subtle)" }}
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                  <div className="min-w-0">
                    <div className="text-[10.5px]" style={{ color: "var(--text-secondary)" }}>
                      云端暂存配额 · 5G 远控
                    </div>
                    <div className="font-semibold truncate">
                      {formatBytes(quotaBytes)} · {allowRemote ? "已放行本人远控" : "未开远控"}
                    </div>
                    {allowRemote && (
                      <div className="text-[10px] mt-0.5 leading-snug" style={{ color: "var(--text-secondary)" }}>
                        仅限本人设备自用；好友协助另须每次弹窗审批
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div
                className="text-[11px] flex items-center justify-between gap-2 flex-wrap pt-1"
                style={{ color: "var(--text-secondary)" }}
              >
                <span>初始接入节点：{bootstrapCount} 台（云端换机自动跟进）</span>
                {expiresAtMs > 0 && (
                  <span>有效期至 {formatSyncDateTime(expiresAtMs)}</span>
                )}
              </div>

              {p.expired && (
                <div className="text-[11.5px] font-semibold" style={{ color: "var(--danger)" }}>
                  该通行证已过期，请联系管理员重新签发。
                </div>
              )}
              {inspectResult && !inspectResult.valid && inspectResult.error_message && (
                <div className="text-[11.5px] font-semibold" style={{ color: "var(--danger)" }}>
                  {inspectResult.error_message}
                </div>
              )}
            </div>
          )}

          {/* Zero-knowledge & strict permission guarantee */}
          <div
            className="p-3 rounded-2xl flex items-start gap-2.5 text-[11.5px] leading-relaxed"
            style={{
              background: "rgba(18, 184, 134, 0.10)",
              border: "1px solid rgba(18, 184, 134, 0.24)",
              color: "var(--text-primary)",
            }}
          >
            <Lock className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
            <div className="space-y-0.5 min-w-0 break-words">
              <div className="font-semibold" style={{ color: "var(--ok)" }}>
                端到端零知识隔离与自主退出保证
              </div>
              <p className="m-0" style={{ color: "var(--text-secondary)" }}>
                你的聊天、自家电脑与 AI 均由本人私钥独立加密，管理员及其他成员绝看不到你的内容与设备；你只拥有接入、使用与随时退出权限，退出时本地历史记录 100% 完整保留。
              </p>
            </div>
          </div>

          {submitError && (
            <div
              className="p-3 rounded-2xl text-[11.5px] break-words"
              style={{
                background: "rgba(239, 68, 68, 0.10)",
                border: "1px solid rgba(239, 68, 68, 0.28)",
                color: "var(--danger)",
              }}
            >
              {submitError}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-[var(--border-subtle)]">
          <button
            type="button"
            onClick={() => onCloseRef.current()}
            className="glass-chrome spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold cursor-pointer"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canConfirm}
            onClick={() => void handleConfirmJoin()}
            className="spring-btn px-5 py-2 rounded-full text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{submitting ? "正在接入…" : "确认接入逻辑阵列"}</span>
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
