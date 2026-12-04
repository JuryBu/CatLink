import {
  AlertCircle,
  ArrowLeft,
  Bell,
  BellOff,
  Camera,
  Check,
  CheckCheck,
  Copy,
  Download,
  FileText,
  Hash,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Reply,
  Send,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BundleRef, CleanMessageView, DirectoryEntity } from "../api/types";
import { parseMessageBlocks } from "../utils/markdownLite";
import { compressImageFileToAvatarDataUrl } from "../utils/storageBudget";
import {
  STAGE_LABELS,
  formatBytes,
  formatShortTime,
  summarizeMessageStage,
  type StageSummary,
} from "../utils/themeSchedule";

interface ChatViewProps {
  entity: DirectoryEntity | null;
  messages: CleanMessageView[];
  ownerPeerId: string;
  compactBubbles: boolean;
  muted: boolean;
  loadingMore: boolean;
  hasMoreHistory: boolean;
  sending: boolean;
  entityWallpaperDataUrl: string | null;
  entityAvatarDataUrl: string | null;
  ownerAvatarDataUrl: string | null;
  buildFileUrl: (fileId: string) => string;
  buildEntryUrl: (bundleId: string, entryName: string) => string;
  loadCachedImageUrl: (rawUrl: string) => Promise<string>;
  onUpdateEntityAvatar: (entityId: string, dataUrl: string | null) => void;
  onBackMobile: () => void;
  onToggleMute: () => void;
  onToggleRightDrawer: () => void;
  onLoadMore: () => void;
  onUploadFile: (file: File) => Promise<{ file_id?: string; bundle_ref?: BundleRef; name: string; bytes: number }>;
  onSendMessage: (payload: {
    body: string;
    in_reply_to: string | null;
    file_ids: string[];
    bundle_ref: BundleRef | null;
  }) => Promise<void>;
}

interface PendingUpload {
  id: string;
  name: string;
  bytes: number;
  file_id?: string;
  bundle_ref?: BundleRef;
  previewUrl?: string;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

export function ChatView({
  entity,
  messages,
  ownerPeerId,
  compactBubbles,
  muted,
  loadingMore,
  hasMoreHistory,
  sending,
  entityWallpaperDataUrl,
  entityAvatarDataUrl,
  ownerAvatarDataUrl,
  buildFileUrl,
  buildEntryUrl,
  loadCachedImageUrl,
  onUpdateEntityAvatar,
  onBackMobile,
  onToggleMute,
  onToggleRightDrawer,
  onLoadMore,
  onUploadFile,
  onSendMessage,
}: ChatViewProps) {
  const [draft, setDraft] = useState("");
  const [replyTarget, setReplyTarget] = useState<CleanMessageView | null>(null);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const [uploading, setUploading] = useState(false);
  const [errorTip, setErrorTip] = useState<string | null>(null);
  const [expandedTrackMsgId, setExpandedTrackMsgId] = useState<string | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isCompactComposer, setIsCompactComposer] = useState(true);

