import {
  Archive,
  Bell,
  BellOff,
  Camera,
  Check,
  ChevronRight,
  Cloud,
  Database,
  EyeOff,
  Hash,
  Image as ImageIcon,
  Inbox,
  Palette,
  Pin,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Trash2,
  UserMinus,
  UserPlus,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  BackendStorageStats,
  CleanMessageView,
  DirectoryEntity,
  DirectorySourceKind,
  GatewayStatusSnapshot,
  NotifyMode,
  UiPersonalization,
} from "../api/types";
import {
  NOTIFY_MODE_META,
  formatHostName,
  formatMachineName,
  getFriendlyDisplayTitle,
} from "../utils/entityHelpers";
import {
  compressImageFileToWallpaperDataUrl,
  estimateLocalStorageFootprintBytes,
  sanitizeRasterImageDataUrl,
} from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";
import { AvatarCropModal } from "./AvatarCropModal";

export interface RightDrawerProps {
  mode: "session" | "cloud";
  entity: DirectoryEntity | null;
  displayTitle: string;
  personalization: UiPersonalization;
  notifyMode: NotifyMode;
  isPinned: boolean;
  isInMyContacts: boolean;
  messages: CleanMessageView[];
  status: GatewayStatusSnapshot | null;
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  onChangeMode: (mode: "session" | "cloud") => void;
  onUpdatePersonalization: (patch: Partial<UiPersonalization>) => void;
  onRenameAlias: (entityId: string, alias: string) => void;
  onChangeNotifyMode: (entityId: string, mode: NotifyMode) => void;
  onTogglePin: (entityId: string) => void;
  onToggleMyContact: (entityId: string, add: boolean) => void;
  onHideFromMessages: (entityId: string) => void;
  onOpenGlobalAppearance: () => void;
  onTriggerSync: () => Promise<void>;
  onDrainNode: (nodeId: string) => Promise<void>;
  onClearMemoryCache: () => Promise<void>;
  onClose: () => void;
}

const NOTIFY_GRID_ITEMS: Array<{
  mode: NotifyMode;
  title: string;
  hint: string;
  Icon: typeof Bell;
}> = [
  { mode: "notify", title: "正常提醒", hint: "红点与响铃弹窗", Icon: Bell },
  { mode: "quiet", title: "提醒免打扰", hint: "仅轻量灰点提示", Icon: BellOff },
  { mode: "assistant", title: "消息助手", hint: "折叠统一批阅", Icon: Archive },
  { mode: "mute", title: "完全静音", hint: "静默收存不计未读", Icon: VolumeX },
];

function formatSourceKindLabel(sourceKind?: DirectorySourceKind, kind?: DirectoryEntity["kind"]): string {
  if (kind === "board" || sourceKind === "board") return "协作交流板";
  if (kind === "inbox" || sourceKind === "inbox") return "系统收件箱";
  switch (sourceKind) {
    case "shared_contact":
      return "双机共有通讯录";
    case "recent_live":
      return "机器最近活跃";
    case "binding":
      return "历史会话绑定";
    default:
      return "直连会话";
  }
}

