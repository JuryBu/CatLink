import {
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Image as ImageIcon,
  Layers,
  MapPin,
  Moon,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  Sliders,
  Sparkles,
  Sun,
  Sunset,
  Trash2,
  Type,
  User,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { registerCatLinkBackHandler } from "../api/platform";
import {
  DEFAULT_PERSONALIZATION,
  DEFAULT_THEME_SCHEDULE,
  type BackendStorageStats,
  type DirectoryEntity,
  type PageWallpaperSlot,
  type ResolvedTheme,
  type ThemeMode,
  type UiPersonalization,
  type WallpaperPresetId,
} from "../api/types";
import {
  formatHostName,
  formatMachineName,
  getFriendlyDisplayTitle,
} from "../utils/entityHelpers";
import {
  estimateLocalStorageFootprintBytes,
  sanitizeRasterImageDataUrl,
} from "../utils/storageBudget";
import { formatBeijingClock, formatBytes, formatLocalClock } from "../utils/themeSchedule";
import { resolveEffectiveThemeSchedule } from "../utils/solarTheme";
import { AvatarCropModal } from "./AvatarCropModal";
import { LivePreviewSandbox } from "./LivePreviewSandbox";
import { WallpaperCropModal } from "./WallpaperCropModal";
import { MOBILE_FLOATING_NAV_SAFE_PB_CLASS } from "../utils/navigationStack";
import { computeWallpaperTargetAspect } from "../utils/wallpaperAspect";

export interface AppearancePageProps {
  personalization: UiPersonalization;
  resolvedTheme: ResolvedTheme;
  nowMs: number;
  entities: DirectoryEntity[];
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  onUpdate: (patch: Partial<UiPersonalization>, opts?: { skipCloudSync?: boolean }) => void;
  onClearMemoryCache: () => Promise<{ backendCleared?: boolean; backendError?: string } | void>;
  onRefreshSolarLocation?: () => Promise<{ ok: boolean; label?: string; error?: string }>;
}

interface PendingAvatarCrop {
  targetId: string;
  targetLabel: string;
  file: File;
}

type WallpaperTargetKind = "global" | PageWallpaperSlot;

interface PendingWallpaperCrop {
  target: WallpaperTargetKind;
  title: string;
  previewMode: "chat" | "list" | "settings";
  file: File;
}

const PAGE_WALLPAPER_SLOTS: Array<{
  slot: PageWallpaperSlot;
  label: string;
  desc: string;
  previewMode: "chat" | "list" | "settings";
}> = [
  { slot: "messages", label: "消息列表页", desc: "主会话列表与左侧栏背景", previewMode: "list" },
  { slot: "chat", label: "聊天窗口页", desc: "默认对话与交流板聊天背景", previewMode: "chat" },
  { slot: "contacts", label: "通讯录页", desc: "全机对话目录与通讯录背景", previewMode: "list" },
  { slot: "settings", label: "设置与外观页", desc: "设置中心、外观与设备页背景", previewMode: "settings" },
];

const STYLE_PRESETS: Array<{
  id: string;
  title: string;
  desc: string;
  swatchCls: string;
  patch: Partial<UiPersonalization>;
}> = [
  {
    id: "evo-d",
    title: "清透悬浮",
    desc: "全屏夏空粉霞 + 悬浮磨砂药丸零白边",
    swatchCls: "catlink-wp-sky-mist",
    patch: {
      theme_mode: "light",
      wallpaper_preset: "sky-mist",
      chrome_opacity: 0.68,
      sidebar_opacity: 0.62,
      bubble_opacity: 0.88,
      panel_opacity: 0.78,
      glass_blur_px: 16,
      wallpaper_dim: 0.16,
    },
  },
  {
    id: "evo-e",
    title: "暖夜流光",
    desc: "暖炭微光 + 悬浮暗夜磨砂玻璃",
    swatchCls: "catlink-wp-warm-sunset",
    patch: {
      theme_mode: "warm_dark",
      wallpaper_preset: "warm-sunset",
      chrome_opacity: 0.66,
      sidebar_opacity: 0.60,
      bubble_opacity: 0.84,
      panel_opacity: 0.78,
      glass_blur_px: 16,
      wallpaper_dim: 0.24,
    },
  },
  {
    id: "star-b",
    title: "深夜星蓝",
    desc: "星海冰青玻璃，熬夜护眼高通透",
    swatchCls: "catlink-wp-midnight-stars",
    patch: {
      theme_mode: "midnight_blue",
      wallpaper_preset: "midnight-stars",
      chrome_opacity: 0.68,
      sidebar_opacity: 0.60,
      bubble_opacity: 0.84,
      panel_opacity: 0.78,
      glass_blur_px: 16,
      wallpaper_dim: 0.22,
    },
  },
  {
    id: "auto-solar",
    title: "自动昼夜 · 真实日出日落",
    desc: "随所在地真实日出日落自动切换清透 / 暖夜 / 星蓝",
    swatchCls: "catlink-wp-aurora-teal",
    patch: {
      theme_mode: "auto",
      theme_auto_solar: true,
      chrome_opacity: 0.68,
      sidebar_opacity: 0.62,
      bubble_opacity: 0.86,
      panel_opacity: 0.78,
      glass_blur_px: 16,
    },
  },
];

const WALLPAPER_SWATCHES: Array<{ id: WallpaperPresetId; name: string; cls: string }> = [
  { id: "sky-mist", name: "夏空粉霞", cls: "catlink-wp-sky-mist" },
  { id: "warm-sunset", name: "暖夜海港", cls: "catlink-wp-warm-sunset" },
  { id: "midnight-stars", name: "深夜星海", cls: "catlink-wp-midnight-stars" },
  { id: "aurora-teal", name: "极光青雾", cls: "catlink-wp-aurora-teal" },
  { id: "none", name: "纯净无图", cls: "catlink-wp-none" },
];

const RESOLVED_THEME_NAMES: Record<ResolvedTheme, string> = {
  light: "清透浅雾",
  "warm-dark": "暖夜流光",
  "midnight-blue": "深夜星蓝",
};

function parseHhmmToMinutes(hhmm: string, fallbackMinutes: number): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return fallbackMinutes;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
  return h * 60 + min;
}

function formatMinutesClock(minutes: number): string {
  const clamped = Math.max(0, Math.min(1440, minutes));
  const h = String(Math.floor(clamped / 60)).padStart(2, "0");
  const m = String(clamped % 60).padStart(2, "0");
  return `${h}:${m}`;
}

const SCHEDULE_BAND_META: Record<ResolvedTheme, { label: string; background: string }> = {
  light: {
    label: "日间清透浅雾",
    background: "linear-gradient(90deg, #8cc8ff, #f6dce8)",
  },
  "warm-dark": {
    label: "傍晚暖夜流光",
    background: "linear-gradient(90deg, #5d4034, #b37544)",
  },
  "midnight-blue": {
    label: "深夜星蓝",
    background: "linear-gradient(90deg, #173669, #0c1a33)",
  },
};