  const listEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevScrollAnchorRef = useRef<{ entityId: string | null; lastMsgId: string | null }>({
    entityId: null,
    lastMsgId: null,
  });

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setIsCompactComposer(w < 250);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [entity?.entity_id]);

  // Auto-grow textarea smoothly (single centered line when empty so placeholder never clips)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!draft) {
      el.style.height = "36px";
      return;
    }
    el.style.height = "36px";
    el.style.height = `${Math.min(120, Math.max(36, el.scrollHeight))}px`;
  }, [draft]);

  const handleAvatarPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !entity) return;
    try {
      const res = await compressImageFileToAvatarDataUrl(file);
      onUpdateEntityAvatar(entity.entity_id, res.dataUrl);
    } catch (err) {
      setErrorTip(err instanceof Error ? err.message : "头像更新失败");
    }
  };

  const msgMap = useMemo(() => {
    const m = new Map<string, CleanMessageView>();
    for (const msg of messages) m.set(msg.msg_id, msg);
    return m;
  }, [messages]);

  // Only scroll to bottom on conversation switch or newly appended tail message (never yank when loading older history)
  useEffect(() => {
    const curEntity = entity?.entity_id ?? null;
    const curLastId = messages.length > 0 ? messages[messages.length - 1].msg_id : null;
    const prev = prevScrollAnchorRef.current;
    if (curEntity !== prev.entityId || (curLastId && curLastId !== prev.lastMsgId)) {
      listEndRef.current?.scrollIntoView({ behavior: curEntity === prev.entityId ? "smooth" : "auto" });
    }
    prevScrollAnchorRef.current = { entityId: curEntity, lastMsgId: curLastId };
  }, [entity?.entity_id, messages]);

  useEffect(() => {
    setReplyTarget(null);
    setExpandedTrackMsgId(null);
    setErrorTip(null);
  }, [entity?.entity_id]);

  const handleFilesSelected = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    setErrorTip(null);
    try {
      for (const file of Array.from(files)) {
        const res = await onUploadFile(file);
        const previewUrl = file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
        setUploads((prev) => [
          ...prev,
          {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            name: res.name || file.name,
            bytes: res.bytes || file.size,
            file_id: res.file_id,
            bundle_ref: res.bundle_ref,
            previewUrl,
          },
        ]);
      }
    } catch (err) {
      setErrorTip(err instanceof Error ? err.message : "附件上传失败");
    } finally {
      setUploading(false);
    }
  };

  const removePendingUpload = (id: string) => {
    setUploads((prev) => {
      const target = prev.find((u) => u.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((u) => u.id !== id);
    });
  };

  const handleSubmit = async () => {
    if (!entity) return;
    const text = draft.trim();
    if (!text && uploads.length === 0) return;
    setErrorTip(null);
    const fileIds = uploads.map((u) => u.file_id).filter((v): v is string => Boolean(v));
    const bundleRef = uploads.find((u) => u.bundle_ref)?.bundle_ref ?? null;
    try {
      await onSendMessage({
        body: text,
        in_reply_to: replyTarget?.msg_id ?? null,
        file_ids: fileIds,
        bundle_ref: bundleRef,
      });
      setDraft("");
      setReplyTarget(null);
      for (const u of uploads) {
        if (u.previewUrl) URL.revokeObjectURL(u.previewUrl);
      }
      setUploads([]);
    } catch (err) {
      setErrorTip(err instanceof Error ? err.message : "发送失败，请检查链路状态");
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleFilesSelected(files);
    }
  };

  const handleCopyCode = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore
    }
  };

  if (!entity) {
    return (
      <main className="hidden md:flex flex-1 flex-col items-center justify-center p-8 text-center">
        <div className="glass-panel rounded-[26px] px-8 py-7 max-w-md space-y-2.5">
          <Sparkles className="w-8 h-8 mx-auto" style={{ color: "var(--accent)" }} />
          <h2 className="text-[16px] font-semibold">欢迎来到猫猫连线 CatLink</h2>
          <p className="text-[12.5px] leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            在左侧挑选任意机器对话、交流板或提醒收件箱开始纯净沟通。全屏壁纸与全区域透明度可随时通过右上角抽屉实时精调。
          </p>
        </div>
      </main>
    );
  }

  const subtitleParts: string[] = [];
  if (entity.kind === "inbox") {
    subtitleParts.push("全机重要提醒直达");
  } else {
    if (entity.machine_id) {
      subtitleParts.push(
        entity.machine_id === "development"
          ? "开发机"
          : entity.machine_id === "training"
            ? "训练机"
            : entity.machine_id
      );
    }
    if (entity.host) subtitleParts.push(entity.host);
    if (entity.kind === "board" && entity.member_count) subtitleParts.push(`${entity.member_count} 成员`);
    if (entity.online) subtitleParts.push("在线");
  }

  return (
    <main
      className="anim-slide-in relative flex-1 w-full min-w-0 max-w-full flex flex-col h-full md:h-auto md:mb-3 md:ml-2.5 md:rounded-[22px] overflow-hidden"
      style={
        entityWallpaperDataUrl
          ? {
              backgroundImage: `url(${entityWallpaperDataUrl})`,
              backgroundSize: "cover",
              backgroundPosition: "center",
            }
          : undefined
      }
    >
      {/* Anti-glare veil specifically for per-conversation custom wallpaper */}
      {entityWallpaperDataUrl && (
        <div
          className="absolute inset-0 pointer-events-none z-0"
          style={{ background: `rgba(var(--dim-color), var(--wallpaper-dim))` }}
        />
      )}
      {/* Hidden file pickers */}
      <input
        ref={avatarInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => void handleAvatarPicked(e)}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFilesSelected(e.target.files);
          e.target.value = "";
        }}
      />

      {/* Telegram-style Floating Frosted Glass Header Pill (strictly bounded inside viewport on all widths!) */}
      <div
        className="absolute top-0 left-0 right-0 w-full max-w-full z-20 flex items-center justify-between gap-1.5 sm:gap-2 px-2.5 sm:px-3 pb-2 pointer-events-none box-border"
        style={{ paddingTop: "calc(10px + var(--safe-top))" }}
      >
        {/* Mobile circular floating back button */}
        <button
          type="button"
          onClick={onBackMobile}
          aria-label="返回会话列表"
          className="md:hidden glass-chrome spring-btn pointer-events-auto w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer"
        >
          <ArrowLeft className="w-[18px] h-[18px]" />
        </button>

        {/* Center/Main floating title capsule with clickable conversation avatar */}
        <div className="glass-chrome pointer-events-auto flex-1 md:flex-initial min-w-0 max-w-full md:max-w-[72%] pl-2 pr-3.5 py-1.5 rounded-full flex items-center gap-2 overflow-hidden">
          <button
            type="button"
            onClick={() => avatarInputRef.current?.click()}
            title="点击为当前对话设置或更换头像"
            className="group/av relative w-8 h-8 rounded-full shrink-0 flex items-center justify-center font-semibold text-[12.5px] overflow-hidden cursor-pointer"
            style={{
              background: entityAvatarDataUrl
                ? "transparent"
                : entity.kind === "board"
                  ? "rgba(16, 185, 129, 0.20)"
                  : "var(--accent-soft)",
              color: entity.kind === "board" ? "var(--ok)" : "var(--accent-strong)",
            }}
          >
            {entityAvatarDataUrl ? (
              <img src={entityAvatarDataUrl} alt={entity.title} className="w-8 h-8 object-cover" />
            ) : entity.kind === "board" ? (
              <Hash className="w-3.5 h-3.5" />
            ) : (
              entity.title.slice(0, 1).toUpperCase()
            )}
            <span className="absolute inset-0 bg-black/35 opacity-0 group-hover/av:opacity-100 flex items-center justify-center transition-opacity">
              <Camera className="w-3.5 h-3.5 text-white" />
            </span>
          </button>

          <div className="min-w-0 flex-1 overflow-hidden">
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="font-semibold text-[13px] sm:text-[13.5px] truncate">{entity.title}</h1>
              {entity.online && (
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: "var(--ok)" }} />
              )}
            </div>
            <div className="text-[10.5px] sm:text-[11px] truncate" style={{ color: "var(--text-secondary)" }}>
              {subtitleParts.join(" · ") || entity.title}
            </div>
          </div>
        </div>

        {/* Right circular floating actions */}
        <div className="flex items-center gap-1.5 pointer-events-auto shrink-0">
          <button
            type="button"
            onClick={onToggleMute}
            title={muted ? "取消静音提醒" : "设为静音（交流板仍支持@穿透）"}
            className="glass-chrome spring-btn w-9 h-9 rounded-full flex items-center justify-center cursor-pointer shrink-0"
          >
            {muted ? <BellOff className="w-4 h-4 opacity-75" /> : <Bell className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onToggleRightDrawer}
            title="展开/收起透明度、头像与云阵列抽屉"
            className="flex glass-chrome spring-btn w-9 h-9 rounded-full items-center justify-center cursor-pointer shrink-0"
          >
            <SlidersHorizontal className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Scrollable full-bleed chat message flow with top/bottom feather mask */}
      <div
        className="catlink-chat-scroll-fade relative z-10 flex-1 min-w-0 overflow-y-auto overflow-x-hidden px-3 md:px-5 space-y-2.5"
        style={{
          paddingTop: "calc(72px + var(--safe-top))",
          paddingBottom: "calc(92px + var(--safe-bottom))",
        }}
      >
        {hasMoreHistory && (
          <div className="flex justify-center pt-1 pb-2">
            <button
              type="button"
              disabled={loadingMore}
              onClick={onLoadMore}
              className="glass-chrome spring-btn px-3.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
            >
              {loadingMore ? "加载历史中..." : "加载更早消息"}
            </button>
          </div>
        )}

        {messages.length === 0 ? (
          <div className="flex justify-center py-12">
            <div className="glass-chrome px-4 py-2 rounded-full text-[12px] opacity-80">
              暂无消息记录，发一句话开启纯净直连吧
            </div>
          </div>
        ) : (
          messages.map((msg) => {
            const isOut =
              msg.origin_kind === "human_owner" ||
              (msg.origin_kind !== "agent_peer" &&
                msg.origin_kind !== "external_event" &&
                msg.from_peer === ownerPeerId);
            const stageSummary = summarizeMessageStage(msg);
            const blocks = parseMessageBlocks(msg.body || "");
            const replied = msg.in_reply_to ? msgMap.get(msg.in_reply_to) : undefined;
            const expanded = expandedTrackMsgId === msg.msg_id;

            return (
              <div
                key={msg.msg_id}
                className={`anim-bubble flex items-end gap-2 max-w-full ${isOut ? "justify-end" : "justify-start"}`}
              >
                {/* Incoming peer avatar */}
                {!isOut && (
                  <button
                    type="button"
                    onClick={() => avatarInputRef.current?.click()}
                    title="点击更换该对话头像"
                    className="w-8 h-8 rounded-[11px] shrink-0 overflow-hidden flex items-center justify-center text-[12px] font-semibold cursor-pointer mb-0.5 shadow-sm"
                    style={{
                      background: entityAvatarDataUrl ? "transparent" : "var(--accent-soft)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    {entityAvatarDataUrl ? (
                      <img
                        src={entityAvatarDataUrl}
                        alt={msg.sender_display?.title || entity.title}
                        className="w-8 h-8 object-cover"
                      />
                    ) : (
                      (msg.sender_display?.title || entity.title).slice(0, 1).toUpperCase()
                    )}
                  </button>
                )}

                <div className={`flex flex-col min-w-0 max-w-[82%] md:max-w-[74%] ${isOut ? "items-end" : "items-start"}`}>
                {/* Sender name / floor tag (zero ugly text header inside body!) */}
                {!isOut && (
                  <div className="flex items-center gap-1.5 px-1.5 mb-1 text-[11px] max-w-full flex-wrap">
                    <span className="font-semibold drop-shadow-sm truncate">
                      {msg.sender_display?.title || msg.from_peer}
                    </span>
                    {msg.sender_display?.machine_id && (
                      <span
                        className="px-1.5 py-[1px] rounded-md text-[10px] glass-chrome shrink-0"
                      >
                        {msg.sender_display.machine_id === "development"
                          ? "开发机"
                          : msg.sender_display.machine_id === "training"
                            ? "训练机"
                            : msg.sender_display.machine_id}
                      </span>
                    )}
                    {msg.floor_number ? (
                      <span className="px-1.5 py-[1px] rounded-md text-[10px] glass-chrome opacity-80 shrink-0">
                        #{msg.floor_number}
                      </span>
                    ) : null}
                  </div>
                )}

                <div
                  className={`group relative max-w-full min-w-0 rounded-[20px] ${
                    compactBubbles ? "px-3 py-2" : "px-3.5 py-2.5"
                  } ${isOut ? "glass-bubble-out rounded-br-[6px]" : "glass-bubble-in rounded-bl-[6px]"}`}
                >
                  {/* Quote / Reply reference block */}
                  {replied && (
                    <div
                      className="mb-1.5 px-2.5 py-1 rounded-xl text-[11.5px] border-l-2"
                      style={{
                        background: "rgba(var(--surface-rgb), 0.36)",
                        borderColor: "var(--accent)",
                      }}
                    >
                      <div className="font-semibold text-[10.5px]" style={{ color: "var(--accent-strong)" }}>
                        {replied.sender_display?.title || replied.from_peer}
                      </div>
                      <div className="truncate opacity-80">{replied.body || "[附件]"}</div>
                    </div>
                  )}

                  {/* Clean Markdown body */}
                  <div className="selectable-text space-y-1.5 text-[13.5px] leading-relaxed break-words">
                    {blocks.map((block, idx) =>
                      block.type === "code" ? (
                        <div
                          key={idx}
                          className="rounded-xl overflow-hidden text-[12px] my-1"
                          style={{
                            background: "rgba(12, 18, 30, 0.78)",
                            color: "#e6f1ff",
                            border: "1px solid rgba(255,255,255,0.12)",
                          }}
                        >
                          <div className="flex items-center justify-between px-2.5 py-1 bg-white/5 text-[10.5px]">
                            <span className="opacity-70">{block.lang || "code"}</span>
                            <button
                              type="button"
                              onClick={() => handleCopyCode(`${msg.msg_id}_${idx}`, block.content)}
                              className="flex items-center gap-1 opacity-80 hover:opacity-100 cursor-pointer"
                            >
                              <Copy className="w-3 h-3" />
                              <span>{copiedKey === `${msg.msg_id}_${idx}` ? "已复制" : "复制"}</span>
                            </button>
                          </div>
                          <pre className="p-2.5 overflow-x-auto m-0 font-mono whitespace-pre">
                            <code>{block.content}</code>
                          </pre>
                        </div>
                      ) : (
                        <p key={idx} className="m-0 whitespace-pre-wrap">
                          {block.runs.map((run, rIdx) => {
                            if (run.type === "bold") return <strong key={rIdx}>{run.text}</strong>;
                            if (run.type === "code") {
                              return (
                                <code
                                  key={rIdx}
                                  className="px-1.5 py-0.5 rounded-md text-[12px] font-mono"
                                  style={{ background: "rgba(128, 148, 178, 0.22)" }}
                                >
                                  {run.text}
                                </code>
                              );
                            }
                            if (run.type === "link") {
                              return (
                                <a
                                  key={rIdx}
                                  href={run.href}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="underline decoration-dotted"
                                  style={{ color: "var(--accent-strong)" }}
                                >
                                  {run.label}
                                </a>
                              );
                            }
                            return <span key={rIdx}>{run.text}</span>;
                          })}
                        </p>
                      )
                    )}
                  </div>

                  {/* Deduplicated Attachments (merges meta.attachments & bundle_ref.entries without duplicates) */}
                  {(() => {
                    const unified: Array<{
                      key: string;
                      name: string;
                      bytes: number;
                      mime?: string;
                      url: string;
                    }> = [];
                    const seen = new Set<string>();
                    const metaAtts = Array.isArray((msg.meta as { attachments?: unknown[] })?.attachments)
                      ? (msg.meta as {
                          attachments: Array<{
                            file_id: string;
                            name: string;
                            mime_type?: string;
                            bytes: number;
                          }>;
                        }).attachments
                      : [];
                    for (const att of metaAtts) {
                      const sig = `${att.name}|${att.bytes || 0}`;
                      if (seen.has(sig)) continue;
                      seen.add(sig);
                      unified.push({
                        key: `f_${att.file_id}`,
                        name: att.name,
                        bytes: att.bytes || 0,
                        mime: att.mime_type,
                        url: buildFileUrl(att.file_id),
                      });
                    }
                    if (msg.bundle_ref && msg.bundle_ref.entries.length > 0) {
                      for (const entry of msg.bundle_ref.entries) {
                        const sig = `${entry.name}|${entry.raw_bytes || 0}`;
                        if (seen.has(sig)) continue;
                        seen.add(sig);
                        unified.push({
                          key: `b_${msg.bundle_ref.bundle_id}_${entry.name}`,
                          name: entry.name,
                          bytes: entry.raw_bytes || 0,
                          mime: entry.mime,
                          url: buildEntryUrl(msg.bundle_ref.bundle_id, entry.name),
                        });
                      }
                    }
                    if (unified.length === 0) return null;
                    return (
                      <div className="mt-2 space-y-1.5">
                        {unified.map((item) => {
                          const isImg =
                            (item.mime && item.mime.startsWith("image/") && !item.mime.includes("svg")) ||
                            IMAGE_EXT_RE.test(item.name);
                          return isImg ? (
                            <CachedImageButton
                              key={item.key}
                              rawUrl={item.url}
                              alt={item.name}
                              loadCachedImageUrl={loadCachedImageUrl}
                              onOpenLightbox={setLightboxUrl}
                            />
                          ) : (
                            <a
                              key={item.key}
                              href={item.url}
                              target="_blank"
                              rel="noreferrer"
                              download={item.name}
                              className="flex items-center gap-2.5 px-3 py-2 rounded-xl no-underline"
                              style={{
                                background: "rgba(var(--surface-rgb), 0.55)",
                                border: "1px solid var(--border-subtle)",
                                color: "var(--text-primary)",
                              }}
                            >
                              <FileText className="w-5 h-5 shrink-0" style={{ color: "var(--accent)" }} />
                              <div className="min-w-0 flex-1">
                                <div className="text-[12px] font-medium truncate">{item.name}</div>
                                <div className="text-[10.5px] opacity-65">
                                  {formatBytes(item.bytes)}
                                </div>
                              </div>
                              <Download className="w-4 h-4 opacity-70 shrink-0" />
                            </a>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {/* Footer meta: timestamp + reply action + 5-stage progress micro-badge */}
                  <div className="mt-1.5 flex items-center justify-end gap-2 text-[10.5px] opacity-80">
                    <button
                      type="button"
                      onClick={() => setReplyTarget(msg)}
                      className="opacity-65 md:opacity-0 md:group-hover:opacity-90 focus:opacity-90 flex items-center gap-0.5 cursor-pointer"
                      title="引用回复"
                    >
                      <Reply className="w-3 h-3" />
                      <span>回复</span>
                    </button>
                    <span>{formatShortTime(msg.created_at_ms)}</span>
                    {isOut && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedTrackMsgId(expanded ? null : msg.msg_id)
                        }
                        className="spring-btn flex items-center gap-1 cursor-pointer font-medium"
                        title="点击展开五段送达与处理详情"
                      >
                        <StageTickIcon summary={stageSummary} />
                        <span>
                          {stageSummary.label}
                          {stageSummary.latencyMs != null ? ` ${stageSummary.latencyMs}ms` : ""}
                        </span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Expandable 5-stage express progress pill */}
                {isOut && expanded && (
                  <div className="anim-pop mt-1 glass-panel px-3 py-1.5 rounded-full flex items-center gap-1.5 text-[11px] flex-wrap justify-end">
                    {([1, 2, 3, 4, 5] as const).map((step, i) => {
                      const reached = stageSummary.stage >= step;
                      const failed = step === 5 && stageSummary.tone === "danger";
                      return (
                        <span key={step} className="inline-flex items-center gap-1">
                          <span
                            className="px-1.5 py-0.5 rounded-full font-medium"
                            style={{
                              background: failed
                                ? "rgba(229, 72, 77, 0.22)"
                                : reached
                                  ? "var(--accent-soft)"
                                  : "transparent",
                              color: failed
                                ? "var(--danger)"
                                : reached
                                  ? "var(--accent-strong)"
                                  : "var(--text-muted)",
                            }}
                          >
                            {STAGE_LABELS[step]}
                          </span>
                          {i < 4 && <span className="opacity-45">→</span>}
                        </span>
                      );
                    })}
                    {stageSummary.note && (
                      <span className="text-[10.5px] opacity-75 ml-1">({stageSummary.note})</span>
                    )}
                  </div>
                )}
                </div>

                {/* Optional owner custom avatar on outgoing bubble */}
                {isOut && ownerAvatarDataUrl && (
                  <img
                    src={ownerAvatarDataUrl}
                    alt="我"
                    className="w-8 h-8 rounded-[11px] object-cover shrink-0 mb-0.5 shadow-sm"
                  />
                )}
              </div>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      {/* Telegram-Style Floating Translucent Bottom Composer Capsule (ZERO solid white bottom slab!) */}
      <div
        className="absolute bottom-0 left-0 right-0 z-20 px-3 pt-1 pointer-events-none"
        style={{ paddingBottom: "calc(12px + var(--safe-bottom))" }}
      >
        <div className="max-w-4xl mx-auto space-y-1.5 pointer-events-auto">
          {errorTip && (
            <div
              className="anim-pop glass-panel px-3 py-1.5 rounded-2xl text-[11.5px] flex items-center justify-between"
              style={{ color: "var(--danger)" }}
            >
              <span>{errorTip}</span>
              <button type="button" onClick={() => setErrorTip(null)} className="cursor-pointer">
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {replyTarget && (
            <div className="anim-pop glass-chrome px-3.5 py-1.5 rounded-2xl flex items-center justify-between gap-2 text-[11.5px]">
              <div className="min-w-0 truncate">
                <span className="font-semibold mr-1.5" style={{ color: "var(--accent-strong)" }}>
                  回复 {replyTarget.sender_display?.title || replyTarget.from_peer}:
                </span>
                <span className="opacity-80">{replyTarget.body || "[附件]"}</span>
              </div>
              <button
                type="button"
                onClick={() => setReplyTarget(null)}
                className="p-0.5 rounded-full hover:bg-black/10 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {uploads.length > 0 && (
            <div className="anim-pop glass-chrome px-3 py-2 rounded-2xl flex items-center gap-2 flex-wrap">
              {uploads.map((u) => (
                <div
                  key={u.id}
                  className="flex items-center gap-1.5 px-2 py-1 rounded-xl text-[11px]"
                  style={{ background: "rgba(var(--surface-rgb), 0.55)" }}
                >
                  {u.previewUrl ? (
                    <img src={u.previewUrl} alt={u.name} className="w-6 h-6 rounded object-cover" />
                  ) : (
                    <FileText className="w-3.5 h-3.5" />
                  )}
                  <span className="max-w-[120px] truncate">{u.name}</span>
                  <span className="opacity-60">{formatBytes(u.bytes)}</span>
                  <button
                    type="button"
                    onClick={() => removePendingUpload(u.id)}
                    className="cursor-pointer opacity-70 hover:opacity-100"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="glass-chrome w-full max-w-full rounded-[26px] px-2 py-1.5 flex items-center gap-1 sm:gap-1.5">
            <button
              type="button"
              disabled={uploading}
              onClick={() => imageInputRef.current?.click()}
              title="发送图片"
              className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
            >
              <ImageIcon className="w-[18px] h-[18px]" />
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
              title="发送文件"
              className="spring-btn p-2 rounded-full opacity-75 hover:opacity-100 cursor-pointer shrink-0"
            >
              {uploading ? (
                <Loader2 className="w-[18px] h-[18px] animate-spin" />
              ) : (
                <Paperclip className="w-[18px] h-[18px]" />
              )}
            </button>

            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
              placeholder={isCompactComposer ? "输入消息..." : "输入消息，Enter 发送，Ctrl+V 贴图"}
              className={`flex-1 min-w-0 bg-transparent outline-none resize-none py-[7px] px-1 text-[13.5px] max-h-[120px] leading-[22px] placeholder:opacity-55 ${
                draft ? "overflow-y-auto whitespace-pre-wrap" : "overflow-hidden whitespace-nowrap"
              }`}
              style={{ color: "var(--text-primary)", height: "36px" }}
            />

            <button
              type="button"
              disabled={sending || uploading || (!draft.trim() && uploads.length === 0)}
              onClick={() => void handleSubmit()}
              aria-label="发送"
              className="spring-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer disabled:opacity-40"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              {sending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </div>

      {/* Image Lightbox */}
      {lightboxUrl && (
        <div
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-md flex items-center justify-center p-4"
          onClick={() => setLightboxUrl(null)}
        >
          <img
            src={lightboxUrl}
            alt="原图预览"
            className="max-w-full max-h-full rounded-2xl shadow-2xl object-contain"
          />
        </div>
      )}
    </main>
  );
}

function CachedImageButton({
  rawUrl,
  alt,
  loadCachedImageUrl,
  onOpenLightbox,
}: {
  rawUrl: string;
  alt: string;
  loadCachedImageUrl: (url: string) => Promise<string>;
  onOpenLightbox: (url: string) => void;
}) {
  const [src, setSrc] = useState(rawUrl);

  useEffect(() => {
    let active = true;
    void loadCachedImageUrl(rawUrl).then((resolved) => {
      if (active && resolved) setSrc(resolved);
    });
    return () => {
      active = false;
    };
  }, [rawUrl, loadCachedImageUrl]);

  return (
    <button
      type="button"
      onClick={() => onOpenLightbox(src)}
      className="block rounded-xl overflow-hidden max-w-[260px] cursor-pointer"
    >
      <img
        src={src}
        alt={alt}
        loading="lazy"
        className="max-h-[220px] w-auto object-cover rounded-xl"
      />
    </button>
  );
}

function StageTickIcon({ summary }: { summary: StageSummary }) {
  if (summary.tone === "danger") {
    return <AlertCircle className="w-3.5 h-3.5" style={{ color: "var(--danger)" }} />;
  }
  if (summary.tone === "working") {
    return <Loader2 className="w-3.5 h-3.5 animate-spin" style={{ color: "var(--accent-strong)" }} />;
  }
  if (summary.stage >= 4) {
    return (
      <CheckCheck
        className="w-3.5 h-3.5"
        style={{ color: summary.stage === 5 ? "var(--ok)" : "var(--accent-strong)" }}
      />
    );
  }
  if (summary.stage === 2) {
    return <CheckCheck className="w-3.5 h-3.5 opacity-65" />;
  }
  return (
    <Check
      className="w-3.5 h-3.5"
      style={{ color: summary.stage === 3 ? "var(--accent-strong)" : undefined }}
    />
  );
}
