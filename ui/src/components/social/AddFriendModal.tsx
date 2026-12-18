import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ClipboardPaste,
  Loader2,
  ShieldCheck,
  UserPlus,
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
  classifyCatLinkUri,
  parseFriendCardUriPreview,
  redactSocialSecretsInText,
} from "../../social/cardUri";
import type { CatLinkSocialClient } from "../../social/socialClient";
import type { SocialAddFriendResult } from "../../social/socialTypes";
import { formatSyncDateTime } from "../../utils/dateFormat";

export interface AddFriendModalProps {
  open: boolean;
  initialUri?: string;
  socialClient: CatLinkSocialClient;
  onClose: () => void;
  onOpenScanner: () => void;
  onFriendAdded: (res: SocialAddFriendResult) => void;
}

function formatAddFriendError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || "添加好友失败");
  const lower = raw.toLowerCase();
  if (lower.includes("404") || lower.includes("尚未初始化本地社交引擎")) {
    return "当前网关版本暂不支持添加好友，请升级至 v2.0.0 后再试";
  }
  if (lower.includes("expired") || lower.includes("过期")) {
    return "这张好友名片已过期，请让对方刷新一张新名片";
  }
  return redactSocialSecretsInText(raw) || "添加好友失败，请核对名片码后重试";
}