function buildScheduleTimelineSegments(schedule: UiPersonalization["theme_schedule"]): Array<{
  key: string;
  widthPct: number;
  background: string;
  title: string;
}> {
  const points: Array<{ min: number; theme: ResolvedTheme }> = [
    { min: parseHhmmToMinutes(schedule.light_start, 7 * 60), theme: "light" },
    { min: parseHhmmToMinutes(schedule.warm_dark_start, 18 * 60 + 30), theme: "warm-dark" },
    { min: parseHhmmToMinutes(schedule.midnight_start, 22 * 60 + 30), theme: "midnight-blue" },
  ];
  points.sort((a, b) => a.min - b.min);

  const rawRanges: Array<{ start: number; end: number; theme: ResolvedTheme }> = [
    { start: 0, end: points[0].min, theme: points[points.length - 1].theme },
    { start: points[0].min, end: points[1].min, theme: points[0].theme },
    { start: points[1].min, end: points[2].min, theme: points[1].theme },
    { start: points[2].min, end: 1440, theme: points[2].theme },
  ];

  return rawRanges
    .filter((seg) => seg.end > seg.start)
    .map((seg, idx) => {
      const meta = SCHEDULE_BAND_META[seg.theme];
      return {
        key: `${idx}-${seg.theme}-${seg.start}-${seg.end}`,
        widthPct: ((seg.end - seg.start) / 1440) * 100,
        background: meta.background,
        title: `${meta.label} ${formatMinutesClock(seg.start)}–${formatMinutesClock(seg.end)}`,
      };
    });
}

