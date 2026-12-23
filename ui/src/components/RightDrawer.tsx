import {
  Archive,
  ArrowLeftRight,
  Ban,
  Bell,
  BellOff,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Database,
  Edit3,
  EyeOff,
  HardDrive,
  Hash,
  Image as ImageIcon,
  Inbox,
  Loader2,
  Lock,
  MessageCircle,
  Palette,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Trash2,
  UserMinus,
  UserPlus,
  Users,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type {
  BackendStorageStats,
  BoardMemberInfo,
  CleanMessageView,
  DirectoryEntity,
  DirectorySourceKind,
  GatewayStatusSnapshot,
  NotifyMode,
  UiPersonalization,
} from "../api/types";
import {
  formatBoardFilterModeLabel,
  isOwnerSubscribedToBoard,
  resolveBoardMemberDisplay,
  type ResolvedBoardActor,
} from "../utils/boardHelpers";
import {
  INBOX_ENTITY_ID,
  NOTIFY_MODE_META,
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  getFriendlyDisplayTitle,
  isFriendEntity,
  isRoomEntity,
  looksLikeRawConversationId,
  parseDmPeerUid,
} from "../utils/entityHelpers";
import { normalizeWorkspaceLabel } from "../utils/conversationFolders";
import { cleanNativeConversationTitle } from "../utils/nativeAgentFormat";
import {
  estimateLocalStorageFootprintBytes,
  sanitizeRasterImageDataUrl,
} from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";
import { AvatarCropModal } from "./AvatarCropModal";
import { WallpaperCropModal } from "./WallpaperCropModal";
import { computeWallpaperTargetAspect } from "../utils/wallpaperAspect";

export interface RightDrawerProps {
  mode: "session" | "cloud";
  entity: DirectoryEntity | null;
  allEntities?: DirectoryEntity[];
  ownerPeerId?: string;
  boardMembers?: BoardMemberInfo[];
  loadingBoardMembers?: boolean;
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
  onUpdatePersonalization: (
    patch: Partial<UiPersonalization>,
    opts?: { skipCloudSync?: boolean }
  ) => void;
  onRenameAlias: (entityId: string, alias: string, opts?: { skipFriendSync?: boolean }) => void;
  onChangeNotifyMode: (entityId: string, mode: NotifyMode) => void;
  onTogglePin: (entityId: string) => void;
  onToggleMyContact: (entityId: string, add: boolean) => void;
  onHideFromMessages: (entityId: string) => void;
  onOpenGlobalAppearance: () => void;
  onInviteBoardMembers?: () => void;
  onSubscribeBoard?: () => Promise<void> | void;
  onJumpToMemberDirect?: (entityId: string) => void;
  onSearchInConversation?: (entityId: string) => void;
  onTriggerSync: () => Promise<void>;
  onDrainNode: (nodeId: string) => Promise<void>;
  onClearMemoryCache: () => Promise<{ backendCleared?: boolean; backendError?: string } | void>;
  onClose: () => void;
  pureSocialMode?: boolean;
  socialConnected?: boolean;
  selfUid?: string | null;
  onUpdateFriendAlias?: (peerUid: string, alias: string) => Promise<void> | void;
  onToggleBlockFriend?: (peerUid: string, blocked: boolean) => Promise<void> | void;
  onRemoveFriend?: (peerUid: string) => Promise<void> | void;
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

const DEFAULT_TRANSFER_BUDGET_BYTES = 512 * 1024 * 1024;

function formatBudgetMiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MiB";
  const mib = bytes / (1024 * 1024);
  if (mib >= 1024 && Math.abs(mib / 1024 - Math.round(mib / 1024)) < 0.01) {
    return `${Math.round(mib / 1024)} GiB`;
  }
  if (Math.abs(mib - Math.round(mib)) < 0.01) {
    return `${Math.round(mib)} MiB`;
  }
  return `${mib.toFixed(1)} MiB`;
}

function formatSourceKindLabel(sourceKind?: DirectorySourceKind, kind?: DirectoryEntity["kind"]): string {
  if (kind === "friend" || sourceKind === "social_friend") return "真人好友";
  if (kind === "room" || sourceKind === "social_room") return "混合群聊";
  if (kind === "transfer" || sourceKind === "transfer") return "内置双向传输";
  if (kind === "board" || sourceKind === "board") return "协作交流板";
  if (kind === "inbox" || sourceKind === "inbox") return "系统收件箱";
  switch (sourceKind) {
    case "shared_contact":
      return "跨机共有通讯录";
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
  allEntities = [],
  ownerPeerId,
  boardMembers = [],
  loadingBoardMembers = false,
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
  onInviteBoardMembers,
  onSubscribeBoard,
  onJumpToMemberDirect,
  onSearchInConversation,
  onTriggerSync,
  onDrainNode,
  onClearMemoryCache,
  onClose,
  pureSocialMode = false,
  socialConnected = false,
  selfUid = null,
  onUpdateFriendAlias,
  onToggleBlockFriend,
  onRemoveFriend,
}: RightDrawerProps) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [aliasInput, setAliasInput] = useState("");
  const [savingFriendAlias, setSavingFriendAlias] = useState(false);
  const [copiedSafetyCode, setCopiedSafetyCode] = useState(false);
  const [confirmFriendAction, setConfirmFriendAction] = useState<"block" | "unblock" | "remove" | null>(null);
  const [friendActionBusy, setFriendActionBusy] = useState(false);
  const [pendingAvatarFile, setPendingAvatarFile] = useState<File | null>(null);
  const [pendingWallpaperFile, setPendingWallpaperFile] = useState<File | null>(null);
  const [membersExpanded, setMembersExpanded] = useState(false);
  const [editingMemberId, setEditingMemberId] = useState<string | null>(null);
  const [editingMemberDraft, setEditingMemberDraft] = useState("");
  const [subscribingBoard, setSubscribingBoard] = useState(false);

  const entityWallpaperInputRef = useRef<HTMLInputElement | null>(null);
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const confirmFriendActionRef = useRef(confirmFriendAction);
  confirmFriendActionRef.current = confirmFriendAction;
  const editingMemberIdRef = useRef(editingMemberId);
  editingMemberIdRef.current = editingMemberId;
  const pendingAvatarFileRef = useRef(pendingAvatarFile);
  pendingAvatarFileRef.current = pendingAvatarFile;
  const pendingWallpaperFileRef = useRef(pendingWallpaperFile);
  pendingWallpaperFileRef.current = pendingWallpaperFile;

  useEffect(() => {
    const handleStepBack = (): boolean => {
      if (confirmFriendActionRef.current) {
        setConfirmFriendAction(null);
        return true;
      }
      if (editingMemberIdRef.current) {
        setEditingMemberId(null);
        return true;
      }
      // On desktop (>= 1024px) RightDrawer is a docked side panel rather than a modal overlay
      if (typeof window !== "undefined" && window.innerWidth >= 1024) {
        return false;
      }
      onCloseRef.current();
      return true;
    };

    const isDrawerBackActive = (): boolean => {
      if (confirmFriendActionRef.current || editingMemberIdRef.current) {
        return true;
      }
      return typeof window !== "undefined" && window.innerWidth < 1024;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(44)) return;
      if (pendingAvatarFileRef.current || pendingWallpaperFileRef.current) return;
      if (handleStepBack()) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    const unregisterBack = registerCatLinkBackHandler(handleStepBack, 44, isDrawerBackActive);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unregisterBack();
    };
  }, []);

  const entityId = entity?.entity_id || null;
  const savedAlias = entityId
    ? personalization.entity_aliases?.[entityId] || entity?.alias || ""
    : "";

  useEffect(() => {
    setAliasInput(savedAlias);
  }, [entityId, savedAlias]);

  useEffect(() => {
    setNotice(null);
    setMembersExpanded(false);
    setEditingMemberId(null);
    setEditingMemberDraft("");
    setConfirmFriendAction(null);
    setFriendActionBusy(false);
    setCopiedSafetyCode(false);
    setPendingAvatarFile(null);
    setPendingWallpaperFile(null);
  }, [entityId]);

  const effectiveBoardMembers = useMemo(() => {
    if (!entity || entity.kind !== "board") return [];
    return boardMembers.length > 0 ? boardMembers : entity.members || [];
  }, [boardMembers, entity]);

  const resolvedBoardMembers = useMemo<ResolvedBoardActor[]>(() => {
    if (!entity || entity.kind !== "board") return [];
    const ctx = {
      entities: allEntities,
      personalization,
      ownerPeerId,
    };
    return effectiveBoardMembers.map((m) => resolveBoardMemberDisplay(m, ctx));
  }, [allEntities, effectiveBoardMembers, entity, ownerPeerId, personalization]);

  const isBoardSubscribed = useMemo(() => {
    if (!entity || entity.kind !== "board") return true;
    return isOwnerSubscribedToBoard(entity, effectiveBoardMembers);
  }, [effectiveBoardMembers, entity]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 3800);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const storageBytes = estimateLocalStorageFootprintBytes();
  const backendCacheBytes =
    (backendStorage?.uploads_cache?.bytes ?? 0) +
    (backendStorage?.bundle_preview_cache?.bytes ?? 0);

  const isTransfer = Boolean(
    entity && (entity.kind === "transfer" || entity.entity_id === TRANSFER_ENTITY_ID)
  );
  const isInbox = Boolean(
    entity && (entity.kind === "inbox" || entity.entity_id === INBOX_ENTITY_ID)
  );
  const isFriend = isFriendEntity(entity);
  const isRoom = isRoomEntity(entity);
  const friendPeerUid =
    isFriend && entity
      ? entity.peer_uid?.trim() || parseDmPeerUid(entity.entity_id, selfUid) || ""
      : "";

  const transferUsedBytes = Math.max(0, backendStorage?.transfer_store?.bytes ?? 0);
  const rawTransferBudget = backendStorage?.transfer_store?.budget_bytes ?? 0;
  const transferBudgetBytes =
    rawTransferBudget > 0 ? rawTransferBudget : DEFAULT_TRANSFER_BUDGET_BYTES;
  const effectiveNotifyMode: NotifyMode =
    isTransfer && notifyMode === "assistant" ? "notify" : notifyMode;
  const effectiveIsPinned = entityId
    ? (personalization.pinned_entities || []).includes(entityId)
    : isPinned;
  const transferFilesCount =
    backendStorage?.transfer_store?.files ?? backendStorage?.transfer_store?.tracked_items;
  const transferPctRaw = (transferUsedBytes / transferBudgetBytes) * 100;
  const transferPctClamped = Math.min(100, Math.max(0, transferPctRaw));
  const transferPctLabel =
    transferPctRaw > 0 && transferPctRaw < 1 ? "<1%" : `${Math.round(transferPctClamped)}%`;
  const transferBarColor =
    transferPctClamped >= 95
      ? "var(--danger)"
      : transferPctClamped >= 80
        ? "var(--warn)"
        : "linear-gradient(90deg, #06b6d4 0%, #10b981 100%)";

  const resolvedDisplayTitle = entity
    ? getFriendlyDisplayTitle(entity, personalization)
    : displayTitle;

  const customEntityAvatar = entityId
    ? sanitizeRasterImageDataUrl(personalization.entity_avatars?.[entityId])
    : null;
  const activeEntityAvatar =
    customEntityAvatar || (isFriend ? sanitizeRasterImageDataUrl(entity?.avatar_url) : null);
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

  const handleSaveAlias = async () => {
    if (!entityId) return;
    const trimmed = aliasInput.trim();
    if (isFriend && friendPeerUid && onUpdateFriendAlias) {
      // Update local alias without triggering a duplicate friend PATCH; perform authoritative friend PATCH below
      onRenameAlias(entityId, trimmed, { skipFriendSync: true });
      setSavingFriendAlias(true);
      try {
        await onUpdateFriendAlias(friendPeerUid, trimmed);
        setNotice(trimmed ? `已保存好友备注「${trimmed}」` : "已恢复好友默认昵称");
      } catch (err) {
        setNotice(err instanceof Error ? err.message : "好友备注同步失败");
      } finally {
        setSavingFriendAlias(false);
      }
      return;
    }
    onRenameAlias(entityId, trimmed);
    setNotice(trimmed ? `已保存备注名「${trimmed}」` : "已恢复默认显示名称");
  };

  const handleCopySafetyCode = async () => {
    const code = entity?.safety_code?.trim();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopiedSafetyCode(true);
      setNotice("已复制安全核验短码");
      window.setTimeout(() => setCopiedSafetyCode(false), 1800);
    } catch {
      setNotice("复制失败，请手动核对短码");
    }
  };

  const handleExecuteFriendAction = async () => {
    if (!confirmFriendAction || !friendPeerUid || friendActionBusy) return;
    setFriendActionBusy(true);
    try {
      if (confirmFriendAction === "block" || confirmFriendAction === "unblock") {
        if (!onToggleBlockFriend) {
          setNotice("当前尚未接通拉黑操作接口");
          setConfirmFriendAction(null);
          return;
        }
        const nextBlocked = confirmFriendAction === "block";
        await onToggleBlockFriend(friendPeerUid, nextBlocked);
        setNotice(nextBlocked ? "已拉黑该好友，将暂不接收对方消息" : "已解除拉黑，可恢复正常聊天");
        setConfirmFriendAction(null);
      } else if (confirmFriendAction === "remove") {
        if (!onRemoveFriend) {
          setNotice("当前尚未接通删除好友接口");
          setConfirmFriendAction(null);
          return;
        }
        await onRemoveFriend(friendPeerUid);
        setNotice("已删除该好友");
        setConfirmFriendAction(null);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "好友操作失败，请稍后重试");
    } finally {
      setFriendActionBusy(false);
    }
  };

  const handlePickAvatarFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !entityId) return;
    setPendingAvatarFile(file);
  };

  const handlePickEntityWallpaper = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !entityId) return;
    setPendingWallpaperFile(file);
  };

  const chatWallpaperAspect =
    typeof window !== "undefined"
      ? computeWallpaperTargetAspect("chat", window.innerWidth, window.innerHeight)
      : 1.45;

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
          onChange={handlePickEntityWallpaper}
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
              {pureSocialMode ? (
                <>
                  <Lock className="w-3 h-3" />
                  <span>加密通道</span>
                </>
              ) : (
                <>
                  <Cloud className="w-3 h-3" />
                  <span>云阵列</span>
                </>
              )}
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
        <div className="flex-1 overflow-y-auto overflow-x-hidden min-w-0 p-3 space-y-3.5 text-[12px]">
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
                    {pureSocialMode
                      ? "在左侧选择一个好友对话后，可在此核验安全码、定制备注、圆形头像、提醒策略与专属壁纸。"
                      : "在左侧选择一个对话或交流板后，可在此定制它的圆形头像、备注名、4 档提醒策略与专属壁纸。"}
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
                {/* Dedicated File Transfer Assistant Info & 512 MiB Independent Storage Progress Card */}
                {isTransfer && (
                  <div
                    className="p-3 rounded-2xl space-y-2.5"
                    style={{
                      background:
                        "linear-gradient(135deg, rgba(6, 182, 212, 0.14) 0%, rgba(16, 185, 129, 0.11) 100%)",
                      border: "1px solid rgba(20, 184, 166, 0.34)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5 flex-wrap">
                      <span className="font-semibold text-[12px] flex items-center gap-1.5">
                        <HardDrive className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                        <span>文件传输助手独立空间</span>
                      </span>
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                        style={{
                          background: "rgba(16, 185, 129, 0.16)",
                          color: "var(--ok)",
                        }}
                      >
                        <ShieldCheck className="w-3 h-3" />
                        <span>清缓存保护</span>
                      </span>
                    </div>

                    <p
                      className="text-[11px] leading-relaxed break-words"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {formatBudgetMiB(transferBudgetBytes)} 独立存储空间 · 不随一键清缓存误删 · 在任意
                      Agent 窗口输入{" "}
                      <code
                        className="px-1 rounded font-mono text-[10.5px] font-semibold"
                        style={{ background: "rgba(20, 184, 166, 0.16)", color: "var(--ok)" }}
                      >
                        @
                      </code>{" "}
                      或{" "}
                      <code
                        className="px-1 rounded font-mono text-[10.5px] font-semibold"
                        style={{ background: "rgba(20, 184, 166, 0.16)", color: "var(--ok)" }}
                      >
                        #
                      </code>{" "}
                      即可引用这里的文件
                    </p>

                    <div className="space-y-1.5 pt-0.5">
                      <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                        <span className="opacity-80">已用空间</span>
                        <span className="font-semibold">
                          {formatBytes(transferUsedBytes)} / {formatBudgetMiB(transferBudgetBytes)}
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-black/12 overflow-hidden">
                        <div
                          className="h-full rounded-full transition-all duration-300"
                          style={{
                            width: `${transferUsedBytes > 0 ? Math.max(3, transferPctClamped) : 0}%`,
                            background: transferBarColor,
                          }}
                        />
                      </div>
                      <div className="flex items-center justify-between gap-2 text-[10px] opacity-75 tabular-nums flex-wrap">
                        <span>已占 {transferPctLabel}</span>
                        <span>
                          {backendStorage?.transfer_store
                            ? transferFilesCount !== undefined
                              ? `已存 ${transferFilesCount} 项文件`
                              : "实时统计已同步"
                            : "连接网关后同步实时用量"}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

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
                            background: isTransfer
                              ? "linear-gradient(135deg, #06b6d4 0%, #10b981 100%)"
                              : isFriend
                                ? "rgba(16, 185, 129, 0.18)"
                                : entity.kind === "board"
                                  ? "rgba(16, 185, 129, 0.18)"
                                  : isInbox
                                    ? "rgba(245, 158, 11, 0.2)"
                                    : "var(--accent-soft)",
                            color: isTransfer
                              ? "#ffffff"
                              : isFriend || entity.kind === "board"
                                ? "var(--ok)"
                                : "var(--accent-strong)",
                            border: "2px solid var(--border-color)",
                            boxShadow: isTransfer ? "0 6px 16px rgba(16, 185, 129, 0.26)" : undefined,
                          }}
                        >
                          {isTransfer ? (
                            <ArrowLeftRight className="w-6 h-6" strokeWidth={2.2} />
                          ) : entity.kind === "board" ? (
                            <Hash className="w-5 h-5" />
                          ) : isInbox ? (
                            <Inbox className="w-5 h-5" />
                          ) : (
                            resolvedDisplayTitle.slice(0, 1).toUpperCase()
                          )}
                        </div>
                      )}
                      {entity.online && !entity.blocked && (
                        <span
                          className="absolute bottom-0 right-0 w-3.5 h-3.5 rounded-full border-2"
                          style={{
                            background: "var(--ok)",
                            borderColor: "rgba(var(--surface-rgb), 0.95)",
                          }}
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="font-semibold text-[13.5px] truncate">{resolvedDisplayTitle}</div>
                      {(() => {
                        const cleanOrigTitle = entity.title?.trim()
                          ? isFriend
                            ? entity.title.trim()
                            : cleanNativeConversationTitle(entity.title.trim())
                          : "";
                        if (
                          !cleanOrigTitle ||
                          cleanOrigTitle === resolvedDisplayTitle ||
                          (!isFriend && looksLikeRawConversationId(cleanOrigTitle, entity.conversation_id))
                        ) {
                          return null;
                        }
                        return (
                          <div className="text-[10.5px] opacity-65 truncate" title={cleanOrigTitle}>
                            {isFriend ? `好友昵称：${cleanOrigTitle}` : `原对话：${cleanOrigTitle}`}
                          </div>
                        );
                      })()}
                      <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                        <button
                          type="button"
                          onClick={() => avatarFileInputRef.current?.click()}
                          className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                          style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                        >
                          <Camera className="w-3 h-3" />
                          <span>{customEntityAvatar ? "更换" : "换头像"}</span>
                        </button>
                        {customEntityAvatar && (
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
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-[11px] font-medium opacity-75">
                        {isFriend ? "好友备注名" : "会话备注名"}
                      </label>
                      {savedAlias ? (
                        <span className="text-[10px] opacity-70">已设个人备注</span>
                      ) : !isFriend && entity.alias?.trim() ? (
                        <span className="text-[10px] opacity-70 truncate">
                          当前用共有名「{entity.alias.trim()}」
                        </span>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5 min-w-0 w-full">
                      <input
                        type="text"
                        value={aliasInput}
                        onChange={(e) => setAliasInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleSaveAlias();
                          }
                        }}
                        placeholder={
                          isFriend
                            ? "给好友设置顺手的备注名..."
                            : entity.alias?.trim()
                              ? `留空沿用共有名「${entity.alias.trim()}」`
                              : "给会话起个顺手的名字..."
                        }
                        className="flex-1 min-w-0 w-0 px-2.5 py-1.5 rounded-xl text-[12px] outline-none selectable-text"
                        style={{
                          background: "rgba(var(--surface-elevated-rgb), 0.72)",
                          border: "1px solid var(--border-subtle)",
                          color: "var(--text-primary)",
                        }}
                      />
                      <button
                        type="button"
                        disabled={savingFriendAlias}
                        onClick={() => void handleSaveAlias()}
                        className="spring-btn px-2.5 py-1.5 rounded-xl text-[11.5px] font-medium shrink-0 whitespace-nowrap cursor-pointer disabled:opacity-55"
                        style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                      >
                        {savingFriendAlias ? "保存中" : "保存"}
                      </button>
                    </div>
                  </div>

                  {/* Metadata Tags */}
                  <div className="flex items-center gap-1 flex-wrap pt-0.5">
                    {isFriend ? (
                      <>
                        <span
                          className="px-2 py-0.5 rounded-lg text-[10.5px] font-medium"
                          style={{
                            background: entity.blocked
                              ? "rgba(229, 72, 77, 0.14)"
                              : entity.online
                                ? "rgba(16, 185, 129, 0.16)"
                                : "rgba(var(--surface-rgb), 0.56)",
                            color: entity.blocked
                              ? "var(--danger)"
                              : entity.online
                                ? "var(--ok)"
                                : "var(--text-secondary)",
                          }}
                        >
                          {entity.blocked ? "已拉黑" : entity.online ? "在线" : "离线"}
                        </span>
                        <span
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[10.5px] font-medium"
                          style={{
                            background: "rgba(16, 185, 129, 0.12)",
                            color: "var(--ok)",
                          }}
                        >
                          <Lock className="w-2.5 h-2.5" />
                          <span>端到端加密</span>
                        </span>
                      </>
                    ) : !isRoom ? (
                      <>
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
                        {(() => {
                          const cleanWs = normalizeWorkspaceLabel(entity);
                          if (!cleanWs) return null;
                          return (
                            <span
                              className="px-2 py-0.5 rounded-lg text-[10.5px] max-w-[148px] truncate"
                              style={{ background: "rgba(var(--surface-rgb), 0.48)" }}
                              title={entity.workspace || cleanWs}
                            >
                              {cleanWs}
                            </span>
                          );
                        })()}
                      </>
                    ) : null}
                    <span
                      className="px-2 py-0.5 rounded-lg text-[10.5px] opacity-75"
                      style={{ background: "rgba(var(--surface-rgb), 0.36)" }}
                    >
                      {formatSourceKindLabel(entity.source_kind, entity.kind)}
                    </span>
                  </div>
                </div>

                {/* 1.25. Friend E2EE Safety Code & Multi-Device Roaming Card */}
                {isFriend && (
                  <div
                    className="p-3 rounded-2xl space-y-2.5"
                    style={{
                      background:
                        "linear-gradient(135deg, rgba(16, 185, 129, 0.12) 0%, rgba(6, 182, 212, 0.09) 100%)",
                      border: "1px solid rgba(16, 185, 129, 0.30)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-semibold text-[12px] flex items-center gap-1.5">
                        <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                        <span>端到端加密安全核验</span>
                      </span>
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                        style={{
                          background: "rgba(16, 185, 129, 0.16)",
                          color: "var(--ok)",
                        }}
                      >
                        <Lock className="w-2.5 h-2.5" />
                        <span>端到端加密</span>
                      </span>
                    </div>

                    <div
                      className="px-2.5 py-2 rounded-xl flex items-center justify-between gap-2"
                      style={{
                        background: "rgba(var(--surface-elevated-rgb), 0.72)",
                        border: "1px solid rgba(16, 185, 129, 0.24)",
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-[10px] opacity-65">安全核验短码</div>
                        <div className="font-mono font-bold text-[13px] tracking-wider selectable-text truncate mt-0.5">
                          {entity.safety_code?.trim() || "建立加密会话后生成"}
                        </div>
                      </div>
                      {entity.safety_code?.trim() && (
                        <button
                          type="button"
                          onClick={() => void handleCopySafetyCode()}
                          title="复制安全核验短码"
                          className="spring-btn px-2 py-1 rounded-lg text-[10.5px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                          style={{
                            background: "rgba(16, 185, 129, 0.16)",
                            color: "var(--ok)",
                          }}
                        >
                          {copiedSafetyCode ? (
                            <>
                              <Check className="w-3 h-3" />
                              <span>已复制</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3 h-3" />
                              <span>复制</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    <p
                      className="text-[11px] leading-relaxed break-words m-0"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      线下当面核对这串字符可确认零中间人。消息全程端到端加密，服务器不留存明文。
                    </p>

                    <div
                      className="px-2.5 py-1.5 rounded-xl flex items-start gap-1.5 text-[10.5px] leading-snug"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.45)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      <Smartphone className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
                      <span>已开启多设备密文漫游，手机与电脑端均可安全收发与同步记录。</span>
                    </div>
                  </div>
                )}

                {/* 1.5. QQ-Group Style Board Members Wall & Detailed Member Roster */}
                {entity.kind === "board" && (
                  <div
                    className="p-3 rounded-2xl space-y-2.5"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.44)",
                      border: "1px solid var(--border-subtle)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[12px] flex items-center gap-1.5 min-w-0">
                        <Users className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                        <span className="truncate">
                          交流板成员（
                          {resolvedBoardMembers.length > 0
                            ? resolvedBoardMembers.length
                            : entity.member_count || 0}
                          ）
                        </span>
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        {onInviteBoardMembers && (
                          <button
                            type="button"
                            onClick={onInviteBoardMembers}
                            className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-semibold flex items-center gap-0.5 cursor-pointer"
                            style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                          >
                            <Plus className="w-3 h-3" />
                            <span>邀请</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {!isBoardSubscribed && onSubscribeBoard && (
                      <div
                        className="p-2 rounded-xl flex items-center justify-between gap-2"
                        style={{
                          background: "rgba(229, 153, 24, 0.14)",
                          border: "1px solid rgba(229, 153, 24, 0.28)",
                        }}
                      >
                        <span className="text-[11px] leading-snug">你目前处于旁观状态</span>
                        <button
                          type="button"
                          disabled={subscribingBoard}
                          onClick={async () => {
                            setSubscribingBoard(true);
                            try {
                              await onSubscribeBoard();
                              setNotice("已加入该交流板");
                            } catch (err) {
                              setNotice(err instanceof Error ? err.message : "加入失败");
                            } finally {
                              setSubscribingBoard(false);
                            }
                          }}
                          className="spring-btn px-2.5 py-1 rounded-lg text-[10.5px] font-semibold shrink-0 cursor-pointer"
                          style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                        >
                          {subscribingBoard ? "加入中..." : "一键加入"}
                        </button>
                      </div>
                    )}

                    {loadingBoardMembers && resolvedBoardMembers.length === 0 ? (
                      <div className="py-3 flex items-center justify-center gap-1.5 text-[11px] opacity-70">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>正在读取板内成员...</span>
                      </div>
                    ) : resolvedBoardMembers.length === 0 ? (
                      <div className="text-[11px] opacity-70 py-2 text-center">
                        暂未同步到板内成员列表，点「邀请」可拉新对话入板
                      </div>
                    ) : (
                      <>
                        {/* QQ-Style 5-column Circular Avatar Wall */}
                        <div className="grid grid-cols-5 gap-1.5 pt-0.5">
                          {resolvedBoardMembers.slice(0, onInviteBoardMembers ? 9 : 10).map((actor, idx) => (
                            <button
                              key={`${actor.entityId || actor.rawKey || actor.displayName}_${idx}`}
                              type="button"
                              onClick={() => {
                                if (actor.canJumpDirect && actor.entityId && onJumpToMemberDirect) {
                                  onJumpToMemberDirect(actor.entityId);
                                } else {
                                  setMembersExpanded(true);
                                }
                              }}
                              title={
                                actor.canJumpDirect
                                  ? `${actor.displayName}（点击私聊）`
                                  : actor.displayName
                              }
                              className="spring-btn flex flex-col items-center gap-1 min-w-0 cursor-pointer group"
                            >
                              <div
                                className="w-9 h-9 rounded-full overflow-hidden flex items-center justify-center text-[11.5px] font-semibold shrink-0 ring-1 ring-white/20"
                                style={{
                                  background: actor.avatarDataUrl
                                    ? "transparent"
                                    : actor.isOwner
                                      ? "rgba(245, 158, 11, 0.22)"
                                      : "var(--accent-soft)",
                                  color: actor.isOwner ? "var(--warn)" : "var(--accent-strong)",
                                }}
                              >
                                {actor.avatarDataUrl ? (
                                  <img
                                    src={actor.avatarDataUrl}
                                    alt={actor.displayName}
                                    className="w-9 h-9 object-cover"
                                  />
                                ) : (
                                  actor.displayName.slice(0, 1).toUpperCase()
                                )}
                              </div>
                              <span className="text-[9.5px] opacity-80 truncate w-full text-center leading-tight">
                                {actor.displayName}
                              </span>
                            </button>
                          ))}
                          {onInviteBoardMembers && (
                            <button
                              type="button"
                              onClick={onInviteBoardMembers}
                              title="邀请新对话加入交流板"
                              className="spring-btn flex flex-col items-center gap-1 min-w-0 cursor-pointer"
                            >
                              <div
                                className="w-9 h-9 rounded-full flex items-center justify-center shrink-0"
                                style={{
                                  background: "rgba(var(--surface-elevated-rgb), 0.52)",
                                  border: "1.5px dashed var(--border-color)",
                                  color: "var(--accent-strong)",
                                }}
                              >
                                <Plus className="w-4 h-4" />
                              </div>
                              <span className="text-[9.5px] opacity-75 truncate w-full text-center leading-tight">
                                邀请
                              </span>
                            </button>
                          )}
                        </div>

                        {/* Expandable Member Detail Roster (machine / host / workspace / delivery filter / rename / direct chat) */}
                        <div className="pt-1 border-t border-[var(--border-subtle)] space-y-1.5">
                          <button
                            type="button"
                            onClick={() => setMembersExpanded((v) => !v)}
                            className="w-full flex items-center justify-between text-[11px] font-medium opacity-80 hover:opacity-100 cursor-pointer py-0.5"
                          >
                            <span>
                              {membersExpanded
                                ? "收起成员详情"
                                : `查看成员详情与策略（${resolvedBoardMembers.length} 人）`}
                            </span>
                            {membersExpanded ? (
                              <ChevronDown className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5" />
                            )}
                          </button>

                          {membersExpanded && (
                            <div className="space-y-1.5 max-h-[260px] overflow-y-auto pr-0.5">
                              {resolvedBoardMembers.map((actor, idx) => {
                                const filterBadge = formatBoardFilterModeLabel(
                                  actor.filterMode,
                                  actor.deliveryMode
                                );
                                const isEditing = Boolean(
                                  actor.entityId && editingMemberId === actor.entityId
                                );
                                return (
                                  <div
                                    key={`${actor.entityId || actor.rawKey || idx}`}
                                    className="p-2 rounded-xl space-y-1.5"
                                    style={{
                                      background: "rgba(var(--surface-elevated-rgb), 0.52)",
                                      border: "1px solid var(--border-subtle)",
                                    }}
                                  >
                                    <div className="flex items-start gap-2 min-w-0">
                                      <div
                                        className="w-7 h-7 rounded-full overflow-hidden shrink-0 flex items-center justify-center text-[10.5px] font-semibold mt-0.5"
                                        style={{
                                          background: actor.avatarDataUrl
                                            ? "transparent"
                                            : actor.isOwner
                                              ? "rgba(245, 158, 11, 0.22)"
                                              : "var(--accent-soft)",
                                          color: actor.isOwner
                                            ? "var(--warn)"
                                            : "var(--accent-strong)",
                                        }}
                                      >
                                        {actor.avatarDataUrl ? (
                                          <img
                                            src={actor.avatarDataUrl}
                                            alt={actor.displayName}
                                            className="w-7 h-7 object-cover"
                                          />
                                        ) : (
                                          actor.displayName.slice(0, 1).toUpperCase()
                                        )}
                                      </div>

                                      <div className="min-w-0 flex-1">
                                        <div className="flex items-center gap-1 flex-wrap">
                                          <span className="font-semibold text-[11.5px] truncate max-w-full">
                                            {actor.displayName}
                                          </span>
                                          {actor.isOwner && (
                                            <span
                                              className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold"
                                              style={{
                                                background: "rgba(245, 158, 11, 0.18)",
                                                color: "var(--warn)",
                                              }}
                                            >
                                              主人
                                            </span>
                                          )}
                                        </div>
                                        <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                                          {actor.machineId && (
                                            <span
                                              className="px-1.5 py-[0.5px] rounded text-[9.5px]"
                                              style={{
                                                background: "var(--accent-soft)",
                                                color: "var(--accent-strong)",
                                              }}
                                            >
                                              {formatMachineName(actor.machineId)}
                                            </span>
                                          )}
                                          {actor.host && actor.host !== "catlink" && (
                                            <span
                                              className="px-1.5 py-[0.5px] rounded text-[9.5px] opacity-85"
                                              style={{
                                                background: "rgba(var(--surface-rgb), 0.6)",
                                              }}
                                            >
                                              {formatHostName(actor.host)}
                                            </span>
                                          )}
                                          {actor.workspace && (
                                            <span
                                              className="px-1.5 py-[0.5px] rounded text-[9.5px] opacity-75 max-w-[96px] truncate"
                                              style={{
                                                background: "rgba(var(--surface-rgb), 0.45)",
                                              }}
                                              title={actor.workspace}
                                            >
                                              {actor.workspace}
                                            </span>
                                          )}
                                          <span
                                            className="px-1.5 py-[0.5px] rounded text-[9.5px]"
                                            style={{
                                              background:
                                                filterBadge.tone === "active"
                                                  ? "rgba(18, 184, 134, 0.15)"
                                                  : filterBadge.tone === "selective"
                                                    ? "rgba(229, 153, 24, 0.16)"
                                                    : "rgba(128, 148, 178, 0.22)",
                                              color:
                                                filterBadge.tone === "active"
                                                  ? "var(--ok)"
                                                  : filterBadge.tone === "selective"
                                                    ? "var(--warn)"
                                                    : "var(--text-secondary)",
                                            }}
                                          >
                                            {filterBadge.label}
                                          </span>
                                        </div>
                                      </div>

                                      {actor.canJumpDirect && actor.entityId && (
                                        <div className="flex items-center gap-1 shrink-0">
                                          <button
                                            type="button"
                                            title="修改该成员备注名"
                                            onClick={() => {
                                              if (isEditing) {
                                                setEditingMemberId(null);
                                              } else {
                                                setEditingMemberId(actor.entityId!);
                                                setEditingMemberDraft(
                                                  personalization.entity_aliases?.[actor.entityId!] ||
                                                    ""
                                                );
                                              }
                                            }}
                                            className="spring-btn p-1 rounded-lg opacity-70 hover:opacity-100 cursor-pointer"
                                            style={{ background: "rgba(var(--surface-rgb), 0.55)" }}
                                          >
                                            <Edit3 className="w-3 h-3" />
                                          </button>
                                          {onJumpToMemberDirect && (
                                            <button
                                              type="button"
                                              title="进入私聊"
                                              onClick={() => onJumpToMemberDirect(actor.entityId!)}
                                              className="spring-btn p-1 rounded-lg cursor-pointer"
                                              style={{
                                                background: "var(--accent-soft)",
                                                color: "var(--accent-strong)",
                                              }}
                                            >
                                              <MessageCircle className="w-3 h-3" />
                                            </button>
                                          )}
                                        </div>
                                      )}
                                    </div>

                                    {isEditing && actor.entityId && (
                                      <div className="flex items-center gap-1 pt-0.5 min-w-0">
                                        <input
                                          type="text"
                                          value={editingMemberDraft}
                                          onChange={(e) => setEditingMemberDraft(e.target.value)}
                                          onKeyDown={(e) => {
                                            if (e.key === "Enter") {
                                              e.preventDefault();
                                              onRenameAlias(
                                                actor.entityId!,
                                                editingMemberDraft.trim()
                                              );
                                              setEditingMemberId(null);
                                              setNotice("已保存成员备注名");
                                            } else if (e.key === "Escape") {
                                              if (
                                                e.defaultPrevented ||
                                                hasCatLinkBackHandlerAbove(44)
                                              ) {
                                                return;
                                              }
                                              e.preventDefault();
                                              e.stopPropagation();
                                              setEditingMemberId(null);
                                            }
                                          }}
                                          placeholder="输入成员备注名（留空恢复默认）"
                                          className="flex-1 min-w-0 w-0 px-2 py-1 rounded-lg text-[11px] outline-none selectable-text"
                                          style={{
                                            background: "rgba(var(--surface-rgb), 0.72)",
                                            border: "1px solid var(--border-subtle)",
                                            color: "var(--text-primary)",
                                          }}
                                        />
                                        <button
                                          type="button"
                                          onClick={() => {
                                            onRenameAlias(
                                              actor.entityId!,
                                              editingMemberDraft.trim()
                                            );
                                            setEditingMemberId(null);
                                            setNotice("已保存成员备注名");
                                          }}
                                          className="spring-btn px-2 py-1 rounded-lg text-[10.5px] font-medium shrink-0 cursor-pointer"
                                          style={{
                                            background: "var(--accent)",
                                            color: "var(--accent-text)",
                                          }}
                                        >
                                          保存
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                )}

                {/* 2. 4-Tier Notification Policy 2x2 Big Card Grid */}
                <div className="space-y-2">
                  <div className="font-semibold text-[12px] opacity-90">消息提醒策略</div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {NOTIFY_GRID_ITEMS.map(({ mode: itemMode, title, hint, Icon }) => {
                      const disabledForTransfer = isTransfer && itemMode === "assistant";
                      const active = effectiveNotifyMode === itemMode && !disabledForTransfer;
                      return (
                        <button
                          key={itemMode}
                          type="button"
                          disabled={disabledForTransfer}
                          onClick={() => {
                            if (disabledForTransfer) return;
                            onChangeNotifyMode(entity.entity_id, itemMode);
                            setNotice(`已切换为「${NOTIFY_MODE_META[itemMode].label}」`);
                          }}
                          title={
                            disabledForTransfer
                              ? "文件传输助手为内置常驻入口，不可折叠进消息助手"
                              : NOTIFY_MODE_META[itemMode].description
                          }
                          className={`spring-btn relative p-2.5 rounded-2xl text-left space-y-1 ${
                            disabledForTransfer ? "opacity-45 cursor-not-allowed" : "cursor-pointer"
                          }`}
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
                            {disabledForTransfer ? "内置助手不可折叠" : hint}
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
                    当前：{NOTIFY_MODE_META[effectiveNotifyMode].description}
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
                      aria-checked={effectiveIsPinned}
                      onClick={() => onTogglePin(entity.entity_id)}
                      className="spring-btn w-9 h-5 rounded-full p-0.5 transition-colors cursor-pointer"
                      style={{
                        background: effectiveIsPinned ? "var(--accent)" : "rgba(128,148,178,0.38)",
                      }}
                    >
                      <span
                        className="block w-4 h-4 rounded-full bg-white shadow transition-transform"
                        style={{
                          transform: effectiveIsPinned ? "translateX(16px)" : "translateX(0px)",
                        }}
                      />
                    </button>
                  </div>

                  {onSearchInConversation && (
                    <button
                      type="button"
                      onClick={() => onSearchInConversation(entity.entity_id)}
                      className="spring-btn w-full py-1.5 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-between cursor-pointer"
                      style={{
                        background: "rgba(var(--surface-elevated-rgb), 0.55)",
                        border: "1px solid var(--border-subtle)",
                      }}
                    >
                      <span className="flex items-center gap-1.5">
                        <Search className="w-3.5 h-3.5" style={{ color: "var(--accent-strong)" }} />
                        <span>查找本会话聊天记录</span>
                      </span>
                      <ChevronRight className="w-3.5 h-3.5 opacity-55" />
                    </button>
                  )}

                  {isFriend ? (
                    <>
                      <button
                        type="button"
                        disabled={!friendPeerUid || friendActionBusy}
                        onClick={() =>
                          setConfirmFriendAction(entity.blocked ? "unblock" : "block")
                        }
                        className="spring-btn w-full py-1.5 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-between cursor-pointer disabled:opacity-45"
                        style={{
                          background: entity.blocked
                            ? "rgba(16, 185, 129, 0.12)"
                            : "rgba(245, 158, 11, 0.12)",
                          color: entity.blocked ? "var(--ok)" : "var(--warn)",
                          border: entity.blocked
                            ? "1px solid rgba(16, 185, 129, 0.28)"
                            : "1px solid rgba(245, 158, 11, 0.28)",
                        }}
                      >
                        <span className="flex items-center gap-1.5">
                          {entity.blocked ? (
                            <ShieldCheck className="w-3.5 h-3.5" />
                          ) : (
                            <Ban className="w-3.5 h-3.5" />
                          )}
                          <span>{entity.blocked ? "解除拉黑好友" : "拉黑好友"}</span>
                        </span>
                        <ChevronRight className="w-3.5 h-3.5 opacity-70" />
                      </button>

                      <button
                        type="button"
                        disabled={!friendPeerUid || friendActionBusy}
                        onClick={() => setConfirmFriendAction("remove")}
                        className="spring-btn w-full py-1.5 px-2.5 rounded-xl text-[11.5px] font-medium flex items-center justify-between cursor-pointer disabled:opacity-45"
                        style={{
                          background: "rgba(229, 72, 77, 0.10)",
                          color: "var(--danger)",
                          border: "1px solid rgba(229, 72, 77, 0.22)",
                        }}
                      >
                        <span className="flex items-center gap-1.5">
                          <UserMinus className="w-3.5 h-3.5" />
                          <span>删除好友</span>
                        </span>
                        <ChevronRight className="w-3.5 h-3.5 opacity-70" />
                      </button>

                      {confirmFriendAction && (
                        <div
                          className="anim-pop p-2.5 rounded-xl space-y-2"
                          style={{
                            background:
                              confirmFriendAction === "unblock"
                                ? "rgba(16, 185, 129, 0.10)"
                                : "rgba(229, 72, 77, 0.10)",
                            border:
                              confirmFriendAction === "unblock"
                                ? "1px solid rgba(16, 185, 129, 0.30)"
                                : "1px solid rgba(229, 72, 77, 0.30)",
                          }}
                        >
                          <div className="flex items-start gap-1.5 text-[11px] leading-snug">
                            <ShieldAlert
                              className="w-3.5 h-3.5 shrink-0 mt-0.5"
                              style={{
                                color:
                                  confirmFriendAction === "unblock"
                                    ? "var(--ok)"
                                    : "var(--danger)",
                              }}
                            />
                            <span>
                              {confirmFriendAction === "block"
                                ? `确认拉黑「${resolvedDisplayTitle}」？拉黑后将暂不接收对方消息。`
                                : confirmFriendAction === "unblock"
                                  ? `确认解除拉黑「${resolvedDisplayTitle}」并恢复聊天？`
                                  : `确认删除好友「${resolvedDisplayTitle}」？删除后将解除好友关系，后续可重新添加。`}
                            </span>
                          </div>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={friendActionBusy}
                              onClick={() => setConfirmFriendAction(null)}
                              className="spring-btn px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                              style={{ background: "rgba(var(--surface-rgb), 0.65)" }}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={friendActionBusy}
                              onClick={() => void handleExecuteFriendAction()}
                              className="spring-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                              style={{
                                background:
                                  confirmFriendAction === "unblock"
                                    ? "var(--ok)"
                                    : "var(--danger)",
                                color: "#ffffff",
                              }}
                            >
                              {friendActionBusy
                                ? "处理中..."
                                : confirmFriendAction === "block"
                                  ? "确认拉黑"
                                  : confirmFriendAction === "unblock"
                                    ? "确认解除"
                                    : "确认删除"}
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : (
                    !isInbox &&
                    !isTransfer &&
                    entity.kind !== "board" && (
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
                    )
                  )}

                  {!isInbox && !isTransfer && (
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
                          onUpdatePersonalization({ entity_wallpapers: nextMap }, { skipCloudSync: true });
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
                      <span className="truncate">调整全局外观与透明度</span>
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
                        const res = await onClearMemoryCache();
                        if (res && res.backendCleared === false) {
                          setNotice(`已清理本机缓存；电脑端网关暂不可达（${res.backendError || "已跳过"}）`);
                        } else {
                          setNotice(
                            isTransfer
                              ? "已清理临时预览缓存（传输助手独立空间已保护）"
                              : "已清理前后端图片与附件缓存"
                          );
                        }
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
                    本地配置 {formatBytes(storageBytes)} · 临时缓存{" "}
                    {formatBytes(imageCacheBytes + backendCacheBytes)}
                    {isTransfer ? "（不删传输助手文件）" : ""}
                  </div>
                </div>
              </>
            )
          ) : pureSocialMode ? (
            /* Pure Social Mode: Concise 443 E2EE Relay Channel Status (no empty desktop gateway metrics) */
            <div className="space-y-3">
              <div
                className="p-3 rounded-2xl space-y-2.5"
                style={{
                  background: socialConnected
                    ? "linear-gradient(135deg, rgba(16, 185, 129, 0.14) 0%, rgba(6, 182, 212, 0.10) 100%)"
                    : "rgba(245, 158, 11, 0.10)",
                  border: socialConnected
                    ? "1px solid rgba(16, 185, 129, 0.32)"
                    : "1px solid rgba(245, 158, 11, 0.30)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-[12.5px] flex items-center gap-1.5">
                    <Lock
                      className="w-3.5 h-3.5 shrink-0"
                      style={{ color: socialConnected ? "var(--ok)" : "var(--warn)" }}
                    />
                    <span>443 加密通道状态</span>
                  </span>
                  <span
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0"
                    style={{
                      background: socialConnected
                        ? "rgba(16, 185, 129, 0.18)"
                        : "rgba(245, 158, 11, 0.18)",
                      color: socialConnected ? "var(--ok)" : "var(--warn)",
                    }}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${socialConnected ? "" : "animate-pulse"}`}
                      style={{ background: socialConnected ? "var(--ok)" : "var(--warn)" }}
                    />
                    <span>{socialConnected ? "已加密直连" : "等待连接"}</span>
                  </span>
                </div>

                <p
                  className="text-[11px] leading-relaxed m-0"
                  style={{ color: "var(--text-secondary)" }}
                >
                  当前处于纯好友加密聊天模式，消息通过标准 HTTPS 443 通道端到端加密传输，服务器无法查看任何消息明文。
                </p>

                <div
                  className="px-2.5 py-1.5 rounded-xl flex items-start gap-1.5 text-[10.5px] leading-snug"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.45)",
                    color: "var(--text-secondary)",
                  }}
                >
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
                  <span>无需绑定电脑网关即可与好友端到端聊天；后续如需连接个人电脑 AI 助手，随时可在连接设置中扫码加入。</span>
                </div>
              </div>

              <div
                className="p-2.5 rounded-2xl space-y-2"
                style={{
                  background: "rgba(var(--surface-rgb), 0.4)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11.5px] font-medium">本地缓存速览</div>
                    <div className="text-[10.5px] opacity-70 tabular-nums">
                      本地配置 {formatBytes(storageBytes)} · 临时缓存 {formatBytes(imageCacheBytes)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await onClearMemoryCache();
                      setNotice("已清理本地图片与临时预览缓存");
                    }}
                    className="spring-btn px-2.5 py-1.5 rounded-xl text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                    style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>清缓存</span>
                  </button>
                </div>
              </div>
            </div>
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

              {/* Multi-Cloud 443 Nodes + Hot-Swap Drain */}
              <div className="space-y-2">
                {(status?.nodes || []).filter((n) => n.state !== "RETIRED" && n.state !== "IDLE").length === 0 ? (
                  <div className="text-[11.5px] opacity-65 py-4 text-center">
                    连接网关后自动呈现云阵列 443 实时延迟与热插拔状态
                  </div>
                ) : (
                  (status?.nodes || [])
                    .filter((n) => n.state !== "RETIRED" && n.state !== "IDLE")
                    .map((node) => {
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
                              onClick={() => {
                                void (async () => {
                                  try {
                                    await onDrainNode(node.node_id);
                                    setNotice(`已触发节点「${node.node_id}」安全排空`);
                                  } catch (err) {
                                    setNotice(
                                      `节点排空失败：${err instanceof Error ? err.message : "请检查网关连接后重试"}`
                                    );
                                  }
                                })();
                              }}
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

              {/* 90-Day Ring Store Metrics */}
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
                    <span>90 天环库与缓存指标</span>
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
                  <span>后端临时缓存：{formatBytes(backendCacheBytes)}</span>
                  <button
                    type="button"
                    onClick={async () => {
                      const res = await onClearMemoryCache();
                      if (res && res.backendCleared === false) {
                        setNotice(`已清理本机临时缓存；电脑端网关暂不可达（${res.backendError || "已跳过"}）`);
                      } else {
                        setNotice("已清理前后端临时缓存（传输助手独立空间已保护）");
                      }
                    }}
                    className="underline hover:opacity-100 cursor-pointer"
                  >
                    清理
                  </button>
                </div>
                <div className="flex items-center justify-between text-[10.5px] opacity-75 tabular-nums">
                  <span>传输助手独立空间：</span>
                  <span style={{ color: "var(--ok)" }}>
                    {formatBytes(transferUsedBytes)} / {formatBudgetMiB(transferBudgetBytes)}
                  </span>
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

      {/* Interactive QQ-style per-session wallpaper crop & preview modal */}
      {pendingWallpaperFile && entity && (
        <WallpaperCropModal
          file={pendingWallpaperFile}
          title={`调整「${resolvedDisplayTitle}」聊天壁纸`}
          targetAspect={chatWallpaperAspect}
          previewMode="chat"
          onConfirm={({ dataUrl, approxBytes }) => {
            onUpdatePersonalization(
              {
                entity_wallpapers: {
                  ...(personalization.entity_wallpapers || {}),
                  [entity.entity_id]: dataUrl,
                },
              },
              { skipCloudSync: true }
            );
            setPendingWallpaperFile(null);
            setNotice(`已设当前会话专属壁纸（${formatBytes(approxBytes)}）`);
          }}
          onCancel={() => setPendingWallpaperFile(null)}
        />
      )}
    </>
  );
}
