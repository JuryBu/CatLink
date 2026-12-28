import { AlertTriangle, HardDrive, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { registerCatLinkBackHandler } from "../../api/platform";
import type {
  BackendStorageStats,
  ClearBackendCacheResult,
  ClearUploadsMode,
} from "../../api/types";
import {
  DEFAULT_OLDER_IMAGES_MIN_AGE_MS,
  estimateLocalStorageFootprintBytes,
} from "../../utils/storageBudget";
import { formatBytes } from "../../utils/themeSchedule";

const DEFAULT_TEMP_CACHE_BUDGET_BYTES = 128 * 1024 * 1024;
const DEFAULT_UPLOADS_BUDGET_BYTES = 512 * 1024 * 1024;
const DEFAULT_CHAT_THUMBS_BUDGET_BYTES = 128 * 1024 * 1024;
const DEFAULT_TRANSFER_BUDGET_BYTES = 512 * 1024 * 1024;
const DEFAULT_OUTBOX_BUDGET_BYTES = 256 * 1024 * 1024;
const DEFAULT_LOCAL_OFFLINE_CACHE_BUDGET_BYTES = 512 * 1024 * 1024;

export interface LocalOfflineCacheSummary {
  totalBytes: number;
  budgetBytes: number;
  itemCount: number;
  thumbBytes: number;
  mediaBytes: number;
  nativeAttachmentBytes: number;
}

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

export interface SettingsStorageSectionProps {
  imageCacheBytes: number;
  backendStorage: BackendStorageStats | null;
  connected?: boolean;
  capabilitiesLoaded?: boolean;
  supportsSelectiveClearUploads?: boolean;
  supportsOriginRehydrate?: boolean;
  outboxBytes?: number;
  outboxItemCount?: number;
  localOfflineCache?: LocalOfflineCacheSummary | null;
  onClearMemoryCache: (options?: {
    clearUploads?: boolean;
    clearUploadsMode?: ClearUploadsMode;
    minAgeMs?: number;
    clearOfflineMedia?: boolean;
  }) => Promise<{
    backendCleared?: boolean;
    backendError?: string;
    clearResult?: ClearBackendCacheResult;
  } | void>;
  onClearAllLocalMessages: () => void;
  onNotifyTip: (msg: string) => void;
}

export function SettingsStorageSection({
  imageCacheBytes,
  backendStorage,
  connected = false,
  capabilitiesLoaded = true,
  supportsSelectiveClearUploads = false,
  supportsOriginRehydrate = false,
  outboxBytes,
  outboxItemCount,
  localOfflineCache,
  onClearMemoryCache,
  onClearAllLocalMessages,
  onNotifyTip,
}: SettingsStorageSectionProps) {
  const [clearingCache, setClearingCache] = useState(false);
  const [clearingOfflineMedia, setClearingOfflineMedia] = useState(false);
  const [clearingOlderImages, setClearingOlderImages] = useState(false);
  const [clearingAllUploads, setClearingAllUploads] = useState(false);
  const [confirmClearOlderImages, setConfirmClearOlderImages] = useState(false);
  const [confirmClearAllUploads, setConfirmClearAllUploads] = useState(false);
  const [confirmClearMessages, setConfirmClearMessages] = useState(false);

  const confirmClearOlderImagesRef = useRef(confirmClearOlderImages);
  confirmClearOlderImagesRef.current = confirmClearOlderImages;
  const confirmClearAllUploadsRef = useRef(confirmClearAllUploads);
  confirmClearAllUploadsRef.current = confirmClearAllUploads;
  const confirmClearMessagesRef = useRef(confirmClearMessages);
  confirmClearMessagesRef.current = confirmClearMessages;
  const hasConfirmOpen =
    confirmClearOlderImages || confirmClearAllUploads || confirmClearMessages;

  useEffect(() => {
    if (!hasConfirmOpen) return;
    return registerCatLinkBackHandler(() => {
      if (confirmClearMessagesRef.current) {
        setConfirmClearMessages(false);
        return true;
      }
      if (confirmClearAllUploadsRef.current) {
        setConfirmClearAllUploads(false);
        return true;
      }
      if (confirmClearOlderImagesRef.current) {
        setConfirmClearOlderImages(false);
        return true;
      }
      return false;
    }, 18);
  }, [hasConfirmOpen]);

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const res = await onClearMemoryCache({
        clearUploads: false,
        clearUploadsMode: "none",
        clearOfflineMedia: false,
      });
      if (res && res.backendCleared === false) {
        onNotifyTip(
          `已释放本机内存图片缓存，但电脑网关临时缓存暂未清理：${res.backendError || "网关当前离线或不可达"}`
        );
      } else {
        onNotifyTip(
          "已释放内存图片 LRU 与网关临时预览缓存（本机离线原图/材料、缩略图永久层与文件传输助手已保留）"
        );
      }
    } finally {
      setClearingCache(false);
    }
  };

  const handleClearOfflineMedia = async () => {
    setClearingOfflineMedia(true);
    try {
      await onClearMemoryCache({ clearUploads: false, clearOfflineMedia: true });
      onNotifyTip("已清空本机离线原图、材料与缩略图缓存（文件传输助手与手机下载目录不受影响）");
    } finally {
      setClearingOfflineMedia(false);
    }
  };

  const handleClearOlderImages = async () => {
    setClearingOlderImages(true);
    try {
      const res = await onClearMemoryCache({
        clearUploadsMode: "older_images",
        minAgeMs: DEFAULT_OLDER_IMAGES_MIN_AGE_MS,
        clearOfflineMedia: false,
      });
      setConfirmClearOlderImages(false);
      if (res && res.backendCleared === false) {
        onNotifyTip(
          `清理 24 小时前聊天原图失败：${res.backendError || "电脑网关当前离线或暂不支持该模式"}`
        );
        return;
      }
      const cr = res?.clearResult;
      const clearedItems =
        typeof cr?.cleared_upload_items === "number" ? cr.cleared_upload_items : undefined;
      const clearedBytes =
        typeof cr?.cleared_upload_bytes === "number"
          ? cr.cleared_upload_bytes
          : cr?.cleared_bytes;
      const keptItems =
        typeof cr?.kept_upload_items === "number" ? cr.kept_upload_items : undefined;
      if (clearedItems !== undefined) {
        if (clearedItems === 0) {
          onNotifyTip(
            `当前没有超过 24 小时的可清理聊天原图（已完整保留 ${keptItems ?? 0} 项聊天音频/视频/文档与近期图片）`
          );
        } else {
          onNotifyTip(
            `已清理 ${clearedItems} 张 24 小时前聊天原图（释放 ${formatBytes(
              Math.max(0, clearedBytes ?? 0)
            )}），其余 ${keptItems ?? 0} 项附件、高清缩略图与文件传输助手完整保留`
          );
        }
      } else if (cr?.clear_uploads_mode === "older_images") {
        onNotifyTip(
          "已清理 24 小时前聊天原图释放空间（音频、视频、文档、高清缩略图与文件传输助手完整保留）"
        );
      } else {
        onNotifyTip(
          "当前响应的电脑网关暂未执行分级旧原图清理（已自动跳过以防误删音频/文档），请确认全部在线电脑网关均已升级至 v3.1.13+"
        );
      }
    } finally {
      setClearingOlderImages(false);
    }
  };

  const handleClearAllUploads = async () => {
    setClearingAllUploads(true);
    try {
      const res = await onClearMemoryCache({
        clearUploads: true,
        clearUploadsMode: "all_uploads",
        clearOfflineMedia: false,
      });
      setConfirmClearAllUploads(false);
      if (res && res.backendCleared === false) {
        onNotifyTip(
          `清空电脑聊天附件缓存失败：${res.backendError || "电脑网关当前离线或不可达，请稍后重试"}`
        );
        return;
      }
      const cr = res?.clearResult;
      const clearedItems =
        typeof cr?.cleared_upload_items === "number" ? cr.cleared_upload_items : undefined;
      const clearedBytes =
        typeof cr?.cleared_upload_bytes === "number"
          ? cr.cleared_upload_bytes
          : cr?.cleared_bytes;
      const hasOriginRehydrate =
        supportsOriginRehydrate || backendStorage?.origin_refs !== undefined;
      const keepNote = hasOriginRehydrate
        ? "文件传输助手、缩略图与 AI 本地原件索引已完整保留"
        : "文件传输助手与气泡高清缩略图已完整保留";
      if (clearedItems !== undefined) {
        onNotifyTip(
          `已清空电脑端 ${clearedItems} 项聊天附件缓存（释放 ${formatBytes(
            Math.max(0, clearedBytes ?? 0)
          )}）；${keepNote}`
        );
      } else {
        onNotifyTip(`已清空电脑端聊天附件缓存（${keepNote}）`);
      }
    } finally {
      setClearingAllUploads(false);
    }
  };

  const storageSummary = useMemo(() => {
    const localConfigBytes = estimateLocalStorageFootprintBytes();
    const memImgBytes = Math.max(0, imageCacheBytes);
    const ringBytes = Math.max(0, backendStorage?.ring_store?.totalBytes ?? 0);
    const chatThumbsBytes = Math.max(0, backendStorage?.chat_thumbs?.bytes ?? 0);
    const chatThumbsBudgetBytes =
      (backendStorage?.chat_thumbs?.budget_bytes ?? 0) > 0
        ? backendStorage!.chat_thumbs!.budget_bytes
        : DEFAULT_CHAT_THUMBS_BUDGET_BYTES;
    const chatThumbsFiles = backendStorage?.chat_thumbs?.files;

    const uploadBytes = Math.max(0, backendStorage?.uploads_cache?.bytes ?? 0);
    const uploadBudgetBytes =
      (backendStorage?.uploads_cache?.budget_bytes ?? 0) > 0
        ? backendStorage!.uploads_cache!.budget_bytes
        : DEFAULT_UPLOADS_BUDGET_BYTES;
    const uploadTrackedItems = backendStorage?.uploads_cache?.tracked_items;
    const uploadImagesItems = backendStorage?.uploads_cache?.images_items;
    const uploadImagesBytes = backendStorage?.uploads_cache?.images_bytes;
    const olderImages24hItems = backendStorage?.uploads_cache?.older_images_24h_items;
    const olderImages24hBytes = backendStorage?.uploads_cache?.older_images_24h_bytes;
    const originRefsTracked = backendStorage?.origin_refs?.tracked_items;
    const originRefsMax = backendStorage?.origin_refs?.max_items;

    const bundleBytes = Math.max(0, backendStorage?.bundle_preview_cache?.bytes ?? 0);
    const tempCacheBudgetBytes =
      (backendStorage?.bundle_preview_cache?.budget_bytes ?? 0) > 0
        ? backendStorage!.bundle_preview_cache!.budget_bytes
        : DEFAULT_TEMP_CACHE_BUDGET_BYTES;

    const transferBytes = Math.max(0, backendStorage?.transfer_store?.bytes ?? 0);
    const rawTransferBudget = backendStorage?.transfer_store?.budget_bytes ?? 0;
    const transferBudgetBytes =
      rawTransferBudget > 0 ? rawTransferBudget : DEFAULT_TRANSFER_BUDGET_BYTES;
    const transferFiles =
      backendStorage?.transfer_store?.files ?? backendStorage?.transfer_store?.tracked_items;

    const safeOutboxBytes = Math.max(0, outboxBytes ?? 0);
    const safeOutboxCount = Math.max(0, Math.floor(outboxItemCount ?? 0));
    const showOutboxSegment = safeOutboxBytes > 0 || safeOutboxCount > 0;

    const localOfflineBytes = Math.max(0, localOfflineCache?.totalBytes ?? 0);
    const localOfflineBudgetBytes =
      (localOfflineCache?.budgetBytes ?? 0) > 0
        ? localOfflineCache!.budgetBytes
        : DEFAULT_LOCAL_OFFLINE_CACHE_BUDGET_BYTES;
    const localOfflineCount = Math.max(0, Math.floor(localOfflineCache?.itemCount ?? 0));

    const totalBytes =
      localConfigBytes +
      memImgBytes +
      localOfflineBytes +
      ringBytes +
      chatThumbsBytes +
      uploadBytes +
      bundleBytes +
      transferBytes +
      (showOutboxSegment ? safeOutboxBytes : 0);

    type StorageSegment = {
      id: string;
      label: string;
      bytes: number;
      color: string;
      detail: string;
      budgetBytes?: number;
      protectedBadge?: string;
      quotaBadge?: string;
    };

    const uploadDetailParts: string[] = [
      `已用 ${formatBytes(uploadBytes)} / ${formatBudgetMiB(uploadBudgetBytes)}${
        uploadTrackedItems !== undefined ? `（共 ${uploadTrackedItems} 项）` : ""
      }`,
    ];
    if (uploadImagesItems !== undefined) {
      uploadDetailParts.push(
        `其中原图 ${uploadImagesItems} 张${
          uploadImagesBytes !== undefined ? `（${formatBytes(uploadImagesBytes)}）` : ""
        }`
      );
    }
    if (olderImages24hItems !== undefined) {
      uploadDetailParts.push(
        olderImages24hItems > 0
          ? `24h 前可清旧原图 ${olderImages24hItems} 张（${formatBytes(
              Math.max(0, olderImages24hBytes ?? 0)
            )}）`
          : "暂无 24h 前可清旧原图"
      );
    }
    uploadDetailParts.push(
      supportsOriginRehydrate || originRefsTracked !== undefined
        ? "AI 发出的电脑本地文件已建安全索引，缓存清理后只要原件未删改仍可自动重下"
        : "超限时仅淘汰最早缓存，气泡缩略图永久保留"
    );

    const segments: StorageSegment[] = [
      ...(showOutboxSegment
        ? [
            {
              id: "local_outbox",
              label: "本地待发箱（自动保护）",
              bytes: safeOutboxBytes,
              color: "#f59e0b",
              budgetBytes: DEFAULT_OUTBOX_BUDGET_BYTES,
              protectedBadge: "自动保护",
              detail: `已用 ${formatBytes(safeOutboxBytes)} / 256 MiB（${safeOutboxCount} 条待发）· 发送成功或取消后自动释放，清缓存不会误删`,
            } satisfies StorageSegment,
          ]
        : []),
      {
        id: "local_offline_cache",
        label: "本机离线原图与材料缓存",
        bytes: localOfflineBytes,
        color: "#3b82f6",
        budgetBytes: localOfflineBudgetBytes,
        quotaBadge: `封顶 ${formatBudgetMiB(localOfflineBudgetBytes)} · 自动轮换`,
        detail: `已用 ${formatBytes(localOfflineBytes)} / ${formatBudgetMiB(localOfflineBudgetBytes)}（${localOfflineCount} 项）· 电脑关机后仍可随时查看已打开或 Wi-Fi/5G 自动预缓存的原图与轻巧文档，满额自动淘汰最旧`,
      },
      {
        id: "chat_thumbs",
        label: "聊天缩略图永久层（永不裂图）",
        bytes: chatThumbsBytes,
        color: "#0ea5e9",
        budgetBytes: chatThumbsBudgetBytes,
        protectedBadge: "永不裂图保护",
        detail: `已用 ${formatBytes(chatThumbsBytes)} / ${formatBudgetMiB(chatThumbsBudgetBytes)}${
          chatThumbsFiles !== undefined ? `（${chatThumbsFiles} 张）` : ""
        } · 每张仅约 30～60 KB，历史聊天气泡长久清晰不裂图`,
      },
      {
        id: "transfer_store",
        label: "文件传输助手独立空间",
        bytes: transferBytes,
        color: "#10b981",
        budgetBytes: transferBudgetBytes,
        protectedBadge: "清缓存自动保护",
        detail: `已用 ${formatBytes(transferBytes)} / ${formatBudgetMiB(transferBudgetBytes)}${
          transferFiles !== undefined ? `（${transferFiles} 项）` : ""
        } · 清理临时缓存或聊天附件时自动保护，绝不误删`,
      },
      {
        id: "uploads_cache",
        label: "电脑端聊天原图与附件环库",
        bytes: uploadBytes,
        color: "#8b5cf6",
        budgetBytes: uploadBudgetBytes,
        protectedBadge:
          originRefsTracked !== undefined
            ? `AI 原件可回源 · ${originRefsTracked} 项`
            : supportsOriginRehydrate
              ? "AI 原件支持自动回源"
              : undefined,
        quotaBadge: `封顶 ${formatBudgetMiB(uploadBudgetBytes)} · 自动轮换`,
        detail: uploadDetailParts.join(" · "),
      },
      {
        id: "temp_preview",
        label: "临时预览与打包缓存",
        bytes: bundleBytes,
        color: "#a855f7",
        budgetBytes: tempCacheBudgetBytes,
        quotaBadge: `临时上限 ${formatBudgetMiB(tempCacheBudgetBytes)} · 可一键清`,
        detail: `网关临时预览缓存 ${formatBytes(bundleBytes)} · 随时可一键安全清空`,
      },
      {
        id: "ring",
        label: "网关 90 天消息环库",
        bytes: ringBytes,
        color: "#f59e0b",
        detail: backendStorage?.ring_store
          ? `${backendStorage.ring_store.envelopes} 条消息 · ${backendStorage.ring_store.stateTracks} 条状态跟踪 · 最长留存 90 天`
          : "连接网关后显示 90 天滚动消息环库大小",
      },
      {
        id: "memory",
        label: "内存图片 LRU 缓存",
        bytes: memImgBytes,
        color: "#06b6d4",
        detail: "双层 LRU 自动淘汰（气泡缩略图 64 张 / 24 MB + 灯箱原图 6 张 / 48 MB），退出即释放",
      },
      {
        id: "local",
        label: "本机配置与壁纸头像",
        bytes: localConfigBytes,
        color: "#2f9bf4",
        detail: "本地设置、自定义分页面壁纸与裁剪头像（均自动压缩）",
      },
    ];

    return {
      totalBytes,
      tempCacheBudgetBytes,
      uploadBudgetBytes,
      chatThumbsBudgetBytes,
      transferBytes,
      transferBudgetBytes,
      localOfflineBudgetBytes,
      olderImages24hItems,
      olderImages24hBytes,
      originRefsTracked,
      originRefsMax,
      segments,
    };
  }, [
    imageCacheBytes,
    backendStorage,
    outboxBytes,
    outboxItemCount,
    localOfflineCache,
    supportsOriginRehydrate,
  ]);

  const canSelectivelyClearOlderImages = connected && supportsSelectiveClearUploads;

  return (
    <section className="glass-panel rounded-[24px] p-4 sm:p-5 space-y-5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <h2 className="text-[14px] font-semibold flex items-center gap-1.5">
            <HardDrive className="w-4 h-4" style={{ color: "var(--accent)" }} />
            <span>存储空间分布与零垃圾管理</span>
          </h2>
          <p className="text-[11.5px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
            三层控顶隔离（缩略图永久层 + 512 MiB 附件环库 + 90 天消息环库），长久清晰不裂图、不堆磁盘垃圾
          </p>
        </div>
        <span
          className="px-3 py-1 rounded-full text-[11.5px] font-semibold"
          style={{ background: "rgba(18, 184, 134, 0.14)", color: "var(--ok)" }}
        >
          轻量化健康运行
        </span>
      </div>

      {/* QQ-Style SVG Donut Storage Dashboard */}
      <div className="flex flex-col sm:flex-row items-center gap-5 sm:gap-6 min-w-0">
        <StorageDonutGauge totalBytes={storageSummary.totalBytes} segments={storageSummary.segments} />

        {/* Breakdown Legend Cards */}
        <div className="flex-1 w-full min-w-0 grid grid-cols-1 gap-2.5">
          {storageSummary.segments.map((seg) => {
            const isTransferSeg = seg.id === "transfer_store";
            const isOutboxSeg = seg.id === "local_outbox";
            const hasBudget = Boolean(seg.budgetBytes && seg.budgetBytes > 0);
            const sharePct =
              storageSummary.totalBytes > 0
                ? Math.round((seg.bytes / storageSummary.totalBytes) * 100)
                : 0;
            const quotaPctRaw = hasBudget ? (seg.bytes / seg.budgetBytes!) * 100 : sharePct;
            const barPct = Math.min(100, Math.max(0, quotaPctRaw));
            const quotaPctLabel =
              quotaPctRaw > 0 && quotaPctRaw < 1 ? "<1%" : `${Math.round(barPct)}%`;
            const displayPctText = hasBudget ? `占配额 ${quotaPctLabel}` : `占当前占用 ${sharePct}%`;

            return (
              <div
                key={seg.id}
                className="p-3 rounded-2xl space-y-1.5 min-w-0"
                style={{
                  background: isOutboxSeg
                    ? "linear-gradient(135deg, rgba(245, 158, 11, 0.12) 0%, rgba(229, 153, 24, 0.08) 100%)"
                    : isTransferSeg
                      ? "linear-gradient(135deg, rgba(6, 182, 212, 0.11) 0%, rgba(16, 185, 129, 0.09) 100%)"
                      : "rgba(var(--surface-rgb), 0.44)",
                  border: isOutboxSeg
                    ? "1px solid rgba(229, 153, 24, 0.36)"
                    : isTransferSeg
                      ? "1px solid rgba(20, 184, 166, 0.34)"
                      : "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between gap-x-2 gap-y-1 flex-wrap">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ background: seg.color }}
                    />
                    <span className="text-[12.5px] font-semibold break-words">{seg.label}</span>
                    {seg.protectedBadge && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10px] font-semibold"
                        style={
                          isOutboxSeg
                            ? {
                                background: "rgba(229, 153, 24, 0.18)",
                                color: "var(--warn)",
                              }
                            : {
                                background: "rgba(16, 185, 129, 0.16)",
                                color: "var(--ok)",
                              }
                        }
                      >
                        <ShieldCheck className="w-2.5 h-2.5 shrink-0" />
                        <span>{seg.protectedBadge}</span>
                      </span>
                    )}
                    {seg.quotaBadge && (
                      <span
                        className="inline-flex items-center px-1.5 py-[1px] rounded-full text-[10px] font-medium"
                        style={{
                          background: "rgba(139, 92, 246, 0.14)",
                          color: "var(--text-secondary)",
                        }}
                      >
                        {seg.quotaBadge}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap max-w-full tabular-nums">
                    <span className="text-[12px] sm:text-[12.5px] font-bold break-words">
                      {seg.budgetBytes
                        ? `${formatBytes(seg.bytes)} / ${formatBudgetMiB(seg.budgetBytes)}`
                        : formatBytes(seg.bytes)}
                    </span>
                    <span className="text-[10.5px] opacity-65">({displayPctText})</span>
                  </div>
                </div>
                <div className="h-1.5 rounded-full bg-black/10 overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${seg.bytes > 0 ? Math.max(4, barPct) : 0}%`,
                      background: isTransferSeg
                        ? "linear-gradient(90deg, #06b6d4 0%, #10b981 100%)"
                        : seg.color,
                    }}
                  />
                </div>
                <div className="text-[11px] opacity-75 leading-relaxed break-words">{seg.detail}</div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Three-Tier Protection Notice */}
      <div
        className="p-3 rounded-2xl flex items-start gap-2 text-[11.5px] leading-relaxed min-w-0"
        style={{
          background: "rgba(16, 185, 129, 0.10)",
          border: "1px solid rgba(20, 184, 166, 0.26)",
          color: "var(--text-secondary)",
        }}
      >
        <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--ok)" }} />
        <span className="min-w-0 break-words">
          <strong style={{ color: "var(--text-primary)" }}>三层清晰保护边界：</strong>
          聊天缩略图永久层（{formatBudgetMiB(storageSummary.chatThumbsBudgetBytes)}）与文件传输助手独立空间（
          {formatBudgetMiB(storageSummary.transferBudgetBytes)}）在清理任何缓存时均自动保护；
          {supportsOriginRehydrate || storageSummary.originRefsTracked !== undefined ? (
            <>
              AI 从电脑发出的本地音频、文档与原图已建立安全原件索引
              {storageSummary.originRefsTracked !== undefined
                ? `（已守护 ${storageSummary.originRefsTracked} 项）`
                : ""}
              ，即使缓存超额淘汰或被手动清理，只要电脑原文件未删除改动，点重新下载就会自动回源复活。
            </>
          ) : (
            <>
              缓存超出 {formatBudgetMiB(storageSummary.uploadBudgetBytes)} 上限自动按最早顺序淘汰，聊天气泡缩略图照常清晰显示永不裂图。
            </>
          )}
        </span>
      </div>

      {/* Action Controls */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-[var(--border-subtle)]">
        <div
          className="p-3.5 rounded-2xl flex flex-col justify-between gap-3 min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.42)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="min-w-0">
            <div className="text-[13px] font-semibold">清理本机离线原图与材料</div>
            <p className="text-[11.5px] mt-1 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              一键释放本机离线缓存（{formatBudgetMiB(storageSummary.localOfflineBudgetBytes)} 上限），电脑在线时再点会自动重新缓存，不影响文件传输助手与系统下载目录。
            </p>
          </div>
          <button
            type="button"
            disabled={clearingOfflineMedia}
            onClick={() => void handleClearOfflineMedia()}
            className="spring-btn self-start max-w-full px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            style={{ background: "var(--accent)", color: "var(--accent-text)" }}
          >
            <Trash2 className="w-3.5 h-3.5 shrink-0" />
            <span>{clearingOfflineMedia ? "正在清理…" : "清理本机离线缓存"}</span>
          </button>
        </div>

        <div
          className="p-3.5 rounded-2xl flex flex-col justify-between gap-3 min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.42)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="min-w-0">
            <div className="text-[13px] font-semibold">清理临时预览缓存</div>
            <p className="text-[11.5px] mt-1 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              释放内存图片 LRU 与网关临时预览缓存（{formatBudgetMiB(storageSummary.tempCacheBudgetBytes)}
              ），保留本机离线原图材料、缩略图与文件传输助手。
            </p>
          </div>
          <button
            type="button"
            disabled={clearingCache}
            onClick={() => void handleClearCache()}
            className="glass-chrome spring-btn self-start max-w-full px-4 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            style={{ color: "var(--text-primary)" }}
          >
            <Trash2 className="w-3.5 h-3.5 shrink-0" />
            <span>{clearingCache ? "正在清理…" : "清理临时缓存"}</span>
          </button>
        </div>

        {/* Selective older images cleanup (strictly protects audio, video, docs & recent 24h images) */}
        <div
          className="p-3.5 rounded-2xl flex flex-col justify-between gap-3 min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.42)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="min-w-0 space-y-1">
            <div className="text-[13px] font-semibold">清理 24 小时前聊天原图</div>
            <p className="text-[11.5px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              只清理超过 24 小时的历史聊天原图，绝不删音频、视频、PDF/文档、24 小时内图片、高清缩略图与文件传输助手。
            </p>
            {storageSummary.olderImages24hItems !== undefined && (
              <div className="text-[11px] font-medium tabular-nums" style={{ color: "var(--accent-strong)" }}>
                {storageSummary.olderImages24hItems > 0
                  ? `预计可释放：${storageSummary.olderImages24hItems} 张旧原图（约 ${formatBytes(
                      Math.max(0, storageSummary.olderImages24hBytes ?? 0)
                    )}）`
                  : "当前暂无超过 24 小时的可清理旧原图"}
              </div>
            )}
            {!canSelectivelyClearOlderImages && (
              <div
                className="text-[11px] leading-snug break-words"
                style={{ color: connected && !capabilitiesLoaded ? "var(--text-secondary)" : "var(--warn)" }}
              >
                {!connected
                  ? "需连接电脑网关后才能执行该项清理。"
                  : !capabilitiesLoaded
                    ? "正在检测电脑网关能力，请稍候…"
                    : "当前电脑网关低于 v3.1.13，暂不支持按类仅清旧原图；为防误删音频和文档已自动禁用，请先更新电脑网关。"}
              </div>
            )}
          </div>
          {!confirmClearOlderImages ? (
            <button
              type="button"
              disabled={!canSelectivelyClearOlderImages || clearingOlderImages}
              onClick={() => setConfirmClearOlderImages(true)}
              className="glass-chrome spring-btn self-start max-w-full px-4 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              style={{ color: "var(--warn)" }}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>仅清理旧聊天原图</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={clearingOlderImages || !canSelectivelyClearOlderImages}
                onClick={() => void handleClearOlderImages()}
                className="spring-btn max-w-full px-3.5 py-1.5 rounded-full text-[12px] font-semibold cursor-pointer text-white disabled:opacity-60"
                style={{ background: "var(--warn)" }}
              >
                {clearingOlderImages ? "清理中…" : "确认仅清旧原图"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClearOlderImages(false)}
                className="glass-chrome spring-btn max-w-full px-3 py-1.5 rounded-full text-[12px] cursor-pointer"
              >
                取消
              </button>
            </div>
          )}
        </div>

        <div
          className="p-3.5 rounded-2xl flex flex-col justify-between gap-3 min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.42)",
            border: "1px solid var(--border-subtle)",
          }}
        >
          <div className="min-w-0">
            <div className="text-[13px] font-semibold">清空当前窗口消息视图</div>
            <p className="text-[11.5px] mt-1 leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              释放本窗口内存里已载入的消息列表（不删 90 天环库，切回会话即可重新拉取）。
            </p>
          </div>
          {!confirmClearMessages ? (
            <button
              type="button"
              onClick={() => setConfirmClearMessages(true)}
              className="glass-chrome spring-btn self-start max-w-full px-4 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer"
              style={{ color: "var(--danger)" }}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>清空视图缓存</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => {
                  onClearAllLocalMessages();
                  setConfirmClearMessages(false);
                  onNotifyTip("已清空当前窗口内存消息缓存，重新点选会话即可刷新加载");
                }}
                className="spring-btn px-3.5 py-1.5 rounded-full text-[12px] font-semibold cursor-pointer text-white"
                style={{ background: "var(--danger)" }}
              >
                确认清空
              </button>
              <button
                type="button"
                onClick={() => setConfirmClearMessages(false)}
                className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] cursor-pointer"
              >
                取消
              </button>
            </div>
          )}
        </div>

        {/* Full PC chat attachment cache wipe (clearly separated high-impact action) */}
        <div
          className="sm:col-span-2 p-3.5 rounded-2xl flex flex-col justify-between gap-3 min-w-0"
          style={{
            background: "rgba(239, 68, 68, 0.06)",
            border: "1px solid rgba(239, 68, 68, 0.24)",
          }}
        >
          <div className="min-w-0 space-y-1">
            <div className="text-[13px] font-semibold flex items-center gap-1.5" style={{ color: "var(--danger)" }}>
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>清空电脑端全部聊天附件缓存</span>
            </div>
            <p className="text-[11.5px] leading-relaxed break-words" style={{ color: "var(--text-secondary)" }}>
              会一次性清空电脑网关中所有已缓存的聊天原图、音频、视频和文档（文件传输助手与气泡缩略图不受影响）。
              {supportsOriginRehydrate || storageSummary.originRefsTracked !== undefined
                ? "AI 从电脑发出的本地文件如原件仍在硬盘未改，后续仍可自动回源重下；但仅存于缓存的手机上传历史附件清空后无法再重新下载。"
                : "清空后已缓存的历史原图、音频与文档将无法再从电脑网关重新下载。"}
            </p>
          </div>
          {!confirmClearAllUploads ? (
            <button
              type="button"
              disabled={!connected || clearingAllUploads}
              onClick={() => setConfirmClearAllUploads(true)}
              className="glass-chrome spring-btn self-start max-w-full px-4 py-2 rounded-full text-[12px] font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              style={{ color: "var(--danger)" }}
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>清空全部聊天附件缓存</span>
            </button>
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                disabled={clearingAllUploads || !connected}
                onClick={() => void handleClearAllUploads()}
                className="spring-btn max-w-full px-3.5 py-1.5 rounded-full text-[12px] font-semibold cursor-pointer text-white disabled:opacity-60"
                style={{ background: "var(--danger)" }}
              >
                {clearingAllUploads ? "清空中…" : "确认清空全部聊天附件"}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClearAllUploads(false)}
                className="glass-chrome spring-btn max-w-full px-3 py-1.5 rounded-full text-[12px] cursor-pointer"
              >
                取消
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

function StorageDonutGauge({
  totalBytes,
  segments,
}: {
  totalBytes: number;
  segments: Array<{ id: string; label: string; bytes: number; color: string }>;
}) {
  const size = 188;
  const strokeWidth = 20;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  let accumulated = 0;
  const arcs =
    totalBytes > 0
      ? segments
          .filter((s) => s.bytes > 0)
          .map((s) => {
            const fraction = s.bytes / totalBytes;
            const length = Math.max(4, fraction * circumference);
            const offset = accumulated;
            accumulated += length;
            return { ...s, length, offset };
          })
      : [];

  const normFactor = accumulated > circumference ? circumference / accumulated : 1;

  return (
    <div className="relative flex items-center justify-center shrink-0" style={{ width: size, height: size }}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="-rotate-90 drop-shadow-sm"
        aria-label="存储占用环形图"
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="rgba(128, 148, 178, 0.22)"
          strokeWidth={strokeWidth}
        />
        {arcs.length === 0 ? (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke="var(--ok)"
            strokeWidth={strokeWidth}
            strokeDasharray={`${circumference * 0.24} ${circumference}`}
            strokeLinecap="round"
            opacity={0.7}
          />
        ) : (
          arcs.map((arc) => {
            const dashLen = Math.max(2, arc.length * normFactor - (arcs.length > 1 ? 2.5 : 0));
            const dashOffset = -(arc.offset * normFactor);
            return (
              <circle
                key={arc.id}
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                stroke={arc.color}
                strokeWidth={strokeWidth}
                strokeDasharray={`${dashLen} ${circumference}`}
                strokeDashoffset={dashOffset}
                strokeLinecap="butt"
                style={{ transition: "stroke-dasharray 0.35s ease, stroke-dashoffset 0.35s ease" }}
              />
            );
          })
        )}
      </svg>

      <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6">
        <span className="text-[10.5px] opacity-70">当前总占用</span>
        <span className="text-[18px] font-bold tracking-tight tabular-nums mt-0.5">
          {formatBytes(totalBytes)}
        </span>
        <span
          className="text-[10px] font-medium px-2 py-0.5 rounded-full mt-1"
          style={{ background: "rgba(18, 184, 134, 0.14)", color: "var(--ok)" }}
        >
          自动封顶回收
        </span>
      </div>
    </div>
  );
}