export function AppearancePage({
  personalization,
  resolvedTheme,
  nowMs,
  entities,
  imageCacheBytes,
  backendStorage,
  onUpdate,
  onClearMemoryCache,
  onRefreshSolarLocation,
}: AppearancePageProps) {
  const [tip, setTip] = useState<string | null>(null);
  const [avatarSearch, setAvatarSearch] = useState("");
  const hasAvatarSearch = avatarSearch.trim().length > 0;
  useEffect(() => {
    if (!hasAvatarSearch) return;
    return registerCatLinkBackHandler(() => {
      setAvatarSearch("");
      return true;
    }, 10);
  }, [hasAvatarSearch]);
  const [pendingCrop, setPendingCrop] = useState<PendingAvatarCrop | null>(null);
  const [pendingWallpaperCrop, setPendingWallpaperCrop] = useState<PendingWallpaperCrop | null>(null);
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(true);
  const [mobilePreviewSticky, setMobilePreviewSticky] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [refreshingSolar, setRefreshingSolar] = useState(false);
  const [showAllAvatarEntities, setShowAllAvatarEntities] = useState(false);

  const pendingTargetRef = useRef<{ id: string; label: string }>({ id: "__owner__", label: "我的头像" });
  const pendingWallpaperTargetRef = useRef<{
    target: WallpaperTargetKind;
    title: string;
    previewMode: "chat" | "list" | "settings";
  }>({ target: "global", title: "调整全屏通用壁纸", previewMode: "chat" });
  const wallpaperInput = useRef<HTMLInputElement | null>(null);
  const avatarInput = useRef<HTMLInputElement | null>(null);

  const matchedAvatarEntities = useMemo(() => {
    const q = avatarSearch.trim().toLowerCase();
    return entities.filter((e) => {
      if (!q) return true;
      const displayTitle = getFriendlyDisplayTitle(e, personalization).toLowerCase();
      return (
        displayTitle.includes(q) ||
        e.title.toLowerCase().includes(q) ||
        (e.machine_id || "").toLowerCase().includes(q) ||
        (e.host || "").toLowerCase().includes(q)
      );
    });
  }, [entities, avatarSearch, personalization]);

  const filteredEntities = useMemo(() => {
    if (avatarSearch.trim() || showAllAvatarEntities) {
      return matchedAvatarEntities;
    }
    return matchedAvatarEntities.slice(0, 60);
  }, [matchedAvatarEntities, avatarSearch, showAllAvatarEntities]);

  const triggerAvatarPick = (targetId: string, targetLabel: string) => {
    pendingTargetRef.current = { id: targetId, label: targetLabel };
    avatarInput.current?.click();
  };

  const onAvatarFileSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setPendingCrop({
      targetId: pendingTargetRef.current.id,
      targetLabel: pendingTargetRef.current.label,
      file,
    });
  };

  const handleAvatarCropConfirm = (result: { dataUrl: string; approxBytes: number }) => {
    if (!pendingCrop) return;
    if (pendingCrop.targetId === "__owner__") {
      onUpdate({ owner_avatar_data_url: result.dataUrl });
      setTip(`已更新我的气泡头像（裁剪压缩后仅占 ${formatBytes(result.approxBytes)}）`);
    } else {
      onUpdate({
        entity_avatars: {
          ...(personalization.entity_avatars || {}),
          [pendingCrop.targetId]: result.dataUrl,
        },
      });
      setTip(`已为「${pendingCrop.targetLabel}」设置新头像（仅占 ${formatBytes(result.approxBytes)}）`);
    }
    setPendingCrop(null);
  };

  const pickWallpaper = (
    target: WallpaperTargetKind,
    title: string,
    previewMode: "chat" | "list" | "settings"
  ) => {
    pendingWallpaperTargetRef.current = { target, title, previewMode };
    wallpaperInput.current?.click();
  };

  const onWallpaperFileSelected = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const meta = pendingWallpaperTargetRef.current;
    setPendingWallpaperCrop({
      target: meta.target,
      title: meta.title,
      previewMode: meta.previewMode,
      file,
    });
  };

  const handleWallpaperCropConfirm = (res: {
    dataUrl: string;
    approxBytes: number;
    width: number;
    height: number;
  }) => {
    if (!pendingWallpaperCrop) return;
    const { target, file } = pendingWallpaperCrop;
    if (target === "global") {
      onUpdate(
        {
          wallpaper_preset: "custom",
          custom_wallpaper_data_url: res.dataUrl,
          custom_wallpaper_name: file.name,
        },
        { skipCloudSync: true }
      );
      setTip(`已应用裁剪后的全屏壁纸（${res.width}×${res.height}，仅占 ${formatBytes(res.approxBytes)}）`);
    } else {
      const nextPages = { ...(personalization.page_wallpapers || {}), [target]: res.dataUrl };
      onUpdate(
        {
          page_wallpapers: nextPages,
          ...(target === "messages" ? { list_wallpaper_data_url: null } : {}),
        },
        { skipCloudSync: true }
      );
      const slotName = PAGE_WALLPAPER_SLOTS.find((s) => s.slot === target)?.label || "页面";
      setTip(`已更新「${slotName}」独立壁纸（${res.width}×${res.height}，仅占 ${formatBytes(res.approxBytes)}）`);
    }
    setPendingWallpaperCrop(null);
  };

  const clearPageWallpaper = (slot: PageWallpaperSlot) => {
    const nextPages = { ...(personalization.page_wallpapers || {}) };
    delete nextPages[slot];
    onUpdate(
      {
        page_wallpapers: nextPages,
        ...(slot === "messages" ? { list_wallpaper_data_url: null } : {}),
      },
      { skipCloudSync: true }
    );
    const slotName = PAGE_WALLPAPER_SLOTS.find((s) => s.slot === slot)?.label || "该页面";
    setTip(`已清除「${slotName}」独立壁纸，恢复跟随全局壁纸`);
  };

  const applyWallpaperToAllPages = (dataUrl: string, sourceLabel: string) => {
    onUpdate(
      {
        wallpaper_preset: "custom",
        custom_wallpaper_data_url: dataUrl,
        custom_wallpaper_name: sourceLabel,
        list_wallpaper_data_url: null,
        page_wallpapers: {},
      },
      { skipCloudSync: true }
    );
    setTip(`已将「${sourceLabel}」同步应用为全部页面统一壁纸`);
  };

  const getCropAspectForTarget = (target: WallpaperTargetKind): number => {
    if (typeof window === "undefined") return 9 / 19.5;
    return computeWallpaperTargetAspect(target, window.innerWidth, window.innerHeight);
  };

  const updateScheduleField = (field: "light_start" | "warm_dark_start" | "midnight_start", value: string) => {
    if (!value) return;
    onUpdate({
      theme_schedule: {
        ...personalization.theme_schedule,
        [field]: value,
      },
    });
  };

  const solarEnabled = personalization.theme_auto_solar !== false;
  const now = new Date(nowMs);
  const localDayTzKey = `${now.toDateString()}_${now.getTimezoneOffset()}`;
  const effectiveScheduleInfo = useMemo(
    () => resolveEffectiveThemeSchedule(personalization, new Date(nowMs)),
    [
      personalization.theme_schedule,
      personalization.theme_auto_solar,
      personalization.solar_location,
      localDayTzKey,
    ]
  );

  const displayClockText = effectiveScheduleInfo.usingSolar
    ? formatLocalClock(now)
    : formatBeijingClock(now);

  const handleRefreshSolarLocation = async () => {
    if (!onRefreshSolarLocation || refreshingSolar) return;
    setRefreshingSolar(true);
    try {
      const res = await onRefreshSolarLocation();
      if (res.ok && res.label) {
        setTip(`已更新定位为「${res.label}」，今日日出日落切换时刻已同步`);
      } else {
        setTip(res.error || "暂未能获取大致位置，当前继续沿用已有或预设时刻");
      }
    } finally {
      setRefreshingSolar(false);
    }
  };

  const storageBytes = estimateLocalStorageFootprintBytes();
  const backendCacheBytes =
    (backendStorage?.uploads_cache?.bytes ?? 0) + (backendStorage?.bundle_preview_cache?.bytes ?? 0);
  const ringBytes = backendStorage?.ring_store?.totalBytes ?? 0;

  const scheduleTimelineSegments = useMemo(
    () => buildScheduleTimelineSegments(effectiveScheduleInfo.schedule),
    [effectiveScheduleInfo.schedule]
  );

  const safeCustomWallpaperUrl = sanitizeRasterImageDataUrl(personalization.custom_wallpaper_data_url);
  const pageWallpaperUrls: Record<PageWallpaperSlot, string | null> = {
    messages: sanitizeRasterImageDataUrl(
      personalization.page_wallpapers?.messages || personalization.list_wallpaper_data_url
    ),
    chat: sanitizeRasterImageDataUrl(personalization.page_wallpapers?.chat),
    contacts: sanitizeRasterImageDataUrl(personalization.page_wallpapers?.contacts),
    settings: sanitizeRasterImageDataUrl(personalization.page_wallpapers?.settings),
  };
  const safeOwnerAvatarUrl = sanitizeRasterImageDataUrl(personalization.owner_avatar_data_url);

  const fontScalePct = Math.round(personalization.font_scale * 100);
  const fontScaleDesc =
    fontScalePct <= 92 ? "精致紧凑" : fontScalePct <= 104 ? "标准舒适" : fontScalePct <= 116 ? "清晰偏大" : "大字护眼";

  return (
    <main
      className={`catlink-mobile-page-fade flex-1 overflow-y-auto overflow-x-hidden px-3 sm:px-4 md:px-6 ${MOBILE_FLOATING_NAV_SAFE_PB_CLASS} md:pb-8 min-w-0`}
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      {/* Hidden File Inputs */}
      <input
        ref={wallpaperInput}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={onWallpaperFileSelected}
      />
      <input
        ref={avatarInput}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={onAvatarFileSelected}
      />

      {/* Interactive Circular Avatar Cropper Modal */}
      {pendingCrop && (
        <AvatarCropModal
          file={pendingCrop.file}
          title={
            pendingCrop.targetId === "__owner__"
              ? "裁剪我的气泡头像"
              : `裁剪「${pendingCrop.targetLabel}」头像`
          }
          onConfirm={handleAvatarCropConfirm}
          onCancel={() => setPendingCrop(null)}
        />
      )}

      {/* Interactive QQ-Style Wallpaper Move & Zoom Cropper Modal */}
      {pendingWallpaperCrop && (
        <WallpaperCropModal
          file={pendingWallpaperCrop.file}
          title={pendingWallpaperCrop.title}
          targetAspect={getCropAspectForTarget(pendingWallpaperCrop.target)}
          previewMode={pendingWallpaperCrop.previewMode}
          onConfirm={handleWallpaperCropConfirm}
          onCancel={() => setPendingWallpaperCrop(null)}
        />
      )}

      <div className="max-w-[1280px] mx-auto space-y-4">
        {/* Top Hero Header */}
        <div className="glass-panel rounded-[24px] p-4 sm:p-5 flex items-center justify-between gap-3 flex-wrap">
          <div className="min-w-0">
            <h1 className="text-[16px] sm:text-[17.5px] font-bold flex items-center gap-2">
              <Sparkles className="w-5 h-5 shrink-0" style={{ color: "var(--accent)" }} />
              <span className="truncate">外观工坊、壁纸与全区域透明度</span>
            </h1>
            <p className="text-[12px] mt-0.5 leading-relaxed" style={{ color: "var(--text-secondary)" }}>
              拖动任何滑块即可在沙盘中毫秒级实时预览界面效果 · 当前 {displayClockText}（{RESOLVED_THEME_NAMES[resolvedTheme]}）
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              onUpdate({
                theme_mode: DEFAULT_PERSONALIZATION.theme_mode,
                theme_schedule: { ...DEFAULT_THEME_SCHEDULE },
                theme_auto_solar: DEFAULT_PERSONALIZATION.theme_auto_solar,
                wallpaper_preset: DEFAULT_PERSONALIZATION.wallpaper_preset,
                custom_wallpaper_data_url: null,
                custom_wallpaper_name: null,
                list_wallpaper_data_url: null,
                page_wallpapers: {},
                floating_chrome: DEFAULT_PERSONALIZATION.floating_chrome,
                chrome_opacity: DEFAULT_PERSONALIZATION.chrome_opacity,
                sidebar_opacity: DEFAULT_PERSONALIZATION.sidebar_opacity,
                bubble_opacity: DEFAULT_PERSONALIZATION.bubble_opacity,
                panel_opacity: DEFAULT_PERSONALIZATION.panel_opacity,
                glass_blur_px: DEFAULT_PERSONALIZATION.glass_blur_px,
                wallpaper_dim: DEFAULT_PERSONALIZATION.wallpaper_dim,
                spring_animations: DEFAULT_PERSONALIZATION.spring_animations,
                reduced_motion: DEFAULT_PERSONALIZATION.reduced_motion,
                compact_bubbles: DEFAULT_PERSONALIZATION.compact_bubbles,
                font_scale: DEFAULT_PERSONALIZATION.font_scale,
              });
              setTip("已恢复默认清透悬浮外观参数（保留个人头像与对话备注）");
            }}
            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>恢复默认外观</span>
          </button>
        </div>

        {tip && (
          <div
            className="anim-pop glass-panel rounded-2xl px-4 py-2.5 text-[12px] font-medium flex items-center justify-between gap-2"
            style={{ color: "var(--accent-strong)" }}
          >
            <span className="min-w-0 break-words">{tip}</span>
            <button
              type="button"
              onClick={() => setTip(null)}
              className="text-[11px] opacity-70 hover:opacity-100 shrink-0 cursor-pointer"
            >
              知道了
            </button>
          </div>
        )}

        {/* Mobile & Tablet (< lg) Collapsible / Optional Sticky Top Preview */}
        <div className={`lg:hidden ${mobilePreviewSticky ? "sticky top-2 z-20" : ""}`}>
          <div className="glass-panel rounded-[24px] p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMobilePreviewOpen((v) => !v)}
                className="flex items-center gap-1.5 text-[13px] font-semibold cursor-pointer min-w-0"
              >
                <Sparkles className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                <span className="truncate">实时界面预览沙盘</span>
                {mobilePreviewOpen ? (
                  <ChevronUp className="w-4 h-4 opacity-70 shrink-0" />
                ) : (
                  <ChevronDown className="w-4 h-4 opacity-70 shrink-0" />
                )}
              </button>

              {mobilePreviewOpen && (
                <button
                  type="button"
                  onClick={() => setMobilePreviewSticky((v) => !v)}
                  className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer shrink-0"
                  style={{
                    background: mobilePreviewSticky ? "var(--accent)" : "rgba(var(--surface-rgb), 0.45)",
                    color: mobilePreviewSticky ? "var(--accent-text)" : "var(--text-secondary)",
                  }}
                >
                  <Pin className="w-3 h-3" />
                  <span>{mobilePreviewSticky ? "已吸顶" : "吸顶跟随"}</span>
                </button>
              )}
            </div>

            {mobilePreviewOpen && (
              <LivePreviewSandbox
                personalization={personalization}
                resolvedTheme={resolvedTheme}
                initialMode="mobile"
                showModeToggle
                compact
              />
            )}
          </div>
        </div>

        {/* Main Responsive Workspace: Desktop Sticky Left Sandbox + Right Controls */}
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(360px,440px)_minmax(0,1fr)] xl:grid-cols-[minmax(400px,480px)_minmax(0,1fr)] gap-4 items-start">
          {/* Desktop Sticky Live Preview Column */}
          <aside className="hidden lg:block lg:sticky lg:top-3 lg:self-start space-y-3 min-w-0">
            <div className="glass-panel rounded-[24px] p-4 space-y-3">
              <LivePreviewSandbox
                personalization={personalization}
                resolvedTheme={resolvedTheme}
                initialMode="desktop"
                showModeToggle
              />

              <div
                className="rounded-2xl p-3 text-[11.5px] leading-relaxed"
                style={{
                  background: "rgba(var(--surface-rgb), 0.4)",
                  border: "1px solid var(--border-subtle)",
                  color: "var(--text-secondary)",
                }}
              >
                沙盘与真实聊天窗共享同一套壁纸、遮罩、液态毛玻璃与字号变量；边拖右侧滑块边看此处变化，所见即所得。
              </div>
            </div>
          </aside>

          {/* Right Fine-Tuning Control Stack */}
          <div className="space-y-4 min-w-0">
            {/* 1. One-Click Style Presets + Auto Day/Night Schedule */}
            <section className="glass-panel rounded-[24px] p-4 space-y-3.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                  <Clock className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                  <span>一键风格预设与自动昼夜时刻表</span>
                </div>
                <span className="text-[11px] opacity-70 tabular-nums shrink-0">{displayClockText}</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {STYLE_PRESETS.map((p) => {
                  const hasCustomWallpaper =
                    personalization.wallpaper_preset === "custom" && Boolean(safeCustomWallpaperUrl);
                  const isCurrentPreset =
                    p.patch.theme_mode === personalization.theme_mode &&
                    (hasCustomWallpaper ||
                      !p.patch.wallpaper_preset ||
                      p.patch.wallpaper_preset === personalization.wallpaper_preset) &&
                    (p.patch.theme_auto_solar === undefined || p.patch.theme_auto_solar === solarEnabled);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => {
                        const effectivePatch: Partial<UiPersonalization> = { ...p.patch };
                        if (hasCustomWallpaper && effectivePatch.wallpaper_preset) {
                          delete effectivePatch.wallpaper_preset;
                        }
                        onUpdate(effectivePatch);
                        setTip(
                          hasCustomWallpaper && p.patch.wallpaper_preset
                            ? `已切换至「${p.title}」（保留你的自定义壁纸）`
                            : `已切换至「${p.title}」`
                        );
                        if (p.patch.theme_auto_solar === true && !effectiveScheduleInfo.usingSolar) {
                          void handleRefreshSolarLocation();
                        }
                      }}
                      className="spring-btn text-left p-3 rounded-2xl cursor-pointer flex items-center gap-3 min-w-0"
                      style={{
                        background: isCurrentPreset
                          ? "rgba(var(--surface-rgb), 0.62)"
                          : "rgba(var(--surface-rgb), 0.40)",
                        border: isCurrentPreset
                          ? "1.5px solid var(--accent)"
                          : "1px solid var(--border-color)",
                      }}
                    >
                      <div
                        className={`w-10 h-10 rounded-xl shrink-0 ${p.swatchCls}`}
                        style={{ border: "1px solid var(--border-color)" }}
                      />
                      <div className="min-w-0">
                        <div className="font-semibold text-[13px] truncate">{p.title}</div>
                        <div
                          className="text-[11px] mt-0.5 line-clamp-2 leading-snug"
                          style={{ color: "var(--text-secondary)" }}
                        >
                          {p.desc}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Theme Mode Pills */}
              <div className="flex flex-wrap gap-1.5 pt-1">
                {(
                  [
                    { id: "auto", label: "自动昼夜三段" },
                    { id: "light", label: "锁定清透浅雾" },
                    { id: "warm_dark", label: "锁定暖夜微光" },
                    { id: "midnight_blue", label: "锁定深夜星蓝" },
                  ] as Array<{ id: ThemeMode; label: string }>
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => onUpdate({ theme_mode: m.id })}
                    className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer"
                    style={{
                      background:
                        personalization.theme_mode === m.id
                          ? "var(--accent)"
                          : "rgba(var(--surface-rgb), 0.45)",
                      color:
                        personalization.theme_mode === m.id
                          ? "var(--accent-text)"
                          : "var(--text-secondary)",
                    }}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {/* 3-Segment Solar / Manual Schedule Card */}
              <div
                className="rounded-2xl p-3.5 space-y-3 min-w-0"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                  opacity: personalization.theme_mode === "auto" ? 1 : 0.78,
                }}
              >
                {/* Solar Auto-Adaptation Toggle Row */}
                <div className="flex items-center justify-between gap-2.5 min-w-0">
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    <MapPin className="w-3.5 h-3.5 mt-0.5 shrink-0" style={{ color: "var(--accent)" }} />
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold leading-snug break-words">
                        随所在地真实日出日落自动切换（IP 联网）
                      </div>
                      <div className="text-[10.5px] opacity-65 leading-snug mt-0.5">
                        按大致城市计算当日天文昼夜，绝不保存 IP 地址
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={solarEnabled}
                    aria-label="随所在地真实日出日落自动切换"
                    onClick={() => {
                      const nextEnabled = !solarEnabled;
                      onUpdate({ theme_auto_solar: nextEnabled });
                      if (nextEnabled && !effectiveScheduleInfo.usingSolar) {
                        void handleRefreshSolarLocation();
                      }
                    }}
                    className="spring-btn w-10 h-5.5 rounded-full p-0.5 transition-colors cursor-pointer shrink-0"
                    style={{ background: solarEnabled ? "var(--accent)" : "rgba(128,148,178,0.36)" }}
                  >
                    <span
                      className="block w-4.5 h-4.5 rounded-full bg-white shadow transition-transform"
                      style={{ transform: solarEnabled ? "translateX(18px)" : "translateX(0px)" }}
                    />
                  </button>
                </div>

                {/* Live Solar Status Strip + Compact Refresh Pill */}
                {solarEnabled && (
                  <div
                    className="rounded-xl px-2.5 py-2 space-y-1 min-w-0"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.46)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[11.5px] leading-snug">
                        <MapPin className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent)" }} />
                        <span className="min-w-0 break-words font-semibold">
                          {effectiveScheduleInfo.usingSolar && effectiveScheduleInfo.solarTimes
                            ? `已定位：${effectiveScheduleInfo.locationLabel}`
                            : "待联网获取大致位置"}
                        </span>
                      </div>
                      {onRefreshSolarLocation && (
                        <button
                          type="button"
                          disabled={refreshingSolar}
                          onClick={() => void handleRefreshSolarLocation()}
                          className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap disabled:opacity-60"
                          style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                        >
                          <RefreshCw className={`w-3 h-3 shrink-0 ${refreshingSolar ? "animate-spin" : ""}`} />
                          <span>{refreshingSolar ? "定位中" : "刷新定位"}</span>
                        </button>
                      )}
                    </div>
                    {effectiveScheduleInfo.usingSolar && effectiveScheduleInfo.solarTimes?.isPolarFallback && (
                      <div className="text-[10.5px] opacity-75 leading-snug break-words pl-5">
                        极昼/极夜纬度安全回退至默认昼夜时刻
                      </div>
                    )}
                    {!effectiveScheduleInfo.usingSolar && (
                      <div className="text-[10.5px] opacity-70 leading-snug break-words pl-5">
                        当前暂用预设时刻，联网后自动同步当地日出日落
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-[12px] font-semibold">
                    {solarEnabled
                      ? effectiveScheduleInfo.usingSolar
                        ? "今日三时段昼夜切换时刻（当地）"
                        : "三时段昼夜切换时刻（待定位暂用预设）"
                      : "三时段昼夜切换时刻（北京时间）"}
                    {personalization.theme_mode !== "auto" && (
                      <span className="ml-1.5 text-[11px] font-normal opacity-75">切至自动三段后生效</span>
                    )}
                  </div>
                  {!solarEnabled && (
                    <button
                      type="button"
                      onClick={() => {
                        onUpdate({ theme_schedule: { ...DEFAULT_THEME_SCHEDULE } });
                        setTip("已恢复默认昼夜三段时刻表（07:00 / 18:30 / 22:30）");
                      }}
                      className="text-[11px] underline opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                    >
                      恢复默认时刻
                    </button>
                  )}
                </div>

                {/* 24h Visual Band (dynamically reflects real solar sunrise/sunset when solar mode is active) */}
                <div className="space-y-1">
                  <div className="h-2.5 rounded-full overflow-hidden flex border border-[var(--border-subtle)]">
                    {scheduleTimelineSegments.map((seg) => (
                      <div
                        key={seg.key}
                        style={{
                          width: `${seg.widthPct}%`,
                          background: seg.background,
                        }}
                        title={seg.title}
                      />
                    ))}
                  </div>
                  <div className="flex justify-between text-[10px] opacity-60 tabular-nums px-0.5">
                    <span>00:00</span>
                    <span>06:00</span>
                    <span>12:00</span>
                    <span>18:00</span>
                    <span>24:00</span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <ScheduleTimeCard
                    icon={<Sun className="w-3.5 h-3.5 shrink-0" style={{ color: "#2f9bf4" }} />}
                    label={solarEnabled && effectiveScheduleInfo.usingSolar ? "今日日出 · 清透" : "日间清透开始"}
                    value={effectiveScheduleInfo.schedule.light_start}
                    readOnly={solarEnabled}
                    readOnlyBadge={effectiveScheduleInfo.usingSolar ? "自动" : "预设"}
                    onChange={(v) => updateScheduleField("light_start", v)}
                  />
                  <ScheduleTimeCard
                    icon={<Sunset className="w-3.5 h-3.5 shrink-0" style={{ color: "#ebb05e" }} />}
                    label={solarEnabled && effectiveScheduleInfo.usingSolar ? "今日日落 · 暖夜" : "暖夜流光开始"}
                    value={effectiveScheduleInfo.schedule.warm_dark_start}
                    readOnly={solarEnabled}
                    readOnlyBadge={effectiveScheduleInfo.usingSolar ? "自动" : "预设"}
                    onChange={(v) => updateScheduleField("warm_dark_start", v)}
                  />
                  <ScheduleTimeCard
                    icon={<Moon className="w-3.5 h-3.5 shrink-0" style={{ color: "#5ac8fa" }} />}
                    label={solarEnabled && effectiveScheduleInfo.usingSolar ? "深夜星蓝联动" : "深夜星蓝开始"}
                    value={effectiveScheduleInfo.schedule.midnight_start}
                    readOnly={solarEnabled}
                    readOnlyBadge={effectiveScheduleInfo.usingSolar ? "自动" : "预设"}
                    onChange={(v) => updateScheduleField("midnight_start", v)}
                  />
                </div>

                {solarEnabled && (
                  <p className="text-[10.5px] opacity-65 leading-snug">
                    {effectiveScheduleInfo.usingSolar
                      ? "由当地日出日落实时推算，关闭上方开关可手调固定时刻"
                      : "待联网定位成功后自动替换为当地日出日落，关闭上方开关可手调固定时刻"}
                  </p>
                )}
              </div>
            </section>

            {/* 2. QQ-Style Interactive Wallpaper Studio (Global + 4-Page Horizontal Swipe Customization) */}
            <section className="glass-panel rounded-[24px] p-4 space-y-3.5">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                    <ImageIcon className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />
                    <span>壁纸工坊 · 移动缩放裁剪与分页面独立壁纸</span>
                  </div>
                  <p className="text-[11px] mt-0.5 opacity-70">
                    选图后可像 QQ 一样自由拖拽缩放并叠看气泡/列表效果，支持全屏统一或分页面单独设置
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => pickWallpaper("global", "调整全屏通用壁纸", "chat")}
                  className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                >
                  <ImageIcon className="w-3.5 h-3.5" />
                  <span>自选并裁剪全屏壁纸</span>
                </button>
              </div>

              {/* Built-in Gradient Swatches */}
              <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
                {WALLPAPER_SWATCHES.map((sw) => {
                  const active = personalization.wallpaper_preset === sw.id;
                  return (
                    <button
                      key={sw.id}
                      type="button"
                      onClick={() => onUpdate({ wallpaper_preset: sw.id })}
                      className="spring-btn space-y-1 text-center cursor-pointer"
                    >
                      <div
                        className={`h-14 rounded-2xl ${sw.cls}`}
                        style={{
                          outline: active ? "2.5px solid var(--accent)" : "1px solid var(--border-color)",
                        }}
                      />
                      <div className="text-[11px] opacity-85 truncate">{sw.name}</div>
                    </button>
                  );
                })}
              </div>

              {/* Active Global Custom Wallpaper Card */}
              {safeCustomWallpaperUrl && (
                <div
                  className="p-2.5 rounded-2xl flex items-center justify-between gap-2 flex-wrap"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.44)",
                    border:
                      personalization.wallpaper_preset === "custom"
                        ? "1.5px solid var(--accent)"
                        : "1px solid var(--border-subtle)",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onUpdate({ wallpaper_preset: "custom" }, { skipCloudSync: true })}
                    className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                  >
                    <img
                      src={safeCustomWallpaperUrl}
                      alt="自定义全屏壁纸"
                      className="w-11 h-11 rounded-xl object-cover shrink-0 shadow-sm"
                    />
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold truncate">
                        {personalization.custom_wallpaper_name || "自定义全屏壁纸"}
                      </div>
                      <div className="text-[10.5px] opacity-70">
                        {personalization.wallpaper_preset === "custom"
                          ? "当前全局底图（未单独设图的页面均跟随此图）"
                          : "点击恢复启用此自定义全屏壁纸"}
                      </div>
                    </div>
                  </button>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        applyWallpaperToAllPages(
                          safeCustomWallpaperUrl,
                          personalization.custom_wallpaper_name || "全屏壁纸"
                        )
                      }
                      className="spring-btn text-[11px] px-2.5 py-1 rounded-full font-medium cursor-pointer"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      同步至全部页
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onUpdate({
                          wallpaper_preset: "sky-mist",
                          custom_wallpaper_data_url: null,
                          custom_wallpaper_name: null,
                        })
                      }
                      className="text-[11px] px-2 py-1 rounded-full opacity-75 hover:opacity-100 cursor-pointer"
                      style={{ background: "rgba(var(--surface-rgb), 0.5)" }}
                    >
                      清除
                    </button>
                  </div>
                </div>
              )}

              {/* 4-Page Horizontal Swipe Per-Page Independent Wallpaper Cards (QQ-Style) */}
              <div className="space-y-2 pt-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                    <span>分页面独立装扮（横滑预览切换）</span>
                  </span>
                  <span className="text-[10.5px] opacity-65">单会话专属壁纸可在聊天右上角抽屉设置</span>
                </div>

                <div className="flex gap-2.5 overflow-x-auto pb-1.5 snap-x snap-mandatory">
                  {PAGE_WALLPAPER_SLOTS.map(({ slot, label, desc, previewMode }) => {
                    const customSlotUrl = pageWallpaperUrls[slot];
                    const effectiveUrl =
                      customSlotUrl ||
                      (personalization.wallpaper_preset === "custom" ? safeCustomWallpaperUrl : null);
                    const fallbackCls = effectiveUrl
                      ? ""
                      : `catlink-wp-${personalization.wallpaper_preset === "custom" ? "sky-mist" : personalization.wallpaper_preset}`;

                    return (
                      <div
                        key={slot}
                        className="snap-start shrink-0 w-[168px] sm:w-[180px] rounded-2xl p-2 space-y-2 flex flex-col justify-between"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.44)",
                          border: customSlotUrl
                            ? "1.5px solid var(--accent)"
                            : "1px solid var(--border-subtle)",
                        }}
                      >
                        {/* Mini simulated page screen preview */}
                        <button
                          type="button"
                          onClick={() => pickWallpaper(slot, `调整「${label}」独立壁纸`, previewMode)}
                          className={`relative w-full h-[108px] rounded-xl overflow-hidden text-left cursor-pointer group ${fallbackCls}`}
                          style={
                            effectiveUrl
                              ? {
                                  backgroundImage: `url("${effectiveUrl}")`,
                                  backgroundSize: "cover",
                                  backgroundPosition: "center",
                                }
                              : undefined
                          }
                          title={`点击更换并裁剪「${label}」壁纸`}
                        >
                          <div
                            className="absolute inset-0 pointer-events-none"
                            style={{ background: "rgba(var(--dim-color), var(--wallpaper-dim))" }}
                          />
                          {/* Mini UI Wireframe Overlay */}
                          <div className="relative z-10 h-full p-2 flex flex-col justify-between">
                            <div className="flex items-center justify-between gap-1">
                              <span
                                className="px-1.5 py-0.5 rounded-full text-[9px] font-semibold backdrop-blur-md"
                                style={{
                                  background: "rgba(var(--surface-rgb), 0.82)",
                                  color: "var(--text-primary)",
                                }}
                              >
                                {label}
                              </span>
                              {customSlotUrl && (
                                <span
                                  className="w-4 h-4 rounded-full flex items-center justify-center"
                                  style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                                >
                                  <Check className="w-2.5 h-2.5" />
                                </span>
                              )}
                            </div>

                            {previewMode === "chat" ? (
                              <div className="space-y-1">
                                <div
                                  className="w-3/4 h-3.5 rounded-lg"
                                  style={{ background: "rgba(var(--bubble-in-rgb), 0.85)" }}
                                />
                                <div
                                  className="w-2/3 h-3.5 rounded-lg ml-auto"
                                  style={{ background: "rgba(var(--bubble-out-rgb), 0.88)" }}
                                />
                              </div>
                            ) : previewMode === "list" ? (
                              <div className="space-y-1">
                                <div
                                  className="w-full h-3.5 rounded-lg"
                                  style={{ background: "rgba(var(--surface-rgb), 0.78)" }}
                                />
                                <div
                                  className="w-full h-3.5 rounded-lg"
                                  style={{ background: "rgba(var(--surface-rgb), 0.65)" }}
                                />
                              </div>
                            ) : (
                              <div
                                className="w-full h-8 rounded-lg"
                                style={{ background: "rgba(var(--surface-elevated-rgb), 0.8)" }}
                              />
                            )}
                          </div>
                          <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-white text-[11px] font-semibold">
                            点击裁剪换图
                          </div>
                        </button>

                        <div className="space-y-1.5">
                          <div className="px-0.5">
                            <div className="text-[11.5px] font-semibold truncate">{label}</div>
                            <div className="text-[10px] opacity-65 truncate">
                              {customSlotUrl ? "已设独立壁纸" : desc}
                            </div>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => pickWallpaper(slot, `调整「${label}」独立壁纸`, previewMode)}
                              className="spring-btn flex-1 py-1 px-2 rounded-xl text-[10.5px] font-medium cursor-pointer text-center"
                              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                            >
                              {customSlotUrl ? "重裁更换" : "独立设图"}
                            </button>
                            {customSlotUrl && (
                              <button
                                type="button"
                                onClick={() => clearPageWallpaper(slot)}
                                title="恢复跟随全局壁纸"
                                className="spring-btn py-1 px-2 rounded-xl text-[10.5px] opacity-75 hover:opacity-100 cursor-pointer shrink-0"
                                style={{ background: "rgba(var(--surface-rgb), 0.55)" }}
                              >
                                还原
                              </button>
                            )}
                          </div>
                          {customSlotUrl && (
                            <button
                              type="button"
                              onClick={() => applyWallpaperToAllPages(customSlotUrl, label)}
                              className="w-full py-0.5 text-[10px] opacity-75 hover:opacity-100 underline cursor-pointer text-center"
                            >
                              设为全部页面统一壁纸
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* 3. 6 Independent Opacity & Glass Sliders + Font Scale Slider */}
            <section className="glass-panel rounded-[24px] p-4 space-y-4">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                  <Sliders className="w-4 h-4" style={{ color: "var(--accent)" }} />
                  <span>全区域独立透明度、毛玻璃与字号精调</span>
                </div>
                <span className="text-[11px] opacity-70">拖动即刻同步沙盘</span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-3.5">
                <RangeControl
                  label="顶底栏 / 悬浮药丸透明度"
                  value={Math.round(personalization.chrome_opacity * 100)}
                  min={0}
                  max={95}
                  unit="%"
                  onChange={(v) => onUpdate({ chrome_opacity: v / 100 })}
                />
                <RangeControl
                  label="侧栏 / 会话列表透明度"
                  value={Math.round(personalization.sidebar_opacity * 100)}
                  min={0}
                  max={95}
                  unit="%"
                  onChange={(v) => onUpdate({ sidebar_opacity: v / 100 })}
                />
                <RangeControl
                  label="聊天气泡透明度"
                  value={Math.round(personalization.bubble_opacity * 100)}
                  min={25}
                  max={98}
                  unit="%"
                  onChange={(v) => onUpdate({ bubble_opacity: v / 100 })}
                />
                <RangeControl
                  label="抽屉与设置卡片透明度"
                  value={Math.round(personalization.panel_opacity * 100)}
                  min={20}
                  max={96}
                  unit="%"
                  onChange={(v) => onUpdate({ panel_opacity: v / 100 })}
                />
                <RangeControl
                  label="毛玻璃模糊半径"
                  value={personalization.glass_blur_px}
                  min={0}
                  max={28}
                  unit="px"
                  onChange={(v) => onUpdate({ glass_blur_px: v })}
                />
                <RangeControl
                  label="壁纸防晕字柔和遮罩"
                  value={Math.round(personalization.wallpaper_dim * 100)}
                  min={0}
                  max={70}
                  unit="%"
                  onChange={(v) => onUpdate({ wallpaper_dim: v / 100 })}
                />
              </div>

              {/* Font Scale Dedicated Strip */}
              <div
                className="rounded-2xl p-3.5 space-y-2"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                    <Type className="w-3.5 h-3.5" style={{ color: "var(--accent)" }} />
                    <span>全局字体大小缩放</span>
                    <span
                      className="px-2 py-0.5 rounded-full text-[10.5px]"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      {fontScaleDesc}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[12.5px] font-semibold tabular-nums" style={{ color: "var(--accent-strong)" }}>
                      {fontScalePct}%
                    </span>
                    {fontScalePct !== 100 && (
                      <button
                        type="button"
                        onClick={() => onUpdate({ font_scale: 1.0 })}
                        className="text-[11px] underline opacity-75 hover:opacity-100 cursor-pointer"
                      >
                        重置 100%
                      </button>
                    )}
                  </div>
                </div>
                <input
                  type="range"
                  min={85}
                  max={130}
                  step={5}
                  value={fontScalePct}
                  onChange={(e) => onUpdate({ font_scale: Number(e.target.value) / 100 })}
                  className="w-full accent-[var(--accent)] cursor-pointer"
                />
                <div className="flex items-center justify-between text-[10.5px] opacity-65">
                  <span>小 (85%)</span>
                  <span>标准 (100%)</span>
                  <span>大 (115%)</span>
                  <span>特大 (130%)</span>
                </div>
              </div>

              {/* Motion & Layout Toggles */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <SwitchCard
                  title="Telegram 弹簧动效"
                  desc="丝滑弹性过渡曲线"
                  checked={personalization.spring_animations && !personalization.reduced_motion}
                  onChange={(v) =>
                    onUpdate({
                      spring_animations: v,
                      ...(v ? { reduced_motion: false } : {}),
                    })
                  }
                />
                <SwitchCard
                  title="减弱动态效果"
                  desc="关闭位移动画更省电"
                  checked={personalization.reduced_motion}
                  onChange={(v) =>
                    onUpdate({
                      reduced_motion: v,
                      ...(v ? { spring_animations: false } : {}),
                    })
                  }
                />
                <SwitchCard
                  title="紧凑聊天气泡"
                  desc="更高同屏信息密度"
                  checked={personalization.compact_bubbles}
                  onChange={(v) => onUpdate({ compact_bubbles: v })}
                />
              </div>
            </section>

            {/* 4. Owner Avatar & Per-Entity Custom Avatars (All wired through AvatarCropModal) */}
            <section className="glass-panel rounded-[24px] p-4 space-y-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <div className="text-[13.5px] font-semibold flex items-center gap-1.5">
                  <User className="w-4 h-4" style={{ color: "var(--accent)" }} />
                  <span>我的头像与各对话 / 交流板自定义头像</span>
                </div>
                <span className="text-[11px] opacity-65">支持交互式圆形裁剪，压缩至 ~10 KB</span>
              </div>

              {/* Owner Avatar Row */}
              <div
                className="p-3 rounded-2xl flex items-center justify-between gap-3 flex-wrap sm:flex-nowrap"
                style={{
                  background: "rgba(var(--surface-rgb), 0.45)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  {safeOwnerAvatarUrl ? (
                    <img
                      src={safeOwnerAvatarUrl}
                      alt="我的头像"
                      className="w-11 h-11 rounded-full object-cover shrink-0 shadow-sm"
                    />
                  ) : (
                    <div
                      className="w-11 h-11 rounded-full flex items-center justify-center font-bold text-[15px] shrink-0"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      {(personalization.owner_display_name || "我").slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold truncate">
                      {personalization.owner_display_name || "我"} · 我的气泡头像
                    </div>
                    <div className="text-[11px] opacity-70 truncate">
                      显示在自己发出的消息气泡旁与实时沙盘中
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => triggerAvatarPick("__owner__", "我的头像")}
                    className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>{personalization.owner_avatar_data_url ? "裁剪更换" : "上传头像"}</span>
                  </button>
                  {personalization.owner_avatar_data_url && (
                    <button
                      type="button"
                      onClick={() => {
                        onUpdate({ owner_avatar_data_url: null });
                        setTip("已恢复默认气泡头像");
                      }}
                      className="glass-chrome spring-btn px-2.5 py-1.5 rounded-full text-[11.5px] cursor-pointer"
                    >
                      恢复
                    </button>
                  )}
                </div>
              </div>

              {/* Conversation / Board Avatars Picker */}
              <div className="space-y-2.5">
                <div className="glass-chrome flex items-center gap-2 px-3 py-1.5 rounded-full">
                  <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
                  <input
                    type="text"
                    value={avatarSearch}
                    onChange={(e) => setAvatarSearch(e.target.value)}
                    placeholder="搜索备注名、对话或交流板名称，点击即可裁剪设置头像…"
                    className="w-full bg-transparent outline-none text-[12px] placeholder:opacity-55 min-w-0"
                    style={{ color: "var(--text-primary)" }}
                  />
                </div>

                {!avatarSearch.trim() && matchedAvatarEntities.length > 60 && (
                  <div className="flex items-center justify-between gap-2 text-[11px] px-0.5">
                    <span style={{ color: "var(--text-secondary)" }}>
                      当前显示 {filteredEntities.length} / 共 {matchedAvatarEntities.length} 个对话与交流板
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowAllAvatarEntities((v) => !v)}
                      className="font-medium underline cursor-pointer"
                      style={{ color: "var(--accent-strong)" }}
                    >
                      {showAllAvatarEntities ? "收起至前 60 个" : `展开全部 ${matchedAvatarEntities.length} 个`}
                    </button>
                  </div>
                )}

                {filteredEntities.length === 0 ? (
                  <div className="text-[11.5px] opacity-65 py-3 text-center">
                    {entities.length === 0
                      ? "连接网关后可在此一站式为每个对话与交流板设置圆形裁剪头像"
                      : "未找到匹配的对话或交流板"}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-[260px] overflow-y-auto pr-1">
                    {filteredEntities.map((ent) => {
                      const displayTitle = getFriendlyDisplayTitle(ent, personalization);
                      const av = sanitizeRasterImageDataUrl(personalization.entity_avatars?.[ent.entity_id]);
                      const machineLabel = ent.machine_id ? formatMachineName(ent.machine_id) : "";
                      const hostLabel = formatHostName(ent.host);
                      const subLabel =
                        ent.kind === "board"
                          ? "协作交流板"
                          : [machineLabel, hostLabel].filter(Boolean).join(" · ") || "对话";

                      return (
                        <div
                          key={ent.entity_id}
                          className="p-2.5 rounded-2xl flex items-center justify-between gap-2 min-w-0"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.42)",
                            border: "1px solid var(--border-subtle)",
                          }}
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            {av ? (
                              <img
                                src={av}
                                alt={displayTitle}
                                className="w-9 h-9 rounded-full object-cover shrink-0 shadow-sm"
                              />
                            ) : (
                              <div
                                className="w-9 h-9 rounded-full flex items-center justify-center font-semibold text-[13px] shrink-0"
                                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                              >
                                {displayTitle.slice(0, 1).toUpperCase()}
                              </div>
                            )}
                            <div className="min-w-0">
                              <div className="text-[12px] font-medium truncate" title={displayTitle}>
                                {displayTitle}
                              </div>
                              <div className="text-[10.5px] opacity-65 truncate">{subLabel}</div>
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() => triggerAvatarPick(ent.entity_id, displayTitle)}
                              className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                            >
                              {av ? "更换" : "设头像"}
                            </button>
                            {av && (
                              <button
                                type="button"
                                onClick={() => {
                                  const nextMap = { ...(personalization.entity_avatars || {}) };
                                  delete nextMap[ent.entity_id];
                                  onUpdate({ entity_avatars: nextMap });
                                  setTip(`已恢复「${displayTitle}」默认头像`);
                                }}
                                className="text-[11px] px-1.5 py-1 opacity-70 hover:opacity-100 cursor-pointer"
                              >
                                清
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {!avatarSearch.trim() && !showAllAvatarEntities && matchedAvatarEntities.length > filteredEntities.length && (
                      <button
                        type="button"
                        onClick={() => setShowAllAvatarEntities(true)}
                        className="sm:col-span-2 py-2 rounded-xl text-[11.5px] font-medium cursor-pointer transition-opacity hover:opacity-95"
                        style={{
                          background: "var(--accent-soft)",
                          color: "var(--accent-strong)",
                        }}
                      >
                        展开全部对话（共 {matchedAvatarEntities.length} 个，已显示前 {filteredEntities.length} 个）
                      </button>
                    )}
                  </div>
                )}
              </div>
            </section>

            {/* 5. Zero Disk Bloat Compact Telemetry Card */}
            <section className="glass-panel rounded-[24px] p-4 flex items-center justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <div className="text-[12.5px] font-semibold">壁纸与缓存零垃圾体检</div>
                <div className="text-[11.5px] mt-0.5 leading-relaxed" style={{ color: "var(--text-secondary)" }}>
                  本地配置与壁纸 {formatBytes(storageBytes)} · 内存图片缓存 {formatBytes(imageCacheBytes)}
                  {backendStorage
                    ? ` · 网关缓存 ${formatBytes(backendCacheBytes)}（90 天环库 ${formatBytes(ringBytes)}）`
                    : "（全部受 LRU 封顶自动回收）"}
                  {" · 聊天缩略图与传输助手独立空间已保护，一键清缓存绝不误删"}
                </div>
              </div>
              <button
                type="button"
                disabled={clearingCache}
                onClick={async () => {
                  setClearingCache(true);
                  try {
                    const res = await onClearMemoryCache();
                    if (res && res.backendCleared === false) {
                      setTip(`已清理本机内存与预览缓存；电脑端网关暂不可达（${res.backendError || "已跳过"}）`);
                    } else {
                      setTip("已同步释放前后端图片与临时附件缓存（传输助手独立空间已保护）");
                    }
                  } finally {
                    setClearingCache(false);
                  }
                }}
                className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{clearingCache ? "清理中…" : "一键清缓存"}</span>
              </button>
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}

function ScheduleTimeCard({
  icon,
  label,
  value,
  readOnly = false,
  readOnlyBadge = "自动",
  onChange,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  readOnly?: boolean;
  readOnlyBadge?: string;
  onChange: (next: string) => void;
}) {
  if (readOnly) {
    return (
      <div
        className="flex flex-col gap-1.5 p-2.5 rounded-xl min-w-0"
        style={{ background: "rgba(var(--surface-rgb), 0.45)", border: "1px solid var(--border-subtle)" }}
      >
        <span className="flex items-center gap-1.5 text-[11px] font-medium opacity-85 truncate">
          {icon}
          <span className="truncate">{label}</span>
        </span>
        <div
          className="w-full px-2 py-1 rounded-lg bg-black/5 text-[12.5px] font-semibold tabular-nums flex items-center justify-between gap-1"
          style={{ color: "var(--text-primary)" }}
        >
          <span>{value}</span>
          <span className="text-[10px] font-normal opacity-55 shrink-0">{readOnlyBadge}</span>
        </div>
      </div>
    );
  }

  return (
    <label
      className="flex flex-col gap-1.5 p-2.5 rounded-xl cursor-pointer min-w-0"
      style={{ background: "rgba(var(--surface-rgb), 0.5)", border: "1px solid var(--border-subtle)" }}
    >
      <span className="flex items-center gap-1.5 text-[11px] font-medium opacity-85 truncate">
        {icon}
        <span className="truncate">{label}</span>
      </span>
      <input
        type="time"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-2 py-1 rounded-lg bg-black/5 text-[12.5px] font-semibold tabular-nums outline-none"
        style={{ color: "var(--text-primary)" }}
      />
    </label>
  );
}

function RangeControl({
  label,
  value,
  min,
  max,
  unit,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  onChange: (v: number) => void;
}) {
  return (
    <label className="block space-y-1 min-w-0">
      <div className="flex items-center justify-between gap-2 text-[12px]">
        <span className="truncate">{label}</span>
        <span className="font-semibold tabular-nums shrink-0" style={{ color: "var(--accent-strong)" }}>
          {value}
          {unit}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-[var(--accent)] cursor-pointer"
      />
    </label>
  );
}

function SwitchCard({
  title,
  desc,
  checked,
  onChange,
}: {
  title: string;
  desc: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div
      className="p-3 rounded-2xl flex items-center justify-between gap-2.5 min-w-0"
      style={{
        background: "rgba(var(--surface-rgb), 0.42)",
        border: "1px solid var(--border-subtle)",
      }}
    >
      <div className="min-w-0">
        <div className="text-[12px] font-medium truncate">{title}</div>
        <div className="text-[10.5px] opacity-65 truncate">{desc}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className="spring-btn w-10 h-5.5 rounded-full p-0.5 transition-colors cursor-pointer shrink-0"
        style={{ background: checked ? "var(--accent)" : "rgba(128,148,178,0.36)" }}
      >
        <span
          className="block w-4.5 h-4.5 rounded-full bg-white shadow transition-transform"
          style={{ transform: checked ? "translateX(18px)" : "translateX(0px)" }}
        />
      </button>
    </div>
  );
}
