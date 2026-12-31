import { Check, Loader2, Pencil, SmilePlus, X } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type { CustomSticker } from "../api/types";
import {
  MAX_CUSTOM_STICKERS,
  compressStickerFileToDataUrl,
  sanitizeRasterImageDataUrl,
} from "../utils/storageBudget";
import {
  ORIGINAL_EVICTED_SENTINEL,
  ORIGIN_UNAVAILABLE_SENTINEL_PREFIX,
  SOURCE_OFFLINE_SENTINEL_PREFIX,
} from "./ImageLightboxModal";

export type StickerSaveModalProps =
  | {
      mode: "add";
      sourceUrl: string;
      rawUrl?: string;
      defaultLabel?: string;
      existingStickers?: CustomSticker[];
      loadOriginalImageUrl?: (rawUrl: string) => Promise<string>;
      onSaveNew: (sticker: CustomSticker) => void;
      onSaveBackgroundStarted?: () => void;
      onSaveBackgroundError?: (errorMessage: string) => void;
      onClose: () => void;
    }
  | {
      mode: "rename";
      sticker: CustomSticker;
      onRename: (stickerId: string, newLabel: string) => void;
      onClose: () => void;
    };

const MAX_STICKER_LABEL_LEN = 32;

const GENERIC_IMAGE_BASENAME_RE =
  /^(?:image|img|photo|picture|pic|screenshot|screen[_ -]?shot|pasted[_ -]?image|clipboard|capture|wechatimg|mmexport|file|attachment|unnamed)(?:[_ -]?\d{2,})*$/i;
const RAW_HASH_NAME_RE = /^[0-9a-f]{16,}$/i;
const UUID_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function deriveCleanStickerLabel(raw?: string): string {
  if (!raw || typeof raw !== "string") return "我的表情";
  const withoutExt = raw
    .trim()
    .replace(/\.(png|jpe?g|webp|gif|bmp|avif|heic|ico)$/i, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (!withoutExt) return "我的表情";
  if (
    GENERIC_IMAGE_BASENAME_RE.test(withoutExt) ||
    RAW_HASH_NAME_RE.test(withoutExt) ||
    UUID_NAME_RE.test(withoutExt)
  ) {
    return "我的表情";
  }
  return Array.from(withoutExt).slice(0, MAX_STICKER_LABEL_LEN).join("").trim() || "我的表情";
}

function dataUrlToBlob(dataUrl: string): Blob {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) {
    throw new Error("无效的图片数据格式");
  }
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = /^data:([^;]+);base64$/i.exec(header.trim());
  const mime = mimeMatch ? mimeMatch[1] : "image/png";
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

async function fetchUrlAsImageBlob(url: string): Promise<Blob | null> {
  if (!url) return null;
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (blob.size <= 0) return null;
    return blob;
  } catch {
    return null;
  }
}

function snapshotRenderedImgToCanvas(img: HTMLImageElement | null): HTMLCanvasElement | null {
  if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    return canvas;
  } catch {
    return null;
  }
}

async function canvasToPngBlob(canvas: HTMLCanvasElement | null): Promise<Blob | null> {
  if (!canvas) return null;
  try {
    return await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    });
  } catch {
    return null;
  }
}

async function captureRenderedImgToBlob(img: HTMLImageElement | null): Promise<Blob | null> {
  return canvasToPngBlob(snapshotRenderedImgToCanvas(img));
}