export function RightDrawer({
  mode,
  entity,
  displayTitle,
  personalization,
  notifyMode,
  isPinned,
  isInMyContacts,
  messages,
  status,
  imageCacheBytes,
  backendStorage,
  onChangeMode,
  onUpdatePersonalization,
  onRenameAlias,
  onChangeNotifyMode,
  onTogglePin,
  onToggleMyContact,
  onHideFromMessages,
  onOpenGlobalAppearance,
  onTriggerSync,
  onDrainNode,
  onClearMemoryCache,
  onClose,
}: RightDrawerProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [aliasInput, setAliasInput] = useState("");
  const [pendingAvatarFile, setPendingAvatarFile] = useState<File | null>(null);

  const entityWallpaperInputRef = useRef<HTMLInputElement | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);

  const entityId = entity?.entity_id || null;
  const savedAlias = entityId ? personalization.entity_aliases?.[entityId] || "" : "";

  useEffect(() => {
    setAliasInput(savedAlias);
    setNotice(null);
  }, [entityId, savedAlias]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3800);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const storageBytes = estimateLocalStorageFootprintBytes();
  const backendCacheBytes =
    (backendStorage?.uploads_cache?.bytes ?? 0) +
    (backendStorage?.bundle_preview_cache?.bytes ?? 0);

  const resolvedDisplayTitle = entity
    ? getFriendlyDisplayTitle(entity, personalization)
    : displayTitle;

  const activeEntityAvatar = entityId
    ? sanitizeRasterImageDataUrl(personalization.entity_avatars?.[entityId])
    : null;
  const rawEntityWallpaper = entityId
    ? personalization.entity_wallpapers?.[entityId] || null
    : null;
  const activeEntityWallpaper = sanitizeRasterImageDataUrl(rawEntityWallpaper);

  const sessionMediaStats = useMemo(() => {
    let imageCount = 0;
    let fileCount = 0;
    for (const msg of messages) {
      const rawAtts = msg.meta?.attachments;
      if (Array.isArray(rawAtts)) {
        for (const item of rawAtts) {
          const att = item as { kind?: string; mime_type?: string; name?: string };
          const isImg =
            att.kind === "image" ||
            att.kind === "sticker" ||
            (typeof att.mime_type === "string" && att.mime_type.startsWith("image/"));
          if (isImg) imageCount += 1;
          else fileCount += 1;
        }
      }
      if (msg.bundle_ref?.entries?.length) {
        for (const entry of msg.bundle_ref.entries) {
          if (entry.mime?.startsWith("image/")) imageCount += 1;
          else fileCount += 1;
        }
      }
    }
    return {
      totalMessages: messages.length,
      imageCount,
      fileCount,
    };
  }, [messages]);

  const handleSaveAlias = () => {
    if (!entityId) return;
    const trimmed = aliasInput.trim();
    onRenameAlias(entityId, trimmed);
    setNotice(trimmed ? `已保存备注名「${trimmed}」` : "已恢复默认显示名称");
  };

  const handlePickAvatarFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !entityId) return;
    setPendingAvatarFile(file);
  };

  const handlePickEntityWallpaper = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !entityId) return;
    try {
      const compressed = await compressImageFileToWallpaperDataUrl(file);
      onUpdatePersonalization({
        entity_wallpapers: {
          ...(personalization.entity_wallpapers || {}),
          [entityId]: compressed.dataUrl,
        },
      });
      setNotice(`已设当前会话专属壁纸（${formatBytes(compressed.approxBytes)}）`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "专属壁纸导入失败");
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

  const ringStats = status?.ring_stats || backendStorage?.ring_store || null;

  return (
    <>
      <div
        className="lg:hidden fixed inset-0 z-30 bg-black/25 backdrop-blur-[2px]"
        onClick={onClose}
      />

      <aside
        className="anim-slide-in fixed right-2.5 lg:static lg:top-auto lg:right-auto lg:bottom-auto flex flex-col w-[284px] max-w-[88vw] shrink-0 lg:mr-3 lg:mb-3 lg:ml-2.5 rounded-[22px] glass-panel overflow-hidden z-40 lg:z-10"
        style={{
          top: "calc(10px + var(--safe-top))",
          bottom: "calc(10px + var(--safe-bottom))",
        }}
      >
        {/* Hidden file pickers */}
        <input
          ref={avatarFileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handlePickAvatarFile}
        />
        <input
          ref={entityWallpaperInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => void handlePickEntityWallpaper(e)}
        />

        {/* Header Dual Tabs: Session Settings + Cloud Array */}
        <div className="flex items-center justify-between px-3 pt-3 pb-2 border-b border-[var(--border-subtle)] shrink-0">
          <div className="flex items-center gap-1 p-0.5 rounded-full bg-black/6">
            <button
              type="button"
              onClick={() => onChangeMode("session")}
              className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
              style={{
                background: mode === "session" ? "var(--accent)" : "transparent",
                color: mode === "session" ? "var(--accent-text)" : "var(--text-secondary)",
              }}
            >
              <SlidersHorizontal className="w-3 h-3" />
              <span>当前会话</span>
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

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-3 space-y-3.5 text-[12px]">
          {mode === "session" ? (
            !entity ? (
              <div className="py-8 px-2 text-center space-y-3">
                <div
                  className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <SlidersHorizontal className="w-5 h-5" />
                </div>
                <div className="space-y-1">
                  <div className="font-semibold text-[13px]">尚未选中对话</div>
                  <p className="text-[11.5px] opacity-70 leading-relaxed">
                    在左侧选择一个对话或交流板后，可在此定制它的圆形头像、备注名、4 档提醒策略与专属壁纸。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={onOpenGlobalAppearance}
                  className="spring-btn w-full py-2 px-3 rounded-2xl text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <Palette className="w-3.5 h-3.5" />
                  <span>去调整全局外观与透明度</span>
                </button>
              </div>
            ) : (
              <>
                {/* 1. Top Session Identity Card: Circular Avatar + Remark Editor + Metadata Badges */}
                <div
                  className="p-3 rounded-2xl space-y-3"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.44)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center gap-3">
                    <div className="relative shrink-0">
                      {activeEntityAvatar ? (
                        <img
                          src={activeEntityAvatar}
                          alt={resolvedDisplayTitle}
                          className="w-14 h-14 rounded-full object-cover shadow-sm"
                          style={{ border: "2px solid var(--border-color)" }}
                        />
                      ) : (
                        <div
                          className="w-14 h-14 rounded-full flex items-center justify-center font-bold text-[18px]"
                          style={{
                            background:
                              entity.kind === "board"
                                ? "rgba(16, 185, 129, 0.18)"
                                : entity.kind === "inbox"
                                  ? "rgba(245, 158, 11, 0.2)"
                                  : "var(--accent-soft)",
                            color: entity.kind === "board" ? "var(--ok)" : "var(--accent-strong)",
                            border: "2px solid var(--border-color)",
                          }}
                        >
                          {entity.kind === "board" ? (
                            <Hash className="w-5 h-5" />
                          ) : entity.kind === "inbox" ? (
                            <Inbox className="w-5 h-5" />
                          ) : (
                            resolvedDisplayTitle.slice(0, 1).toUpperCase()
                          )}
                        </div>
                      )}
                      {entity.online && (
                        <span
                          className="absolute bottom-0 right-0 w-3.5 h-3.5 rounded-full border-2"
                          style={{
                            background: "var(--ok)",
                            borderColor: "rgba(var(--surface-rgb), 0.95)",
                          }}
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="font-semibold text-[13.5px] truncate">{resolvedDisplayTitle}</div>
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <button
                          type="button"
                          onClick={() => avatarFileInputRef.current?.click()}
                          className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                          style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                        >
                          <Camera className="w-3 h-3" />
                          <span>{activeEntityAvatar ? "更换" : "换头像"}</span>
                        </button>
                        {activeEntityAvatar && (
                          <button
                            type="button"
                            onClick={() => {
                              const nextAvatars = { ...(personalization.entity_avatars || {}) };
                              delete nextAvatars[entity.entity_id];
                              onUpdatePersonalization({ entity_avatars: nextAvatars });
                              setNotice("已恢复该会话默认头像");
                            }}
                            className="spring-btn px-2 py-1 rounded-full text-[11px] opacity-75 hover:opacity-100 flex items-center gap-0.5 cursor-pointer"
                            style={{ background: "rgba(var(--surface-rgb), 0.5)" }}
                          >
                            <RotateCcw className="w-2.5 h-2.5" />
                            <span>恢复默认</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Remark Name Input + Save Button */}
                  <div className="space-y-1">
                    <label className="text-[11px] font-medium opacity-75 block">会话备注名</label>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={aliasInput}
                        onChange={(e) => setAliasInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            handleSaveAlias();
                          }
                        }}
                        placeholder="给会话起个顺手的名字..."
                        className="flex-1 min-w-0 px-2.5 py-1.5 rounded-xl text-[12px] outline-none selectable-text"
                        style={{
                          background: "rgba(var(--surface-elevated-rgb), 0.72)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-primary)",
                        }}
                      />
                      <button
                        type="button"
                        onClick={handleSaveAlias}
                        className="spring-btn px-2.5 py-1.5 rounded-xl text-[11.5px] font-medium shrink-0 cursor-pointer"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        保存
                      </button>
                    </div>
                    {entity.title && entity.title !== resolvedDisplayTitle && (
                      <div
                        className="text-[10.5px] opacity-60 truncate selectable-text"
                        title={entity.title}
                      >
                        原始名：{entity.title}
                      </div>
                    )}
                  </div>

                  {/* Metadata Tags */}
                  <div className="flex items-center gap-1 flex-wrap pt-0.5">
                    {entity.machine_id && (
                      <span
                        className="px-2 py-0.5 rounded-lg text-[10.5px] font-medium"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {formatMachineName(entity.machine_id)}
                      </span>
                    )}
                    {entity.host && (
                      <span
                        className="px-2 py-0.5 rounded-lg text-[10.5px] font-medium"
                        style={{ background: "rgba(var(--surface-rgb), 0.56)" }}
                      >
                        {formatHostName(entity.host)}
                      </span>
                    )}
                    {entity.workspace && (
                      <span
                        className="px-2 py-0.5 rounded-lg text-[10.5px] max-w-[148px] truncate"
                        style={{ background: "rgba(var(--surface-rgb), 0.48)" }}
                        title={entity.workspace}
                      >
                        {entity.workspace}
                      </span>
                    )}
                    <span
                      className="px-2 py-0.5 rounded-lg text-[10.5px] opacity-75"
                      style={{ background: "rgba(var(--surface-rgb), 0.36)" }}
                    >
                      {formatSourceKindLabel(entity.source_kind, entity.kind)}
                    </span>
                  </div>
                </div>

                {/* 2. 4-Tier Notification Policy 2x2 Big Card Grid */}
                <div className="space-y-2">
                  <div className="font-semibold text-[12px] opacity-90">消息提醒策略</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {NOTIFY_GRID_ITEMS.map(({ mode: itemMode, title, hint, Icon }) => {
                      const active = notifyMode === itemMode;
                      return (
                        <button
                          key={itemMode}
                          type="button"
                          onClick={() => {
                            onChangeNotifyMode(entity.entity_id, itemMode);
                            setNotice(`已切换为「${NOTIFY_MODE_META[itemMode].label}」`);
                          }}
                          className="spring-btn relative p-2.5 rounded-2xl text-left space-y-1 cursor-pointer"
                          style={{
                            background: active
                              ? "var(--accent-soft)"
                              : "rgba(var(--surface-rgb), 0.4)",
                            border: active
                              ? "1.5px solid var(--accent)"
                              : "1px solid var(--border-subtle)",
                            color: active ? "var(--accent-strong)" : "var(--text-primary)",
                          }}
                        >
                          <div className="flex items-center justify-between">
                            <Icon className="w-4 h-4 shrink-0" />
                            {active && <Check className="w-3.5 h-3.5 shrink-0" />}
                          </div>
                          <div className="font-semibold text-[11.5px] leading-tight">{title}</div>
                          <div
                            className="text-[10px] leading-snug opacity-75"
                            style={{ color: active ? "var(--accent-strong)" : "var(--text-secondary)" }}
                          >
                            {hint}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <div
                    className="px-2.5 py-1.5 rounded-xl text-[11px] leading-relaxed"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.34)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    当前：{NOTIFY_MODE_META[notifyMode].description}
                  </div>
                </div>

                {/* 3. Quick Session Actions */}
                <div
                  className="p-2.5 rounded-2xl space-y-2"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.38)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between py-0.5">
                    <span className="flex items-center gap-1.5 text-[12px] font-medium">
                      <Pin className="w-3.5 h-3.5 opacity-75" />
                      <span>置顶此对话</span>
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isPinned}
                      onClick={() => onTogglePin(entity.entity_id)}
                      className="spring-btn w-9 h-5 rounded-full p-0.5 transition-colors cursor-pointer"
                      style={{ background: isPinned ? "var(--accent)" : "rgba(128,148,178,0.38)" }}
                    >
                      <span
                        className="block w-4 h-4 rounded-full bg-white shadow transition-transform"
                        style={{ transform: isPinned ? "translateX(16px)" : "translateX(0px)" }}
                      />
                    </button>
                  </div>

                  {entity.kind !== "inbox" && entity.kind !== "board" && (
                    <button
                      type="button"
                      onClick={() => {
                        onToggleMyContact(entity.entity_id, !isInMyContacts);
                        setNotice(
                          isInMyContacts ? "已从我的通讯录移出" : "已加入我的通讯录"
                        );
                      }}
                      className="spring-btn w-full py-1.5 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-between cursor-pointer"
                      style={{
                        background: "rgba(var(--surface-elevated-rgb), 0.55)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <span className="flex items-center gap-1.5">
                        {isInMyContacts ? (
                          <UserMinus className="w-3.5 h-3.5 opacity-75" />
                        ) : (
                          <UserPlus className="w-3.5 h-3.5" style={{ color: "var(--ok)" }} />
                        )}
                        <span>{isInMyContacts ? "移出我的通讯录" : "加入我的通讯录"}</span>
                      </span>
                      <ChevronRight className="w-3.5 h-3.5 opacity-55" />
                    </button>
                  )}

                  {entity.kind !== "inbox" && (
                    <button
                      type="button"
                      onClick={() => {
                        onHideFromMessages(entity.entity_id);
                        setNotice("已移出主消息列表（有新消息时会自动恢复）");
                      }}
                      className="spring-btn w-full py-1.5 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-between cursor-pointer"
                      style={{
                        background: "rgba(229, 72, 77, 0.08)",
                        color: "var(--danger)",
                        border: "1px solid rgba(229, 72, 77, 0.16)",
                      }}
                    >
                      <span className="flex items-center gap-1.5">
                        <EyeOff className="w-3.5 h-3.5" />
                        <span>移出主消息列表</span>
                      </span>
                      <ChevronRight className="w-3.5 h-3.5 opacity-70" />
                    </button>
                  )}
                </div>

                {/* 4. Per-Session Exclusive Wallpaper + Link to Global Appearance */}
                <div
                  className="p-2.5 rounded-2xl space-y-2"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.38)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-medium text-[12px]">本会话专属壁纸</span>
                    {rawEntityWallpaper && (
                      <button
                        type="button"
                        onClick={() => {
                          const nextMap = { ...(personalization.entity_wallpapers || {}) };
                          delete nextMap[entity.entity_id];
                          onUpdatePersonalization({ entity_wallpapers: nextMap });
                          setNotice("已恢复跟随全局壁纸");
                        }}
                        className="text-[11px] opacity-75 hover:opacity-100 underline cursor-pointer"
                      >
                        跟随全局
                      </button>
                    )}
                  </div>

                  {activeEntityWallpaper && (
                    <div
                      className="h-16 rounded-xl bg-cover bg-center border"
                      style={{
                        backgroundImage: `url("${activeEntityWallpaper}")`,
                        borderColor: "var(--border-color)",
                      }}
                    />
                  )}

                  <button
                    type="button"
                    onClick={() => entityWallpaperInputRef.current?.click()}
                    className="spring-btn w-full py-1.5 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                    style={{
                      background: "rgba(var(--surface-elevated-rgb), 0.62)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <ImageIcon className="w-3.5 h-3.5" />
                    <span>{activeEntityWallpaper ? "更换本会话专属壁纸" : "上传本会话专属壁纸"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={onOpenGlobalAppearance}
                    className="spring-btn w-full py-2 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-between gap-1.5 cursor-pointer"
                    style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <Palette className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">去调整全局外观与透明度（含实时预览）</span>
                    </span>
                    <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                  </button>
                </div>

                {/* 5. Zero-Junk Storage & Session Media Cache Quick Summary */}
                <div
                  className="p-2.5 rounded-2xl space-y-2"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.38)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[11.5px] font-medium">本会话零垃圾缓存速览</div>
                      <div className="text-[10.5px] opacity-70 tabular-nums">
                        已载 {sessionMediaStats.totalMessages} 条 · 图 {sessionMediaStats.imageCount} · 附件{" "}
                        {sessionMediaStats.fileCount}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        await onClearMemoryCache();
                        setNotice("已清理前后端图片与附件缓存");
                      }}
                      title="一键清理缓存"
                      className="spring-btn px-2.5 py-1.5 rounded-xl text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                      style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                    >
                      <Trash2 className="w-3 h-3" />
                      <span>清缓存</span>
                    </button>
                  </div>
                  <div className="text-[10.5px] opacity-65 tabular-nums">
                    本地配置 {formatBytes(storageBytes)} · 媒体缓存{" "}
                    {formatBytes(imageCacheBytes + backendCacheBytes)}
                  </div>
                </div>
              </>
            )
          ) : (
            /* Cloud Array Health Tab */
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold text-[13px]">多云智能阵列</div>
                  <div className="text-[10.5px] opacity-65 tabular-nums">
                    名录版本 Epoch {status?.epoch ?? "-"}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSync()}
                  className="spring-btn flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <RefreshCw className={`w-3 h-3 ${busy ? "animate-spin" : ""}`} />
                  <span>对账反哺</span>
                </button>
              </div>

              {/* LAN Encrypted Fast Path */}
              {status?.lan_mesh?.enabled && (
                <div
                  className="p-2.5 rounded-2xl space-y-1"
                  style={{
                    background: "rgba(16, 185, 129, 0.12)",
                    border: "1px solid rgba(16, 185, 129, 0.25)",
                  }}
                >
                  <div className="flex items-center justify-between text-[11.5px] font-medium">
                    <span className="flex items-center gap-1">
                      <Wifi className="w-3.5 h-3.5" style={{ color: "var(--ok)" }} />
                      <span>局域网加密快道 :{status.lan_mesh.port ?? 19443}</span>
                    </span>
                    <span className="tabular-nums" style={{ color: "var(--ok)" }}>
                      {status.lan_mesh.rtt_ms != null
                        ? `${Math.round(status.lan_mesh.rtt_ms)}ms`
                        : "直连"}
                    </span>
                  </div>
                  <div className="text-[10.5px] opacity-75">
                    已牵手节点：{status.lan_mesh.connected_peers?.join("、") || "等待发现"}
                  </div>
                </div>
              )}

              {/* Dual-Cloud 443 Nodes + Hot-Swap Drain */}
              <div className="space-y-2">
                {(status?.nodes || []).length === 0 ? (
                  <div className="text-[11.5px] opacity-65 py-4 text-center">
                    连接网关后自动呈现双云 443 实时延迟与热插拔状态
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
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[12px] truncate">{node.node_id}</span>
                          <span
                            className="text-[11px] font-semibold tabular-nums shrink-0"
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
                        <div className="flex items-center justify-between text-[10.5px] opacity-75">
                          <span>
                            状态：
                            {node.state === "ACTIVE"
                              ? "在线"
                              : node.state === "DRAINING"
                                ? "排空中"
                                : node.state}
                            {node.high_bandwidth ? " · 443 满速" : ""}
                          </span>
                          {node.state === "ACTIVE" && (status?.nodes.length || 0) > 1 && (
                            <button
                              type="button"
                              onClick={() => void onDrainNode(node.node_id)}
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

              {/* 7-Day Ring Store Metrics */}
              <div
                className="p-2.5 rounded-2xl space-y-1.5"
                style={{
                  background: "rgba(var(--surface-rgb), 0.4)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium text-[11.5px] flex items-center gap-1.5">
                    <Database className="w-3.5 h-3.5" style={{ color: "var(--accent-strong)" }} />
                    <span>7 天环库与缓存指标</span>
                  </span>
                  <span className="text-[10.5px] opacity-70 tabular-nums">
                    {ringStats ? formatBytes(ringStats.totalBytes) : "--"}
                  </span>
                </div>
                {ringStats ? (
                  <div className="grid grid-cols-3 gap-1.5 pt-0.5 text-center">
                    <div
                      className="py-1.5 px-1 rounded-xl"
                      style={{ background: "rgba(var(--surface-elevated-rgb), 0.55)" }}
                    >
                      <div className="font-semibold text-[12px] tabular-nums">
                        {ringStats.envelopes}
                      </div>
                      <div className="text-[9.5px] opacity-65">信封消息</div>
                    </div>
                    <div
                      className="py-1.5 px-1 rounded-xl"
                      style={{ background: "rgba(var(--surface-elevated-rgb), 0.55)" }}
                    >
                      <div className="font-semibold text-[12px] tabular-nums">
                        {ringStats.stateTracks}
                      </div>
                      <div className="text-[9.5px] opacity-65">五态回执</div>
                    </div>
                    <div
                      className="py-1.5 px-1 rounded-xl"
                      style={{ background: "rgba(var(--surface-elevated-rgb), 0.55)" }}
                    >
                      <div className="font-semibold text-[12px] tabular-nums">
                        {ringStats.tombstones}
                      </div>
                      <div className="text-[9.5px] opacity-65">清理墓碑</div>
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] opacity-65">暂未收到环库统计数据</div>
                )}
                <div className="flex items-center justify-between text-[10.5px] opacity-70 pt-1">
                  <span>后端附件缓存：{formatBytes(backendCacheBytes)}</span>
                  <button
                    type="button"
                    onClick={async () => {
                      await onClearMemoryCache();
                      setNotice("已清理前后端缓存");
                    }}
                    className="underline hover:opacity-100 cursor-pointer"
                  >
                    清理
                  </button>
                </div>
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

      {/* Interactive circular avatar crop modal */}
      {pendingAvatarFile && entity && (
        <AvatarCropModal
          file={pendingAvatarFile}
          title={`裁剪「${resolvedDisplayTitle}」头像`}
          onConfirm={({ dataUrl, approxBytes }) => {
            onUpdatePersonalization({
              entity_avatars: {
                ...(personalization.entity_avatars || {}),
                [entity.entity_id]: dataUrl,
              },
            });
            setPendingAvatarFile(null);
            setNotice(`已更新当前对话头像（仅占 ${formatBytes(approxBytes)}）`);
          }}
          onCancel={() => setPendingAvatarFile(null)}
        />
      )}
    </>
  );
}
