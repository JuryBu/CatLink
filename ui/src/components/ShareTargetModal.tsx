import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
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
import type { DirectoryEntity } from "../api/types";
import { detectPlatform, registerCatLinkBackHandler } from "../api/platform";
import { formatBytes } from "../utils/themeSchedule";
import {
  buildInitialShareComposerText,
  buildShareTargetCandidates,
  pickDefaultShareTargetEntityId,
  type IncomingShareFileItem,
  type IncomingSharePayload,
} from "../utils/incomingShare";

const MAX_COMPOSER_DRAFT_CHARS = 8000;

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
  resolvePreviewUrl?: (file: IncomingShareFileItem) => string | null;
  onShareFileExternal?: (
    file: IncomingShareFileItem
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  onClose: (batchId: string) => void;
  onSendDirect: (params: {
    batchId: string;
    targetEntityId: string;
    text: string;
    files: IncomingShareFileItem[];
    onProgress?: (label: string) => void;
  }) => Promise<void>;
  onFillToComposer: (params: {
    batchId: string;
    targetEntityId: string;
    text: string;
    files: IncomingShareFileItem[];
    onProgress?: (label: string) => void;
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
  resolvePreviewUrl,
  onShareFileExternal,
  onClose,
  onSendDirect,
  onFillToComposer,
}) => {
  const isForward = payload.mode === "forward";
  const sourceEntityId = payload.source_entity_id || null;
  const platform = detectPlatform();
  const isDesktop = platform === "tauri";

  const [noteText, setNoteText] = useState(() => buildInitialShareComposerText(payload));
  const [keptFiles, setKeptFiles] = useState<IncomingShareFileItem[]>(() => payload.files);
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
  const [sharingFileId, setSharingFileId] = useState<string | null>(null);
  const [infoTip, setInfoTip] = useState<string | null>(null);
  const [progressLabel, setProgressLabel] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeBatchIdRef = useRef(payload.batch_id);
  activeBatchIdRef.current = payload.batch_id;
  const userPickedTargetRef = useRef(false);
  const busyModeRef = useRef(busyMode);
  busyModeRef.current = busyMode;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    userPickedTargetRef.current = false;
    setNoteText(buildInitialShareComposerText(payload));
    setKeptFiles(payload.files);
    setSearchQuery("");
    setBrokenThumbIds({});
    setErrorMsg(null);
    setInfoTip(null);
    setSharingFileId(null);
    setProgressLabel("");
    setBusyMode(null);
    setSelectedEntityId(
      pickDefaultShareTargetEntityId({
        candidates: allCandidates,
        mode: payload.mode === "forward" ? "forward" : "share",
        defaultTargetEntityId,
        sourceEntityId: payload.source_entity_id || null,
      })
    );
    // Intentionally reset selection only when a new batch payload arrives
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payload]);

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
      if (busyModeRef.current) {
        return true;
      }
      onCloseRef.current(activeBatchIdRef.current);
      return true;
    }, 85);
  }, []);

  // Desktop Escape key dismissal when idle
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!busyModeRef.current) {
          onCloseRef.current(activeBatchIdRef.current);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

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

  const totalBytes = useMemo(
    () => keptFiles.reduce((acc, f) => acc + (f.size_bytes || 0), 0),
    [keptFiles]
  );

  const selectedCandidate = useMemo(
    () => candidates.find((c) => c.entity_id === selectedEntityId) || null,
    [candidates, selectedEntityId]
  );

  const hasContentToSend = keptFiles.length > 0 || noteText.trim().length > 0;
  const canSubmit = Boolean(selectedCandidate && hasContentToSend && !busyMode);
  const textExceedsDraftLimit = noteText.trim().length > MAX_COMPOSER_DRAFT_CHARS;

  const handleAction = async (mode: "send" | "fill") => {
    if (!canSubmit || !selectedCandidate) return;
    const targetEntityId = selectedCandidate.entity_id;
    const batchId = payload.batch_id;
    const trimmedText = noteText.trim();

    const targetIsFriend = selectedCandidate.kind === "friend";
    const targetConnected = targetIsFriend ? (socialConnected || connected) : connected;

    if (mode === "send" && !targetConnected) {
      setErrorMsg(
        targetIsFriend
          ? "当前尚未连接到好友加密通道，请稍候重连后再试"
          : keptFiles.length > 0
            ? "当前尚未连接到猫猫连线网关，请稍候连线恢复后重试"
            : "当前尚未连接到猫猫连线网关，请稍候恢复后重试，或点「填入输入框」暂存文字草稿"
      );
      return;
    }
    if (mode === "fill" && keptFiles.length > 0 && !targetConnected) {
      setErrorMsg("带附件填入输入框需先准备好发送通道，当前未连线，请稍候连线恢复后重试");
      return;
    }

    setBusyMode(mode);
    setErrorMsg(null);
    setProgressLabel(
      mode === "send"
        ? isForward
          ? "正在准备转发..."
          : "正在准备分享内容..."
        : "正在载入目标输入框..."
    );
    try {
      const guardedProgress = (label: string) => {
        if (activeBatchIdRef.current === batchId) {
          setProgressLabel(label);
        }
      };
      if (mode === "send") {
        await onSendDirect({
          batchId,
          targetEntityId,
          text: trimmedText,
          files: keptFiles,
          onProgress: guardedProgress,
        });
      } else {
        await onFillToComposer({
          batchId,
          targetEntityId,
          text: trimmedText,
          files: keptFiles,
          onProgress: guardedProgress,
        });
      }
    } catch (err) {
      if (activeBatchIdRef.current !== batchId) return;
      const msg =
        err instanceof Error
          ? err.message
          : isForward
            ? "转发失败，请重试"
            : "分享发送失败，请重试";
      setErrorMsg(msg);
      setBusyMode(null);
      setProgressLabel("");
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
                {isForward ? "转发到其他对话" : "分享到猫猫连线"}
              </div>
              <div className="text-[11px] truncate" style={{ color: "var(--text-secondary)" }}>
                {keptFiles.length > 0
                  ? `${keptFiles.length} 个文件${totalBytes > 0 ? ` · 共 ${formatBytes(totalBytes)}` : ""}`
                  : isForward
                    ? "转发消息文字"
                    : "分享文本与链接"}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={Boolean(busyMode)}
            onClick={() => onClose(payload.batch_id)}
            className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-opacity hover:opacity-80 disabled:opacity-40 cursor-pointer"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.85)",
              color: "var(--text-secondary)",
            }}
            aria-label={isForward ? "取消转发" : "取消分享"}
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

          {/* Shared / forwarded files preview */}
          {keptFiles.length > 0 && (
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
                  const isSharingThis = sharingFileId === file.id;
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
                          disabled={Boolean(busyMode) || Boolean(sharingFileId)}
                          onClick={async () => {
                            const batchId = payload.batch_id;
                            setSharingFileId(file.id);
                            setErrorMsg(null);
                            setInfoTip(null);
                            try {
                              const res = await onShareFileExternal(file);
                              if (activeBatchIdRef.current !== batchId) return;
                              if (res.ok) {
                                setInfoTip(
                                  res.message ||
                                    (isDesktop ? `已保存并定位：${file.name}` : `正在调起外部应用转发：${file.name}`)
                                );
                              } else {
                                setErrorMsg(res.error || "外部转发失败，请重试");
                              }
                            } catch (err) {
                              if (activeBatchIdRef.current !== batchId) return;
                              setErrorMsg(err instanceof Error ? err.message : "外部转发失败，请重试");
                            } finally {
                              if (activeBatchIdRef.current === batchId) {
                                setSharingFileId(null);
                              }
                            }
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

          {/* Optional note / shared text editor */}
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
                        <div
                          className="text-[11px] truncate"
                          style={{ color: "var(--text-muted)" }}
                        >
                          {cand.subtitle}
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

          {/* Info tip */}
          {infoTip && !errorMsg && (
            <div
              className="rounded-xl px-3 py-2 text-[12px] border"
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
              className="rounded-xl px-3 py-2 text-[12px] border"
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

        {/* Footer actions */}
        <div
          className="shrink-0 px-4 pt-2.5 pb-1 border-t flex items-center gap-2"
          style={{ borderColor: "var(--border-subtle)" }}
        >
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
            {busyMode === "fill" ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span className="truncate">{progressLabel || "载入中..."}</span>
              </>
            ) : (
              <>
                <PencilLine className="w-4 h-4 shrink-0" />
                <span className="truncate">填入输入框</span>
              </>
            )}
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleAction("send")}
            className="flex-[1.35] min-w-0 h-10 rounded-xl px-3 text-[13px] font-semibold flex items-center justify-center gap-1.5 transition-opacity disabled:opacity-40 cursor-pointer"
            style={{
              background: "var(--accent)",
              color: "var(--accent-text)",
            }}
          >
            {busyMode === "send" ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                <span className="truncate">{progressLabel || (isForward ? "转发中..." : "发送中...")}</span>
              </>
            ) : (
              <>
                {isForward ? <Forward className="w-4 h-4 shrink-0" /> : <Send className="w-4 h-4 shrink-0" />}
                <span className="truncate">{isForward ? "立即转发" : "立即发送"}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
