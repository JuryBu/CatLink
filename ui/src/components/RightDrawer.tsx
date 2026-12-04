import {
  Camera,
  Cloud,
  Image as ImageIcon,
  Layers,
  RefreshCw,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import type {
  BackendStorageStats,
  GatewayStatusSnapshot,
  ThemeMode,
  UiPersonalization,
  WallpaperPresetId,
} from "../api/types";
import {
  compressImageFileToAvatarDataUrl,
  compressImageFileToWallpaperDataUrl,
  estimateLocalStorageFootprintBytes,
} from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";

interface RightDrawerProps {
  mode: "appearance" | "cloud";
  personalization: UiPersonalization;
  status: GatewayStatusSnapshot | null;
  activeEntityId: string | null;
  activeEntityTitle?: string | null;
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  onChangeMode: (mode: "appearance" | "cloud") => void;
  onUpdatePersonalization: (patch: Partial<UiPersonalization>) => void;
  onTriggerSync: () => Promise<void>;
  onDrainNode: (nodeId: string) => Promise<void>;
  onClearMemoryCache: () => void | Promise<void>;
  onClose: () => void;
}

const PRESET_SWATCHES: Array<{ id: WallpaperPresetId; label: string; cls: string }> = [
  { id: "sky-mist", label: "夏空粉霞", cls: "catlink-wp-sky-mist" },
  { id: "warm-sunset", label: "暖夜流光", cls: "catlink-wp-warm-sunset" },
  { id: "midnight-stars", label: "深夜星海", cls: "catlink-wp-midnight-stars" },
  { id: "aurora-teal", label: "极光青雾", cls: "catlink-wp-aurora-teal" },
];

const THEME_MODES: Array<{ id: ThemeMode; label: string }> = [
  { id: "auto", label: "自动昼夜" },
  { id: "light", label: "清透" },
  { id: "warm_dark", label: "暖夜" },
  { id: "midnight_blue", label: "星蓝" },
];

export function RightDrawer({
  mode,
  personalization,
  status,
  activeEntityId,
  activeEntityTitle,
  imageCacheBytes,
  backendStorage,
  onChangeMode,
  onUpdatePersonalization,
  onTriggerSync,
  onDrainNode,
  onClearMemoryCache,
  onClose,
}: RightDrawerProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listFileInputRef = useRef<HTMLInputElement | null>(null);
  const entityFileInputRef = useRef<HTMLInputElement | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);

  const storageBytes = estimateLocalStorageFootprintBytes();
  const backendCacheBytes =
    (backendStorage?.uploads_cache?.bytes ?? 0) + (backendStorage?.bundle_preview_cache?.bytes ?? 0);
  const activeEntityAvatar = activeEntityId ? personalization.entity_avatars?.[activeEntityId] || null : null;

  const handleEntityAvatarFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !activeEntityId) return;
    try {
      const res = await compressImageFileToAvatarDataUrl(file);
      onUpdatePersonalization({
        entity_avatars: {
          ...(personalization.entity_avatars || {}),
          [activeEntityId]: res.dataUrl,
        },
      });
      setNotice(`已更新当前对话头像（仅占 ${formatBytes(res.approxBytes)}）`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "头像导入失败");
    }
  };

  const handlePickWallpaper = async (target: "global" | "list" | "entity") => {
    if (target === "global") fileInputRef.current?.click();
    if (target === "list") listFileInputRef.current?.click();
    if (target === "entity") entityFileInputRef.current?.click();
  };

  const applyWallpaperTarget = (
    target: "global" | "list" | "entity",
    dataUrl: string,
    name: string,
    approxBytes: number
  ) => {
    if (target === "global") {
      onUpdatePersonalization({
        wallpaper_preset: "custom",
        custom_wallpaper_data_url: dataUrl,
        custom_wallpaper_name: name,
      });
      setNotice(`已设全屏壁纸（压缩后 ${formatBytes(approxBytes)}）`);
    } else if (target === "list") {
      onUpdatePersonalization({ list_wallpaper_data_url: dataUrl });
      setNotice(`已设列表独立壁纸（${formatBytes(approxBytes)}）`);
    } else if (target === "entity" && activeEntityId) {
      onUpdatePersonalization({
        entity_wallpapers: {
          ...personalization.entity_wallpapers,
          [activeEntityId]: dataUrl,
        },
      });
      setNotice(`已设当前会话专属壁纸（${formatBytes(approxBytes)}）`);
    }
  };

  const handleFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
    target: "global" | "list" | "entity"
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const compressed = await compressImageFileToWallpaperDataUrl(file);
      applyWallpaperTarget(target, compressed.dataUrl, file.name, compressed.approxBytes);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "壁纸导入失败");
    }
  };

  const handleSync = async () => {
    setBusy(true);
    setNotice(null);
    try {
      await onTriggerSync();
      setNotice("已触发端云双向指纹对账");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "同步失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div
        className="lg:hidden fixed inset-0 z-30 bg-black/25 backdrop-blur-[2px]"
        onClick={onClose}
      />
      <aside className="anim-slide-in fixed top-3 right-3 bottom-3 lg:static lg:top-auto lg:right-auto lg:bottom-auto flex flex-col w-[268px] max-w-[84vw] shrink-0 lg:mr-3 lg:mb-3 lg:ml-2.5 rounded-[22px] glass-panel overflow-hidden z-40 lg:z-10">
      {/* Hidden file inputs for Web / Android */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => handleFileChange(e, "global")}
      />
      <input
        ref={listFileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => handleFileChange(e, "list")}
      />
      <input
        ref={entityFileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => handleFileChange(e, "entity")}
      />
      <input
        ref={avatarFileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void handleEntityAvatarFile(e)}
      />

      {/* Header tabs */}
      <div className="flex items-center justify-between px-3 pt-3 pb-2 border-b border-[var(--border-subtle)]">
        <div className="flex items-center gap-1 p-0.5 rounded-full bg-black/5">
          <button
            type="button"
            onClick={() => onChangeMode("appearance")}
            className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
            style={{
              background: mode === "appearance" ? "var(--accent)" : "transparent",
              color: mode === "appearance" ? "var(--accent-text)" : "var(--text-secondary)",
            }}
          >
            <Sliders className="w-3 h-3" />
            <span>全区域透明</span>
          </button>
          <button
            type="button"
            onClick={() => onChangeMode("cloud")}
            className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
            style={{
              background: mode === "cloud" ? "var(--accent)" : "transparent",
              color: mode === "cloud" ? "var(--accent-text)" : "var(--text-secondary)",
            }}
          >
            <Cloud className="w-3 h-3" />
            <span>云阵列</span>
          </button>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="收起抽屉"
          className="spring-btn p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto p-3 space-y-3.5 text-[12px]">
        {mode === "appearance" ? (
          <>
            {/* Independent region opacity sliders */}
            <div className="space-y-2.5">
              <SliderRow
                label="顶底栏透明"
                value={Math.round(personalization.chrome_opacity * 100)}
                min={0}
                max={95}
                unit="%"
                onChange={(v) => onUpdatePersonalization({ chrome_opacity: v / 100 })}
              />
              <SliderRow
                label="侧栏透明"
                value={Math.round(personalization.sidebar_opacity * 100)}
                min={0}
                max={95}
                unit="%"
                onChange={(v) => onUpdatePersonalization({ sidebar_opacity: v / 100 })}
              />
              <SliderRow
                label="气泡透明"
                value={Math.round(personalization.bubble_opacity * 100)}
                min={25}
                max={98}
                unit="%"
                onChange={(v) => onUpdatePersonalization({ bubble_opacity: v / 100 })}
              />
              <SliderRow
                label="毛玻璃"
                value={personalization.glass_blur_px}
                min={0}
                max={28}
                unit="px"
                onChange={(v) => onUpdatePersonalization({ glass_blur_px: v })}
              />
              <SliderRow
                label="壁纸柔和遮罩"
                value={Math.round(personalization.wallpaper_dim * 100)}
                min={0}
                max={70}
                unit="%"
                onChange={(v) => onUpdatePersonalization({ wallpaper_dim: v / 100 })}
              />
            </div>

            {/* Wallpaper presets + custom picker */}
            <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
              <div className="flex items-center justify-between">
                <span className="font-medium opacity-85">全屏贯通壁纸</span>
                <button
                  type="button"
                  onClick={() => handlePickWallpaper("global")}
                  className="spring-btn flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <ImageIcon className="w-3 h-3" />
                  <span>自选原图</span>
                </button>
              </div>
              <div className="grid grid-cols-4 gap-1.5">
                {PRESET_SWATCHES.map((s) => {
                  const active = personalization.wallpaper_preset === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => onUpdatePersonalization({ wallpaper_preset: s.id })}
                      className={`spring-btn h-10 rounded-xl ${s.cls} relative overflow-hidden cursor-pointer`}
                      style={{
                        outline: active ? "2px solid var(--accent)" : "1px solid var(--border-color)",
                      }}
                      title={s.label}
                    />
                  );
                })}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handlePickWallpaper("list")}
                  className="spring-btn flex-1 py-1.5 px-2 rounded-xl text-[11px] font-medium flex items-center justify-center gap-1 cursor-pointer"
                  style={{ background: "rgba(var(--surface-rgb), 0.45)", border: "1px solid var(--border-subtle)" }}
                >
                  <Layers className="w-3 h-3" />
                  <span>列表独立壁纸</span>
                </button>
                {activeEntityId && (
                  <button
                    type="button"
                    onClick={() => handlePickWallpaper("entity")}
                    className="spring-btn flex-1 py-1.5 px-2 rounded-xl text-[11px] font-medium flex items-center justify-center gap-1 cursor-pointer"
                    style={{ background: "rgba(var(--surface-rgb), 0.45)", border: "1px solid var(--border-subtle)" }}
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>本会话专属</span>
                  </button>
                )}
              </div>
              {activeEntityId && personalization.entity_wallpapers[activeEntityId] && (
                <button
                  type="button"
                  onClick={() => {
                    const nextMap = { ...personalization.entity_wallpapers };
                    delete nextMap[activeEntityId];
                    onUpdatePersonalization({ entity_wallpapers: nextMap });
                    setNotice("已清除当前会话专属壁纸");
                  }}
                  className="text-[11px] underline opacity-75 hover:opacity-100 cursor-pointer"
                >
                  清除当前会话专属壁纸
                </button>
              )}

              {/* Current conversation avatar quick-set */}
              {activeEntityId && (
                <div
                  className="p-2 rounded-2xl flex items-center justify-between gap-2 mt-1"
                  style={{ background: "rgba(var(--surface-rgb), 0.42)", border: "1px solid var(--border-subtle)" }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {activeEntityAvatar ? (
                      <img
                        src={activeEntityAvatar}
                        alt={activeEntityTitle || "当前对话"}
                        className="w-8 h-8 rounded-xl object-cover shrink-0"
                      />
                    ) : (
                      <div
                        className="w-8 h-8 rounded-xl flex items-center justify-center font-semibold text-[12px] shrink-0"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {(activeEntityTitle || "聊").slice(0, 1).toUpperCase()}
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium truncate">{activeEntityTitle || "当前对话"}</div>
                      <div className="text-[10px] opacity-65">专属头像</div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => avatarFileInputRef.current?.click()}
                      className="spring-btn px-2 py-1 rounded-full text-[10.5px] font-medium flex items-center gap-1 cursor-pointer"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      <Camera className="w-3 h-3" />
                      <span>{activeEntityAvatar ? "更换" : "设置"}</span>
                    </button>
                    {activeEntityAvatar && (
                      <button
                        type="button"
                        onClick={() => {
                          const nextAvatars = { ...(personalization.entity_avatars || {}) };
                          delete nextAvatars[activeEntityId];
                          onUpdatePersonalization({ entity_avatars: nextAvatars });
                          setNotice("已恢复当前对话默认头像");
                        }}
                        className="text-[10.5px] px-1.5 py-1 opacity-70 hover:opacity-100 cursor-pointer"
                      >
                        恢复
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* 3-segment Beijing auto theme + toggles */}
            <div className="space-y-2 pt-1 border-t border-[var(--border-subtle)]">
              <div className="font-medium opacity-85">昼夜主题模式</div>
              <div className="grid grid-cols-2 gap-1">
                {THEME_MODES.map((t) => {
                  const active = personalization.theme_mode === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => onUpdatePersonalization({ theme_mode: t.id })}
                      className="spring-btn py-1 rounded-xl text-[11px] font-medium cursor-pointer"
                      style={{
                        background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.4)",
                        color: active ? "var(--accent-text)" : "var(--text-secondary)",
                      }}
                    >
                      {t.label}
                    </button>
                  );
                })}
              </div>

              <ToggleRow
                label="Telegram 弹性动效"
                checked={!personalization.reduced_motion && personalization.spring_animations}
                onChange={(v) =>
                  onUpdatePersonalization({ spring_animations: v, reduced_motion: !v })
                }
              />
              <ToggleRow
                label="紧凑气泡模式"
                checked={personalization.compact_bubbles}
                onChange={(v) => onUpdatePersonalization({ compact_bubbles: v })}
              />
            </div>

            {/* Zero disk junk telemetry */}
            <div
              className="p-2.5 rounded-2xl flex items-center justify-between gap-2"
              style={{ background: "rgba(var(--surface-rgb), 0.38)", border: "1px solid var(--border-subtle)" }}
            >
              <div>
                <div className="text-[11px] font-medium">零垃圾存储占用</div>
                <div className="text-[10.5px] opacity-65">
                  配置 {formatBytes(storageBytes)} · 缓存 {formatBytes(imageCacheBytes + backendCacheBytes)}
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await onClearMemoryCache();
                  setNotice("已清理前后端图片与附件缓存");
                }}
                title="立刻释放内存缓存"
                className="spring-btn p-1.5 rounded-xl cursor-pointer"
                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          </>
        ) : (
          /* Cloud Array Monitor & One-click Drain / Sync */
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-semibold">多云智能阵列</div>
                <div className="text-[10.5px] opacity-65">
                  名录版本 Epoch {status?.epoch ?? "-"}
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={handleSync}
                className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              >
                <RefreshCw className={`w-3 h-3 ${busy ? "animate-spin" : ""}`} />
                <span>对账反哺</span>
              </button>
            </div>

            {status?.lan_mesh?.enabled && (
              <div
                className="p-2.5 rounded-2xl space-y-1"
                style={{ background: "rgba(16, 185, 129, 0.12)", border: "1px solid rgba(16, 185, 129, 0.25)" }}
              >
                <div className="flex items-center justify-between text-[11.5px] font-medium">
                  <span>局域网加密快道 :{status.lan_mesh.port ?? 19443}</span>
                  <span style={{ color: "var(--ok)" }}>
                    {status.lan_mesh.rtt_ms != null ? `${Math.round(status.lan_mesh.rtt_ms)}ms` : "直连"}
                  </span>
                </div>
                <div className="text-[10.5px] opacity-75">
                  已牵手节点：{status.lan_mesh.connected_peers?.join("、") || "等待发现"}
                </div>
              </div>
            )}

            <div className="space-y-2">
              {(status?.nodes || []).length === 0 ? (
                <div className="text-[11.5px] opacity-65 py-4 text-center">
                  连接网关后自动呈现沪杭双云实时延迟与热插拔状态
                </div>
              ) : (
                (status?.nodes || []).map((node) => {
                  const rtt = node.ewma_rtt_ms ?? node.last_rtt_ms;
                  const pct = rtt != null ? Math.max(12, Math.min(100, 100 - rtt / 2)) : 50;
                  return (
                    <div
                      key={node.node_id}
                      className="p-2.5 rounded-2xl space-y-1.5"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.42)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-[12px]">{node.node_id}</span>
                        <span
                          className="text-[11px] font-semibold"
                          style={{ color: node.state === "ACTIVE" ? "var(--ok)" : "var(--warn)" }}
                        >
                          {rtt != null ? `${Math.round(rtt)}ms` : node.state}
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-black/10 overflow-hidden">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${pct}%`,
                            background: node.state === "ACTIVE" ? "var(--ok)" : "var(--warn)",
                          }}
                        />
                      </div>
                      <div className="flex items-center justify-between text-[10.5px] opacity-70">
                        <span>
                          状态：{node.state === "ACTIVE" ? "在线" : node.state === "DRAINING" ? "排空中" : node.state}
                          {node.high_bandwidth ? " · 443 满速" : ""}
                        </span>
                        {node.state === "ACTIVE" && (status?.nodes.length || 0) > 1 && (
                          <button
                            type="button"
                            onClick={() => onDrainNode(node.node_id)}
                            className="underline hover:opacity-100 cursor-pointer"
                          >
                            安全排空
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {notice && (
          <div
            className="anim-pop px-2.5 py-1.5 rounded-xl text-[11px]"
            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
          >
            {notice}
          </div>
        )}
      </div>
    </aside>
    </>
  );
}

function SliderRow({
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
      <div className="flex items-center justify-between text-[11.5px]">
        <span className="opacity-85">{label}</span>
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

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between py-0.5">
      <span className="text-[11.5px] opacity-85">{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className="spring-btn w-9 h-5 rounded-full p-0.5 transition-colors cursor-pointer"
        style={{ background: checked ? "var(--accent)" : "rgba(128,148,178,0.38)" }}
      >
        <span
          className="block w-4 h-4 rounded-full bg-white shadow transition-transform"
          style={{ transform: checked ? "translateX(16px)" : "translateX(0px)" }}
        />
      </button>
    </div>
  );
}
