import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  FileCode2,
  FileImage,
  FileText,
  FolderArchive,
  FolderOpen,
  Forward,
  Hash,
  Loader2,
  MessageSquare,
  Music,
  PencilLine,
  Search,
  Send,
  Share2,
  Smartphone,
  UserRound,
  X,
} from "lucide-react";
import type { DirectoryEntity, UploadProgressSnapshot } from "../api/types";
import {
  CHUNKED_UPLOAD_THRESHOLD_BYTES,
  FRIEND_MAX_UPLOAD_BYTES,
  MAX_CHUNK_TOTAL_BYTES,
  formatUploadSpeed,
  formatUploadTransportBadge,
  shouldUseBackgroundOutboxForShare,
} from "../utils/chunkedUpload";
import {
  detectPlatform,
  hasCatLinkBackHandlerAbove,
  registerCatLinkBackHandler,
} from "../api/platform";
import {
  INITIAL_MACHINE_PRESENCE_STATE,
  evaluateTargetAvailability,
  formatMachineDisplayName,
  type MachinePresenceState,
  type TargetAvailability,
} from "../utils/machinePresence";
import { formatBytes } from "../utils/themeSchedule";
import {
  buildInitialShareComposerText,
  buildShareTargetCandidates,
  pickDefaultShareTargetEntityId,
  type IncomingShareFileItem,
  type IncomingSharePayload,
} from "../utils/incomingShare";

const MAX_COMPOSER_DRAFT_CHARS = 8000;

function isRemoteOnlyForwardFile(file: IncomingShareFileItem): boolean {
  const url = (file.url || "").trim();
  const lower = url.toLowerCase();
  if (
    lower.startsWith("data:image/") ||
    lower.startsWith("blob:") ||
    url.startsWith("/shared-inbox/") ||
    url.startsWith("https://appassets.androidplatform.net/shared-inbox/") ||
    url.startsWith("/social-media/") ||
    url.startsWith("https://appassets.androidplatform.net/social-media/") ||
    url.startsWith("http://catlink-social-media.localhost/")
  ) {
    return false;
  }
  if (
    url.startsWith("/api/v1/files/") ||
    url.startsWith("/api/v1/bundles/") ||
    file.source_url?.startsWith("/api/v1/files/") ||
    file.source_url?.startsWith("/api/v1/bundles/") ||
    Boolean(file.file_id && file.source_scope !== "social")
  ) {
    return true;
  }
  return false;
}

function isAbortLikeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: unknown }).name === "AbortError";
}

function getCandidateStatusBadge(
  availability: TargetAvailability,
  machineNames?: Record<string, string>
): { label: string; bg: string; color: string } | null {
  switch (availability.kind) {
    case "target_machine_offline":
      return {
        label: "离线",
        bg: "rgba(148, 163, 184, 0.18)",
        color: "var(--text-muted)",
      };
    case "all_machines_offline":
      return {
        label: "电脑离线",
        bg: "rgba(229, 153, 24, 0.16)",
        color: "var(--warn)",
      };
    case "network_offline":
      return {
        label: "未连网",
        bg: "rgba(148, 163, 184, 0.18)",
        color: "var(--text-muted)",
      };
    case "failover_online": {
      const name = availability.activeMachine
        ? formatMachineDisplayName(availability.activeMachine, machineNames)
        : "活机";
      return {
        label: `经${name}`,
        bg: "rgba(18, 184, 134, 0.16)",
        color: "var(--ok)",
      };
    }
    default:
      return null;
  }
}