export function AddFriendModal({
  open,
  initialUri,
  socialClient,
  onClose,
  onOpenScanner,
  onFriendAdded,
}: AddFriendModalProps): JSX.Element | null {
  const [uriInput, setUriInput] = useState<string>(initialUri ?? "");
  const [aliasInput, setAliasInput] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [clipboardHint, setClipboardHint] = useState<string | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setUriInput(initialUri ?? "");
    setAliasInput("");
    setSubmitError(null);
    setClipboardHint(null);
  }, [open, initialUri]);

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

  const trimmedUri = uriInput.trim();

  const preview = useMemo(() => {
    if (!trimmedUri) return null;
    return parseFriendCardUriPreview(trimmedUri);
  }, [trimmedUri]);

  const wrongKindHint = useMemo(() => {
    if (!trimmedUri || preview?.valid) return null;
    const classified = classifyCatLinkUri(trimmedUri);
    if (classified.kind === "array_pass") {
      return "这是「逻辑阵列分享通行证」，请前往「设置 → 逻辑阵列」扫码或粘贴接入。";
    }
    if (classified.kind === "device_migration") {
      return "这是用于换机的「设备迁移码」，请前往设置中的「换机与多设备漫游」使用。";
    }
    if (classified.kind === "gateway_pairing") {
      return "这是「连接电脑配对码」，请前往设置中的「连线与多云配对」使用。";
    }
    if (classified.kind === "recovery_code") {
      return "这是「56 位应急恢复码」，请前往设置中的「换机与多设备漫游」恢复旧账号。";
    }
    return null;
  }, [trimmedUri, preview?.valid]);

  const handlePasteFromClipboard = useCallback(async () => {
    setClipboardHint(null);
    setSubmitError(null);
    try {
      const text = await readNativeClipboardText();
      if (text && text.trim()) {
        setUriInput(text.trim());
      } else {
        setClipboardHint("剪贴板里还没有名片码，请先复制朋友发来的名片码");
      }
    } catch {
      setClipboardHint("无法直接读取剪贴板，请长按输入框手动粘贴");
    }
  }, []);

  const handleSubmit = useCallback(async () => {
    if (!trimmedUri || !preview?.valid || preview.expired) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await socialClient.addFriendByCard(
        trimmedUri,
        aliasInput.trim() || undefined
      );
      onFriendAdded(res);
      onClose();
    } catch (err) {
      setSubmitError(formatAddFriendError(err));
    } finally {
      setSubmitting(false);
    }
  }, [trimmedUri, preview, socialClient, aliasInput, onFriendAdded, onClose]);

  if (!open || typeof document === "undefined") {
    return null;
  }

  const avatarChar = preview?.valid ? Array.from(preview.display_name.trim())[0] || "友" : "友";
  const canSubmit = Boolean(preview?.valid && !preview.expired && !submitting);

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
        aria-label="添加好友"
        className="anim-pop glass-panel w-full max-w-[404px] max-h-[92dvh] overflow-y-auto overflow-x-hidden rounded-[26px] p-4 sm:p-5 flex flex-col gap-3.5 shadow-2xl min-w-0"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.96)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <UserPlus className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold truncate m-0">扫名片 / 粘贴加好友</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭添加好友弹窗"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-75 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.78)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Prominent Scanner CTA */}
        <button
          type="button"
          onClick={onOpenScanner}
          className="spring-btn w-full py-3 px-4 rounded-2xl text-[13px] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer shadow-sm"
          style={{
            background: "var(--accent)",
            color: "var(--accent-text)",
          }}
        >
          <Camera className="w-4 h-4 shrink-0" />
          <span className="truncate">打开相机扫一扫 / 从相册识码</span>
        </button>

        {/* Divider */}
        <div className="flex items-center gap-2.5 text-[11px]" style={{ color: "var(--text-muted)" }}>
          <div className="h-px flex-1" style={{ background: "var(--border-subtle)" }} />
          <span className="shrink-0">或粘贴好友名片码</span>
          <div className="h-px flex-1" style={{ background: "var(--border-subtle)" }} />
        </div>

        {/* Paste Input */}
        <div className="space-y-1.5 min-w-0">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label
              htmlFor="catlink-friend-card-uri"
              className="text-[12px] font-medium"
              style={{ color: "var(--text-secondary)" }}
            >
              好友名片码
            </label>
            <div className="flex items-center gap-1.5">
              {trimmedUri && (
                <button
                  type="button"
                  onClick={() => {
                    setUriInput("");
                    setSubmitError(null);
                  }}
                  className="text-[11px] px-2 py-0.5 rounded-full cursor-pointer"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.7)",
                    color: "var(--text-secondary)",
                  }}
                >
                  清空
                </button>
              )}
              <button
                type="button"
                onClick={() => void handlePasteFromClipboard()}
                className="spring-btn inline-flex items-center gap-1 text-[11px] font-medium px-2.5 py-1 rounded-full cursor-pointer"
                style={{
                  background: "var(--accent-soft)",
                  color: "var(--accent)",
                }}
              >
                <ClipboardPaste className="w-3 h-3 shrink-0" />
                <span>从剪贴板粘贴</span>
              </button>
            </div>
          </div>

          <textarea
            id="catlink-friend-card-uri"
            rows={3}
            value={uriInput}
            onChange={(e) => {
              setUriInput(e.target.value);
              if (submitError) setSubmitError(null);
              if (clipboardHint) setClipboardHint(null);
            }}
            placeholder="直接粘贴朋友发来的猫猫连线好友名片码…"
            className="selectable-text w-full rounded-2xl px-3 py-2.5 text-[12px] font-mono leading-relaxed resize-none outline-none break-all"
            style={{
              background: "rgba(var(--surface-rgb), 0.76)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          />
          {clipboardHint && (
            <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
              {clipboardHint}
            </div>
          )}
        </div>

        {/* Live Card Preview */}
        {preview && preview.valid && (
          <div
            className="rounded-2xl p-3.5 space-y-2.5 min-w-0"
            style={{
              background: preview.expired
                ? "rgba(229, 72, 77, 0.08)"
                : "rgba(var(--surface-muted-rgb), 0.62)",
              border: preview.expired
                ? "1px solid rgba(229, 72, 77, 0.34)"
                : "1px solid var(--border-subtle)",
            }}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div
                className="w-10 h-10 rounded-full flex items-center justify-center text-[15px] font-bold shrink-0"
                style={{
                  background: "var(--accent-soft)",
                  color: "var(--accent)",
                }}
              >
                {avatarChar}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[14px] font-semibold truncate max-w-full">
                    {preview.display_name}
                  </span>
                  <span
                    className="px-1.5 py-[1px] rounded-full text-[10px] font-medium shrink-0"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.75)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    {preview.reusable ? "多人可扫名片" : "一人一码"}
                  </span>
                </div>
                <div className="text-[11.5px] mt-0.5 flex items-center gap-1.5 flex-wrap" style={{ color: "var(--text-secondary)" }}>
                  <span>安全核验码：</span>
                  <span className="selectable-text font-mono font-semibold" style={{ color: "var(--text-primary)" }}>
                    {preview.safety_code}
                  </span>
                </div>
              </div>
            </div>

            {/* Admission & Expiration Badges */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {preview.has_admission ? (
                <span
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-medium"
                  style={{
                    background: "rgba(18, 184, 134, 0.14)",
                    color: "var(--ok)",
                  }}
                >
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>含专属直连通道 · 无需电脑即可直连开聊</span>
                </span>
              ) : (
                <span
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-medium"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.65)",
                    color: "var(--text-secondary)",
                  }}
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                  <span>端到端加密好友通道</span>
                </span>
              )}

              {preview.expires_at_ms > 0 && !preview.expired && (
                <span
                  className="inline-flex items-center px-2 py-1 rounded-full"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.65)",
                    color: "var(--text-secondary)",
                  }}
                >
                  有效期至 {formatSyncDateTime(preview.expires_at_ms)}
                </span>
              )}
            </div>

            {preview.expired && (
              <div
                className="rounded-xl px-3 py-2 flex items-start gap-2 text-[11.5px] leading-relaxed"
                style={{
                  background: "rgba(229, 72, 77, 0.13)",
                  color: "var(--danger)",
                }}
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="min-w-0 break-words">
                  这张好友名片已于 {formatSyncDateTime(preview.expires_at_ms)} 过期，请让对方点击「换一张新名片」后再扫或粘贴。
                </span>
              </div>
            )}
          </div>
        )}

        {/* Parse Error Preview */}
        {preview && !preview.valid && (
          <div
            className="rounded-2xl px-3.5 py-2.5 flex items-start gap-2 text-[11.5px] leading-relaxed min-w-0"
            style={{
              background: "rgba(229, 72, 77, 0.11)",
              border: "1px solid rgba(229, 72, 77, 0.28)",
              color: "var(--danger)",
            }}
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="min-w-0 break-words">
              {wrongKindHint || preview.error || "无法识别这份名片码，请确认是否完整复制"}
            </span>
          </div>
        )}

        {/* Optional Alias Field */}
        <div className="space-y-1.5 min-w-0">
          <label
            htmlFor="catlink-friend-alias"
            className="block text-[12px] font-medium"
            style={{ color: "var(--text-secondary)" }}
          >
            好友备注名（选填）
          </label>
          <input
            id="catlink-friend-alias"
            type="text"
            maxLength={32}
            value={aliasInput}
            onChange={(e) => setAliasInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSubmit) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder="留空则使用对方名片上的昵称"
            className="selectable-text w-full px-3 py-2 rounded-xl text-[13px] outline-none"
            style={{
              background: "rgba(var(--surface-rgb), 0.76)",
              border: "1px solid var(--border-subtle)",
              color: "var(--text-primary)",
            }}
          />
        </div>

        {submitError && (
          <div
            className="rounded-xl px-3 py-2 text-[11.5px] leading-relaxed break-words"
            style={{
              background: "rgba(229, 72, 77, 0.12)",
              border: "1px solid rgba(229, 72, 77, 0.28)",
              color: "var(--danger)",
            }}
          >
            {submitError}
          </div>
        )}

        {/* Submit Actions */}
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className="spring-btn flex-1 min-w-0 py-2.5 px-4 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 shadow-sm"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            ) : (
              <UserPlus className="w-4 h-4 shrink-0" />
            )}
            <span className="truncate">
              {submitting ? "正在建立加密通道…" : "立即加为好友并开始聊天"}
            </span>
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
            取消
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
