import {
  AlertCircle,
  AtSign,
  Clock,
  FileCode2,
  FileImage,
  FileText,
  Film,
  FolderArchive,
  Loader2,
  Mic,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { buildAndroidOutboxVaultPreviewUrl, detectPlatform } from "../api/platform";
import type { UploadProgressSnapshot } from "../api/types";
import { formatUploadSpeed, formatUploadTransportBadge } from "../utils/chunkedUpload";
import { formatMessageBubbleTime } from "../utils/dateFormat";
import {
  extractEntityMachineId,
  formatMachineDisplayName,
} from "../utils/machinePresence";
import type { OutboxAttachmentRef, OutboxItem } from "../utils/outboxStore";
import { extractReplyPreviewMeta } from "../utils/messageMerge";
import { extractQuoteExcerptsFromMeta, stripMatchingQuotePrefixFromBody } from "../utils/quoteExcerpt";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";

export interface OutboxBubbleListProps {
  items: OutboxItem[];
  deliveredDedupeKeys?: Set<string>;
  machineNames?: Record<string, string>;
  connected?: boolean;
  /** Whether the target PC for this conversation is known to be offline */
  targetMachineOffline?: boolean;
  compactBubbles?: boolean;
  ownerAvatarDataUrl?: string | null;
  ownerDisplayName?: string;
  uploadProgressByItemId?: Record<string, UploadProgressSnapshot>;
  activeUploadProgress?: UploadProgressSnapshot | null;
  onRetryItem: (id: string) => void;
  onCancelItem: (id: string) => void;
  getBlobForPreview?: (blobKey: string) => Promise<Blob | null>;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|m4v|mkv|webm|avi|flv|wmv|3gp|ts)$/i;

function isVideoAttachment(att: OutboxAttachmentRef): boolean {
  if (att.role === "voice") return false;
  const mime = (att.mimeType || "").toLowerCase();
  if (mime.startsWith("video/")) return true;
  return VIDEO_EXT_RE.test(att.name || "");
}

function isImageAttachment(att: OutboxAttachmentRef): boolean {
  if (att.role === "voice") return false;
  const mime = (att.mimeType || "").toLowerCase();
  if (mime.startsWith("image/") && !mime.includes("svg")) return true;
  return IMAGE_EXT_RE.test(att.name || "");
}

function formatVoiceSecondsLabel(durationMs?: number): string {
  if (!durationMs || !Number.isFinite(durationMs) || durationMs <= 0) {
    return "语音";
  }
  const totalSec = Math.max(1, Math.round(durationMs / 1000));
  if (totalSec < 60) {
    return `语音 ${totalSec}"`;
  }
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `语音 ${min}'${String(sec).padStart(2, "0")}"`;
}

function renderFileChipIcon(att: OutboxAttachmentRef) {
  const lower = (att.name || "").toLowerCase();
  const mime = (att.mimeType || "").toLowerCase();
  if (isImageAttachment(att)) {
    return <FileImage className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />;
  }
  if (isVideoAttachment(att)) {
    return <Film className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />;
  }
  if (/\.(zip|tar|gz|7z|rar|apk)$/i.test(lower) || mime.includes("zip") || mime.includes("archive")) {
    return <FolderArchive className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />;
  }
  if (/\.(log|txt|md|json|yaml|yml|csv|xml|html|js|ts|py|kt|rs)$/i.test(lower) || mime.startsWith("text/")) {
    return <FileCode2 className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />;
  }
  return <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />;
}

const NETWORK_RETRY_REASON_RE =
  /网络|波动|中断|重连|超时|fetch|network|timeout|timed out|import-bundle|502|503|504/i;
const STALE_OFFLINE_REASON_RE = /离线|上线|未连接/;

export function formatQueuedStatusText(
  item: OutboxItem,
  machineNames?: Record<string, string>,
  connected = true,
  targetMachineOffline?: boolean
): string {
  const isTransfer = item.targetKind === "transfer" || item.targetEntityId === "owner:transfer";
  const reason = (item.statusReason || "").trim();
  if (!connected) {
    return isTransfer ? "等待网络恢复自动同步" : "等待网络恢复自动发送";
  }
  // When both cloud transport and target machine are confirmed online, suppress stale "offline/waiting-online"
  // or misleading "waiting for network recovery" reasons so the bubble never contradicts the green online header.
  if (connected && targetMachineOffline === false) {
    if (reason && NETWORK_RETRY_REASON_RE.test(reason)) {
      return isTransfer ? "上传中断，点击重试立即同步" : "发送中断，点击重试立即发送";
    }
    if (reason && !/[a-z]{4,}/i.test(reason) && !STALE_OFFLINE_REASON_RE.test(reason)) {
      return reason;
    }
    return isTransfer ? "已排队等待同步（点击重试可立即同步）" : "已排队等待发送（点击重试可立即发送）";
  }
  if (reason && NETWORK_RETRY_REASON_RE.test(reason)) {
    return isTransfer ? "等待网络恢复自动同步" : "等待网络恢复自动发送";
  }
  if (reason && !/[a-z]{4,}/i.test(reason)) {
    return reason;
  }
  if (isTransfer) {
    return "等待电脑上线自动同步";
  }
  const machineId =
    extractEntityMachineId(item.targetEntityId) || item.targetMachineId?.trim() || null;
  if (machineId) {
    const machineName = formatMachineDisplayName(machineId, machineNames);
    return `等待 ${machineName} 上线自动发送`;
  }
  return "等待电脑上线自动发送";
}

function OutboxImageThumb({
  att,
  single,
  getBlobForPreview,
}: {
  att: OutboxAttachmentRef;
  single: boolean;
  getBlobForPreview?: (blobKey: string) => Promise<Blob | null>;
}) {
  const vaultUrl = att.vaultId
    ? buildAndroidOutboxVaultPreviewUrl(att.vaultId)
    : null;

  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
    if (vaultUrl || !att.blobKey || !getBlobForPreview) {
      setObjectUrl(null);
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;

    void getBlobForPreview(att.blobKey)
      .then((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setObjectUrl(url);
      })
      .catch(() => {
        if (!cancelled) setBroken(true);
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
        createdUrl = null;
      }
      setObjectUrl(null);
    };
  }, [vaultUrl, att.blobKey, getBlobForPreview]);

  const previewUrl = vaultUrl || objectUrl;

  if (!previewUrl || broken) {
    return (
      <div
        className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border min-w-0 max-w-full"
        style={{
          background: "rgba(var(--surface-rgb), 0.45)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <FileImage className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
        <span className="text-[11.5px] font-medium truncate min-w-0">{att.name}</span>
        {att.sizeBytes > 0 && (
          <span className="text-[10px] opacity-65 shrink-0 tabular-nums">
            {formatBytes(att.sizeBytes)}
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden rounded-xl border ${
        single ? "max-w-[200px]" : "w-full aspect-square max-w-[116px]"
      }`}
      style={{
        borderColor: "var(--border-subtle)",
        background: "rgba(var(--surface-rgb), 0.4)",
      }}
    >
      <img
        src={previewUrl}
        alt={att.name}
        decoding="async"
        loading="lazy"
        onError={() => setBroken(true)}
        className={
          single
            ? "block min-w-[60px] min-h-[52px] max-w-[200px] max-h-[168px] w-auto h-auto object-cover"
            : "block w-full h-full object-cover"
        }
      />
    </div>
  );
}

export function OutboxBubbleList({
  items,
  deliveredDedupeKeys,
  machineNames,
  connected = true,
  targetMachineOffline,
  compactBubbles = false,
  ownerAvatarDataUrl = null,
  ownerDisplayName = "主人",
  uploadProgressByItemId,
  activeUploadProgress = null,
  onRetryItem,
  onCancelItem,
  getBlobForPreview,
}: OutboxBubbleListProps) {
  const visibleItems = useMemo(() => {
    if (!Array.isArray(items) || items.length === 0) return [];
    if (!deliveredDedupeKeys || deliveredDedupeKeys.size === 0) return items;
    return items.filter((item) => !deliveredDedupeKeys.has(item.dedupeKey));
  }, [items, deliveredDedupeKeys]);

  const sendingItemCount = useMemo(
    () => visibleItems.filter((item) => item.status === "sending").length,
    [visibleItems]
  );
  const isAndroidPlatform = detectPlatform() === "android";

  if (visibleItems.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5 pt-1" aria-label="本地待发消息列表">
      {visibleItems.map((item) => {
        const isSending = item.status === "sending";
        const isFailed = item.status === "failed";
        const isUncertain = item.status === "uncertain";

        const rawMatchedProgress = isSending
          ? uploadProgressByItemId?.[item.id] ??
            (sendingItemCount === 1 &&
            activeUploadProgress &&
            Boolean(activeUploadProgress.outboxItemId) &&
            activeUploadProgress.outboxItemId === item.id &&
            (!activeUploadProgress.entityId || activeUploadProgress.entityId === item.targetEntityId)
              ? activeUploadProgress
              : null)
          : null;
        const isMultiFileBetweenSteps = Boolean(
          rawMatchedProgress &&
            rawMatchedProgress.phase === "done" &&
            rawMatchedProgress.fileCount &&
            rawMatchedProgress.fileCount > 1 &&
            (rawMatchedProgress.fileIndex ?? 0) < rawMatchedProgress.fileCount
        );
        const itemUploadProgress =
          rawMatchedProgress &&
          rawMatchedProgress.phase !== "error" &&
          (rawMatchedProgress.phase !== "done" || isMultiFileBetweenSteps)
            ? rawMatchedProgress
            : null;

        const borderColor = isFailed
          ? "rgba(229, 72, 77, 0.52)"
          : isSending
            ? "rgba(47, 155, 244, 0.54)"
            : "rgba(229, 153, 24, 0.44)";

        const boxShadow = isFailed
          ? "0 4px 16px rgba(229, 72, 77, 0.12)"
          : isSending
            ? "0 4px 18px rgba(47, 155, 244, 0.14)"
            : "0 4px 16px rgba(229, 153, 24, 0.11)";

        const statusColor = isFailed
          ? "var(--danger)"
          : isSending
            ? "var(--accent-strong)"
            : "var(--text-primary)";

        const statusBadgeBg = isFailed
          ? "rgba(229, 72, 77, 0.16)"
          : isSending
            ? "rgba(47, 155, 244, 0.16)"
            : "rgba(var(--surface-rgb), 0.72)";

        const attachments = Array.isArray(item.attachments) ? item.attachments : [];
        const hasPendingLocalUpload = attachments.some(
          (att) =>
            !att.uploadedFileId &&
            (att.storageKind === "idb_blob" ||
              att.storageKind === "memory_blob" ||
              att.storageKind === "android_vault")
        );
        const hasPendingRemoteForward = attachments.some(
          (att) => !att.uploadedFileId && att.storageKind === "remote_forward"
        );
        const hasReusedRemoteAttachments =
          attachments.length > 0 && !hasPendingLocalUpload && !hasPendingRemoteForward;
        const hasUploadActivity = Boolean(
          isSending && (itemUploadProgress || item.nativeBackgroundManaged || hasPendingLocalUpload)
        );
        const statusText = isSending
          ? hasUploadActivity
            ? isAndroidPlatform
              ? "后台上传中，切走或放后台不中断"
              : "上传中，可切走看其他消息"
            : hasPendingRemoteForward
              ? "后台转发文件中，可切走看其他消息"
              : hasReusedRemoteAttachments
                ? "正在转发，可随时切走..."
                : "正在发送..."
          : isFailed
            ? item.lastError || "发送失败"
            : isUncertain
              ? connected && targetMachineOffline === false
                ? "发送结果待确认，点击重试立即核实"
                : "网络波动，恢复后自动确认"
              : formatQueuedStatusText(item, machineNames, connected, targetMachineOffline);

        const voiceAttachments = attachments.filter((att) => att.role === "voice");
        const imageAttachments = attachments.filter((att) => isImageAttachment(att));
        const fileAttachments = attachments.filter(
          (att) => att.role !== "voice" && !isImageAttachment(att)
        );
        const stickerMetaRaw =
          item.meta?.sticker && typeof item.meta.sticker === "object"
            ? (item.meta.sticker as { label?: unknown; data_url?: unknown })
            : null;
        const stickerDataUrl =
          stickerMetaRaw && typeof stickerMetaRaw.data_url === "string"
            ? sanitizeRasterImageDataUrl(stickerMetaRaw.data_url)
            : null;
        const stickerLabel =
          stickerMetaRaw && typeof stickerMetaRaw.label === "string"
            ? stickerMetaRaw.label.trim()
            : "";
        const rawBodyText = (item.body || "").trim();
        const replyPreview = extractReplyPreviewMeta(item.meta);
        const quoteExcerpts = extractQuoteExcerptsFromMeta(item.meta);
        const showOutboxReplyCard = Boolean(
          replyPreview &&
            (!replyPreview.msg_id || !quoteExcerpts.some((q) => q.msg_id === replyPreview.msg_id))
        );
        const bodyText =
          quoteExcerpts.length > 0
            ? stripMatchingQuotePrefixFromBody(rawBodyText, quoteExcerpts, {
                stripLeadingFullReplyLine: showOutboxReplyCard,
              }).trim()
            : rawBodyText;
        const mentions = Array.isArray(item.mentions)
          ? item.mentions.filter((m) => typeof m === "string" && m.trim().length > 0)
          : [];

        return (
          <div
            key={item.id}
            data-outbox-id={item.id}
            data-outbox-status={item.status}
            className="anim-bubble flex justify-end items-start gap-2 min-w-0"
          >
            <div className="flex flex-col items-end min-w-0 max-w-[82%] md:max-w-[74%]">
              <div
                className={`glass-bubble-out relative max-w-full min-w-0 overflow-hidden rounded-[20px] rounded-tr-[6px] ${
                  compactBubbles ? "px-3 py-2" : "px-3.5 py-2.5"
                }`}
                style={{
                  border: `1px solid ${borderColor}`,
                  boxShadow,
                }}
              >
                {/* Reply reference preview inside queued outbox bubble */}
                {showOutboxReplyCard && replyPreview && (
                  <div
                    data-outbox-reply-preview="1"
                    className="mb-1.5 px-2.5 py-1 rounded-xl catlink-scaled-preview border-l-2 max-w-full min-w-0 overflow-hidden"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.36)",
                      borderColor: "var(--accent)",
                    }}
                  >
                    <div
                      className="font-semibold text-[0.92em] truncate min-w-0"
                      style={{ color: "var(--accent-strong)" }}
                    >
                      {replyPreview.is_owner ? ownerDisplayName || "主人" : replyPreview.sender || "回复"}
                    </div>
                    <div className="truncate opacity-80">
                      {replyPreview.excerpt || "[附件]"}
                    </div>
                  </div>
                )}

                {/* Quote excerpts inside queued outbox bubble */}
                {quoteExcerpts.length > 0 && (
                  <div className="mb-1.5 space-y-1 max-w-full min-w-0">
                    {quoteExcerpts.map((q) => (
                      <div
                        key={q.id}
                        className="px-2.5 py-1 rounded-xl catlink-scaled-preview border-l-2 max-w-full min-w-0 overflow-hidden"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.36)",
                          borderColor: "var(--accent)",
                        }}
                      >
                        <div
                          className="font-semibold text-[0.9em] truncate min-w-0"
                          style={{ color: "var(--accent-strong)" }}
                        >
                          {q.is_owner ? ownerDisplayName || "主人" : q.sender_title || "引用"}
                        </div>
                        <div className="truncate opacity-80">{q.text}</div>
                        {q.comment?.trim() && (
                          <div className="mt-0.5 text-[0.92em] opacity-90 whitespace-pre-wrap break-words">
                            批注：{q.comment.trim()}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Mentions preview for board posts */}
                {mentions.length > 0 && (
                  <div className="mb-1.5 flex flex-wrap items-center gap-1 max-w-full">
                    {mentions.map((rawMention, idx) => {
                      const clean = rawMention.trim().replace(/^@+/, "");
                      const isAll = clean.toLowerCase() === "all";
                      return (
                        <span
                          key={`${clean}_${idx}`}
                          className="inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-full text-[10.5px] font-medium max-w-full"
                          style={{
                            background: isAll
                              ? "rgba(245, 158, 11, 0.18)"
                              : "rgba(47, 155, 244, 0.16)",
                            border: isAll
                              ? "1px solid rgba(245, 158, 11, 0.34)"
                              : "1px solid rgba(47, 155, 244, 0.30)",
                            color: isAll ? "var(--warn)" : "var(--accent-strong)",
                          }}
                        >
                          <AtSign className="w-2.5 h-2.5 shrink-0" />
                          <span className="truncate">{isAll ? "全体成员" : clean}</span>
                        </span>
                      );
                    })}
                  </div>
                )}

                {/* Image thumbnails */}
                {imageAttachments.length > 0 && (
                  <div
                    className={`${
                      imageAttachments.length === 1
                        ? "flex flex-wrap gap-1.5"
                        : "grid grid-cols-2 gap-1.5 max-w-[238px]"
                    } ${voiceAttachments.length > 0 || fileAttachments.length > 0 || bodyText ? "mb-2" : ""}`}
                  >
                    {imageAttachments.map((att) => (
                      <OutboxImageThumb
                        key={att.id}
                        att={att}
                        single={imageAttachments.length === 1}
                        getBlobForPreview={getBlobForPreview}
                      />
                    ))}
                  </div>
                )}

                {/* Voice clips */}
                {voiceAttachments.length > 0 && (
                  <div
                    className={`space-y-1.5 ${
                      fileAttachments.length > 0 || bodyText ? "mb-2" : ""
                    }`}
                  >
                    {voiceAttachments.map((att) => {
                      const voiceDurationMs =
                        att.voiceMeta?.duration_ms ??
                        (typeof (item.meta?.voice as { duration_ms?: unknown } | undefined)
                          ?.duration_ms === "number"
                          ? ((item.meta?.voice as { duration_ms: number }).duration_ms)
                          : undefined);
                      return (
                        <div
                          key={att.id}
                          className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-xl border max-w-full min-w-0"
                          style={{
                            background: "rgba(var(--surface-rgb), 0.46)",
                            borderColor: "var(--border-subtle)",
                          }}
                        >
                          <span
                            className="w-6 h-6 rounded-full flex items-center justify-center shrink-0"
                            style={{
                              background: "rgba(229, 153, 24, 0.16)",
                              color: "var(--warn)",
                            }}
                          >
                            <Mic className="w-3.5 h-3.5" />
                          </span>
                          <span className="text-[12px] font-medium whitespace-nowrap">
                            {formatVoiceSecondsLabel(voiceDurationMs)}
                          </span>
                          {att.sizeBytes > 0 && (
                            <span className="text-[10.5px] opacity-65 tabular-nums truncate">
                              {formatBytes(att.sizeBytes)}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Non-image file chips */}
                {fileAttachments.length > 0 && (
                  <div className={`space-y-1 ${bodyText ? "mb-2" : ""}`}>
                    {fileAttachments.map((att) => (
                      <div
                        key={att.id}
                        className="flex items-center gap-2 px-2.5 py-1.5 rounded-xl border min-w-0 max-w-full"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.46)",
                          borderColor: "var(--border-subtle)",
                        }}
                      >
                        {renderFileChipIcon(att)}
                        <span className="text-[12px] font-medium truncate min-w-0 flex-1">
                          {att.name}
                        </span>
                        {att.sizeBytes > 0 && (
                          <span className="text-[10.5px] opacity-65 shrink-0 tabular-nums">
                            {formatBytes(att.sizeBytes)}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Sticker preview */}
                {stickerDataUrl && (
                  <div className={bodyText && bodyText !== `[表情包: ${stickerLabel}]` ? "mb-1.5" : ""}>
                    <img
                      src={stickerDataUrl}
                      alt={stickerLabel || "表情包"}
                      className="max-w-[136px] max-h-[136px] rounded-xl object-contain block"
                    />
                  </div>
                )}

                {/* Message body text */}
                {bodyText && (!stickerDataUrl || bodyText !== `[表情包: ${stickerLabel}]`) && (
                  <div className="catlink-scaled-msg whitespace-pre-wrap break-words [overflow-wrap:anywhere] selectable-text">
                    {bodyText}
                  </div>
                )}

                {/* Real-time in-bubble chunked upload progress card */}
                {isSending && itemUploadProgress && (() => {
                  const pct =
                    itemUploadProgress.totalBytes > 0
                      ? Math.min(
                          100,
                          Math.max(
                            0,
                            Math.round(
                              (itemUploadProgress.uploadedBytes / itemUploadProgress.totalBytes) * 100
                            )
                          )
                        )
                      : itemUploadProgress.phase === "completing"
                        ? 100
                        : 0;
                  const normTransport = (itemUploadProgress.transport || "").trim().toLowerCase();
                  const isLan = normTransport === "lan" || normTransport === "direct";
                  const isCompleting = itemUploadProgress.phase === "completing";
                  const isTransitioningNext = itemUploadProgress.phase === "done";
                  const transportLabel = isCompleting
                    ? "合并校验"
                    : isTransitioningNext
                      ? "准备下份"
                      : formatUploadTransportBadge(
                          itemUploadProgress.transport,
                          itemUploadProgress.totalParts
                        );
                  const speedLabel = isCompleting
                    ? "校验合并中..."
                    : isTransitioningNext
                      ? "准备下一文件..."
                      : itemUploadProgress.phase === "init"
                        ? itemUploadProgress.totalParts > 1
                          ? "准备分片..."
                          : "准备上传..."
                        : formatUploadSpeed(itemUploadProgress.speedBps);
                  const batchSuffix =
                    itemUploadProgress.fileCount && itemUploadProgress.fileCount > 1
                      ? `(${itemUploadProgress.fileIndex ?? 1}/${itemUploadProgress.fileCount})`
                      : "";
                  return (
                    <div
                      data-outbox-upload-progress="1"
                      className="mt-2 px-2.5 py-2 rounded-xl border space-y-1.5 min-w-0 max-w-full overflow-hidden"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.56)",
                        borderColor: isLan
                          ? "rgba(18, 184, 134, 0.34)"
                          : "rgba(47, 155, 244, 0.34)",
                      }}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[11.5px] font-medium truncate min-w-0 flex-1">
                          {itemUploadProgress.fileName}
                        </span>
                        {batchSuffix && (
                          <span
                            className="text-[10.5px] font-medium tabular-nums shrink-0 whitespace-nowrap"
                            style={{ color: "var(--text-secondary)" }}
                          >
                            {batchSuffix}
                          </span>
                        )}
                        <span
                          className="px-1.5 py-[0.5px] rounded-full text-[9.5px] font-semibold shrink-0 whitespace-nowrap"
                          style={
                            isLan && !isCompleting
                              ? {
                                  background: "rgba(18, 184, 134, 0.16)",
                                  color: "var(--ok)",
                                }
                              : {
                                  background: "rgba(47, 155, 244, 0.16)",
                                  color: "var(--accent-strong)",
                                }
                          }
                        >
                          {transportLabel}
                        </span>
                        <span
                          className="text-[11px] font-semibold tabular-nums shrink-0 whitespace-nowrap"
                          style={{
                            color: isLan && !isCompleting ? "var(--ok)" : "var(--accent-strong)",
                          }}
                        >
                          {pct}%
                        </span>
                      </div>
                      <div
                        className="w-full h-1.5 rounded-full overflow-hidden"
                        style={{ background: "rgba(var(--surface-muted-rgb), 0.9)" }}
                      >
                        <div
                          className="h-full rounded-full transition-all duration-150"
                          style={{
                            width: `${Math.max(pct, itemUploadProgress.phase === "init" ? 4 : 0)}%`,
                            background: isLan && !isCompleting ? "var(--ok)" : "var(--accent)",
                          }}
                        />
                      </div>
                      <div
                        className="flex items-center justify-between gap-2 text-[10.5px] min-w-0"
                        style={{ color: "var(--text-secondary)" }}
                      >
                        <span className="truncate min-w-0 tabular-nums">
                          {formatBytes(itemUploadProgress.uploadedBytes)} /{" "}
                          {formatBytes(itemUploadProgress.totalBytes)}
                          {itemUploadProgress.totalParts > 1
                            ? ` · ${itemUploadProgress.confirmedParts}/${itemUploadProgress.totalParts} 片`
                            : ""}
                        </span>
                        {speedLabel && (
                          <span className="shrink-0 tabular-nums font-medium whitespace-nowrap">
                            {speedLabel}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Status row & compact actions */}
                <div
                  className="mt-2 pt-1.5 border-t flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 min-w-0"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[11px] font-medium min-w-0 max-w-full"
                    style={{
                      color: statusColor,
                      background: statusBadgeBg,
                    }}
                    title={statusText}
                  >
                    {isSending ? (
                      <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                    ) : isFailed || isUncertain ? (
                      <AlertCircle
                        className="w-3 h-3 shrink-0"
                        style={{ color: isFailed ? "var(--danger)" : "var(--warn)" }}
                      />
                    ) : (
                      <Clock className="w-3 h-3 shrink-0" style={{ color: "var(--warn)" }} />
                    )}
                    <span className="truncate">{statusText}</span>
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {!isSending && (
                      <button
                        type="button"
                        onClick={() => onRetryItem(item.id)}
                        className="spring-btn inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-medium border cursor-pointer whitespace-nowrap"
                        style={{
                          background: "rgba(var(--surface-rgb), 0.72)",
                          borderColor: "var(--border-subtle)",
                          color: "var(--text-primary)",
                        }}
                        title="立即重试发送"
                      >
                        <RotateCcw className="w-2.5 h-2.5 shrink-0" />
                        <span>重试</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onCancelItem(item.id)}
                      className="spring-btn inline-flex items-center gap-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-semibold border cursor-pointer whitespace-nowrap shadow-sm"
                      style={{
                        background: "var(--danger)",
                        borderColor: "var(--danger)",
                        color: "#ffffff",
                      }}
                      title="取消待发并释放本地暂存附件"
                    >
                      <X className="w-2.5 h-2.5 shrink-0" />
                      <span>取消</span>
                    </button>
                  </div>
                </div>

                {/* High-contrast timestamp footer kept inside bubble for crisp readability on light wallpapers */}
                <div className="mt-1 flex justify-end text-[10px] opacity-75 tabular-nums">
                  {formatMessageBubbleTime(item.createdAtMs)} · {isSending ? "后台发送中" : "本地暂存"}
                </div>
              </div>
            </div>

            {/* Right-aligned owner avatar matching MessageBubble geometry so outbox bubbles stay cleanly aligned */}
            <div
              className="w-8 h-8 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[12px] font-semibold mt-0.5 shadow-sm ring-1 ring-white/25 select-none"
              style={{
                background: ownerAvatarDataUrl ? "transparent" : "var(--accent)",
                color: "var(--accent-text)",
              }}
              aria-hidden="true"
            >
              {ownerAvatarDataUrl ? (
                <img
                  src={ownerAvatarDataUrl}
                  alt={ownerDisplayName}
                  className="w-8 h-8 object-cover"
                />
              ) : (
                ((ownerDisplayName || "").trim() || "我").slice(0, 1).toUpperCase()
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
