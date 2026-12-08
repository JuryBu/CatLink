import {
  CheckCheck,
  Hash,
  Monitor,
  Paperclip,
  Search,
  Send,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
} from "lucide-react";
import { useState, type CSSProperties, type JSX } from "react";
import type { ResolvedTheme, UiPersonalization } from "../api/types";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";

export interface LivePreviewSandboxProps {
  personalization: UiPersonalization;
  resolvedTheme: ResolvedTheme;
  initialMode?: "desktop" | "mobile";
  showModeToggle?: boolean;
  compact?: boolean;
}

const THEME_TOKEN_VARS: Record<ResolvedTheme, Record<string, string>> = {
  light: {
    "--surface-rgb": "255, 255, 255",
    "--surface-elevated-rgb": "247, 250, 255",
    "--surface-muted-rgb": "236, 244, 253",
    "--bubble-in-rgb": "255, 255, 255",
    "--bubble-out-rgb": "205, 234, 255",
    "--border-color": "rgba(255, 255, 255, 0.65)",
    "--border-subtle": "rgba(15, 23, 42, 0.08)",
    "--text-primary": "#142033",
    "--text-secondary": "#485b74",
    "--text-muted": "#6c7f99",
    "--accent": "#2f9bf4",
    "--accent-strong": "#177ee0",
    "--accent-soft": "rgba(47, 155, 244, 0.16)",
    "--accent-text": "#ffffff",
    "--ok": "#12b886",
    "--dim-color": "245, 249, 255",
    "--shadow-glass": "0 8px 24px rgba(15, 32, 60, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.72)",
  },
  "warm-dark": {
    "--surface-rgb": "28, 29, 34",
    "--surface-elevated-rgb": "38, 39, 46",
    "--surface-muted-rgb": "48, 46, 44",
    "--bubble-in-rgb": "36, 37, 43",
    "--bubble-out-rgb": "118, 86, 44",
    "--border-color": "rgba(246, 206, 148, 0.22)",
    "--border-subtle": "rgba(255, 245, 230, 0.10)",
    "--text-primary": "#f6efe4",
    "--text-secondary": "#cfc2af",
    "--text-muted": "#9a8f7f",
    "--accent": "#ebb05e",
    "--accent-strong": "#f3c178",
    "--accent-soft": "rgba(235, 176, 94, 0.18)",
    "--accent-text": "#1c1812",
    "--ok": "#3cd09f",
    "--dim-color": "14, 14, 18",
    "--shadow-glass": "0 10px 28px rgba(0, 0, 0, 0.34), inset 0 1px 0 rgba(255, 238, 210, 0.12)",
  },
  "midnight-blue": {
    "--surface-rgb": "18, 27, 46",
    "--surface-elevated-rgb": "24, 37, 63",
    "--surface-muted-rgb": "31, 49, 82",
    "--bubble-in-rgb": "25, 39, 66",
    "--bubble-out-rgb": "28, 92, 138",
    "--border-color": "rgba(114, 206, 255, 0.24)",
    "--border-subtle": "rgba(186, 226, 255, 0.11)",
    "--text-primary": "#edf6ff",
    "--text-secondary": "#a8c4e3",
    "--text-muted": "#7b99bd",
    "--accent": "#5ac8fa",
    "--accent-strong": "#82d9ff",
    "--accent-soft": "rgba(90, 200, 250, 0.18)",
    "--accent-text": "#0a1929",
    "--ok": "#38d9a9",
    "--dim-color": "8, 14, 28",
    "--shadow-glass": "0 10px 28px rgba(4, 10, 24, 0.42), inset 0 1px 0 rgba(160, 224, 255, 0.14)",
  },
};

const THEME_LABEL_MAP: Record<ResolvedTheme, string> = {
  light: "清透浅雾",
  "warm-dark": "暖夜流光",
  "midnight-blue": "深夜星蓝",
};