export interface ShareTargetModalProps {
  payload: IncomingSharePayload;
  entities: DirectoryEntity[];
  customAliases: Record<string, string>;
  resolvedTitles: Record<string, string>;
  pinnedEntities: string[];
  defaultTargetEntityId?: string | null;
  connected: boolean;
  socialConnected?: boolean;
  pureSocialMode?: boolean;
  machinePresence?: MachinePresenceState;
  machineNames?: Record<string, string>;
  maxChunkedUploadBytes?: number;
  resolvePreviewUrl?: (file: IncomingShareFileItem) => string | null;
  onShareFileExternal?: (
    file: IncomingShareFileItem
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  onEnqueueOfflineShare?: (payload: {
    batchId: string;
    targetEntityId: string;
    text: string;
    files: IncomingShareFileItem[];
    isForward: boolean;
    backgroundUpload?: boolean;
    individualPayloads?: IncomingSharePayload[];
    onUnitSettled?: (unitBatchId: string) => void;
    onProgress?: (label: string) => void;
    signal?: AbortSignal;
  }) => Promise<void>;
  onToast?: (msg: string) => void;
  onClose: (batchId: string) => void;
  onSendDirect: (params: {
    batchId: string;
    targetEntityId: string;
    text: string;
    files: IncomingShareFileItem[];
    individualPayloads?: IncomingSharePayload[];
    onUnitSettled?: (unitBatchId: string) => void;
    onProgress?: (label: string) => void;
    onUploadProgress?: (progress: UploadProgressSnapshot | null) => void;
    signal?: AbortSignal;
    onStageChange?: (stage: "upload" | "dispatch") => void;
  }) => Promise<void>;
  onFillToComposer: (params: {
    batchId: string;
    targetEntityId: string;
    text: string;
    files: IncomingShareFileItem[];
    onProgress?: (label: string) => void;
    onUploadProgress?: (progress: UploadProgressSnapshot | null) => void;
    signal?: AbortSignal;
  }) => Promise<void>;
}

function renderFileKindIcon(item: IncomingShareFileItem) {
  const lower = item.name.toLowerCase();
  const mime = item.mime_type.toLowerCase();
  if (item.is_image || mime.startsWith("image/")) {
    return <FileImage className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />;
  }
  if (
    mime.startsWith("audio/") ||
    /\.(wav|mp3|m4a|ogg|opus|aac|flac|amr|wma)$/i.test(lower)
  ) {
    return <Music className="w-4 h-4 shrink-0" style={{ color: "var(--accent-strong)" }} />;
  }
  if (/\.(zip|tar|gz|7z|rar|apk)$/i.test(lower) || mime.includes("zip") || mime.includes("package-archive")) {
    return <FolderArchive className="w-4 h-4 shrink-0" style={{ color: "var(--warn)" }} />;
  }
  if (/\.(log|txt|md|json|yaml|yml|csv|xml|html|js|ts|py|kt|rs)$/i.test(lower) || mime.startsWith("text/")) {
    return <FileCode2 className="w-4 h-4 shrink-0" style={{ color: "var(--ok)" }} />;
  }
  return <FileText className="w-4 h-4 shrink-0" style={{ color: "var(--accent)" }} />;
}

export const ShareTargetModal: React.FC<ShareTargetModalProps> = ({
  payload,
  entities,
  customAliases,
  resolvedTitles,
  pinnedEntities,
  defaultTargetEntityId,
  connected,
  socialConnected = false,
  pureSocialMode = false,
  machinePresence,
  machineNames,
  maxChunkedUploadBytes = MAX_CHUNK_TOTAL_BYTES,
  resolvePreviewUrl,
  onShareFileExternal,
  onEnqueueOfflineShare,
  onToast,
  onClose,
  onSendDirect,
  onFillToComposer,
}) => {
  const isForward = payload.mode === "forward";
  const isIndividualBatch = Boolean(
    isForward &&
      payload.forward_batch_mode === "individual" &&
      Array.isArray(payload.individual_payloads) &&
      payload.individual_payloads.length > 0
  );
  const sourceEntityId = payload.source_entity_id || null;
  const platform = detectPlatform();
  const isDesktop = platform === "tauri";
  const effectivePresence = machinePresence ?? INITIAL_MACHINE_PRESENCE_STATE;

  const [noteText, setNoteText] = useState(() => buildInitialShareComposerText(payload));
  const [keptFiles, setKeptFiles] = useState<IncomingShareFileItem[]>(() => payload.files);
  const [keptIndividualPayloads, setKeptIndividualPayloads] = useState<IncomingSharePayload[]>(
    () => (Array.isArray(payload.individual_payloads) ? payload.individual_payloads : [])
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [brokenThumbIds, setBrokenThumbIds] = useState<Record<string, boolean>>({});
  const allCandidates = useMemo(
    () =>
      buildShareTargetCandidates({
        entities,
        customAliases,
        resolvedTitles,
        pinnedEntities,
        query: "",
        pureSocialMode,
      }),
    [entities, customAliases, resolvedTitles, pinnedEntities, pureSocialMode]
  );
  const [selectedEntityId, setSelectedEntityId] = useState<string>(() =>
    pickDefaultShareTargetEntityId({
      candidates: allCandidates,
      mode: isForward ? "forward" : "share",
      defaultTargetEntityId,
      sourceEntityId,
    })
  );
  const [busyMode, setBusyMode] = useState<"send" | "fill" | null>(null);
  const [sharingFileIds, setSharingFileIds] = useState<Set<string>>(() => new Set());
  const [infoTip, setInfoTip] = useState<string | null>(null);
  const [progressLabel, setProgressLabel] = useState("");
  const [uploadProgress, setUploadProgress] = useState<UploadProgressSnapshot | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeBatchIdRef = useRef(payload.batch_id);
  activeBatchIdRef.current = payload.batch_id;
  const isIndividualBatchRef = useRef(isIndividualBatch);
  isIndividualBatchRef.current = isIndividualBatch;
  const userPickedTargetRef = useRef(false);
  const busyModeRef = useRef(busyMode);
  busyModeRef.current = busyMode;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const abortControllerRef = useRef<AbortController | null>(null);
  const sendStageRef = useRef<"upload" | "dispatch" | null>(null);
  const userCancelledRef = useRef(false);
  const activeRunSeqRef = useRef(0);
  const dispatchDismissTimerRef = useRef<number | null>(null);

  const clearDispatchDismissTimer = useCallback(() => {
    if (dispatchDismissTimerRef.current !== null) {
      window.clearTimeout(dispatchDismissTimerRef.current);
      dispatchDismissTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearDispatchDismissTimer();
    activeRunSeqRef.current += 1;
    if (abortControllerRef.current && sendStageRef.current !== "dispatch") {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = null;
    sendStageRef.current = null;
    userCancelledRef.current = false;
    userPickedTargetRef.current = false;
    setNoteText(buildInitialShareComposerText(payload));
    setKeptFiles(payload.files);
    setKeptIndividualPayloads(
      Array.isArray(payload.individual_payloads) ? payload.individual_payloads : []
    );
    setSearchQuery("");
    setBrokenThumbIds({});
    setErrorMsg(null);
    setInfoTip(null);
    setSharingFileIds(new Set());
    setProgressLabel("");
    setUploadProgress(null);
    setBusyMode(null);
    setSelectedEntityId(
      pickDefaultShareTargetEntityId({
        candidates: allCandidates,
        mode: payload.mode === "forward" ? "forward" : "share",
        defaultTargetEntityId,
        sourceEntityId: payload.source_entity_id || null,
      })
    );
    // Intentionally reset selection and busy state whenever a new batch payload arrives
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload.batch_id, payload]);

  useEffect(() => {
    return () => {
      activeBatchIdRef.current = "";
      clearDispatchDismissTimer();
      activeRunSeqRef.current += 1;
      if (abortControllerRef.current && sendStageRef.current !== "dispatch") {
        abortControllerRef.current.abort();
      }
      abortControllerRef.current = null;
      sendStageRef.current = null;
    };
  }, [clearDispatchDismissTimer]);

  const handleCancelOrDismiss = useCallback(() => {
    const batchId = activeBatchIdRef.current;
    if (!busyModeRef.current) {
      clearDispatchDismissTimer();
      onCloseRef.current(batchId);
      return;
    }

    if (sendStageRef.current === "dispatch" && !isIndividualBatchRef.current) {
      const dispatchNotice = selectedTargetIsFriendRef.current
        ? "好友消息正在后台发出，可在聊天页查看结果"
        : "消息可能已发出，已交由待发箱跟踪";
      activeRunSeqRef.current += 1;
      sendStageRef.current = null;
      setBusyMode(null);
      setProgressLabel("");
      setUploadProgress(null);
      setErrorMsg(null);
      if (onToastRef.current) {
        onToastRef.current(dispatchNotice);
        clearDispatchDismissTimer();
        onCloseRef.current(batchId);
        return;
      }
      setInfoTip(dispatchNotice);
      clearDispatchDismissTimer();
      dispatchDismissTimerRef.current = window.setTimeout(() => {
        dispatchDismissTimerRef.current = null;
        if (activeBatchIdRef.current === batchId) {
          onCloseRef.current(batchId);
        }
      }, 750);
      return;
    }

    // Upload, composer-fill, or multi-item individual batch: abort in-flight work immediately
    // so subsequent items are never silently sent in the background.
    activeRunSeqRef.current += 1;
    userCancelledRef.current = true;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    sendStageRef.current = null;
    setBusyMode(null);
    setProgressLabel("");
    setUploadProgress(null);
    setErrorMsg(null);
    setInfoTip(
      isIndividualBatchRef.current
        ? "已中止剩余逐条操作，已完成的条目已自动移除"
        : "已取消当前上传，可改选目标或重新提交"
    );
  }, [clearDispatchDismissTimer]);

  // If cold-start directory loaded asynchronously after modal opened, auto-skip sourceEntityId once other targets arrive
  useEffect(() => {
    if (userPickedTargetRef.current || !isForward || !sourceEntityId) return;
    if (selectedEntityId !== sourceEntityId) return;
    const firstOther = allCandidates.find((c) => c.entity_id !== sourceEntityId);
    if (firstOther) {
      setSelectedEntityId(firstOther.entity_id);
    }
  }, [allCandidates, isForward, selectedEntityId, sourceEntityId]);

  // Register Android back button / edge-swipe handler (priority 85, between UpdateModal 80 and AdbAuthModal 90)
  useEffect(() => {
    return registerCatLinkBackHandler(() => {
      handleCancelOrDismiss();
      return true;
    }, 85);
  }, [handleCancelOrDismiss]);

  // Desktop Escape key dismissal / safe cancel
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(85)) return;
      e.preventDefault();
      e.stopPropagation();
      handleCancelOrDismiss();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCancelOrDismiss]);

  const candidates = useMemo(
    () =>
      buildShareTargetCandidates({
        entities,
        customAliases,
        resolvedTitles,
        pinnedEntities,
        query: searchQuery,
        pureSocialMode,
      }),
    [entities, customAliases, resolvedTitles, pinnedEntities, searchQuery, pureSocialMode]
  );

  useEffect(() => {
    if (candidates.length > 0 && !candidates.some((c) => c.entity_id === selectedEntityId)) {
      setSelectedEntityId(candidates[0].entity_id);
    }
  }, [candidates, selectedEntityId]);

  const totalBytes = useMemo(() => {
    if (isIndividualBatch) {
      return keptIndividualPayloads.reduce(
        (sum, p) => sum + p.files.reduce((acc, f) => acc + (f.size_bytes || 0), 0),
        0
      );
    }
    return keptFiles.reduce((acc, f) => acc + (f.size_bytes || 0), 0);
  }, [isIndividualBatch, keptFiles, keptIndividualPayloads]);

  const totalIndividualFiles = useMemo(
    () => keptIndividualPayloads.reduce((sum, p) => sum + p.files.length, 0),
    [keptIndividualPayloads]
  );

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.entity_id === selectedEntityId) || null,
    [candidates, selectedEntityId]
  );

  const selectedAvailability = useMemo<TargetAvailability | null>(() => {
    if (!selectedCandidate) return null;
    return evaluateTargetAvailability({
      entityId: selectedCandidate.entity_id,
      entity: selectedCandidate.entity,
      connected,
      socialConnected,
      isAndroidNativeSocial: detectPlatform() === "android",
      pureSocialMode,
      presence: effectivePresence,
      machineNames,
    });
  }, [selectedCandidate, connected, socialConnected, pureSocialMode, effectivePresence, machineNames]);

  const selectedTargetIsFriend = selectedCandidate?.kind === "friend";
  const selectedTargetIsFriendRef = useRef(selectedTargetIsFriend);
  selectedTargetIsFriendRef.current = selectedTargetIsFriend;
  const allDesktopsOfflineOrDisconnected =
    !connected || (effectivePresence.known && effectivePresence.onlineMachines.length === 0);
  const effectiveFilesForRemoteCheck = useMemo(
    () =>
      isIndividualBatch
        ? keptIndividualPayloads.flatMap((p) => p.files)
        : keptFiles,
    [isIndividualBatch, keptFiles, keptIndividualPayloads]
  );
  const effectiveMaxChunkBytes = Math.max(FRIEND_MAX_UPLOAD_BYTES, maxChunkedUploadBytes);
  const oversizedFriendFiles = useMemo(
    () => effectiveFilesForRemoteCheck.filter((f) => f.size_bytes > FRIEND_MAX_UPLOAD_BYTES),
    [effectiveFilesForRemoteCheck]
  );
  const oversizedGlobalFiles = useMemo(
    () => effectiveFilesForRemoteCheck.filter((f) => f.size_bytes > effectiveMaxChunkBytes),
    [effectiveFilesForRemoteCheck, effectiveMaxChunkBytes]
  );
  const hasLargeChunkedFiles = useMemo(
    () => effectiveFilesForRemoteCheck.some((f) => f.size_bytes > CHUNKED_UPLOAD_THRESHOLD_BYTES),
    [effectiveFilesForRemoteCheck]
  );
  const remoteForwardUnavailable = Boolean(
    isForward &&
      effectiveFilesForRemoteCheck.length > 0 &&
      effectiveFilesForRemoteCheck.some(isRemoteOnlyForwardFile) &&
      allDesktopsOfflineOrDisconnected
  );
  const willQueueOfflineOutbox = Boolean(
    !selectedTargetIsFriend &&
      selectedAvailability?.shouldQueueOutbox &&
      !remoteForwardUnavailable
  );
  const willUseBackgroundOutbox = useMemo(
    () =>
      !willQueueOfflineOutbox &&
      !remoteForwardUnavailable &&
      shouldUseBackgroundOutboxForShare({
        targetIsFriend: selectedTargetIsFriend,
        targetEntityId: selectedCandidate?.entity_id,
        files: keptFiles,
        individualPayloads: isIndividualBatch ? keptIndividualPayloads : undefined,
      }),
    [
      willQueueOfflineOutbox,
      remoteForwardUnavailable,
      selectedTargetIsFriend,
      selectedCandidate?.entity_id,
      keptFiles,
      isIndividualBatch,
      keptIndividualPayloads,
    ]
  );

  const hasContentToSend = isIndividualBatch
    ? keptIndividualPayloads.length > 0
    : keptFiles.length > 0 || noteText.trim().length > 0;
  const canSubmit = Boolean(selectedCandidate && hasContentToSend && !busyMode);
  const textExceedsDraftLimit = !isIndividualBatch && noteText.trim().length > MAX_COMPOSER_DRAFT_CHARS;

  const handleAction = async (mode: "send" | "fill") => {
    if (!canSubmit || !selectedCandidate) return;
    const targetEntityId = selectedCandidate.entity_id;
    const batchId = payload.batch_id;
    const trimmedText = noteText.trim();

    const targetIsFriend = selectedCandidate.kind === "friend";
    const friendConnected = Boolean(selectedAvailability?.canSendOnline);

    if (targetIsFriend && oversizedFriendFiles.length > 0) {
      const first = oversizedFriendFiles[0];
      setErrorMsg(
        `好友端到端加密单文件上限 32 MiB，「${first.name}」（${formatBytes(first.size_bytes)}）超出限额，请改发至文件传输助手或先移除超大文件`
      );
      return;
    }

    if (!targetIsFriend && oversizedGlobalFiles.length > 0) {
      const first = oversizedGlobalFiles[0];
      setErrorMsg(
        `单个文件上限 ${formatBytes(effectiveMaxChunkBytes)}，「${first.name}」（${formatBytes(first.size_bytes)}）超出限额`
      );
      return;
    }

    if (mode === "send" && targetIsFriend && !friendConnected) {
      setErrorMsg("当前尚未连接到好友加密通道，请稍候重连后再试");
      return;
    }

    if (mode === "send" && remoteForwardUnavailable) {
      setErrorMsg("电脑均离线，无法转发未缓存的远端文件");
      return;
    }

    let settledUnitsInRun = 0;
    const handleUnitSettled = (unitBatchId: string) => {
      if (activeBatchIdRef.current !== batchId) return;
      settledUnitsInRun += 1;
      setKeptIndividualPayloads((prev) =>
        prev.filter((item) => item.batch_id !== unitBatchId)
      );
    };

    const shouldEnqueueBackgroundOnline = Boolean(
      mode === "send" &&
        !targetIsFriend &&
        !selectedAvailability?.shouldQueueOutbox &&
        !remoteForwardUnavailable &&
        shouldUseBackgroundOutboxForShare({
          targetIsFriend,
          targetEntityId,
          files: keptFiles,
          individualPayloads: isIndividualBatch ? keptIndividualPayloads : undefined,
        })
    );

    if (
      mode === "send" &&
      !targetIsFriend &&
      (selectedAvailability?.shouldQueueOutbox || shouldEnqueueBackgroundOnline)
    ) {
      const isBackgroundOnlineMode = !selectedAvailability?.shouldQueueOutbox && shouldEnqueueBackgroundOnline;
      if (!onEnqueueOfflineShare) {
        if (!connected && !isBackgroundOnlineMode) {
          setErrorMsg(
            effectiveFilesForRemoteCheck.length > 0
              ? "当前尚未连接到猫猫连线网关，请稍候连线恢复后重试"
              : "当前尚未连接到猫猫连线网关，请稍候恢复后重试，或点「填入输入框」暂存文字草稿"
          );
          return;
        }
      } else {
        const runSeq = activeRunSeqRef.current + 1;
        activeRunSeqRef.current = runSeq;
        const offlineController = new AbortController();
        abortControllerRef.current = offlineController;
        userCancelledRef.current = false;
        setBusyMode("send");
        setErrorMsg(null);
        setInfoTip(null);
        setProgressLabel(isBackgroundOnlineMode ? "正在加入后台上传..." : "正在暂存待发...");
        sendStageRef.current = "upload";
        try {
          await onEnqueueOfflineShare({
            batchId,
            targetEntityId,
            text: trimmedText,
            files: keptFiles,
            isForward,
            backgroundUpload: isBackgroundOnlineMode,
            ...(isIndividualBatch
              ? { individualPayloads: keptIndividualPayloads, onUnitSettled: handleUnitSettled }
              : {}),
            onProgress: (lbl) => {
              if (runSeq !== activeRunSeqRef.current || activeBatchIdRef.current !== batchId) return;
              setProgressLabel(lbl);
            },
            signal: offlineController.signal,
          });
        } catch (err) {
          if (runSeq !== activeRunSeqRef.current || activeBatchIdRef.current !== batchId) return;
          if (isAbortLikeError(err) || userCancelledRef.current) {
            return;
          }
          const rawMsg =
            err instanceof Error
              ? err.message
              : isBackgroundOnlineMode
                ? "加入后台上传失败，请重试"
                : "暂存待发失败，请重试";
          setErrorMsg(
            isIndividualBatch && settledUnitsInRun > 0
              ? `已成功暂存前 ${settledUnitsInRun} 条，第 ${settledUnitsInRun + 1} 条失败：${rawMsg}（点击按钮将仅重试剩余项）`
              : rawMsg
          );
        } finally {
          if (abortControllerRef.current === offlineController) {
            abortControllerRef.current = null;
          }
          if (runSeq === activeRunSeqRef.current) {
            sendStageRef.current = null;
            if (activeBatchIdRef.current === batchId) {
              setBusyMode(null);
              setProgressLabel("");
            }
          }
        }
        return;
      }
    }

    if (mode === "fill" && keptFiles.length > 0) {
      const targetReadyForFill = targetIsFriend
        ? friendConnected
        : !remoteForwardUnavailable;
      if (!targetReadyForFill) {
        setErrorMsg(
          remoteForwardUnavailable
            ? "电脑均离线，无法转发未缓存的远端文件"
            : "带附件填入输入框需先准备好发送通道，当前未连线，请稍候连线恢复后重试"
        );
        return;
      }
    }

    const runSeq = activeRunSeqRef.current + 1;
    activeRunSeqRef.current = runSeq;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    userCancelledRef.current = false;
    sendStageRef.current =
      mode === "send"
        ? effectiveFilesForRemoteCheck.length > 0
          ? "upload"
          : "dispatch"
        : "upload";

    setBusyMode(mode);
    setErrorMsg(null);
    setInfoTip(null);
    setUploadProgress(null);
    setProgressLabel(
      mode === "send"
        ? isForward
          ? "正在准备转发..."
          : "正在准备分享内容..."
        : "正在载入目标输入框..."
    );
    try {
      const guardedProgress = (label: string) => {
        if (runSeq !== activeRunSeqRef.current || activeBatchIdRef.current !== batchId) return;
        setProgressLabel(label);
        if (mode === "send") {
          if (/(?:上传|读取|准备|下载|拉取)/.test(label) && sendStageRef.current !== "dispatch") {
            sendStageRef.current = "upload";
          } else if (/(?:发送|转发|投递|提交)/.test(label)) {
            sendStageRef.current = "dispatch";
          }
        }
      };
      const guardedUploadProgress = (snap: UploadProgressSnapshot | null) => {
        if (runSeq !== activeRunSeqRef.current || activeBatchIdRef.current !== batchId) return;
        setUploadProgress(snap);
        if (
          mode === "send" &&
          snap &&
          (snap.phase === "init" || snap.phase === "uploading" || snap.phase === "completing") &&
          sendStageRef.current !== "dispatch"
        ) {
          sendStageRef.current = "upload";
        }
      };
      const guardedStageChange = (stage: "upload" | "dispatch") => {
        if (runSeq !== activeRunSeqRef.current || activeBatchIdRef.current !== batchId) return;
        sendStageRef.current = stage;
        if (stage === "dispatch") {
          setUploadProgress(null);
        }
      };
      if (mode === "send") {
        await onSendDirect({
          batchId,
          targetEntityId,
          text: trimmedText,
          files: keptFiles,
          ...(isIndividualBatch
            ? { individualPayloads: keptIndividualPayloads, onUnitSettled: handleUnitSettled }
            : {}),
          onProgress: guardedProgress,
          onUploadProgress: guardedUploadProgress,
          signal: controller.signal,
          onStageChange: guardedStageChange,
        });
      } else {
        await onFillToComposer({
          batchId,
          targetEntityId,
          text: trimmedText,
          files: keptFiles,
          onProgress: guardedProgress,
          onUploadProgress: guardedUploadProgress,
          signal: controller.signal,
        });
      }
    } catch (err) {
      if (runSeq !== activeRunSeqRef.current || activeBatchIdRef.current !== batchId) return;
      if (userCancelledRef.current || isAbortLikeError(err)) {
        return;
      }
      const msg =
        err instanceof Error
          ? err.message
          : isForward
            ? "转发失败，请重试"
            : "分享发送失败，请重试";
      setErrorMsg(
        isIndividualBatch && settledUnitsInRun > 0
          ? `已成功发出前 ${settledUnitsInRun} 条，第 ${settledUnitsInRun + 1} 条失败：${msg}（点击按钮将仅重试剩余项）`
          : msg
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (runSeq === activeRunSeqRef.current) {
        sendStageRef.current = null;
        if (activeBatchIdRef.current === batchId) {
          setBusyMode(null);
          setProgressLabel("");
          setUploadProgress(null);
        }
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-[95] flex items-end sm:items-center justify-center px-0 sm:px-4"
      style={{
        paddingTop: "max(10px, var(--safe-top, 0px))",
        background: "rgba(9, 13, 24, 0.56)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={isForward ? "转发到其他对话" : "分享到猫猫连线"}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busyMode) onClose(payload.batch_id);
      }}
    >
      <div
        className="anim-pop glass-panel w-full sm:max-w-[460px] max-h-[86dvh] sm:max-h-[82vh] flex flex-col rounded-t-[24px] sm:rounded-[22px] overflow-hidden shadow-2xl"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.96)",
          border: "1px solid var(--border-color)",
          color: "var(--text-primary)",
          paddingBottom: "max(12px, var(--safe-bottom, 0px))",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mobile grab pill */}
        <div className="shrink-0 flex justify-center pt-2 pb-1 sm:hidden">
          <div
            className="w-9 h-1 rounded-full opacity-40"
            style={{ background: "var(--text-muted)" }}
          />
        </div>

        {/* Header */}
        <div
          className="shrink-0 flex items-center justify-between px-4 py-3 border-b"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className="w-8 h-8 rounded-xl flex items-center justify-center shrink-0"
              style={{
                background: isForward ? "rgba(18, 184, 134, 0.16)" : "var(--accent-soft)",
                color: isForward ? "var(--ok)" : "var(--accent-strong)",
              }}
            >
              {isForward ? <Forward className="w-4 h-4" /> : <Share2 className="w-4 h-4" />}
            </div>
            <div className="min-w-0">
              <div className="text-[15px] font-semibold truncate">
                {isIndividualBatch
                  ? "逐条转发到其他对话"
                  : isForward
                    ? "转发到其他对话"
                    : "分享到猫猫连线"}
              </div>
              <div className="text-[11px] truncate" style={{ color: "var(--text-secondary)" }}>
                {isIndividualBatch
                  ? `共 ${keptIndividualPayloads.length} 条消息${
                      totalIndividualFiles > 0 ? ` · 含 ${totalIndividualFiles} 个文件` : ""
                    }${totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : ""}`
                  : keptFiles.length > 0
                    ? `${keptFiles.length} 个文件${totalBytes > 0 ? ` · 共 ${formatBytes(totalBytes)}` : ""}`
                    : isForward
                      ? "转发消息文字"
                      : "分享文本与链接"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={handleCancelOrDismiss}
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-opacity hover:opacity-80 cursor-pointer"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.85)",
              color: "var(--text-secondary)",
            }}
            aria-label={busyMode ? "取消当前操作" : isForward ? "取消转发" : "取消分享"}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Single unified scrollable body (avoids nested scroll hijacking on 360px phones + IME) */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 py-3 space-y-3">
          {/* Skipped reasons warning */}
          {payload.skipped_reasons.length > 0 && (
            <div
              className="rounded-xl px-3 py-2 text-[12px] flex items-start gap-2 border"
              style={{
                background: "rgba(229, 153, 24, 0.12)",
                borderColor: "rgba(229, 153, 24, 0.34)",
                color: "var(--warn)",
              }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="min-w-0 space-y-0.5">
                {payload.skipped_reasons.map((reason, idx) => (
                  <div key={idx} className="break-words leading-snug">
                    {reason}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Individual multi-message forward preview list */}
          {isIndividualBatch && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                将按时间顺序逐条转发以下 {keptIndividualPayloads.length} 条消息（点 × 可剔除单条）
              </div>
              {keptIndividualPayloads.length === 0 ? (
                <div
                  className="rounded-xl px-3 py-3 text-[12px] text-center border"
                  style={{
                    background: "rgba(var(--surface-rgb), 0.65)",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }}
                >
                  已剔除全部待转发消息，可关闭弹窗后重新多选
                </div>
              ) : (
              <div className="flex flex-col gap-1.5 max-h-[190px] overflow-y-auto pr-0.5">
                {keptIndividualPayloads.map((sub, idx) => {
                  const previewLine =
                    sub.text.trim().replace(/\s+/g, " ") ||
                    (sub.files.length > 0
                      ? sub.files.length === 1
                        ? `[附件] ${sub.files[0].name}`
                        : `[${sub.files.length} 个附件] ${sub.files[0].name}`
                      : "[消息]");
                  return (
                    <div
                      key={sub.batch_id}
                      className="flex items-center gap-2 rounded-xl px-2.5 py-2 border min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.72)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      <span
                        className="px-1.5 py-0.5 rounded-md text-[10px] font-semibold shrink-0 tabular-nums"
                        style={{
                          background: "var(--accent-soft)",
                          color: "var(--accent-strong)",
                        }}
                      >
                        #{idx + 1}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="text-[12.5px] font-medium truncate">{previewLine}</div>
                        {sub.files.length > 0 && sub.text.trim() && (
                          <div className="text-[10.5px] truncate" style={{ color: "var(--text-muted)" }}>
                            附带 {sub.files.length} 个文件：{sub.files.map((f) => f.name).slice(0, 2).join("、")}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={Boolean(busyMode)}
                        onClick={() =>
                          setKeptIndividualPayloads((prev) =>
                            prev.filter((item) => item.batch_id !== sub.batch_id)
                          )
                        }
                        className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 opacity-70 hover:opacity-100 disabled:opacity-35 cursor-pointer"
                        style={{ color: "var(--text-secondary)" }}
                        aria-label={`移除第 ${idx + 1} 条消息`}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
              )}
            </div>
          )}

          {/* Shared / forwarded files preview */}
          {!isIndividualBatch && keptFiles.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-medium" style={{ color: "var(--text-secondary)" }}>
                {isForward
                  ? onShareFileExternal
                    ? isDesktop
                      ? "待转发文件（点文件夹图标可保存并定位发往外部，点 × 可剔除）"
                      : "待转发文件（点分享图标可转发给微信/QQ等应用，点 × 可剔除）"
                    : "待转发文件（点击 × 可剔除）"
                  : "待分享文件（点击 × 可剔除）"}
              </div>
              <div className="flex flex-col gap-1.5">
                {keptFiles.map((file) => {
                  const thumbUrl = file.is_image
                    ? resolvePreviewUrl?.(file) ?? (file.url.startsWith("/api/") ? null : file.url)
                    : null;
                  const showThumbImg = Boolean(thumbUrl && !brokenThumbIds[file.id]);
                  const canShareExternal = Boolean(
                    isForward &&
                      onShareFileExternal &&
                      !file.url.startsWith("/shared-inbox/") &&
                      !file.url.startsWith("https://appassets.androidplatform.net/shared-inbox/")
                  );
                  const isSharingThis = sharingFileIds.has(file.id);
                  return (
                    <div
                      key={file.id}
                      className="flex items-center gap-2 rounded-xl px-2.5 py-2 border min-w-0"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.72)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      {showThumbImg && thumbUrl ? (
                        <img
                          src={thumbUrl}
                          alt={file.name}
                          decoding="async"
                          loading="lazy"
                          onError={() =>
                            setBrokenThumbIds((prev) =>
                              prev[file.id] ? prev : { ...prev, [file.id]: true }
                            )
                          }
                          className="w-9 h-9 rounded-lg object-cover shrink-0"
                          style={{ background: "rgba(var(--surface-muted-rgb), 0.9)" }}
                        />
                      ) : (
                        <div
                          className="w-9 h-9 rounded-lg flex items-center justify-center shrink-0"
                          style={{ background: "rgba(var(--surface-muted-rgb), 0.85)" }}
                        >
                          {renderFileKindIcon(file)}
                        </div>
                      )}
                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] font-medium truncate">{file.name}</div>
                        <div className="text-[11px] truncate" style={{ color: "var(--text-muted)" }}>
                          {file.size_bytes > 0
                            ? `${formatBytes(file.size_bytes)} · ${file.mime_type}`
                            : file.mime_type}
                        </div>
                      </div>
                      {canShareExternal && onShareFileExternal && (
                        <button
                          type="button"
                          disabled={Boolean(busyMode) || isSharingThis}
                          onClick={() => {
                            const batchId = payload.batch_id;
                            setSharingFileIds((prev) => {
                              const next = new Set(prev);
                              next.add(file.id);
                              return next;
                            });
                            setErrorMsg(null);
                            setInfoTip(
                              isDesktop
                                ? `正在后台准备并定位：${file.name}（可随时关闭此窗口）`
                                : `正在后台准备外部分享：${file.name}（可随时关闭此窗口）`
                            );
                            void onShareFileExternal(file)
                              .then((res) => {
                                if (activeBatchIdRef.current !== batchId) {
                                  if (res.ok) {
                                    onToastRef.current?.(
                                      res.message ||
                                        (isDesktop ? `已保存并定位：${file.name}` : `正在调起外部应用转发：${file.name}`)
                                    );
                                  } else {
                                    onToastRef.current?.(res.error || `外部转发「${file.name}」失败`);
                                  }
                                  return;
                                }
                                if (res.ok) {
                                  setInfoTip(
                                    res.message ||
                                      (isDesktop ? `已保存并定位：${file.name}` : `正在调起外部应用转发：${file.name}`)
                                  );
                                } else {
                                  setErrorMsg(res.error || "外部转发失败，请重试");
                                }
                              })
                              .catch((err) => {
                                const msg = err instanceof Error ? err.message : "外部转发失败，请重试";
                                if (activeBatchIdRef.current !== batchId) {
                                  onToastRef.current?.(msg);
                                  return;
                                }
                                setErrorMsg(msg);
                              })
                              .finally(() => {
                                if (activeBatchIdRef.current === batchId) {
                                  setSharingFileIds((prev) => {
                                    if (!prev.has(file.id)) return prev;
                                    const next = new Set(prev);
                                    next.delete(file.id);
                                    return next;
                                  });
                                }
                              });
                          }}
                          className="spring-btn h-7 px-2 rounded-lg flex items-center gap-1 shrink-0 text-[11px] font-medium disabled:opacity-40 cursor-pointer"
                          style={{
                            background: "rgba(245, 158, 11, 0.16)",
                            border: "1px solid rgba(245, 158, 11, 0.30)",
                            color: "#d97706",
                          }}
                          title={
                            isDesktop
                              ? `保存并打开「${file.name}」位置（拖给 QQ / 微信等外部应用）`
                              : `直接分享「${file.name}」到微信 / QQ 等外部应用`
                          }
                          aria-label={isDesktop ? `打开位置：${file.name}` : `分享到外部：${file.name}`}
                        >
                          {isSharingThis ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                          ) : isDesktop ? (
                            <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <Share2 className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span className="hidden sm:inline">{isDesktop ? "打开位置" : "分享外部"}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={Boolean(busyMode)}
                        onClick={() =>
                          setKeptFiles((prev) => prev.filter((item) => item.id !== file.id))
                        }
                        className="w-7 h-7 rounded-lg flex items-center justify-center shrink-0 opacity-70 hover:opacity-100 disabled:opacity-35 cursor-pointer"
                        style={{ color: "var(--text-secondary)" }}
                        aria-label={`移除 ${file.name}`}
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Optional note / shared text editor (omitted in sequential individual-message mode) */}
          {!isIndividualBatch && (
            <div className="space-y-1">
              <textarea
                value={noteText}
                disabled={Boolean(busyMode)}
                onChange={(e) => setNoteText(e.target.value)}
                rows={keptFiles.length > 0 ? 2 : 3}
                placeholder={
                  keptFiles.length > 0
                    ? isForward
                      ? "附带一句转发说明（可选，留空直接转发文件）..."
                      : "附带一句说明（可选，留空也可直接发送文件）..."
                    : isForward
                      ? "编辑要转发的消息文字..."
                      : "编辑要发送的分享文字或链接..."
                }
                className="w-full rounded-xl px-3 py-2 text-[13px] resize-none outline-none border"
                style={{
                  background: "rgba(var(--surface-rgb), 0.78)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--text-primary)",
                }}
              />
              {textExceedsDraftLimit && (
                <div className="text-[11px] px-1" style={{ color: "var(--warn)" }}>
                  文本较长（{noteText.trim().length} 字）：点「立即发送」可完整发出，点「填入输入框」草稿仅保留前 {MAX_COMPOSER_DRAFT_CHARS} 字。
                </div>
              )}
            </div>
          )}

          {/* Target search & list */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[12px] font-medium" style={{ color: "var(--text-secondary)" }}>
                {isForward ? "选择转发目标" : "选择发送目标"}
              </div>
              {selectedCandidate && (
                <div
                  className="text-[11px] font-medium truncate max-w-[60%]"
                  style={{ color: "var(--accent-strong)" }}
                >
                  已选：{selectedCandidate.title}
                </div>
              )}
            </div>

            <div
              className="flex items-center gap-2 rounded-xl px-3 py-2 border"
              style={{
                background: "rgba(var(--surface-rgb), 0.78)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <Search className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--text-muted)" }} />
              <input
                type="text"
                value={searchQuery}
                disabled={Boolean(busyMode)}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜对话、备注、交流板或文件传输助手..."
                className="flex-1 min-w-0 bg-transparent text-[13px] outline-none"
                style={{ color: "var(--text-primary)" }}
              />
              {searchQuery && (
                <button
                  type="button"
                  disabled={Boolean(busyMode)}
                  onClick={() => setSearchQuery("")}
                  className="opacity-65 hover:opacity-100 disabled:opacity-35 cursor-pointer"
                  style={{ color: "var(--text-secondary)" }}
                  aria-label="清空搜索"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="space-y-1.5">
              {candidates.length === 0 ? (
                <div
                  className="text-center py-5 text-[12px] rounded-xl border"
                  style={{
                    color: "var(--text-muted)",
                    background: "rgba(var(--surface-rgb), 0.55)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  未找到匹配的对话或交流板
                </div>
              ) : (
                candidates.map((cand) => {
                  const selected = cand.entity_id === selectedEntityId;
                  const candAvailability = evaluateTargetAvailability({
                    entityId: cand.entity_id,
                    entity: cand.entity,
                    connected,
                    socialConnected,
                    isAndroidNativeSocial: detectPlatform() === "android",
                    pureSocialMode,
                    presence: effectivePresence,
                    machineNames,
                  });
                  const statusBadge = getCandidateStatusBadge(candAvailability, machineNames);
                  return (
                    <button
                      key={cand.entity_id}
                      type="button"
                      disabled={Boolean(busyMode)}
                      onClick={() => {
                        userPickedTargetRef.current = true;
                        setSelectedEntityId(cand.entity_id);
                      }}
                      className="w-full text-left flex items-center gap-2.5 rounded-xl px-3 py-2.5 border transition-colors cursor-pointer disabled:opacity-60"
                      style={{
                        background: selected
                          ? "var(--accent-soft)"
                          : "rgba(var(--surface-rgb), 0.68)",
                        borderColor: selected
                          ? "var(--accent)"
                          : "var(--border-subtle)",
                      }}
                    >
                      <div
                        className="w-8 h-8 rounded-full flex items-center justify-center shrink-0"
                        style={{
                          background:
                            cand.kind === "transfer"
                              ? "rgba(18, 184, 134, 0.16)"
                              : cand.kind === "friend"
                                ? "rgba(16, 185, 129, 0.16)"
                                : cand.kind === "board"
                                  ? "rgba(168, 85, 247, 0.16)"
                                  : "var(--accent-soft)",
                          color:
                            cand.kind === "transfer" || cand.kind === "friend"
                              ? "var(--ok)"
                              : cand.kind === "board"
                                ? "#a855f7"
                                : "var(--accent-strong)",
                        }}
                      >
                        {cand.kind === "transfer" ? (
                          <Smartphone className="w-4 h-4" />
                        ) : cand.kind === "friend" ? (
                          <UserRound className="w-4 h-4" />
                        ) : cand.kind === "board" ? (
                          <Hash className="w-4 h-4" />
                        ) : (
                          <MessageSquare className="w-4 h-4" />
                        )}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[13px] font-medium truncate">{cand.title}</span>
                          {cand.is_pinned_quick && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0 font-medium"
                              style={{
                                background: "rgba(18, 184, 134, 0.16)",
                                color: "var(--ok)",
                              }}
                            >
                              快捷直传
                            </span>
                          )}
                          {isForward && sourceEntityId && cand.entity_id === sourceEntityId && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-full shrink-0 font-medium"
                              style={{
                                background: "rgba(var(--surface-muted-rgb), 0.9)",
                                color: "var(--text-muted)",
                              }}
                            >
                              当前对话
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className="text-[11px] truncate min-w-0"
                            style={{ color: "var(--text-muted)" }}
                          >
                            {cand.subtitle}
                          </span>
                          {statusBadge && (
                            <span
                              className="text-[10px] px-1.5 py-[0.5px] rounded-full shrink-0 font-medium whitespace-nowrap"
                              style={{
                                background: statusBadge.bg,
                                color: statusBadge.color,
                              }}
                            >
                              {statusBadge.label}
                            </span>
                          )}
                        </div>
                      </div>
                      <div
                        className="w-5 h-5 rounded-full flex items-center justify-center shrink-0 border"
                        style={{
                          background: selected ? "var(--accent)" : "transparent",
                          borderColor: selected ? "var(--accent)" : "var(--border-subtle)",
                          color: "var(--accent-text)",
                        }}
                      >
                        {selected && <Check className="w-3 h-3 stroke-[3]" />}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>

          {/* Large-file / friend-quota proactive guidance */}
          {selectedTargetIsFriend && oversizedFriendFiles.length > 0 ? (
            <div
              className="rounded-xl px-3 py-2 text-[12px] flex items-start gap-2 border min-w-0"
              style={{
                background: "rgba(229, 153, 24, 0.12)",
                borderColor: "rgba(229, 153, 24, 0.34)",
                color: "var(--warn)",
              }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="min-w-0 break-words leading-snug">
                好友端到端加密单文件上限 32 MiB：「{oversizedFriendFiles[0].name}」（
                {formatBytes(oversizedFriendFiles[0].size_bytes)}）
                {oversizedFriendFiles.length > 1
                  ? ` 等 ${oversizedFriendFiles.length} 个文件`
                  : ""}
                超出限额，建议改选「文件传输助手」或先移除超大文件。
              </div>
            </div>
          ) : !selectedTargetIsFriend && oversizedGlobalFiles.length > 0 ? (
            <div
              className="rounded-xl px-3 py-2 text-[12px] flex items-start gap-2 border min-w-0"
              style={{
                background: "rgba(229, 72, 77, 0.12)",
                borderColor: "rgba(229, 72, 77, 0.34)",
                color: "var(--danger)",
              }}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="min-w-0 break-words leading-snug">
                单个文件上限 {formatBytes(effectiveMaxChunkBytes)}：「{oversizedGlobalFiles[0].name}」（
                {formatBytes(oversizedGlobalFiles[0].size_bytes)}）超出限额，请先移除。
              </div>
            </div>
          ) : !selectedTargetIsFriend && hasLargeChunkedFiles ? (
            <div
              className="rounded-xl px-3 py-2 text-[12px] border min-w-0 leading-snug break-words"
              style={{
                background: "var(--accent-soft)",
                borderColor: "var(--border-subtle)",
                color: "var(--accent-strong)",
              }}
            >
              {willUseBackgroundOutbox
                ? "大文件将在后台并行分片上传，点击发送后自动关闭弹窗，可切走看消息或放后台，支持断点续传与实时进度。"
                : "大文件将自动并行分片流式传输，无需载入整份文件到内存，支持断点续传与实时进度。"}
            </div>
          ) : null}

          {/* Info tip */}
          {infoTip && !errorMsg && (
            <div
              className="rounded-xl px-3 py-2 text-[12px] border min-w-0 break-words [overflow-wrap:anywhere]"
              style={{
                background: "rgba(18, 184, 134, 0.12)",
                borderColor: "rgba(18, 184, 134, 0.34)",
                color: "var(--ok)",
              }}
            >
              {infoTip}
            </div>
          )}

          {/* Error message */}
          {errorMsg && (
            <div
              className="rounded-xl px-3 py-2 text-[12px] border min-w-0 break-words [overflow-wrap:anywhere]"
              style={{
                background: "rgba(229, 72, 77, 0.12)",
                borderColor: "rgba(229, 72, 77, 0.34)",
                color: "var(--danger)",
              }}
            >
              {errorMsg}
            </div>
          )}
        </div>

        {/* Live transfer progress bar (docked above footer so always visible on 360px phones) */}
        {busyMode && (uploadProgress || progressLabel) && (
          <div
            className="shrink-0 px-4 pt-2 pb-1.5 border-t space-y-1.5 min-w-0 overflow-hidden"
            style={{
              borderColor: "var(--border-subtle)",
              background: "rgba(var(--surface-rgb), 0.72)",
            }}
          >
            {uploadProgress ? (
              (() => {
                const pct =
                  uploadProgress.totalBytes > 0
                    ? Math.min(
                        100,
                        Math.max(
                          0,
                          Math.round(
                            (uploadProgress.uploadedBytes / uploadProgress.totalBytes) * 100
                          )
                        )
                      )
                    : uploadProgress.phase === "completing" || uploadProgress.phase === "done"
                      ? 100
                      : 0;
                const isLan =
                  uploadProgress.transport === "lan" || uploadProgress.transport === "direct";
                const transportLabel = formatUploadTransportBadge(
                  uploadProgress.transport,
                  uploadProgress.totalParts
                );
                const speedLabel =
                  uploadProgress.phase === "completing"
                    ? "校验合并中..."
                    : uploadProgress.phase === "init"
                      ? uploadProgress.totalParts > 1
                        ? "准备分片..."
                        : "准备上传..."
                      : formatUploadSpeed(uploadProgress.speedBps);
                const batchSuffix =
                  uploadProgress.fileCount && uploadProgress.fileCount > 1
                    ? `(${uploadProgress.fileIndex ?? 1}/${uploadProgress.fileCount})`
                    : "";
                return (
                  <>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin shrink-0"
                        style={{ color: isLan ? "var(--ok)" : "var(--accent-strong)" }}
                      />
                      <span className="text-[11.5px] font-medium truncate min-w-0 flex-1">
                        {uploadProgress.fileName}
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
                          isLan
                            ? { background: "rgba(18, 184, 134, 0.16)", color: "var(--ok)" }
                            : { background: "var(--accent-soft)", color: "var(--accent-strong)" }
                        }
                      >
                        {transportLabel}
                      </span>
                      <span
                        className="text-[11px] font-semibold tabular-nums shrink-0"
                        style={{ color: isLan ? "var(--ok)" : "var(--accent-strong)" }}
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
                          width: `${Math.max(pct, uploadProgress.phase === "init" ? 4 : 0)}%`,
                          background: isLan ? "var(--ok)" : "var(--accent)",
                        }}
                      />
                    </div>
                    <div
                      className="flex items-center justify-between gap-2 text-[10.5px] min-w-0"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      <span className="truncate min-w-0 tabular-nums">
                        {formatBytes(uploadProgress.uploadedBytes)} /{" "}
                        {formatBytes(uploadProgress.totalBytes)}
                        {uploadProgress.totalParts > 1
                          ? ` · ${uploadProgress.confirmedParts}/${uploadProgress.totalParts} 片`
                          : ""}
                      </span>
                      {speedLabel && (
                        <span className="shrink-0 tabular-nums font-medium">{speedLabel}</span>
                      )}
                    </div>
                  </>
                );
              })()
            ) : (
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-1.5 text-[11.5px] min-w-0">
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin shrink-0"
                    style={{ color: "var(--accent-strong)" }}
                  />
                  <span className="truncate min-w-0 flex-1">{progressLabel}</span>
                </div>
                <div
                  className="w-full h-1 rounded-full overflow-hidden"
                  style={{ background: "rgba(var(--surface-muted-rgb), 0.9)" }}
                >
                  <div
                    className="h-full w-2/5 rounded-full animate-pulse"
                    style={{ background: "var(--accent)" }}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Footer actions */}
        <div
          className="shrink-0 px-4 pt-2.5 pb-1 border-t flex items-center gap-2"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {busyMode ? (
            <button
              type="button"
              onClick={handleCancelOrDismiss}
              className="flex-1 min-w-0 h-10 rounded-xl px-3 text-[13px] font-medium flex items-center justify-center gap-1.5 border transition-opacity cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.86)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <X className="w-4 h-4 shrink-0" />
              <span className="truncate">取消</span>
            </button>
          ) : isIndividualBatch ? (
            <button
              type="button"
              onClick={handleCancelOrDismiss}
              className="flex-1 min-w-0 h-10 rounded-xl px-3 text-[13px] font-medium flex items-center justify-center gap-1.5 border transition-opacity cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.82)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <X className="w-4 h-4 shrink-0" />
              <span className="truncate">取消</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={!canSubmit}
              onClick={() => void handleAction("fill")}
              className="flex-1 min-w-0 h-10 rounded-xl px-3 text-[13px] font-medium flex items-center justify-center gap-1.5 border transition-opacity disabled:opacity-40 cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.82)",
                borderColor: "var(--border-subtle)",
                color: "var(--text-primary)",
              }}
            >
              <PencilLine className="w-4 h-4 shrink-0" />
              <span className="truncate">填入输入框</span>
            </button>
          )}
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleAction("send")}
            className="flex-[1.35] min-w-0 h-10 rounded-xl px-3 text-[13px] font-semibold flex items-center justify-center gap-1.5 transition-opacity disabled:opacity-40 cursor-pointer"
            style={
              willQueueOfflineOutbox && !busyMode
                ? {
                    background: "#d97706",
                    color: "#ffffff",
                  }
                : {
                    background: "var(--accent)",
                    color: "var(--accent-text)",
                  }
            }
          >
            {busyMode === "send" || busyMode === "fill" ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span className="truncate">
                  {progressLabel ||
                    (busyMode === "fill"
                      ? "载入中..."
                      : isForward
                        ? "转发中..."
                        : "发送中...")}
                </span>
              </>
            ) : willQueueOfflineOutbox ? (
              <>
                <Clock className="w-4 h-4 shrink-0" />
                <span className="truncate">
                  {isIndividualBatch ? `逐条暂存 (${keptIndividualPayloads.length})` : "暂存待发"}
                </span>
              </>
            ) : (
              <>
                {isForward ? <Forward className="w-4 h-4 shrink-0" /> : <Send className="w-4 h-4 shrink-0" />}
                <span className="truncate">
                  {isIndividualBatch
                    ? `逐条转发 (${keptIndividualPayloads.length})`
                    : isForward
                      ? "立即转发"
                      : "立即发送"}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