export function StickerSaveModal(props: StickerSaveModalProps): JSX.Element {
  const isAddMode = props.mode === "add";
  const initialLabel = isAddMode
    ? deriveCleanStickerLabel(props.defaultLabel)
    : props.sticker.label;

  const [label, setLabel] = useState<string>(initialLabel);
  const [saving, setSaving] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string>(
    isAddMode ? props.sourceUrl : props.sticker.data_url
  );
  const [previewFailed, setPreviewFailed] = useState<boolean>(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const previewImgRef = useRef<HTMLImageElement | null>(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  // Reset form when target switches
  useEffect(() => {
    setLabel(
      props.mode === "add" ? deriveCleanStickerLabel(props.defaultLabel) : props.sticker.label
    );
    setPreviewUrl(props.mode === "add" ? props.sourceUrl : props.sticker.data_url);
    setPreviewFailed(false);
    setErrorText(null);
    setSaving(false);
  }, [
    props.mode,
    props.mode === "add" ? props.sourceUrl : props.sticker.id,
    props.mode === "add" ? props.defaultLabel : props.sticker.label,
  ]);

  // Autofocus & select text for swift keyboard entry
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const el = inputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    }, 30);
    return () => window.clearTimeout(timer);
  }, []);

  // Capture-phase Esc & high-priority Android Back dismissal so underlying modals (like Lightbox) stay intact
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(70)) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    const unregisterBack = registerCatLinkBackHandler(() => {
      onCloseRef.current();
      return true;
    }, 70);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unregisterBack();
    };
  }, []);

  const handleSubmit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving) return;

    const cleanLabel = Array.from(label.trim()).slice(0, MAX_STICKER_LABEL_LEN).join("").trim();
    if (!cleanLabel) {
      setErrorText("请输入一个简短的表情标记名（用于发送给 AI 理解含义）");
      inputRef.current?.focus();
      return;
    }

    if (props.mode === "rename") {
      props.onRename(props.sticker.id, cleanLabel);
      return;
    }

    if (
      Array.isArray(props.existingStickers) &&
      props.existingStickers.length >= MAX_CUSTOM_STICKERS
    ) {
      setErrorText(`我的表情包已达 ${MAX_CUSTOM_STICKERS} 个同步上限，请先删除旧表情再添加`);
      return;
    }

    const sourceUrlSnapshot = props.sourceUrl;
    const rawUrlSnapshot = props.rawUrl;
    const existingSnapshot = Array.isArray(props.existingStickers) ? [...props.existingStickers] : [];
    const loadOriginalSnapshot = props.loadOriginalImageUrl;
    const onSaveNewSnapshot = props.onSaveNew;
    const onBgStarted = props.onSaveBackgroundStarted;
    const onBgError = props.onSaveBackgroundError;
    const previewImgSnapshot = previewImgRef.current;
    // Synchronously snapshot decoded pixels onto an offscreen canvas BEFORE unmounting modal so
    // background step-4 fallback never loses the image bitmap after DOM detachment / lightbox close.
    const preCapturedCanvas = snapshotRenderedImgToCanvas(previewImgSnapshot);

    const runSaveTask = async (backgroundMode: boolean) => {
      try {
        let blob: Blob | null = null;
        const safeDataUrl = sanitizeRasterImageDataUrl(sourceUrlSnapshot);
        if (safeDataUrl) {
          blob = dataUrlToBlob(safeDataUrl);
        } else {
          // 1. Try already-cached/display URL first (fast local blob: or authorized URL)
          blob = await fetchUrlAsImageBlob(sourceUrlSnapshot);

          // 2. If needed, resolve via loadOriginalImageUrl
          if (!blob && rawUrlSnapshot && loadOriginalSnapshot) {
            try {
              const origUrl = await loadOriginalSnapshot(rawUrlSnapshot);
              if (
                origUrl &&
                origUrl !== ORIGINAL_EVICTED_SENTINEL &&
                !origUrl.startsWith(SOURCE_OFFLINE_SENTINEL_PREFIX) &&
                !origUrl.startsWith(ORIGIN_UNAVAILABLE_SENTINEL_PREFIX)
              ) {
                blob = await fetchUrlAsImageBlob(origUrl);
              }
            } catch {
              // fallback below
            }
          }

          // 3. Fallback directly to rawUrl if different
          if (!blob && rawUrlSnapshot && rawUrlSnapshot !== sourceUrlSnapshot) {
            blob = await fetchUrlAsImageBlob(rawUrlSnapshot);
          }

          // 4. Final fallback: export already-decoded preview canvas snapshot (captured before unmount)
          if (!blob) {
            blob =
              (await canvasToPngBlob(preCapturedCanvas)) ??
              (await captureRenderedImgToBlob(previewImgSnapshot));
          }
        }

        if (!blob || blob.size <= 0) {
          throw new Error("无法读取该图片内容，请确认图片已加载完成或网络正常");
        }

        const file = new File([blob], `${cleanLabel}.png`, {
          type: blob.type || "image/png",
        });
        const compressed = await compressStickerFileToDataUrl(file, 180, 0.82);
        const safeCompressedUrl = sanitizeRasterImageDataUrl(compressed.dataUrl);
        if (!safeCompressedUrl) {
          throw new Error("图片压缩结果格式不受支持，请换一张图片重试");
        }

        if (existingSnapshot.some((s) => s.data_url === safeCompressedUrl)) {
          throw new Error("这张图片已经在我的表情包里啦，可直接修改标记名");
        }

        onSaveNewSnapshot({
          id: `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          label: cleanLabel,
          data_url: safeCompressedUrl,
          approx_bytes: compressed.approxBytes,
          created_at_ms: Date.now(),
        });
      } catch (err) {
        const errMsg =
          err instanceof Error && err.message
            ? err.message
            : "加入表情包失败，请稍后重试";
        if (backgroundMode) {
          onBgError?.(errMsg);
        } else {
          setErrorText(errMsg);
          setSaving(false);
        }
      }
    };

    if (onBgStarted) {
      // Non-blocking: capture any rendered <img> fallback sync-safe via snapshot before dismissing modal
      setSaving(true);
      onBgStarted();
      void runSaveTask(true);
      return;
    }

    setSaving(true);
    setErrorText(null);
    await runSaveTask(false);
  };

  const labelCharCount = Array.from(label).length;

  const modalContent = (
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center p-4"
      style={{ background: "rgba(9, 13, 24, 0.58)", backdropFilter: "blur(8px)" }}
      role="dialog"
      aria-modal="true"
      aria-label={isAddMode ? "加入我的表情包" : "修改表情包标记"}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          props.onClose();
        }
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="anim-pop glass-panel w-full max-w-[356px] rounded-[26px] p-4 sm:p-5 flex flex-col gap-4 shadow-2xl"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.95)",
          color: "var(--text-primary)",
        }}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="w-7 h-7 rounded-full flex items-center justify-center shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              {isAddMode ? <SmilePlus className="w-4 h-4" /> : <Pencil className="w-3.5 h-3.5" />}
            </span>
            <h2 className="text-[14.5px] font-semibold truncate">
              {isAddMode ? "加入我的表情包" : "修改表情包标记"}
            </h2>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={props.onClose}
            aria-label="关闭弹窗"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0 disabled:opacity-40"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.7)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Centered rounded square preview */}
        <div className="flex flex-col items-center gap-2">
          <div
            className="w-36 h-36 rounded-[22px] p-2.5 flex items-center justify-center overflow-hidden shadow-inner"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.65)",
              border: "1px solid var(--border-color)",
            }}
          >
            {previewFailed ? (
              <div className="text-[11.5px] opacity-65 text-center px-2">
                预览暂不可用，仍可尝试压缩保存
              </div>
            ) : (
              <img
                ref={previewImgRef}
                src={previewUrl}
                alt={label || "表情预览"}
                onError={() => {
                  if (
                    props.mode === "add" &&
                    props.rawUrl &&
                    previewUrl !== props.rawUrl
                  ) {
                    setPreviewUrl(props.rawUrl);
                    return;
                  }
                  setPreviewFailed(true);
                }}
                className="max-w-full max-h-full w-auto h-auto object-contain rounded-xl select-none drop-shadow-xs"
              />
            )}
          </div>
          <p className="text-[11px] opacity-65 m-0 text-center">
            {isAddMode
              ? "自动压缩并云端同步，附带标记让 AI 秒懂含义"
              : "修改后的标记名会随配置自动同步给 AI 理解"}
          </p>
        </div>

        {/* Label input */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11.5px] px-0.5">
            <label htmlFor="catlink-sticker-label-input" className="font-medium opacity-85">
              表情标记名
            </label>
            <span className="font-mono text-[10.5px] opacity-60">
              {labelCharCount}/{MAX_STICKER_LABEL_LEN}
            </span>
          </div>
          <input
            id="catlink-sticker-label-input"
            ref={inputRef}
            type="text"
            value={label}
            maxLength={MAX_STICKER_LABEL_LEN}
            disabled={saving}
            onChange={(e) => {
              setLabel(e.target.value);
              if (errorText) setErrorText(null);
            }}
            placeholder="例如：猫猫点赞、震惊、摸鱼中..."
            className="w-full px-3.5 py-2 rounded-2xl text-[13px] outline-none transition-colors"
            style={{
              background: "rgba(var(--surface-rgb), 0.85)",
              border: "1px solid var(--border-color)",
              color: "var(--text-primary)",
            }}
          />
          {errorText && (
            <div className="text-[11.5px] px-1 leading-snug" style={{ color: "var(--danger)" }}>
              {errorText}
            </div>
          )}
        </div>

        {/* Footer actions */}
        <div className="flex items-center justify-end gap-2 pt-0.5">
          <button
            type="button"
            disabled={saving}
            onClick={props.onClose}
            className="spring-btn px-3.5 py-2 rounded-full text-[12.5px] font-medium cursor-pointer disabled:opacity-45"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.80)",
              color: "var(--text-primary)",
            }}
          >
            取消
          </button>
          <button
            type="submit"
            disabled={saving || !label.trim()}
            className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-45 shadow-sm"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {saving ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>保存中...</span>
              </>
            ) : (
              <>
                <Check className="w-3.5 h-3.5" />
                <span>{isAddMode ? "加入我的表情包" : "保存标记"}</span>
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );

  if (typeof document === "undefined") return modalContent;
  return createPortal(modalContent, document.body);
}