export function LivePreviewSandbox({
  personalization,
  resolvedTheme,
  initialMode = "desktop",
  showModeToggle = true,
  compact = false,
}: LivePreviewSandboxProps): JSX.Element {
  const [mode, setMode] = useState<"desktop" | "mobile">(initialMode);

  const safeCustomWallpaper = sanitizeRasterImageDataUrl(personalization.custom_wallpaper_data_url);
  const safeChatWallpaper =
    sanitizeRasterImageDataUrl(personalization.page_wallpapers?.chat) ||
    (personalization.wallpaper_preset === "custom" ? safeCustomWallpaper : null);
  const safeListWallpaper = sanitizeRasterImageDataUrl(
    personalization.page_wallpapers?.messages || personalization.list_wallpaper_data_url
  );
  const isCustomWallpaper = Boolean(safeChatWallpaper);
  const wallpaperClass = isCustomWallpaper
    ? ""
    : `catlink-wp-${personalization.wallpaper_preset === "custom" ? "sky-mist" : personalization.wallpaper_preset}`;

  const ownerName = personalization.owner_display_name?.trim() || "我";
  const ownerInitial = ownerName.slice(0, 1).toUpperCase();
  const ownerAvatar = sanitizeRasterImageDataUrl(personalization.owner_avatar_data_url);

  const sandboxVars = {
    ...THEME_TOKEN_VARS[resolvedTheme],
    "--chrome-alpha": String(personalization.chrome_opacity),
    "--sidebar-alpha": String(personalization.sidebar_opacity),
    "--bubble-alpha": String(personalization.bubble_opacity),
    "--panel-alpha": String(personalization.panel_opacity),
    "--glass-blur": `${personalization.glass_blur_px}px`,
    "--wallpaper-dim": String(personalization.wallpaper_dim),
    "--font-scale": String(personalization.font_scale),
  } as CSSProperties;

  const bubblePad = personalization.compact_bubbles ? "px-2.5 py-1.5" : "px-3 py-2";
  const bubbleTextStyle: CSSProperties = {
    fontSize: `calc(${compact ? 11 : 12}px * var(--font-scale))`,
    lineHeight: personalization.compact_bubbles ? 1.38 : 1.5,
  };
  const metaTextStyle: CSSProperties = {
    fontSize: `calc(9.5px * var(--font-scale))`,
  };

  return (
    <div className="space-y-2.5 min-w-0">
      {showModeToggle && (
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 min-w-0">
            <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
            <span className="text-[12.5px] font-semibold truncate">实时效果沙盘</span>
            <span
              className="px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              {THEME_LABEL_MAP[resolvedTheme]}
            </span>
          </div>

          <div
            className="flex items-center gap-0.5 p-0.5 rounded-full shrink-0"
            style={{ background: "rgba(var(--surface-rgb), 0.42)", border: "1px solid var(--border-subtle)" }}
          >
            <button
              type="button"
              onClick={() => setMode("desktop")}
              className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
              style={{
                background: mode === "desktop" ? "var(--accent)" : "transparent",
                color: mode === "desktop" ? "var(--accent-text)" : "var(--text-secondary)",
              }}
            >
              <Monitor className="w-3 h-3" />
              <span>桌面三栏</span>
            </button>
            <button
              type="button"
              onClick={() => setMode("mobile")}
              className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
              style={{
                background: mode === "mobile" ? "var(--accent)" : "transparent",
                color: mode === "mobile" ? "var(--accent-text)" : "var(--text-secondary)",
              }}
            >
              <Smartphone className="w-3 h-3" />
              <span>手机竖屏</span>
            </button>
          </div>
        </div>
      )}

      {/* Sandbox Stage */}
      <div
        style={{
          ...sandboxVars,
          color: "var(--text-primary)",
          border: "1px solid var(--border-color)",
          boxShadow: "var(--shadow-glass)",
        }}
        className={`relative w-full overflow-hidden rounded-[22px] select-none transition-colors duration-200 ${
          mode === "mobile"
            ? "py-3.5 px-3 flex items-center justify-center"
            : ""
        }`}
      >
        {/* Outer stage wallpaper (for desktop directly, for mobile softly blurred ambient backdrop) */}
        <div
          className={`absolute inset-0 ${wallpaperClass}`}
          style={
            safeChatWallpaper
              ? {
                  backgroundImage: `url("${safeChatWallpaper}")`,
                  backgroundSize: "cover",
                  backgroundPosition: "center",
                }
              : undefined
          }
        />
        <div
          className="absolute inset-0 pointer-events-none"
          style={{
            background: `rgba(var(--dim-color), ${
              mode === "mobile" ? Math.min(0.55, personalization.wallpaper_dim + 0.18) : personalization.wallpaper_dim
            })`,
            backdropFilter: mode === "mobile" ? "blur(10px)" : undefined,
          }}
        />

        {mode === "desktop" ? (
          /* ================= DESKTOP 3-COLUMN LIVE PREVIEW ================= */
          <div
            className={`relative z-10 flex flex-col w-full ${
              compact ? "min-h-[256px]" : "min-h-[328px]"
            } p-2.5 gap-2`}
          >
            {/* Floating Top Chrome Bar */}
            <div className="glass-chrome rounded-full px-3 py-1.5 flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ background: "var(--ok)", boxShadow: "0 0 6px var(--ok)" }}
                />
                <span
                  className="font-bold tracking-tight truncate"
                  style={{ fontSize: `calc(11px * var(--font-scale))` }}
                >
                  猫猫连线
                </span>
                <span
                  className="px-1.5 py-0.5 rounded-full text-[9.5px] font-medium shrink-0 hidden sm:inline-block"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  云阵列 443 在线
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span
                  className="w-5 h-5 rounded-full flex items-center justify-center opacity-80"
                  style={{ background: "rgba(var(--surface-rgb), 0.35)" }}
                >
                  <SlidersHorizontal className="w-2.5 h-2.5" />
                </span>
                <span className="w-2 h-2 rounded-full opacity-45" style={{ background: "var(--text-secondary)" }} />
                <span className="w-2 h-2 rounded-full opacity-45" style={{ background: "var(--text-secondary)" }} />
              </div>
            </div>

            {/* Main Split Body */}
            <div className="flex-1 flex gap-2 min-h-0">
              {/* Narrow Left Conversation Sidebar */}
              <div
                className={`glass-sidebar rounded-[16px] flex flex-col overflow-hidden shrink-0 ${
                  compact ? "w-[96px] sm:w-[132px]" : "w-[104px] sm:w-[146px]"
                }`}
                style={
                  safeListWallpaper
                    ? {
                        backgroundImage: `linear-gradient(rgba(var(--surface-rgb), var(--sidebar-alpha)), rgba(var(--surface-rgb), var(--sidebar-alpha))), url("${safeListWallpaper}")`,
                        backgroundSize: "cover",
                        backgroundPosition: "center",
                      }
                    : undefined
                }
              >
                {/* Mini search */}
                <div className="p-2 pb-1.5 shrink-0">
                  <div className="glass-chrome rounded-full px-2 py-1 flex items-center gap-1">
                    <Search className="w-2.5 h-2.5 opacity-60 shrink-0" />
                    <span className="text-[9.5px] opacity-55 truncate">搜索会话…</span>
                  </div>
                </div>

                {/* 2 Sample Conversations */}
                <div className="px-1.5 pb-1.5 space-y-1 flex-1 min-h-0">
                  {/* Selected item */}
                  <div
                    className="rounded-[12px] p-1.5 flex items-start gap-1.5"
                    style={{
                      background: "rgba(var(--surface-rgb), calc(var(--bubble-alpha) * 0.88))",
                      border: "1px solid var(--border-color)",
                    }}
                  >
                    <div className="relative shrink-0">
                      <div
                        className="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        星
                      </div>
                      <span
                        className="absolute -right-0.5 -bottom-0.5 w-2 h-2 rounded-full border border-white/80"
                        style={{ background: "var(--ok)" }}
                      />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className="font-semibold truncate"
                          style={{ fontSize: `calc(10px * var(--font-scale))` }}
                        >
                          星海助手
                        </span>
                        <span className="text-[8.5px] opacity-60 shrink-0">刚刚</span>
                      </div>
                      <div
                        className="truncate opacity-70"
                        style={{ fontSize: `calc(9px * var(--font-scale))` }}
                      >
                        通透磨砂已实时生效
                      </div>
                    </div>
                  </div>

                  {/* Secondary board item */}
                  <div className="rounded-[12px] p-1.5 flex items-start gap-1.5">
                    <div
                      className="w-6 h-6 rounded-[8px] flex items-center justify-center shrink-0"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      <Hash className="w-3 h-3" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-1">
                        <span
                          className="font-medium truncate"
                          style={{ fontSize: `calc(10px * var(--font-scale))` }}
                        >
                          协作交流板
                        </span>
                        <span
                          className="px-1 rounded-full text-[8.5px] font-bold shrink-0"
                          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                        >
                          2
                        </span>
                      </div>
                      <div
                        className="truncate opacity-65"
                        style={{ fontSize: `calc(9px * var(--font-scale))` }}
                      >
                        版本进度已同步完成
                      </div>
                    </div>
                  </div>
                </div>

                {/* Mini drawer / panel opacity preview chip */}
                <div className="px-1.5 pb-1.5 shrink-0">
                  <div className="glass-panel rounded-[10px] px-2 py-1 flex items-center justify-between gap-1">
                    <span className="text-[8.5px] opacity-75 truncate">面板透明度</span>
                    <span
                      className="text-[8.5px] font-semibold tabular-nums shrink-0"
                      style={{ color: "var(--accent-strong)" }}
                    >
                      {Math.round(personalization.panel_opacity * 100)}%
                    </span>
                  </div>
                </div>
              </div>

              {/* Right Chat Stream + Floating Composer */}
              <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                {/* Chat Bubbles (Top-aligned avatars) */}
                <div className="flex-1 flex flex-col justify-center gap-2.5 px-1 py-1 min-w-0">
                  {/* Incoming bubble (avatar aligned to TOP) */}
                  <div className="flex items-start gap-2 min-w-0">
                    <div
                      className="w-7 h-7 rounded-full shrink-0 flex items-center justify-center text-[11px] font-bold shadow-sm mt-0.5"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      星
                    </div>
                    <div className="min-w-0 max-w-[84%]">
                      <div className="flex items-center gap-1 mb-0.5 px-0.5">
                        <span
                          className="catlink-sender-chip px-1.5 py-[0.5px] rounded-full font-semibold truncate"
                          style={metaTextStyle}
                        >
                          星海助手
                        </span>
                        <span className="glass-chrome px-1.5 py-[0.5px] rounded-full text-[8.5px] opacity-85 shrink-0">
                          开发机
                        </span>
                      </div>
                      <div
                        className={`glass-bubble-in rounded-[16px] rounded-tl-[5px] ${bubblePad}`}
                        style={bubbleTextStyle}
                      >
                        拖动滑块时，气泡透明度、磨砂模糊与字号都会在这里毫秒级同步预览。
                      </div>
                    </div>
                  </div>

                  {/* Outgoing bubble (owner avatar aligned to TOP) */}
                  <div className="flex items-start justify-end gap-2 min-w-0">
                    <div className="min-w-0 max-w-[82%] flex flex-col items-end">
                      <div
                        className={`glass-bubble-out rounded-[16px] rounded-tr-[5px] ${bubblePad}`}
                        style={bubbleTextStyle}
                      >
                        收到！壁纸层次很通透，文字也清晰护眼。
                      </div>
                      <div className="flex items-center gap-1 mt-0.5 px-1 opacity-70" style={metaTextStyle}>
                        <span>刚刚</span>
                        <CheckCheck className="w-3 h-3" style={{ color: "var(--accent-strong)" }} />
                      </div>
                    </div>
                    {ownerAvatar ? (
                      <img
                        src={ownerAvatar}
                        alt={ownerName}
                        className="w-7 h-7 rounded-full object-cover shrink-0 shadow-sm mt-0.5"
                      />
                    ) : (
                      <div
                        className="w-7 h-7 rounded-full shrink-0 flex items-center justify-center text-[11px] font-bold shadow-sm mt-0.5"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        {ownerInitial}
                      </div>
                    )}
                  </div>
                </div>

                {/* Floating Bottom Composer Pill */}
                <div className="glass-chrome rounded-full px-2.5 py-1.5 flex items-center justify-between gap-2 shrink-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Paperclip className="w-3 h-3 opacity-65 shrink-0" />
                    <span
                      className="opacity-60 truncate"
                      style={{ fontSize: `calc(10.5px * var(--font-scale))` }}
                    >
                      给星海助手发消息…
                    </span>
                  </div>
                  <div
                    className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 shadow-sm"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    <Send className="w-3 h-3" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* ================= MOBILE PORTRAIT LIVE PREVIEW ================= */
          <div className="relative z-10 w-[238px] sm:w-[254px] max-w-full">
            {/* Phone Bezel Frame */}
            <div
              className="rounded-[30px] p-[6px] shadow-2xl"
              style={{
                background:
                  resolvedTheme === "light"
                    ? "linear-gradient(145deg, rgba(255,255,255,0.86), rgba(210,224,244,0.72))"
                    : "linear-gradient(145deg, rgba(84,96,122,0.58), rgba(14,20,34,0.9))",
                border: "1px solid var(--border-color)",
              }}
            >
              {/* Full-bleed Inner Phone Screen */}
              <div
                className={`relative rounded-[24px] overflow-hidden flex flex-col justify-between ${
                  compact ? "h-[330px]" : "h-[372px]"
                }`}
              >
                {/* Edge-to-edge Phone Wallpaper + Dim */}
                <div
                  className={`absolute inset-0 ${wallpaperClass}`}
                  style={
                    safeChatWallpaper
                      ? {
                          backgroundImage: `url("${safeChatWallpaper}")`,
                          backgroundSize: "cover",
                          backgroundPosition: "center",
                        }
                      : undefined
                  }
                />
                <div
                  className="absolute inset-0 pointer-events-none"
                  style={{ background: "rgba(var(--dim-color), var(--wallpaper-dim))" }}
                />

                {/* Top Status + Floating Pill Header */}
                <div className="relative z-10 px-2.5 pt-2 space-y-1.5 shrink-0">
                  {/* Simulated notch / status row */}
                  <div className="flex items-center justify-between px-2 text-[9px] font-semibold opacity-80">
                    <span>09:41</span>
                    <span className="w-12 h-2.5 rounded-full bg-black/55" />
                    <span>5G</span>
                  </div>

                  {/* Floating Header Pill */}
                  <div className="glass-chrome rounded-full px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <div
                        className="w-6 h-6 rounded-full flex items-center justify-center text-[10px] font-bold shrink-0"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        星
                      </div>
                      <div className="min-w-0">
                        <div
                          className="font-semibold truncate leading-tight"
                          style={{ fontSize: `calc(10.5px * var(--font-scale))` }}
                        >
                          星海助手
                        </div>
                        <div className="flex items-center gap-1 text-[8.5px] opacity-75">
                          <span className="w-1.5 h-1.5 rounded-full" style={{ background: "var(--ok)" }} />
                          <span>在线</span>
                        </div>
                      </div>
                    </div>
                    <span className="glass-panel px-1.5 py-0.5 rounded-full text-[8.5px] shrink-0">
                      {Math.round(personalization.panel_opacity * 100)}%
                    </span>
                  </div>
                </div>

                {/* Phone Dual-Person Chat Stream */}
                <div className="relative z-10 flex-1 flex flex-col justify-center gap-2.5 px-2.5 py-2 min-h-0 overflow-hidden">
                  {/* Incoming message (top-aligned avatar) */}
                  <div className="flex items-start gap-1.5 min-w-0">
                    <div
                      className="w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-[10px] font-bold shadow-sm mt-0.5"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      星
                    </div>
                    <div className="min-w-0 max-w-[82%] flex flex-col items-start">
                      <span
                        className="catlink-sender-chip px-1.5 py-[0.5px] rounded-full font-semibold mb-0.5 truncate max-w-full"
                        style={metaTextStyle}
                      >
                        星海助手
                      </span>
                      <div
                        className={`glass-bubble-in rounded-[15px] rounded-tl-[4px] ${bubblePad}`}
                        style={bubbleTextStyle}
                      >
                        手机端全屏壁纸无白边，磨砂浮层清晰通透！
                      </div>
                    </div>
                  </div>

                  {/* Outgoing message (top-aligned owner avatar) */}
                  <div className="flex items-start justify-end gap-1.5 min-w-0">
                    <div className="max-w-[80%] flex flex-col items-end">
                      <div
                        className={`glass-bubble-out rounded-[15px] rounded-tr-[4px] ${bubblePad}`}
                        style={bubbleTextStyle}
                      >
                        太顺手了，单手读消息很舒服。
                      </div>
                      <div className="flex items-center gap-0.5 mt-0.5 px-1 opacity-75 text-[8.5px]">
                        <span>已送达</span>
                        <CheckCheck className="w-2.5 h-2.5" style={{ color: "var(--accent-strong)" }} />
                      </div>
                    </div>
                    {ownerAvatar ? (
                      <img
                        src={ownerAvatar}
                        alt={ownerName}
                        className="w-6 h-6 rounded-full object-cover shrink-0 shadow-sm mt-0.5"
                      />
                    ) : (
                      <div
                        className="w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-[10px] font-bold shadow-sm mt-0.5"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        {ownerInitial}
                      </div>
                    )}
                  </div>
                </div>

                {/* High-Legibility Floating Bottom Composer Capsule + Gesture Pill */}
                <div className="relative z-10 px-2.5 pb-2 pt-1 space-y-1.5 shrink-0">
                  <div className="glass-nav-pill rounded-full px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <span
                      className="opacity-65 truncate"
                      style={{ fontSize: `calc(10px * var(--font-scale))` }}
                    >
                      输入消息…
                    </span>
                    <div
                      className="w-5 h-5 rounded-full flex items-center justify-center shrink-0"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      <Send className="w-2.5 h-2.5" />
                    </div>
                  </div>
                  <div className="flex justify-center">
                    <span
                      className="w-16 h-1 rounded-full opacity-55"
                      style={{ background: "var(--text-primary)" }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Live Parameter Telemetry Strip */}
      <div className="flex items-center justify-between gap-1.5 flex-wrap text-[10.5px] px-1 opacity-75">
        <span className="tabular-nums">
          顶底 {Math.round(personalization.chrome_opacity * 100)}% · 侧栏 {Math.round(personalization.sidebar_opacity * 100)}% · 气泡 {Math.round(personalization.bubble_opacity * 100)}%
        </span>
        <span className="tabular-nums">
          模糊 {personalization.glass_blur_px}px · 遮罩 {Math.round(personalization.wallpaper_dim * 100)}% · 字号 {Math.round(personalization.font_scale * 100)}%
        </span>
      </div>
    </div>
  );
}
