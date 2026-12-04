import { Camera, Clock, Image as ImageIcon, Layers, RotateCcw, Search, Sparkles, Trash2, User } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import {
  DEFAULT_PERSONALIZATION,
  type BackendStorageStats,
  type DirectoryEntity,
  type ThemeMode,
  type UiPersonalization,
  type WallpaperPresetId,
} from "../api/types";
import {
  compressImageFileToAvatarDataUrl,
  compressImageFileToWallpaperDataUrl,
  estimateLocalStorageFootprintBytes,
} from "../utils/storageBudget";
import { formatBeijingClock, formatBytes } from "../utils/themeSchedule";

interface AppearancePageProps {
  personalization: UiPersonalization;
  entities: DirectoryEntity[];
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  onUpdate: (patch: Partial<UiPersonalization>) => void;
  onClearMemoryCache: () => void | Promise<void>;
}

const STYLE_PRESETS: Array<{
  id: string;
  title: string;
  desc: string;
  patch: Partial<UiPersonalization>;
}> = [
  {
    id: "evo-d",
    title: "清透悬浮（默认）",
    desc: "全屏夏空粉霞 + 悬浮磨砂药丸零白边",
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
    id: "auto-bjt",
    title: "北京时间自动昼夜",
    desc: "07:00 清透 → 18:30 暖夜 → 22:30 星蓝",
    patch: {
      theme_mode: "auto",
      chrome_opacity: 0.68,
      sidebar_opacity: 0.62,
      bubble_opacity: 0.86,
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

export function AppearancePage({
  personalization,
  entities,
  imageCacheBytes,
  backendStorage,
  onUpdate,
  onClearMemoryCache,
}: AppearancePageProps) {
  const [tip, setTip] = useState<string | null>(null);
  const [avatarSearch, setAvatarSearch] = useState("");
  const [avatarTargetId, setAvatarTargetId] = useState<string>("__owner__");
  const globalInput = useRef<HTMLInputElement | null>(null);
  const listInput = useRef<HTMLInputElement | null>(null);
  const avatarInput = useRef<HTMLInputElement | null>(null);

  const filteredEntities = useMemo(() => {
    const q = avatarSearch.trim().toLowerCase();
    return entities
      .filter((e) => !q || e.title.toLowerCase().includes(q) || (e.machine_id || "").toLowerCase().includes(q))
      .slice(0, 40);
  }, [entities, avatarSearch]);

  const triggerAvatarPick = (targetId: string) => {
    setAvatarTargetId(targetId);
    avatarInput.current?.click();
  };

  const onAvatarSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const res = await compressImageFileToAvatarDataUrl(file);
      if (avatarTargetId === "__owner__") {
        onUpdate({ owner_avatar_data_url: res.dataUrl });
        setTip(`已更新我的头像（居中裁剪压缩，仅占 ${formatBytes(res.approxBytes)}）`);
      } else {
        onUpdate({
          entity_avatars: {
            ...(personalization.entity_avatars || {}),
            [avatarTargetId]: res.dataUrl,
          },
        });
        const matched = entities.find((item) => item.entity_id === avatarTargetId);
        setTip(`已为「${matched?.title || "该对话"}」设置新头像（仅占 ${formatBytes(res.approxBytes)}）`);
      }
    } catch (err) {
      setTip(err instanceof Error ? err.message : "头像导入失败");
    }
  };

  const storageBytes = estimateLocalStorageFootprintBytes();
  const backendCacheBytes =
    (backendStorage?.uploads_cache?.bytes ?? 0) + (backendStorage?.bundle_preview_cache?.bytes ?? 0);
  const ringBytes = backendStorage?.ring_store?.totalBytes ?? 0;

  const pickWallpaper = (kind: "global" | "list") => {
    if (kind === "global") globalInput.current?.click();
    else listInput.current?.click();
  };

  const onFileSelected = async (
    e: React.ChangeEvent<HTMLInputElement>,
    kind: "global" | "list"
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const res = await compressImageFileToWallpaperDataUrl(file);
      if (kind === "global") {
        onUpdate({
          wallpaper_preset: "custom",
          custom_wallpaper_data_url: res.dataUrl,
          custom_wallpaper_name: file.name,
        });
      } else {
        onUpdate({ list_wallpaper_data_url: res.dataUrl });
      }
      setTip(`已高清压缩壁纸（${res.width}×${res.height}，仅占 ${formatBytes(res.approxBytes)}）`);
    } catch (err) {
      setTip(err instanceof Error ? err.message : "壁纸导入失败");
    }
  };

  return (
    <main
      className="flex-1 overflow-y-auto px-4 md:px-6 pb-28 md:pb-6"
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <input
        ref={globalInput}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void onFileSelected(e, "global")}
      />
      <input
        ref={listInput}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void onFileSelected(e, "list")}
      />
      <input
        ref={avatarInput}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void onAvatarSelected(e)}
      />

      <div className="max-w-3xl mx-auto space-y-4">
        <div className="glass-panel rounded-[24px] p-5 flex items-center justify-between gap-3">
          <div>
            <h1 className="text-[17px] font-bold flex items-center gap-2">
              <Sparkles className="w-5 h-5" style={{ color: "var(--accent)" }} />
              <span>外观、壁纸与全区域透明度</span>
            </h1>
            <p className="text-[12px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
              全屏贯通壁纸零死白边，顶底栏 / 侧栏 / 气泡 / 毛玻璃全部支持独立精调 · 当前 {formatBeijingClock()}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              onUpdate({ ...DEFAULT_PERSONALIZATION });
              setTip("已恢复默认清透悬浮配置");
            }}
            className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] flex items-center gap-1 cursor-pointer shrink-0"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>恢复默认</span>
          </button>
        </div>

        {tip && (
          <div
            className="anim-pop glass-panel rounded-2xl px-4 py-2 text-[12px] font-medium"
            style={{ color: "var(--accent-strong)" }}
          >
            {tip}
          </div>
        )}

        {/* 1. One-click presets */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="text-[13px] font-semibold">一键风格预设</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {STYLE_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  onUpdate(p.patch);
                  setTip(`已切换至「${p.title}」`);
                }}
                className="spring-btn text-left p-3 rounded-2xl cursor-pointer"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-color)",
                }}
              >
                <div className="font-semibold text-[13px]">{p.title}</div>
                <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                  {p.desc}
                </div>
              </button>
            ))}
          </div>
        </section>

        {/* 2. Wallpaper Studio */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="text-[13px] font-semibold">全屏贯通壁纸与独立列表壁纸</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void pickWallpaper("global")}
                className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                <ImageIcon className="w-3.5 h-3.5" />
                <span>选择全屏自定义壁纸</span>
              </button>
              <button
                type="button"
                onClick={() => void pickWallpaper("list")}
                className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                <span>单独换列表壁纸</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-5 gap-2">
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
                  <div className="text-[11px] opacity-85">{sw.name}</div>
                </button>
              );
            })}
          </div>

          {(personalization.custom_wallpaper_data_url || personalization.list_wallpaper_data_url) && (
            <div className="flex items-center gap-3 text-[11.5px] pt-1 flex-wrap">
              {personalization.custom_wallpaper_data_url && (
                <button
                  type="button"
                  onClick={() =>
                    onUpdate({
                      wallpaper_preset: "sky-mist",
                      custom_wallpaper_data_url: null,
                      custom_wallpaper_name: null,
                    })
                  }
                  className="underline opacity-75 hover:opacity-100 cursor-pointer"
                >
                  清除自定义全屏壁纸
                </button>
              )}
              {personalization.list_wallpaper_data_url && (
                <button
                  type="button"
                  onClick={() => onUpdate({ list_wallpaper_data_url: null })}
                  className="underline opacity-75 hover:opacity-100 cursor-pointer"
                >
                  清除列表独立壁纸（恢复整屏贯通）
                </button>
              )}
            </div>
          )}
        </section>

        {/* 2.5 Avatars Studio (Owner + Every Conversation / Board) */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="text-[13px] font-semibold flex items-center gap-1.5">
              <User className="w-4 h-4" style={{ color: "var(--accent)" }} />
              <span>我的头像与各对话/交流板自定义头像</span>
            </div>
            <span className="text-[11px] opacity-65">自动居中裁剪压缩至 ~10 KB，零硬盘垃圾</span>
          </div>

          {/* Owner avatar row */}
          <div
            className="p-3 rounded-2xl flex items-center justify-between gap-3"
            style={{ background: "rgba(var(--surface-rgb), 0.45)", border: "1px solid var(--border-subtle)" }}
          >
            <div className="flex items-center gap-3 min-w-0">
              {personalization.owner_avatar_data_url ? (
                <img
                  src={personalization.owner_avatar_data_url}
                  alt="我的头像"
                  className="w-11 h-11 rounded-2xl object-cover shrink-0"
                />
              ) : (
                <div
                  className="w-11 h-11 rounded-2xl flex items-center justify-center font-bold text-[15px] shrink-0"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  我
                </div>
              )}
              <div className="min-w-0">
                <div className="text-[13px] font-semibold">我的气泡头像</div>
                <div className="text-[11px] opacity-70 truncate">设置后将显示在自己发出的消息气泡旁</div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => triggerAvatarPick("__owner__")}
                className="spring-btn px-3 py-1.5 rounded-full text-[11.5px] font-medium flex items-center gap-1 cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{personalization.owner_avatar_data_url ? "更换" : "上传头像"}</span>
              </button>
              {personalization.owner_avatar_data_url && (
                <button
                  type="button"
                  onClick={() => {
                    onUpdate({ owner_avatar_data_url: null });
                    setTip("已清除我的自定义头像");
                  }}
                  className="glass-chrome spring-btn px-2.5 py-1.5 rounded-full text-[11.5px] cursor-pointer"
                >
                  恢复
                </button>
              )}
            </div>
          </div>

          {/* Conversation / Board avatars picker */}
          <div className="space-y-2">
            <div className="glass-chrome flex items-center gap-2 px-3 py-1.5 rounded-full">
              <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
              <input
                type="text"
                value={avatarSearch}
                onChange={(e) => setAvatarSearch(e.target.value)}
                placeholder="搜对话或交流板名称，随时帮大家设置或更换头像..."
                className="w-full bg-transparent outline-none text-[12px] placeholder:opacity-55"
                style={{ color: "var(--text-primary)" }}
              />
            </div>

            {filteredEntities.length === 0 ? (
              <div className="text-[11.5px] opacity-65 py-2 text-center">
                连上网关后可在此一站式为每个对话和交流板设置头像，也可在聊天顶栏直接点击头像更换
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-[240px] overflow-y-auto pr-1">
                {filteredEntities.map((ent) => {
                  const av = personalization.entity_avatars?.[ent.entity_id] || null;
                  return (
                    <div
                      key={ent.entity_id}
                      className="p-2.5 rounded-2xl flex items-center justify-between gap-2"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {av ? (
                          <img
                            src={av}
                            alt={ent.title}
                            className="w-9 h-9 rounded-xl object-cover shrink-0"
                          />
                        ) : (
                          <div
                            className="w-9 h-9 rounded-xl flex items-center justify-center font-semibold text-[13px] shrink-0"
                            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                          >
                            {ent.title.slice(0, 1).toUpperCase()}
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="text-[12px] font-medium truncate">{ent.title}</div>
                          <div className="text-[10.5px] opacity-65">
                            {ent.machine_id === "development"
                              ? "开发机"
                              : ent.machine_id === "training"
                                ? "训练机"
                                : ent.kind === "board"
                                  ? "交流板"
                                  : "对话"}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => triggerAvatarPick(ent.entity_id)}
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
                              setTip(`已恢复「${ent.title}」默认头像`);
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
              </div>
            )}
          </div>
        </section>

        {/* 3. Independent Region Transparency Sliders */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="text-[13px] font-semibold">全区域独立透明度 & 毛玻璃精调</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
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
              label="抽屉与卡片透明度"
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
            <RangeControl
              label="全局字号缩放"
              value={Math.round(personalization.font_scale * 100)}
              min={90}
              max={120}
              unit="%"
              onChange={(v) => onUpdate({ font_scale: v / 100 })}
            />
          </div>
        </section>

        {/* 4. Schedule, Motion & Zero Disk Bloat */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="text-[13px] font-semibold flex items-center gap-1.5">
            <Clock className="w-4 h-4" />
            <span>三时段昼夜、动效与零垃圾内存体检</span>
          </div>

          <div className="flex flex-wrap gap-2">
            {(
              [
                { id: "auto", label: "北京时间自动三段" },
                { id: "light", label: "锁定清透浅雾" },
                { id: "warm_dark", label: "锁定暖夜微光" },
                { id: "midnight_blue", label: "锁定深夜星蓝" },
              ] as Array<{ id: ThemeMode; label: string }>
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => onUpdate({ theme_mode: m.id })}
                className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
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

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
            <label className="flex items-center justify-between p-3 rounded-2xl bg-black/5">
              <span className="text-[12.5px]">Telegram 灵动弹簧动效</span>
              <input
                type="checkbox"
                checked={!personalization.reduced_motion && personalization.spring_animations}
                onChange={(e) =>
                  onUpdate({
                    spring_animations: e.target.checked,
                    reduced_motion: !e.target.checked,
                  })
                }
                className="w-4 h-4 accent-[var(--accent)]"
              />
            </label>
            <label className="flex items-center justify-between p-3 rounded-2xl bg-black/5">
              <span className="text-[12.5px]">高信息密度紧凑气泡</span>
              <input
                type="checkbox"
                checked={personalization.compact_bubbles}
                onChange={(e) => onUpdate({ compact_bubbles: e.target.checked })}
                className="w-4 h-4 accent-[var(--accent)]"
              />
            </label>
          </div>

          <div
            className="p-3.5 rounded-2xl flex items-center justify-between gap-3 flex-wrap"
            style={{
              background: "rgba(var(--surface-rgb), 0.45)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <div>
              <div className="text-[12.5px] font-semibold">硬盘零垃圾体检（猫云同源标准）</div>
              <div className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
                本地配置与壁纸：{formatBytes(storageBytes)} ｜ 前端内存图缓存：{formatBytes(imageCacheBytes)}
                {backendStorage
                  ? ` ｜ 网关缓存：${formatBytes(backendCacheBytes)}（环库 ${formatBytes(ringBytes)}，LRU 自动封顶）`
                  : "（自动封顶回收，绝不在硬盘乱落文件）"}
              </div>
            </div>
            <button
              type="button"
              onClick={async () => {
                await onClearMemoryCache();
                setTip("已同步释放前后端图片与临时附件缓存");
              }}
              className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>一键清缓存</span>
            </button>
          </div>
        </section>
      </div>
    </main>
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
    <label className="block space-y-1">
      <div className="flex items-center justify-between text-[12px]">
        <span>{label}</span>
        <span className="font-semibold tabular-nums" style={{ color: "var(--accent-strong)" }}>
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
        className="w-full accent-[var(--accent)] h-1.5 rounded-lg cursor-pointer"
      />
    </label>
  );
}
