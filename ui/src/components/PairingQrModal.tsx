import { Check, Copy, QrCode, Smartphone, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { encode } from "uqr";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";

export interface PairingQrSvgProps {
  value: string;
  size?: number;
  ecc?: "L" | "M" | "Q" | "H";
  border?: number;
  className?: string;
  ariaLabel?: string;
}

export interface PairingQrModalProps {
  value: string;
  title?: string;
  subtitle?: string;
  endpointSummary?: string;
  expiresHint?: string;
  onClose: () => void;
}

async function copyPairingStringSafe(text: string): Promise<boolean> {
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

/**
 * Compact, high-contrast vector QR code component rendered via a single SVG path.
 * Safe to embed directly inside SettingsPage or PairingQrModal.
 */
export function PairingQrSvg({
  value,
  size = 220,
  ecc = "L",
  border = 2,
  className = "",
  ariaLabel = "猫猫连线配对二维码",
}: PairingQrSvgProps): JSX.Element {
  const encoded = useMemo(() => {
    const trimmed = value.trim();
    if (!trimmed) {
      return { ok: false as const, error: "配对口令为空" };
    }
    try {
      const qr = encode(trimmed, { ecc, border });
      const parts: string[] = [];
      for (let y = 0; y < qr.size; y++) {
        const row = qr.data[y];
        let x = 0;
        while (x < qr.size) {
          if (!row[x]) {
            x += 1;
            continue;
          }
          let run = 1;
          while (x + run < qr.size && row[x + run]) {
            run += 1;
          }
          parts.push(`M${x} ${y}h${run}v1h-${run}z`);
          x += run;
        }
      }
      return { ok: true as const, size: qr.size, pathData: parts.join("") };
    } catch {
      return { ok: false as const, error: "配对内容超出二维码容量上限" };
    }
  }, [value, ecc, border]);

  if (!encoded.ok) {
    return (
      <div
        className={`flex items-center justify-center rounded-2xl bg-white text-slate-600 text-[12px] text-center p-4 ${className}`}
        style={{ width: `${size}px`, height: `${size}px`, maxWidth: "100%" }}
      >
        {encoded.error}
      </div>
    );
  }

  return (
    <div
      className={`inline-flex items-center justify-center rounded-[20px] bg-white p-3 shadow-md select-none ${className}`}
      style={{ maxWidth: "100%" }}
    >
      <svg
        role="img"
        aria-label={ariaLabel}
        width={size}
        height={size}
        viewBox={`0 0 ${encoded.size} ${encoded.size}`}
        shapeRendering="crispEdges"
        className="block w-full h-auto"
        style={{ maxWidth: `${size}px`, aspectRatio: "1 / 1" }}
      >
        <rect width={encoded.size} height={encoded.size} fill="#ffffff" />
        <path d={encoded.pathData} fill="#0b1220" />
      </svg>
    </div>
  );
}

export function PairingQrModal({
  value,
  title = "扫码一键配对",
  subtitle = "手机扫一扫即可同步连接凭证与云阵列节点",
  endpointSummary,
  expiresHint,
  onClose,
}: PairingQrModalProps): JSX.Element {
  const [copied, setCopied] = useState<boolean>(false);
  const timerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(30)) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 30);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    const ok = await copyPairingStringSafe(value);
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    }
  }, [value]);

  const maskedPreview = useMemo(() => {
    const t = value.trim();
    if (!t) return "";
    const prefix = t.startsWith("catlink://p2#")
      ? "catlink://p2#"
      : t.startsWith("catlink://pair/")
        ? "catlink://pair/..."
        : "JSON 配对包";
    return `${prefix}•••••••• (${t.length} 字符)`;
  }, [value]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/70 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="anim-pop glass-panel w-full max-w-[360px] max-h-[92dvh] overflow-y-auto rounded-[26px] p-4 sm:p-5 flex flex-col gap-3.5 text-center shadow-2xl"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.94)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <QrCode className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold truncate m-0">{title}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭配对二维码"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {subtitle && (
          <p className="m-0 text-[12px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            {subtitle}
          </p>
        )}

        {/* High-contrast pure-white rounded QR container */}
        <div className="flex justify-center py-1">
          <PairingQrSvg value={value} size={232} ecc="L" border={2} />
        </div>

        {/* Scanning guidance */}
        <div
          className="rounded-2xl px-3 py-2.5 text-left text-[11.5px] space-y-1"
          style={{
            background: "rgba(var(--surface-muted-rgb), 0.62)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="flex items-center gap-1.5 font-medium">
            <Smartphone className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
            <span>支持手机系统相机直扫，或在猫猫连线内「扫一扫」</span>
          </div>
          {endpointSummary && (
            <div className="opacity-75 break-words">{endpointSummary}</div>
          )}
          {expiresHint && <div className="opacity-70">{expiresHint}</div>}
          {maskedPreview && (
            <div className="text-[10.5px] font-mono opacity-60 truncate" title="为保护隐私已隐藏明文口令">
              {maskedPreview}
            </div>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={!value.trim()}
            className="spring-btn flex-1 min-w-0 py-2.5 px-3.5 rounded-full text-[12.5px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 shadow-sm"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {copied ? <Check className="w-4 h-4 shrink-0" /> : <Copy className="w-4 h-4 shrink-0" />}
            <span className="truncate">{copied ? "已复制配对口令" : "一键复制配对口令"}</span>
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
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
