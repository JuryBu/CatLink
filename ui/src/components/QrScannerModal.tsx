import jsQR from "jsqr";
import { Camera, CameraOff, ImagePlus, Loader2, RefreshCw, ScanLine, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ChangeEvent, type JSX } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import { isSupportedCatLinkScanPayload } from "../social/cardUri";

export interface QrScannerModalProps {
  title?: string;
  hint?: string;
  onScanned: (text: string) => void;
  onClose: () => void;
}

// Guard CJS/ESM default interop cleanly
const decodeQrImageData: typeof jsQR =
  typeof jsQR === "function"
    ? jsQR
    : ((jsQR as unknown as { default?: typeof jsQR }).default ?? jsQR);

const SCAN_INTERVAL_MS = 180;
const CAMERA_DECODE_MAX_EDGE = 720;

export function isCatLinkPairingPayload(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (isSupportedCatLinkScanPayload(trimmed)) return true;
  if (trimmed.startsWith("catlink://")) return true;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
      if (typeof obj.auth_token === "string" && obj.auth_token.trim()) return true;
      if (Number(obj.v) === 2 && typeof obj.t === "string" && obj.t.trim()) return true;
      if (typeof obj.uri === "string" && obj.uri.startsWith("catlink://")) return true;
      if (
        obj.payload &&
        typeof obj.payload === "object" &&
        !Array.isArray(obj.payload) &&
        typeof (obj.payload as Record<string, unknown>).auth_token === "string"
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function decodeImageElementWithMultiScale(img: HTMLImageElement): string | null {
  const nw = img.naturalWidth || 0;
  const nh = img.naturalHeight || 0;
  if (nw <= 0 || nh <= 0) return null;

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  const maxLong = Math.max(nw, nh);
  const candidateLimits = maxLong > 1200 ? [1200, Math.min(2000, maxLong)] : [maxLong];

  try {
    for (const limit of candidateLimits) {
      const scale = Math.min(1, limit / maxLong);
      const w = Math.max(1, Math.round(nw * scale));
      const h = Math.max(1, Math.round(nh * scale));
      canvas.width = w;
      canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const imageData = ctx.getImageData(0, 0, w, h);
      const found = decodeQrImageData(imageData.data, w, h, {
        inversionAttempts: "attemptBoth",
      });
      if (found && found.data.trim()) {
        return found.data.trim();
      }
    }
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export function QrScannerModal({
  title = "扫一扫",
  hint = "支持扫描好友名片码、逻辑阵列通行证、电脑配对码或新设备迁移码",
  onScanned,
  onClose,
}: QrScannerModalProps): JSX.Element {
  const [cameraState, setCameraState] = useState<"starting" | "active" | "unavailable">("starting");
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [decodingImage, setDecodingImage] = useState<boolean>(false);
  const [cameraAttempt, setCameraAttempt] = useState<number>(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const deliveredRef = useRef<boolean>(false);
  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const stream = streamRef.current;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
      } catch {
        // ignore
      }
      video.srcObject = null;
    }
    if (canvasRef.current) {
      canvasRef.current.width = 0;
      canvasRef.current.height = 0;
      canvasRef.current = null;
    }
  }, []);

  const handleClose = useCallback(() => {
    stopCamera();
    onCloseRef.current();
  }, [stopCamera]);

  const deliverScannedPayload = useCallback(
    (text: string) => {
      if (deliveredRef.current) return;
      deliveredRef.current = true;
      stopCamera();
      onScannedRef.current(text);
    },
    [stopCamera]
  );

  // Esc & Android back dismissal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(30)) return;
      e.preventDefault();
      e.stopPropagation();
      handleClose();
    };
    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(() => {
      handleClose();
      return true;
    }, 30);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, [handleClose]);

  // Camera stream lifecycle + rAF throttled (~180ms) jsQR decoder
  useEffect(() => {
    let cancelled = false;
    deliveredRef.current = false;
    setCameraState("starting");
    setCameraError(null);

    const startCamera = async () => {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== "function"
      ) {
        if (!cancelled) {
          setCameraState("unavailable");
          setCameraError("当前环境不支持摄像头调用，可直接从相册选择二维码截图识别。");
        }
        return;
      }

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : "";
        let friendly = "无法打开摄像头，可直接从相册选择二维码截图识别。";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          friendly = "摄像头权限未开启，请允许权限或在下方从相册选择二维码截图识别。";
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          friendly = "未检测到可用摄像头，请使用下方「从相册选择二维码截图识别」。";
        } else if (name === "NotReadableError" || name === "TrackStartError") {
          friendly = "摄像头正被其他应用占用，可关闭占用后重试或从相册选图识别。";
        }
        setCameraState("unavailable");
        setCameraError(friendly);
        return;
      }

      // Deterministic cleanup if modal closed while awaiting getUserMedia
      if (cancelled) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // ignore
          }
        }
        return;
      }

      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        stopCamera();
        return;
      }
      video.srcObject = stream;
      try {
        await video.play();
      } catch {
        // Autoplay might settle on loadedmetadata
      }
      if (cancelled) {
        stopCamera();
        return;
      }
      setCameraState("active");

      const offscreen = document.createElement("canvas");
      canvasRef.current = offscreen;
      const ctx = offscreen.getContext("2d", { willReadFrequently: true });
      let lastScanTs = 0;

      const scanLoop = (nowTs: number) => {
        if (cancelled || deliveredRef.current) return;
        if (
          ctx &&
          video.readyState >= 2 &&
          video.videoWidth > 0 &&
          video.videoHeight > 0 &&
          nowTs - lastScanTs >= SCAN_INTERVAL_MS
        ) {
          lastScanTs = nowTs;
          const vw = video.videoWidth;
          const vh = video.videoHeight;
          const scale = Math.min(1, CAMERA_DECODE_MAX_EDGE / Math.max(vw, vh));
          const w = Math.max(1, Math.round(vw * scale));
          const h = Math.max(1, Math.round(vh * scale));
          if (offscreen.width !== w || offscreen.height !== h) {
            offscreen.width = w;
            offscreen.height = h;
          }
          ctx.drawImage(video, 0, 0, w, h);
          try {
            const imgData = ctx.getImageData(0, 0, w, h);
            const result = decodeQrImageData(imgData.data, w, h, {
              inversionAttempts: "attemptBoth",
            });
            if (result && result.data.trim()) {
              const scanned = result.data.trim();
              if (isCatLinkPairingPayload(scanned)) {
                deliverScannedPayload(scanned);
                return;
              }
              setStatusNotice("已识别二维码，但不是猫猫连线的名片码或配对码，请对准有效二维码。");
            }
          } catch {
            // Ignore transient frame read error
          }
        }
        rafRef.current = requestAnimationFrame(scanLoop);
      };

      rafRef.current = requestAnimationFrame(scanLoop);
    };

    void startCamera();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [cameraAttempt, deliverScannedPayload, stopCamera]);

  const handleSelectAlbumFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset input immediately so user can re-pick same file if needed
    e.target.value = "";
    if (!file) return;

    setDecodingImage(true);
    setStatusNotice(null);
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("图片读取失败，请确认所选为有效图片"));
        el.src = objectUrl;
      });
      const decoded = decodeImageElementWithMultiScale(img);
      if (!decoded) {
        setStatusNotice("未在图片中识别到清晰的二维码，请换一张正面截图重试。");
        return;
      }
      if (!isCatLinkPairingPayload(decoded)) {
        setStatusNotice("图片中的二维码不是猫猫连线配对码，请确认截图来源。");
        return;
      }
      deliverScannedPayload(decoded);
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : "图片解析失败，请重试");
    } finally {
      URL.revokeObjectURL(objectUrl);
      setDecodingImage(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/75 backdrop-blur-md"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        className="anim-pop glass-panel w-full max-w-[380px] max-h-[92dvh] overflow-y-auto rounded-[26px] p-4 sm:p-5 flex flex-col gap-3.5 shadow-2xl"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.94)",
          color: "var(--text-primary)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <ScanLine className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
            <h2 className="text-[15px] font-semibold truncate m-0">{title}</h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="关闭扫一扫"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Camera viewfinder box */}
        <div
          className="relative w-full aspect-square max-h-[300px] rounded-[20px] overflow-hidden bg-black flex items-center justify-center"
          style={{ border: "1px solid rgba(255, 255, 255, 0.16)" }}
        >
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className={`w-full h-full object-cover ${
              cameraState === "active" ? "opacity-100" : "opacity-0"
            }`}
          />

          {/* Active viewfinder corner frame */}
          {cameraState === "active" && (
            <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
              <div className="relative w-[68%] h-[68%] rounded-2xl shadow-[0_0_0_999px_rgba(0,0,0,0.42)]">
                <span
                  className="absolute top-0 left-0 w-5 h-5 border-t-[3px] border-l-[3px] rounded-tl-xl"
                  style={{ borderColor: "var(--accent)" }}
                />
                <span
                  className="absolute top-0 right-0 w-5 h-5 border-t-[3px] border-r-[3px] rounded-tr-xl"
                  style={{ borderColor: "var(--accent)" }}
                />
                <span
                  className="absolute bottom-0 left-0 w-5 h-5 border-b-[3px] border-l-[3px] rounded-bl-xl"
                  style={{ borderColor: "var(--accent)" }}
                />
                <span
                  className="absolute bottom-0 right-0 w-5 h-5 border-b-[3px] border-r-[3px] rounded-br-xl"
                  style={{ borderColor: "var(--accent)" }}
                />
              </div>
            </div>
          )}

          {/* Starting camera spinner */}
          {cameraState === "starting" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/85 text-[12px] p-4 text-center">
              <Camera className="w-6 h-6 opacity-80" />
              <div className="flex items-center gap-1.5">
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>正在启动后置摄像头…</span>
              </div>
            </div>
          )}

          {/* Unavailable / permission denied fallback view */}
          {cameraState === "unavailable" && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 text-white/85 text-[12px] p-5 text-center bg-slate-950/90">
              <CameraOff className="w-7 h-7 opacity-75 text-amber-300" />
              <div className="leading-relaxed opacity-90">{cameraError}</div>
              <button
                type="button"
                onClick={() => setCameraAttempt((n) => n + 1)}
                className="spring-btn mt-1 px-3 py-1.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer bg-white/15 hover:bg-white/25 text-white"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>重试开启摄像头</span>
              </button>
            </div>
          )}
        </div>

        {/* Hint or non-pairing feedback */}
        {statusNotice ? (
          <div
            className="rounded-xl px-3 py-2 text-[11.5px] leading-snug text-center"
            style={{
              background: "rgba(229, 153, 24, 0.16)",
              color: "var(--warn)",
              border: "1px solid rgba(229, 153, 24, 0.28)",
            }}
          >
            {statusNotice}
          </div>
        ) : (
          <div className="text-[11.5px] text-center opacity-70 leading-snug">{hint}</div>
        )}

        {/* Always-available Album QR Screenshot picker (zero dead-end!) */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handleSelectAlbumFile(e)}
        />
        <button
          type="button"
          disabled={decodingImage}
          onClick={() => fileInputRef.current?.click()}
          className="spring-btn w-full py-2.5 px-4 rounded-full text-[13px] font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 shadow-sm"
          style={{
            background: "var(--accent)",
            color: "var(--accent-text)",
          }}
        >
          {decodingImage ? (
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          ) : (
            <ImagePlus className="w-4 h-4 shrink-0" />
          )}
          <span className="truncate">
            {decodingImage ? "正在识别图片二维码…" : "从相册选择二维码截图识别"}
          </span>
        </button>

        <button
          type="button"
          onClick={handleClose}
          className="spring-btn w-full py-2 rounded-full text-[12.5px] font-medium cursor-pointer"
          style={{
            background: "rgba(var(--surface-muted-rgb), 0.72)",
            color: "var(--text-primary)",
          }}
        >
          取消
        </button>
      </div>
    </div>
  );
}
