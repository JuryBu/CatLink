import {
  AtSign,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  FileText,
  FolderSync,
  Hash,
  Image as ImageIcon,
  Loader2,
  MessageSquare,
  Mic,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  User,
  Users,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type {
  BoardMemberInfo,
  CleanMessageView,
  ContextRefPreviewItem,
  ContextReference,
  DirectoryEntity,
  TransferItem,
  UiPersonalization,
} from "../api/types";
import type { ContextRefPreviewTarget } from "./ContextRefPreviewModal";
import {
  INBOX_ENTITY_ID,
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  formatRelativeTimeShort,
  getFriendlyDisplayTitle,
  isFriendEntity,
  isFriendEntityId,
  isOwnerMessage,
  isRoomEntity,
  isSocialEntityId,
  parseDmPeerUid,
  parseEntityCoordinates,
  resolveSafeMessageSenderTitle,
} from "../utils/entityHelpers";
import {
  resolveBoardMemberDisplay,
  type BoardResolveContext,
} from "../utils/boardHelpers";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";
import { formatBytes } from "../utils/themeSchedule";
import { formatTransferSourceLabel } from "../utils/multiMachineSync";

export interface MentionContextPickerProps {
  open: boolean;
  triggerChar: "@" | "#";
  query: string;
  isBoard: boolean;
  activeEntityId?: string | null;
  ownerPeerId?: string;
  selfUid?: string | null;
  boardMembers?: BoardMemberInfo[];
  loadingBoardMembers?: boolean;
  allEntities?: DirectoryEntity[];
  personalization?: Pick<UiPersonalization, "entity_aliases" | "resolved_titles" | "entity_avatars">;
  transferItems?: TransferItem[];
  loadingTransfer?: boolean;
  buildFileUrl?: (fileId: string, variant?: "original" | "thumb", sourceMachine?: string) => string;
  buildEntryUrl?: (bundleId: string, entryName: string) => string;
  resolveSocialMediaUrl?: (fileId: string) => string;
  loadCachedImageUrl?: (rawUrl: string) => Promise<string>;
  onOpenLightbox?: (
    images: Array<{ url: string; rawUrl?: string; name: string }>,
    initialIndex: number
  ) => void;
  onPreviewContextTarget?: (target: ContextRefPreviewTarget) => void;
  onRefreshTransferItems?: () => void;
  onFetchConversationMessages?: (entityId: string) => Promise<CleanMessageView[]>;
  onAddMention: (alias: string, label: string) => void;
  onAddContextRef: (ref: ContextReference) => void;
  onClose: () => void;
}

const EMPTY_PERSONALIZATION: Pick<
  UiPersonalization,
  "entity_aliases" | "resolved_titles" | "entity_avatars"
> = {
  entity_aliases: {},
  resolved_titles: {},
  entity_avatars: {},
};

const MAX_PICKED_MESSAGES = 10;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function isImageAttachmentLike(att: Record<string, unknown>): boolean {
  const kind = typeof att.kind === "string" ? att.kind.toLowerCase() : "";
  const mime = typeof att.mime_type === "string" ? att.mime_type.toLowerCase() : "";
  const name = typeof att.name === "string" ? att.name : "";
  if (kind === "voice") return false;
  if (kind === "image") return true;
  if (mime.startsWith("image/") && !mime.includes("svg")) return true;
  return IMAGE_EXT_RE.test(name);
}

interface ExtractedMessageMedia {
  images: Array<{
    fileId?: string;
    name: string;
    thumbPath: string;
    fullPath: string;
    bytes?: number;
    sourceMachine?: string;
  }>;
  otherFiles: Array<{ kind: "file" | "voice"; name: string; bytes?: number }>;
  stickerLabel?: string;
}

function isDirectSocialUrl(url: string): boolean {
  return (
    url.startsWith("https://appassets.androidplatform.net/social-media/") ||
    url.startsWith("http://catlink-social-media.localhost/") ||
    url.startsWith("/social-media/") ||
    url.startsWith("blob:") ||
    url.startsWith("data:")
  );
}

function extractMessageMediaForPicker(
  msg: CleanMessageView,
  isFriend: boolean,
  options?: {
    resolveSocialMediaUrl?: (fileId: string) => string;
    buildEntryUrl?: (bundleId: string, entryName: string) => string;
  }
): ExtractedMessageMedia {
  const images: ExtractedMessageMedia["images"] = [];
  const otherFiles: ExtractedMessageMedia["otherFiles"] = [];
  let stickerLabel: string | undefined;
  const meta = (msg.meta && typeof msg.meta === "object" ? msg.meta : null) as Record<string, unknown> | null;
  const seenFileIds = new Set<string>();

  if (meta?.sticker && typeof meta.sticker === "object") {
    const st = meta.sticker as Record<string, unknown>;
    stickerLabel = typeof st.label === "string" && st.label.trim() ? st.label.trim() : "表情包";
    const dataUrl = typeof st.data_url === "string" ? st.data_url.trim() : "";
    const fileId = typeof st.file_id === "string" ? st.file_id.trim() : "";
    const directUrl =
      dataUrl ||
      (fileId && isFriend && options?.resolveSocialMediaUrl
        ? options.resolveSocialMediaUrl(fileId)
        : "");
    if (directUrl || fileId) {
      const thumbPath =
        directUrl ||
        (isFriend
          ? `/api/v1/social/media/${encodeURIComponent(fileId)}`
          : `/api/v1/files/${encodeURIComponent(fileId)}?variant=thumb`);
      const fullPath =
        directUrl ||
        (isFriend
          ? `/api/v1/social/media/${encodeURIComponent(fileId)}`
          : `/api/v1/files/${encodeURIComponent(fileId)}`);
      images.push({ fileId: fileId || undefined, name: `表情包：${stickerLabel}`, thumbPath, fullPath });
      if (fileId) seenFileIds.add(fileId);
    }
  }

  const rawAttachments = Array.isArray(meta?.attachments)
    ? (meta.attachments as Array<Record<string, unknown>>)
    : [];
  for (const att of rawAttachments) {
    if (!att || typeof att !== "object") continue;
    const fid = typeof att.file_id === "string" ? att.file_id.trim() : "";
    if (fid && seenFileIds.has(fid)) continue;
    if (fid) seenFileIds.add(fid);
    const name = typeof att.name === "string" && att.name.trim() ? att.name.trim() : "附件";
    const bytes = typeof att.bytes === "number" && att.bytes > 0 ? att.bytes : undefined;
    const kind = typeof att.kind === "string" ? att.kind.toLowerCase() : "";
    const mime = typeof att.mime_type === "string" ? att.mime_type.toLowerCase() : "";
    const sourceMachine =
      (typeof att.source_machine === "string" && att.source_machine.trim()) ||
      msg.from_machine ||
      undefined;
    if (kind === "voice" || mime.startsWith("audio/") || /\.(m4a|mp3|ogg|opus|wav|aac|flac|webm)$/i.test(name)) {
      otherFiles.push({ kind: "voice", name, bytes });
      continue;
    }
    if (isImageAttachmentLike(att)) {
      const directUrl =
        typeof att.url === "string" && att.url.trim()
          ? att.url.trim()
          : typeof att.preview_url === "string" && att.preview_url.trim()
            ? att.preview_url.trim()
            : "";
      const resolvedSocial =
        isFriend && fid && options?.resolveSocialMediaUrl ? options.resolveSocialMediaUrl(fid) : "";
      const thumbPath = isFriend
        ? (isDirectSocialUrl(directUrl) ? directUrl : resolvedSocial) ||
          (typeof att.thumb_url === "string" && att.thumb_url.trim()) ||
          (fid ? `/api/v1/social/media/${encodeURIComponent(fid)}` : directUrl)
        : (typeof att.thumb_url === "string" && att.thumb_url.trim()) ||
          (fid ? `/api/v1/files/${encodeURIComponent(fid)}?variant=thumb` : directUrl);
      const fullPath = isFriend
        ? (isDirectSocialUrl(directUrl) ? directUrl : resolvedSocial) ||
          (fid ? `/api/v1/social/media/${encodeURIComponent(fid)}` : directUrl || thumbPath)
        : fid
          ? `/api/v1/files/${encodeURIComponent(fid)}`
          : directUrl || thumbPath;
      if (thumbPath || fullPath) {
        images.push({ fileId: fid || undefined, name, thumbPath, fullPath, bytes, sourceMachine });
      }
    } else {
      otherFiles.push({ kind: "file", name, bytes });
    }
  }

  if (
    msg.bundle_ref &&
    Array.isArray(msg.bundle_ref.entries) &&
    msg.bundle_ref.entries.length > 0 &&
    rawAttachments.length === 0
  ) {
    const bid = msg.bundle_ref.bundle_id;
    for (const entry of msg.bundle_ref.entries) {
      const ename = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : "附件";
      const emime = typeof entry.mime === "string" ? entry.mime.toLowerCase() : "";
      const ebytes = typeof entry.raw_bytes === "number" && entry.raw_bytes > 0 ? entry.raw_bytes : undefined;
      if (emime.startsWith("audio/") || /\.(m4a|mp3|ogg|opus|wav|aac|flac|webm)$/i.test(ename)) {
        otherFiles.push({ kind: "voice", name: ename, bytes: ebytes });
      } else if (emime.startsWith("image/") || IMAGE_EXT_RE.test(ename)) {
        const entryUrl =
          options?.buildEntryUrl && bid
            ? options.buildEntryUrl(bid, ename)
            : bid
              ? `/api/v1/bundles/${encodeURIComponent(bid)}/entries/${encodeURIComponent(ename)}`
              : "";
        if (entryUrl) {
          images.push({ name: ename, thumbPath: entryUrl, fullPath: entryUrl, bytes: ebytes });
        }
      } else {
        otherFiles.push({ kind: "file", name: ename, bytes: ebytes });
      }
    }
  }

  if (meta?.voice && typeof meta.voice === "object" && !otherFiles.some((f) => f.kind === "voice")) {
    const v = meta.voice as Record<string, unknown>;
    const durSec =
      typeof v.duration_ms === "number" && v.duration_ms > 0
        ? Math.max(1, Math.round(v.duration_ms / 1000))
        : 0;
    otherFiles.push({ kind: "voice", name: durSec > 0 ? `语音消息 ${durSec}″` : "语音消息" });
  }

  return { images, otherFiles, stickerLabel };
}

function PickerThumb({
  fileId,
  sourceMachine,
  rawThumbPath,
  alt,
  sizeClass = "w-10 h-10",
  buildFileUrl,
  resolveSocialMediaUrl,
  loadCachedImageUrl,
  onClick,
  fallback,
}: {
  fileId?: string;
  sourceMachine?: string;
  rawThumbPath?: string;
  alt: string;
  sizeClass?: string;
  buildFileUrl?: (fileId: string, variant?: "original" | "thumb", sourceMachine?: string) => string;
  resolveSocialMediaUrl?: (fileId: string) => string;
  loadCachedImageUrl?: (rawUrl: string) => Promise<string>;
  onClick?: (e: React.MouseEvent) => void;
  fallback: JSX.Element;
}): JSX.Element {
  const [src, setSrc] = useState<string>("");
  const [broken, setBroken] = useState(false);

  const resolvedRequestUrl = useMemo(() => {
    if (fileId && buildFileUrl) {
      return buildFileUrl(fileId, "thumb", sourceMachine);
    }
    if (rawThumbPath) {
      if (rawThumbPath.startsWith("blob:") || rawThumbPath.startsWith("data:") || /^https?:\/\//i.test(rawThumbPath)) {
        return rawThumbPath;
      }
      const sm = /^\/api\/v1\/social\/media\/([^/?#]+)/.exec(rawThumbPath);
      if (sm && sm[1] && resolveSocialMediaUrl) {
        return resolveSocialMediaUrl(decodeURIComponent(sm[1]));
      }
      const m = /^\/api\/v1\/files\/([^/?#]+)/.exec(rawThumbPath);
      if (m && m[1] && buildFileUrl) {
        return buildFileUrl(decodeURIComponent(m[1]), "thumb", sourceMachine);
      }
      return rawThumbPath;
    }
    return "";
  }, [buildFileUrl, fileId, rawThumbPath, resolveSocialMediaUrl, sourceMachine]);

  useEffect(() => {
    let cancelled = false;
    setBroken(false);
    if (!resolvedRequestUrl) {
      setSrc("");
      return;
    }
    if (resolvedRequestUrl.startsWith("blob:") || resolvedRequestUrl.startsWith("data:")) {
      setSrc(resolvedRequestUrl);
      return;
    }
    if (!loadCachedImageUrl) {
      setSrc(resolvedRequestUrl);
      return;
    }
    void loadCachedImageUrl(resolvedRequestUrl)
      .then((res) => {
        if (cancelled) return;
        if (res && !res.startsWith("__CATLINK_")) {
          setSrc(res);
        } else {
          setSrc("");
        }
      })
      .catch(() => {
        if (!cancelled) setSrc("");
      });
    return () => {
      cancelled = true;
    };
  }, [loadCachedImageUrl, resolvedRequestUrl]);

  const content =
    src && !broken ? (
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onError={() => setBroken(true)}
        className="w-full h-full object-cover"
      />
    ) : (
      fallback
    );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={`点击查看大图：${alt}`}
        aria-label={`查看大图 ${alt}`}
        className={`${sizeClass} rounded-lg overflow-hidden shrink-0 flex items-center justify-center cursor-pointer ring-1 ring-black/10 transition-transform active:scale-95`}
        style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
      >
        {content}
      </button>
    );
  }
  return (
    <span
      className={`${sizeClass} rounded-lg overflow-hidden shrink-0 flex items-center justify-center ring-1 ring-black/10`}
      style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
    >
      {content}
    </span>
  );
}

function makeRefId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function renderTransferKindIcon(kind: TransferItem["kind"]): JSX.Element {
  switch (kind) {
    case "image":
      return <ImageIcon className="w-3.5 h-3.5 shrink-0" style={{ color: "#06b6d4" }} />;
    case "voice":
      return <Mic className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />;
    case "text":
      return <MessageSquare className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--warn)" }} />;
    case "file":
    default:
      return <FileText className="w-3.5 h-3.5 shrink-0" style={{ color: "#0ea5e9" }} />;
  }
}

export function MentionContextPicker({
  open,
  triggerChar,
  query,
  isBoard,
  activeEntityId = null,
  ownerPeerId,
  selfUid = null,
  boardMembers = [],
  loadingBoardMembers = false,
  allEntities = [],
  personalization,
  transferItems = [],
  loadingTransfer = false,
  buildFileUrl,
  buildEntryUrl,
  resolveSocialMediaUrl,
  loadCachedImageUrl,
  onOpenLightbox,
  onPreviewContextTarget,
  onRefreshTransferItems,
  onFetchConversationMessages,
  onAddMention,
  onAddContextRef,
  onClose,
}: MentionContextPickerProps): JSX.Element | null {
  const safePersonalization = personalization || EMPTY_PERSONALIZATION;
  const showBoardMentionSection = isBoard && triggerChar === "@";

  const [localQuery, setLocalQuery] = useState(query);
  const [manualAliasInput, setManualAliasInput] = useState("");
  const [transferExpanded, setTransferExpanded] = useState(false);
  const [selectedTransferIds, setSelectedTransferIds] = useState<string[]>([]);

  useEffect(() => {
    setSelectedTransferIds((prev) => {
      if (prev.length === 0) return prev;
      const validIds = new Set(transferItems.map((it) => it.item_id));
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [transferItems]);

  // Selected conversation for 2nd-level depth picker
  const [expandedEntityId, setExpandedEntityId] = useState<string | null>(null);
  const [pickingMsgsEntityId, setPickingMsgsEntityId] = useState<string | null>(null);
  const [convMessagesByEntity, setConvMessagesByEntity] = useState<Record<string, CleanMessageView[]>>({});
  const [loadingConvMsgsId, setLoadingConvMsgsId] = useState<string | null>(null);
  const [convMsgsError, setConvMsgsError] = useState<string | null>(null);
  const [selectedConvMsgIds, setSelectedConvMsgIds] = useState<string[]>([]);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const convFetchSeqRef = useRef(0);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const pickingMsgsEntityIdRef = useRef(pickingMsgsEntityId);
  pickingMsgsEntityIdRef.current = pickingMsgsEntityId;
  const expandedEntityIdRef = useRef(expandedEntityId);
  expandedEntityIdRef.current = expandedEntityId;
  const transferExpandedRef = useRef(transferExpanded);
  transferExpandedRef.current = transferExpanded;

  const stepBackPickerRef = useRef<() => void>(() => {});
  stepBackPickerRef.current = () => {
    if (pickingMsgsEntityIdRef.current) {
      setPickingMsgsEntityId(null);
      setSelectedConvMsgIds([]);
      setConvMsgsError(null);
      return;
    }
    if (expandedEntityIdRef.current) {
      setExpandedEntityId(null);
      return;
    }
    if (transferExpandedRef.current) {
      setTransferExpanded(false);
      return;
    }
    onCloseRef.current();
  };

  useEffect(() => {
    if (!open) return;
    return registerCatLinkBackHandler(() => {
      stepBackPickerRef.current();
      return true;
    }, 20);
  }, [open]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync external inline query whenever opened or query changes
  useEffect(() => {
    if (open) {
      setLocalQuery(query);
    }
  }, [open, query]);

  // Clear cached conversation messages & transient selection whenever picker re-opens or closes
  useEffect(() => {
    convFetchSeqRef.current += 1;
    setConvMessagesByEntity({});
    setLoadingConvMsgsId(null);
    setConvMsgsError(null);
    if (!open) {
      setExpandedEntityId(null);
      setPickingMsgsEntityId(null);
      setSelectedConvMsgIds([]);
      setSelectedTransferIds([]);
      setManualAliasInput("");
      setTransferExpanded(false);
    }
  }, [open]);

  // Esc steps back through sub-panels before closing the picker cleanly
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || hasCatLinkBackHandlerAbove(20)) return;
        e.preventDefault();
        e.stopPropagation();
        stepBackPickerRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);

  const effectiveQuery = localQuery.trim().toLowerCase();
  const isCurrentFriendChat = isFriendEntityId(activeEntityId);

  // Hard isolation: boards are strictly AI-only and never include social friends/rooms
  const nonSocialEntities = useMemo(
    () =>
      allEntities.filter(
        (e) => !isFriendEntity(e) && !isRoomEntity(e) && !isSocialEntityId(e.entity_id)
      ),
    [allEntities]
  );

  // Active board members with graceful fallback to directory entities if backend returns none
  const { resolvedBoardMembers, usingFallbackMembers } = useMemo(() => {
    const sanitizedBoardMembers = boardMembers.filter(
      (m) =>
        !isSocialEntityId(m.entity_id) &&
        !isSocialEntityId(m.member_id) &&
        !isSocialEntityId(m.member_key)
    );
    if (sanitizedBoardMembers.length > 0) {
      return { resolvedBoardMembers: sanitizedBoardMembers, usingFallbackMembers: false };
    }
    const fallback: BoardMemberInfo[] = [];
    const seen = new Set<string>();
    const candidates = nonSocialEntities
      .filter(
        (e) =>
          e.kind !== "inbox" &&
          e.kind !== "transfer" &&
          e.kind !== "board" &&
          e.entity_id !== INBOX_ENTITY_ID &&
          e.entity_id !== TRANSFER_ENTITY_ID &&
          e.entity_id !== activeEntityId
      )
      .sort((a, b) => {
        const aScore = (a.source_kind === "shared_contact" ? 2 : 0) + (a.online ? 1 : 0);
        const bScore = (b.source_kind === "shared_contact" ? 2 : 0) + (b.online ? 1 : 0);
        if (bScore !== aScore) return bScore - aScore;
        return (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
      });

    for (const ent of candidates) {
      const coords = parseEntityCoordinates(ent);
      const title = getFriendlyDisplayTitle(ent, safePersonalization);
      const alias =
        ent.alias?.trim() ||
        safePersonalization.entity_aliases?.[ent.entity_id]?.trim() ||
        title;
      const key = `${alias.toLowerCase()}|${coords.machine_id || ""}|${coords.host || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fallback.push({
        member_id: coords.conversation_id || ent.entity_id,
        alias,
        title,
        machine_id: coords.machine_id,
        host: coords.host,
        conversation_id: coords.conversation_id,
        role: ent.source_kind === "shared_contact" ? "共享维护" : ent.workspace || undefined,
        online: ent.online,
      });
      if (fallback.length >= 12) break;
    }
    return { resolvedBoardMembers: fallback, usingFallbackMembers: true };
  }, [activeEntityId, boardMembers, nonSocialEntities, safePersonalization]);

  const boardResolveCtx = useMemo<BoardResolveContext>(
    () => ({
      entities: nonSocialEntities,
      personalization: {
        entity_aliases: safePersonalization.entity_aliases || {},
        resolved_titles: safePersonalization.resolved_titles || {},
        entity_avatars: safePersonalization.entity_avatars || {},
        owner_display_name: "主人",
        owner_avatar_data_url: null,
      },
      ownerPeerId,
    }),
    [nonSocialEntities, ownerPeerId, safePersonalization]
  );

  const resolvedBoardEntries = useMemo(() => {
    return resolvedBoardMembers
      .map((member) => {
        if (
          isSocialEntityId(member.entity_id) ||
          isSocialEntityId(member.member_id) ||
          isSocialEntityId(member.member_key)
        ) {
          return null;
        }
        const actor = resolveBoardMemberDisplay(member, boardResolveCtx);
        if (actor.isOwner || isSocialEntityId(actor.entityId)) return null;
        // Prefer canonical member_key / entity_id for exact backend mention resolution (avoids duplicate title mismatch)
        const routeAlias =
          member.member_key?.trim() ||
          actor.entityId ||
          (member.alias && !member.alias.trim().startsWith("[") ? member.alias.trim() : "") ||
          member.member_id?.trim() ||
          actor.displayName;
        if (isSocialEntityId(routeAlias)) return null;
        return { member, actor, routeAlias };
      })
      .filter((x): x is { member: BoardMemberInfo; actor: ReturnType<typeof resolveBoardMemberDisplay>; routeAlias: string } => Boolean(x));
  }, [boardResolveCtx, resolvedBoardMembers]);

  const showMentionAllOption = useMemo(() => {
    if (!showBoardMentionSection) return false;
    if (!effectiveQuery) return true;
    const allHay = "all @all 全体成员 全体 所有人 广播 everyone";
    return allHay.includes(effectiveQuery);
  }, [effectiveQuery, showBoardMentionSection]);

  const filteredBoardMembers = useMemo(() => {
    const safeEntries = resolvedBoardEntries.filter(
      ({ member, actor }) =>
        !isSocialEntityId(actor.entityId) &&
        !isSocialEntityId(member.entity_id) &&
        !isSocialEntityId(member.member_id) &&
        !isSocialEntityId(member.member_key)
    );
    if (!effectiveQuery) return safeEntries;
    return safeEntries.filter(({ member, actor }) => {
      const hay = [
        actor.displayName,
        member.title,
        member.alias,
        member.member_id,
        member.role,
        actor.machineId || member.machine_id,
        formatMachineName(actor.machineId || member.machine_id),
        actor.host || member.host,
        formatHostName(actor.host || member.host),
        actor.workspace || member.workspace,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(effectiveQuery);
    });
  }, [effectiveQuery, resolvedBoardEntries]);

  // Human friends available as AI read-only context references (strictly excluded inside friend DMs & when blocked)
  const availableFriendEntities = useMemo(() => {
    if (isCurrentFriendChat) return [];
    return allEntities.filter(
      (ent) => isFriendEntity(ent) && !ent.blocked && ent.entity_id !== activeEntityId
    );
  }, [activeEntityId, allEntities, isCurrentFriendChat]);

  const filteredFriendEntities = useMemo(() => {
    if (availableFriendEntities.length === 0) return [];
    const matched = effectiveQuery
      ? availableFriendEntities.filter((ent) => {
          const friendly = getFriendlyDisplayTitle(ent, safePersonalization);
          const customAlias = safePersonalization.entity_aliases?.[ent.entity_id] || "";
          const hay = [
            friendly,
            ent.title,
            ent.alias,
            customAlias,
            ent.note,
            ent.peer_uid,
            ent.entity_id,
            "好友 真人",
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return hay.includes(effectiveQuery);
        })
      : availableFriendEntities;

    return [...matched].sort((a, b) => {
      const onlineDiff = Number(Boolean(b.online)) - Number(Boolean(a.online));
      if (onlineDiff !== 0) return onlineDiff;
      return (b.last_message_at_ms || b.last_activity_ms || 0) - (a.last_message_at_ms || a.last_activity_ms || 0);
    });
  }, [availableFriendEntities, effectiveQuery, safePersonalization]);

  // Filterable transfer items
  const filteredTransferItems = useMemo(() => {
    if (!effectiveQuery) return transferItems;
    return transferItems.filter((item) => {
      const hay = [
        item.name,
        item.body_preview,
        item.kind,
        item.source_machine,
        item.from_machine,
        item.source_peer,
        formatTransferSourceLabel(item),
        item.local_cached === false ? "按需拉取" : "",
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(effectiveQuery);
    });
  }, [effectiveQuery, transferItems]);

  // Filterable AI conversation entities (strictly excluding inbox, transfer, and social friends/rooms)
  const filteredEntities = useMemo(() => {
    const base = nonSocialEntities.filter(
      (ent) =>
        ent.kind !== "inbox" &&
        ent.kind !== "transfer" &&
        ent.entity_id !== INBOX_ENTITY_ID &&
        ent.entity_id !== TRANSFER_ENTITY_ID &&
        ent.entity_id !== activeEntityId
    );

    const matched = effectiveQuery
      ? base.filter((ent) => {
          const friendly = getFriendlyDisplayTitle(ent, safePersonalization);
          const customAlias = safePersonalization.entity_aliases?.[ent.entity_id] || "";
          const hay = [
            friendly,
            ent.title,
            ent.alias,
            customAlias,
            ent.note,
            ent.machine_id,
            formatMachineName(ent.machine_id),
            ent.host,
            formatHostName(ent.host),
            ent.workspace,
            ent.group,
            ent.conversation_id,
            ent.entity_id,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return hay.includes(effectiveQuery);
        })
      : base;

    return [...matched].sort((a, b) => {
      const onlineDiff = Number(Boolean(b.online)) - Number(Boolean(a.online));
      if (onlineDiff !== 0) return onlineDiff;
      return (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
    });
  }, [activeEntityId, effectiveQuery, nonSocialEntities, safePersonalization]);

  if (!open) return null;

  const toggleTransferSelection = (itemId: string) => {
    setSelectedTransferIds((prev) =>
      prev.includes(itemId) ? prev.filter((id) => id !== itemId) : [...prev, itemId]
    );
  };

  const transferItemToPreviewItem = (item: TransferItem): ContextRefPreviewItem => {
    const isImg = item.kind === "image";
    const thumbPath = isImg
      ? item.thumb_url || (item.file_id ? `/api/v1/files/${encodeURIComponent(item.file_id)}?variant=thumb` : undefined)
      : undefined;
    const fullPath = isImg && item.file_id
      ? `/api/v1/files/${encodeURIComponent(item.file_id)}`
      : thumbPath;
    return {
      id: item.item_id,
      kind: item.kind,
      name: item.name || (item.kind === "text" ? "备忘文本" : "传输助手条目"),
      text: item.body_preview?.trim() || undefined,
      bytes: item.bytes,
      file_id: item.file_id,
      msg_id: item.msg_id,
      thumb_url: thumbPath,
      full_url: fullPath,
      created_at_ms: item.created_at_ms,
      source_label: formatTransferSourceLabel(item) || undefined,
    };
  };

  const buildTransferRefFromItems = (items: TransferItem[]): ContextReference => {
    const fileIds = items.map((i) => i.file_id).filter((v): v is string => Boolean(v));
    const msgIds = items.map((i) => i.msg_id).filter((v): v is string => Boolean(v));
    const previewItems = items.map(transferItemToPreviewItem);
    if (items.length === 1) {
      const only = items[0];
      const title =
        only.kind === "text"
          ? only.body_preview?.trim().slice(0, 28) || only.name || "文本备忘"
          : only.name || only.body_preview?.slice(0, 28) || "传输助手条目";
      return {
        id: makeRefId("ref_tr"),
        kind: "transfer",
        entity_id: TRANSFER_ENTITY_ID,
        ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
        ...(msgIds.length > 0 ? { message_ids: msgIds } : {}),
        title,
        label: title,
        preview:
          only.body_preview?.trim().slice(0, 120) ||
          (only.bytes ? formatBytes(only.bytes) : undefined),
        preview_items: previewItems,
      };
    }
    const first = items[0];
    const firstName =
      first.kind === "text"
        ? first.body_preview?.trim().slice(0, 16) || "备忘"
        : first.name || first.body_preview?.slice(0, 18) || "文件";
    const summaryLabel = `${firstName} 等 ${items.length} 项`;
    return {
      id: makeRefId("ref_tr"),
      kind: "transfer",
      entity_id: TRANSFER_ENTITY_ID,
      ...(fileIds.length > 0 ? { file_ids: fileIds } : {}),
      ...(msgIds.length > 0 ? { message_ids: msgIds } : {}),
      title: "文件传输助手",
      label: summaryLabel,
      preview: items
        .map((i) => (i.kind === "text" ? i.body_preview?.trim().slice(0, 24) : i.name) || "条目")
        .slice(0, 4)
        .join("、"),
      preview_items: previewItems,
    };
  };

  const handleOpenTransferImageLightbox = (targetItem: TransferItem) => {
    if (!onOpenLightbox || !targetItem.file_id) return;
    const imageItems = filteredTransferItems.filter((it) => it.kind === "image" && Boolean(it.file_id));
    const list = (imageItems.length > 0 ? imageItems : [targetItem]).map((it) => {
      const fid = it.file_id!;
      const srcMachine = it.source_machine || undefined;
      const thumbUrl = buildFileUrl
        ? buildFileUrl(fid, "thumb", srcMachine)
        : it.thumb_url || `/api/v1/files/${encodeURIComponent(fid)}?variant=thumb`;
      const rawUrl = buildFileUrl
        ? buildFileUrl(fid, "original", srcMachine)
        : `/api/v1/files/${encodeURIComponent(fid)}`;
      return { url: thumbUrl, rawUrl, name: it.name || "图片" };
    });
    const idx = Math.max(0, imageItems.findIndex((it) => it.item_id === targetItem.item_id));
    onOpenLightbox(list, idx);
  };

  const handlePreviewSingleTransferItem = (item: TransferItem) => {
    if (item.kind === "image" && item.file_id && onOpenLightbox) {
      handleOpenTransferImageLightbox(item);
      return;
    }
    onPreviewContextTarget?.({
      kind: "transfer",
      title: item.kind === "text" ? "文件传输助手 · 文本备忘" : item.name || "传输助手条目",
      subtitle: [
        item.bytes ? formatBytes(item.bytes) : null,
        formatTransferSourceLabel(item) || null,
      ]
        .filter(Boolean)
        .join(" · "),
      badge: "文件传输助手",
      items: [transferItemToPreviewItem(item)],
    });
  };

  const handleConfirmSelectedTransferItems = () => {
    const picked = transferItems.filter((item) => selectedTransferIds.includes(item.item_id));
    if (picked.length === 0) return;
    onAddContextRef(buildTransferRefFromItems(picked));
    setSelectedTransferIds([]);
    onClose();
  };

  const handleQuickAddSingleTransferItem = (item: TransferItem) => {
    onAddContextRef(buildTransferRefFromItems([item]));
    onClose();
  };

  const handleAddFriendRef = (ent: DirectoryEntity, rounds: number) => {
    const displayTitle = getFriendlyDisplayTitle(ent, safePersonalization);
    const peerUid = ent.peer_uid?.trim() || parseDmPeerUid(ent.entity_id, selfUid);
    const depthTag = rounds === 0 ? "仅名片" : `最近 ${rounds} 轮`;
    const ref: ContextReference = {
      id: makeRefId("ref_friend"),
      kind: "friend",
      entity_id: ent.entity_id,
      ...(peerUid ? { peer_uid: peerUid } : {}),
      title: displayTitle,
      recent_rounds: rounds,
      label: `${displayTitle} · ${depthTag}`,
      ...(ent.last_preview?.trim() ? { preview: ent.last_preview.trim().slice(0, 80) } : {}),
    };
    onAddContextRef(ref);
    onClose();
  };

  const handleAddConversationRef = (ent: DirectoryEntity, rounds: number) => {
    const coords = parseEntityCoordinates(ent);
    const friendlyTitle = getFriendlyDisplayTitle(ent, safePersonalization);
    const depthTag = rounds === 0 ? "坐标名片" : `近 ${rounds} 轮`;
    const resolvedConvId = coords.conversation_id || coords.board_id;
    const ref: ContextReference = {
      id: makeRefId("ref_conv"),
      kind: "conversation",
      entity_id: ent.entity_id,
      ...(coords.machine_id ? { machine_id: coords.machine_id } : {}),
      ...(coords.host ? { host: coords.host } : {}),
      ...(resolvedConvId ? { conversation_id: resolvedConvId } : {}),
      ...(ent.workspace ? { workspace: ent.workspace } : {}),
      title: friendlyTitle,
      recent_rounds: rounds,
      label: `${friendlyTitle} · ${depthTag}`,
    };
    onAddContextRef(ref);
    onClose();
  };

  const fetchSpecificMessages = async (ent: DirectoryEntity, forceRefresh = false) => {
    setConvMsgsError(null);
    if (!onFetchConversationMessages) {
      setConvMsgsError("当前暂未接通消息拉取接口，可直接按轮数引用");
      return;
    }
    if (!forceRefresh && (convMessagesByEntity[ent.entity_id]?.length || 0) > 0) {
      return;
    }

    const reqSeq = ++convFetchSeqRef.current;
    setLoadingConvMsgsId(ent.entity_id);
    try {
      const msgs = await onFetchConversationMessages(ent.entity_id);
      if (!mountedRef.current || reqSeq !== convFetchSeqRef.current) return;
      const latest15 = Array.isArray(msgs) ? msgs.slice(-15).reverse() : [];
      // Cache only non-empty results so empty/stale snapshots are never pinned across retries
      setConvMessagesByEntity((prev) => {
        if (latest15.length === 0) {
          if (!(ent.entity_id in prev)) return prev;
          const copy = { ...prev };
          delete copy[ent.entity_id];
          return copy;
        }
        return { ...prev, [ent.entity_id]: latest15 };
      });
    } catch (err) {
      if (mountedRef.current && reqSeq === convFetchSeqRef.current) {
        const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "拉取对话消息失败";
        setConvMsgsError(msg);
      }
    } finally {
      if (mountedRef.current && reqSeq === convFetchSeqRef.current) {
        setLoadingConvMsgsId((prev) => (prev === ent.entity_id ? null : prev));
      }
    }
  };

  const handleOpenSpecificMessages = async (ent: DirectoryEntity) => {
    if (pickingMsgsEntityId === ent.entity_id) {
      setPickingMsgsEntityId(null);
      setSelectedConvMsgIds([]);
      setConvMsgsError(null);
      return;
    }
    setPickingMsgsEntityId(ent.entity_id);
    setSelectedConvMsgIds([]);
    await fetchSpecificMessages(ent, false);
  };

  const togglePickedConvMsg = (msgId: string) => {
    setSelectedConvMsgIds((prev) => {
      if (prev.includes(msgId)) return prev.filter((id) => id !== msgId);
      if (prev.length >= MAX_PICKED_MESSAGES) return prev;
      return [...prev, msgId];
    });
  };

  const handleConfirmPickedMessages = (ent: DirectoryEntity) => {
    if (selectedConvMsgIds.length === 0) return;
    const friendlyTitle = getFriendlyDisplayTitle(ent, safePersonalization);
    const isFriend = isFriendEntity(ent);
    const allMsgs = convMessagesByEntity[ent.entity_id] || [];
    const chosenMsgs = allMsgs.filter((m) => selectedConvMsgIds.includes(m.msg_id));
    const snippet = chosenMsgs
      .map((m) => {
        const cleanBody = (m.body || "").replace(/\s+/g, " ").trim();
        if (cleanBody) return cleanBody.slice(0, 40);
        const media = extractMessageMediaForPicker(m, isFriend);
        if (media.images.length > 0) return `[图片] ${media.images[0].name}`;
        if (media.otherFiles.length > 0) return `[文件] ${media.otherFiles[0].name}`;
        return "[附件]";
      })
      .filter(Boolean)
      .join(" | ");

    const previewItems: ContextRefPreviewItem[] = [];
    for (const m of chosenMsgs) {
      const who = isOwnerMessage(m, ownerPeerId, selfUid)
        ? isFriend
          ? "我"
          : "主人"
        : isFriend
          ? friendlyTitle
          : resolveSafeMessageSenderTitle(m, friendlyTitle, ent.conversation_id);
      const media = extractMessageMediaForPicker(m, isFriend, {
        resolveSocialMediaUrl,
        buildEntryUrl,
      });
      const cleanBody = (m.body || "").trim();
      const attachedItems = [
        ...media.images.map((img, idx) => ({
          id: `msg_${m.msg_id}_img_${idx}`,
          kind: "image" as const,
          name: img.name,
          bytes: img.bytes,
          file_id: isFriend ? undefined : img.fileId,
          thumb_url: img.thumbPath,
          full_url: img.fullPath,
        })),
        ...media.otherFiles.map((f, idx) => ({
          id: `msg_${m.msg_id}_file_${idx}`,
          kind: f.kind,
          name: f.name,
          bytes: f.bytes,
        })),
      ];
      // Aggregate each referenced message into ONE atomic card bound 1:1 to `m.msg_id`
      // so removing a card in preview always removes the exact underlying `msg_id`.
      previewItems.push({
        id: `msg_${m.msg_id}`,
        kind: "message",
        msg_id: m.msg_id,
        sender: who,
        text:
          cleanBody ||
          (media.stickerLabel
            ? `[表情包: ${media.stickerLabel}]`
            : media.images.length > 0
              ? media.images.length === 1
                ? `[图片] ${media.images[0].name}`
                : `[${media.images.length} 张图片]`
              : media.otherFiles.length > 0
                ? media.otherFiles[0].kind === "voice"
                  ? `[语音] ${media.otherFiles[0].name}`
                  : `[文件] ${media.otherFiles[0].name}`
                : "[附件消息]"),
        ...(attachedItems.length > 0 ? { attached_items: attachedItems } : {}),
        created_at_ms: m.created_at_ms,
      });
    }

    if (isFriend) {
      const peerUid = ent.peer_uid?.trim() || parseDmPeerUid(ent.entity_id, selfUid);
      onAddContextRef({
        id: makeRefId("ref_friend_msg"),
        kind: "friend",
        entity_id: ent.entity_id,
        ...(peerUid ? { peer_uid: peerUid } : {}),
        title: friendlyTitle,
        message_ids: [...selectedConvMsgIds],
        label: `${friendlyTitle} · 指定 ${selectedConvMsgIds.length} 条消息`,
        preview: snippet || undefined,
        preview_items: previewItems,
      });
      setSelectedConvMsgIds([]);
      setPickingMsgsEntityId(null);
      onClose();
      return;
    }

    const coords = parseEntityCoordinates(ent);
    const resolvedConvId = coords.conversation_id || coords.board_id;

    onAddContextRef({
      id: makeRefId("ref_conv_msg"),
      kind: "conversation",
      entity_id: ent.entity_id,
      ...(coords.machine_id ? { machine_id: coords.machine_id } : {}),
      ...(coords.host ? { host: coords.host } : {}),
      ...(resolvedConvId ? { conversation_id: resolvedConvId } : {}),
      ...(ent.workspace ? { workspace: ent.workspace } : {}),
      title: friendlyTitle,
      message_ids: [...selectedConvMsgIds],
      label: `${friendlyTitle} · 指定 ${selectedConvMsgIds.length} 条消息`,
      preview: snippet || undefined,
      preview_items: previewItems,
    });
    setSelectedConvMsgIds([]);
    setPickingMsgsEntityId(null);
    onClose();
  };

  const renderSpecificMessagesSelector = (
    ent: DirectoryEntity,
    friendlyTitle: string,
    accentTheme: "purple" | "green"
  ): JSX.Element => {
    const convMsgs = convMessagesByEntity[ent.entity_id] || [];
    const isLoadingMsgs = loadingConvMsgsId === ent.entity_id;
    const isGreen = accentTheme === "green";
    const accentHex = isGreen ? "#10b981" : "#8b5cf6";
    const pickedBg = isGreen ? "rgba(16, 185, 129, 0.16)" : "rgba(139, 92, 246, 0.18)";
    const pickedBorder = isGreen ? "rgba(16, 185, 129, 0.44)" : "rgba(139, 92, 246, 0.42)";

    return (
      <div
        className="rounded-xl p-2 space-y-1.5 min-w-0"
        style={{
          background: "rgba(var(--surface-rgb), 0.65)",
          border: "1px solid var(--border-subtle)",
        }}
      >
        <div className="flex items-center justify-between gap-2 text-[10.5px] opacity-75">
          <span className="truncate">
            最近 15 条纯净消息（勾选 1~{MAX_PICKED_MESSAGES} 条）
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <span>
              已选 {selectedConvMsgIds.length}/{MAX_PICKED_MESSAGES}
            </span>
            {onFetchConversationMessages && (
              <button
                type="button"
                disabled={isLoadingMsgs}
                onClick={() => void fetchSpecificMessages(ent, true)}
                title="刷新最近消息"
                aria-label="刷新最近消息"
                className="p-0.5 rounded-full hover:bg-black/10 cursor-pointer disabled:opacity-40"
              >
                <RefreshCw className={`w-3 h-3 ${isLoadingMsgs ? "animate-spin" : ""}`} />
              </button>
            )}
          </div>
        </div>

        {isLoadingMsgs ? (
          <div className="py-3 flex items-center justify-center gap-1.5 text-[11px] opacity-70">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>正在读取该对话最近消息...</span>
          </div>
        ) : convMsgsError ? (
          <div className="py-2 text-[11px] text-center space-y-1.5">
            <div style={{ color: "var(--danger)" }}>{convMsgsError}</div>
            {onFetchConversationMessages && (
              <button
                type="button"
                onClick={() => void fetchSpecificMessages(ent, true)}
                className="spring-btn px-2.5 py-0.5 rounded-full text-[10.5px] font-medium cursor-pointer"
                style={{
                  background: "var(--accent-soft)",
                  color: "var(--accent-strong)",
                }}
              >
                重新拉取
              </button>
            )}
          </div>
        ) : convMsgs.length === 0 ? (
          <div className="py-2 text-[11px] opacity-65 text-center">
            该对话暂无可挑选的纯净消息记录
          </div>
        ) : (
          <>
            <div className="max-h-[210px] overflow-y-auto space-y-1.5 pr-0.5">
              {convMsgs.map((m) => {
                const picked = selectedConvMsgIds.includes(m.msg_id);
                const disabled = !picked && selectedConvMsgIds.length >= MAX_PICKED_MESSAGES;
                const who = isOwnerMessage(m, ownerPeerId, selfUid)
                  ? isGreen
                    ? "我"
                    : "主人"
                  : isGreen
                    ? friendlyTitle
                    : resolveSafeMessageSenderTitle(m, friendlyTitle, ent.conversation_id);
                const media = extractMessageMediaForPicker(m, isGreen, {
                  resolveSocialMediaUrl,
                  buildEntryUrl,
                });
                const cleanBody = (m.body || "").replace(/\s+/g, " ").trim();
                const fallbackMediaSummary = media.stickerLabel
                  ? `[表情包: ${media.stickerLabel}]`
                  : media.images.length > 0
                    ? media.images.length === 1
                      ? `[图片] ${media.images[0].name}`
                      : `[${media.images.length} 张图片] ${media.images[0].name}`
                    : media.otherFiles.length > 0
                      ? media.otherFiles[0].kind === "voice"
                        ? `[语音] ${media.otherFiles[0].name}`
                        : `[文件] ${media.otherFiles[0].name}`
                      : "[附件消息]";
                const displaySnippet = cleanBody || fallbackMediaSummary;
                return (
                  <div
                    key={m.msg_id}
                    className="w-full px-2 py-1.5 rounded-xl flex items-start gap-2 min-w-0"
                    style={{
                      background: picked ? pickedBg : "rgba(var(--surface-muted-rgb), 0.45)",
                      border: `1px solid ${picked ? pickedBorder : "transparent"}`,
                    }}
                  >
                    <div className="flex-1 min-w-0 space-y-1">
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={() => togglePickedConvMsg(m.msg_id)}
                        className="w-full min-w-0 flex items-start gap-2 text-left cursor-pointer disabled:opacity-45"
                      >
                        <span
                          className="w-3.5 h-3.5 mt-0.5 rounded flex items-center justify-center shrink-0 border"
                          style={
                            picked
                              ? {
                                  background: accentHex,
                                  borderColor: accentHex,
                                  color: "#ffffff",
                                }
                              : { borderColor: "var(--border-subtle)" }
                          }
                        >
                          {picked && <Check className="w-2.5 h-2.5" />}
                        </span>
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center justify-between gap-1 text-[10px] opacity-70">
                            <span className="font-semibold truncate">{who}</span>
                            <span className="shrink-0">
                              {formatRelativeTimeShort(m.created_at_ms)}
                            </span>
                          </div>
                          <div className="text-[11px] leading-snug line-clamp-2 break-words">
                            {displaySnippet}
                          </div>
                        </div>
                      </button>
                      {media.images.length > 0 && (
                        <div className="flex items-center gap-1 pt-0.5 pl-5 flex-wrap">
                          {media.images.slice(0, 3).map((img, iIdx) => (
                            <PickerThumb
                              key={`${m.msg_id}_t_${iIdx}`}
                              fileId={isGreen ? undefined : img.fileId}
                              sourceMachine={img.sourceMachine}
                              rawThumbPath={img.thumbPath}
                              alt={img.name}
                              sizeClass="w-9 h-9"
                              buildFileUrl={buildFileUrl}
                              resolveSocialMediaUrl={resolveSocialMediaUrl}
                              loadCachedImageUrl={loadCachedImageUrl}
                              fallback={<ImageIcon className="w-3.5 h-3.5 opacity-60" />}
                              onClick={
                                onOpenLightbox
                                  ? (e) => {
                                      e.stopPropagation();
                                      const lbItems = media.images.map((im) => ({
                                        url:
                                          !isGreen && im.fileId && buildFileUrl
                                            ? buildFileUrl(im.fileId, "thumb", im.sourceMachine)
                                            : isGreen && im.fileId && resolveSocialMediaUrl
                                              ? resolveSocialMediaUrl(im.fileId)
                                              : im.thumbPath,
                                        rawUrl:
                                          !isGreen && im.fileId && buildFileUrl
                                            ? buildFileUrl(im.fileId, "original", im.sourceMachine)
                                            : isGreen && im.fileId && resolveSocialMediaUrl
                                              ? resolveSocialMediaUrl(im.fileId)
                                              : im.fullPath,
                                        name: im.name,
                                      }));
                                      onOpenLightbox(lbItems, iIdx);
                                    }
                                  : undefined
                              }
                            />
                          ))}
                          {media.images.length > 3 && (
                            <span
                              className="text-[10px] px-1.5 py-0.5 rounded-md font-medium"
                              style={{ background: "rgba(var(--surface-rgb), 0.72)" }}
                            >
                              +{media.images.length - 3}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    {onPreviewContextTarget && (
                      <button
                        type="button"
                        onClick={() => {
                          const attachedItems = [
                            ...media.images.map((im, idx) => ({
                              id: `pv_${m.msg_id}_img_${idx}`,
                              kind: "image" as const,
                              file_id: isGreen ? undefined : im.fileId,
                              name: im.name,
                              bytes: im.bytes,
                              thumb_url: im.thumbPath,
                              full_url: im.fullPath,
                            })),
                            ...media.otherFiles.map((f, idx) => ({
                              id: `pv_${m.msg_id}_file_${idx}`,
                              kind: f.kind,
                              name: f.name,
                              bytes: f.bytes,
                            })),
                          ];
                          const previewItems: ContextRefPreviewItem[] = [
                            {
                              id: `pv_${m.msg_id}`,
                              kind: "message",
                              msg_id: m.msg_id,
                              sender: who,
                              text: m.body?.trim() || displaySnippet,
                              ...(attachedItems.length > 0 ? { attached_items: attachedItems } : {}),
                              created_at_ms: m.created_at_ms,
                            },
                          ];
                          onPreviewContextTarget({
                            kind: isGreen ? "friend" : "conversation",
                            title: `${friendlyTitle} · 消息预览`,
                            subtitle: `${who} · ${formatRelativeTimeShort(m.created_at_ms)}`,
                            badge: isGreen ? "好友只读参考" : "对话消息",
                            items: previewItems,
                          });
                        }}
                        title="查看完整内容与图片"
                        aria-label="预览消息内容"
                        className="p-1 rounded-lg opacity-65 hover:opacity-100 hover:bg-black/10 cursor-pointer shrink-0"
                      >
                        <Eye className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="flex justify-end pt-0.5">
              <button
                type="button"
                disabled={selectedConvMsgIds.length === 0}
                onClick={() => handleConfirmPickedMessages(ent)}
                className="spring-btn px-3 py-1 rounded-full text-[11px] font-semibold cursor-pointer disabled:opacity-40"
                style={{ background: accentHex, color: "#ffffff" }}
              >
                确认引用 ({selectedConvMsgIds.length})
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  const handleSubmitManualAlias = (rawAlias: string) => {
    const clean = rawAlias.trim().replace(/^@+/, "");
    if (!clean) return;
    onAddMention(clean, clean);
    setManualAliasInput("");
    onClose();
  };

  return (
    <>
      {/* Transparent click-away backdrop */}
      <div
        className="fixed inset-0 z-30 bg-transparent"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Floating liquid-glass picker card anchored cleanly above composer */}
      <div
        role="dialog"
        aria-label={showBoardMentionSection ? "唤醒成员与引用上下文" : "引用文件传输助手或其它对话"}
        onClick={(e) => e.stopPropagation()}
        className="anim-pop glass-panel relative z-40 w-full max-w-[480px] rounded-[22px] p-2.5 sm:p-3 shadow-2xl flex flex-col gap-2 min-w-0 max-h-[min(70vh,540px)] overflow-hidden box-border"
        style={{ background: "rgba(var(--surface-elevated-rgb), 0.985)" }}
      >
        {/* Top bar: mode badge + live search + close */}
        <div className="flex items-center gap-1.5 min-w-0 shrink-0">
          <div
            className="flex-1 min-w-0 flex items-center gap-1.5 px-2.5 py-1.5 rounded-full"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.78)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
            <input
              ref={searchInputRef}
              type="text"
              value={localQuery}
              onChange={(e) => setLocalQuery(e.target.value)}
              placeholder={
                showBoardMentionSection
                  ? "筛选 AI 成员、传输助手、好友或其它对话..."
                  : "按标题 / 好友昵称 / 备注 / 机器 / 宿主筛选..."
              }
              className="flex-1 min-w-0 bg-transparent outline-none text-[12px] placeholder:opacity-55"
              style={{ color: "var(--text-primary)" }}
            />
            {localQuery && (
              <button
                type="button"
                onClick={() => setLocalQuery("")}
                aria-label="清空筛选"
                className="p-0.5 rounded-full opacity-60 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭引用选择器"
            title="关闭 (Esc)"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.65)" }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden space-y-2.5 pr-0.5">
          {/* SECTION 1 (Board + @ only): Wake board members with @ penetration */}
          {showBoardMentionSection && (
            <section className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2 px-1 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Users className="w-3.5 h-3.5 shrink-0" style={{ color: "#0ea5e9" }} />
                  <span className="text-[11.5px] font-semibold truncate">
                    唤醒本板成员
                  </span>
                  <span
                    className="text-[10px] px-1.5 py-[1px] rounded-full shrink-0"
                    style={{
                      background: "rgba(14, 165, 233, 0.16)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    精准 @ 穿透静音
                  </span>
                </div>
                {loadingBoardMembers && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin opacity-65 shrink-0" />
                )}
              </div>

              {!loadingBoardMembers && usingFallbackMembers && resolvedBoardMembers.length > 0 && (
                <div className="px-1 text-[10.5px] opacity-65">
                  暂未拉到本板显式成员列表，已自动列出活跃共享对话，也可手动输入别名：
                </div>
              )}

              {showMentionAllOption || filteredBoardMembers.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {showMentionAllOption && (
                    <button
                      type="button"
                      onClick={() => {
                        onAddMention("all", "全体成员");
                        onClose();
                      }}
                      title="唤醒交流板内全部成员（@all 穿透静音）"
                      className="spring-btn max-w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-2xl text-left cursor-pointer"
                      style={{
                        background:
                          "linear-gradient(135deg, rgba(245, 158, 11, 0.22), rgba(249, 115, 22, 0.16))",
                        border: "1px solid rgba(245, 158, 11, 0.45)",
                        color: "var(--text-primary)",
                      }}
                    >
                      <Users
                        className="w-3.5 h-3.5 shrink-0"
                        style={{ color: "var(--warn)" }}
                      />
                      <span className="text-[12px] font-bold">全体成员</span>
                      <span
                        className="text-[10px] px-1.5 py-[1px] rounded-full font-semibold"
                        style={{
                          background: "rgba(245, 158, 11, 0.2)",
                          color: "var(--warn)",
                        }}
                      >
                        @all
                      </span>
                    </button>
                  )}
                  {filteredBoardMembers.map(({ member, actor, routeAlias }, idx) => {
                    const metaBits = [
                      formatMachineName(actor.machineId || member.machine_id),
                      formatHostName(actor.host || member.host),
                      actor.role || member.role,
                    ].filter(Boolean);
                    return (
                      <button
                        key={`${routeAlias}_${idx}`}
                        type="button"
                        onClick={() => {
                          onAddMention(routeAlias, actor.displayName);
                          onClose();
                        }}
                        title={`精准唤醒 @${actor.displayName}${metaBits.length ? ` (${metaBits.join(" · ")})` : ""}`}
                        className="spring-btn max-w-full flex items-center gap-1.5 px-2.5 py-1.5 rounded-2xl text-left cursor-pointer"
                        style={{
                          background: "rgba(14, 165, 233, 0.13)",
                          border: "1px solid rgba(14, 165, 233, 0.30)",
                          color: "var(--text-primary)",
                        }}
                      >
                        {actor.avatarDataUrl ? (
                          <img
                            src={actor.avatarDataUrl}
                            alt={actor.displayName}
                            className="w-4 h-4 rounded-full object-cover shrink-0"
                          />
                        ) : (
                          <AtSign
                            className="w-3 h-3 shrink-0"
                            style={{ color: "var(--accent-strong)" }}
                          />
                        )}
                        <span className="text-[12px] font-medium truncate max-w-[140px]">
                          {actor.displayName}
                        </span>
                        {member.online && (
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ background: "var(--ok)" }}
                          />
                        )}
                        {metaBits.length > 0 && (
                          <span className="text-[10px] opacity-65 truncate max-w-[100px]">
                            {metaBits.slice(0, 2).join("·")}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="px-2 py-1.5 text-[11px] opacity-65">
                  未匹配到预设成员，可直接手动输入别名唤醒
                </div>
              )}

              {/* Quick manual alias entry (wraps cleanly on 360px narrow viewports) */}
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5 min-w-0">
                {effectiveQuery && (
                  <button
                    type="button"
                    onClick={() => handleSubmitManualAlias(localQuery)}
                    className="spring-btn min-w-0 max-w-full px-2.5 py-1 rounded-full text-[11px] font-medium flex items-center gap-1 cursor-pointer shrink-0"
                    style={{
                      background: "var(--accent-soft)",
                      color: "var(--accent-strong)",
                    }}
                  >
                    <AtSign className="w-3 h-3 shrink-0" />
                    <span className="truncate min-w-0">直接唤醒 @{localQuery.trim()}</span>
                  </button>
                )}
                <div
                  className="flex-1 basis-[156px] min-w-0 max-w-full flex items-center gap-1 px-2 py-1 rounded-full"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.60)",
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <input
                    type="text"
                    value={manualAliasInput}
                    onChange={(e) => setManualAliasInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleSubmitManualAlias(manualAliasInput);
                      }
                    }}
                    placeholder="手动输入成员别名..."
                    className="flex-1 min-w-0 bg-transparent outline-none text-[11px] placeholder:opacity-55"
                    style={{ color: "var(--text-primary)" }}
                  />
                  <button
                    type="button"
                    disabled={!manualAliasInput.trim()}
                    onClick={() => handleSubmitManualAlias(manualAliasInput)}
                    className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold cursor-pointer disabled:opacity-40 shrink-0"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    @唤醒
                  </button>
                </div>
              </div>
            </section>
          )}

          {/* SECTION 2: Highlighted File Transfer Assistant card (expandable multi-select) */}
          <section
            className="rounded-[18px] overflow-hidden min-w-0"
            style={{
              background:
                "linear-gradient(135deg, rgba(6, 182, 212, 0.14), rgba(59, 130, 246, 0.10))",
              border: "1px solid rgba(6, 182, 212, 0.34)",
            }}
          >
            <div className="flex items-center gap-2 px-2.5 py-2 min-w-0">
              <button
                type="button"
                onClick={() => setTransferExpanded((v) => !v)}
                className="flex-1 min-w-0 flex items-center gap-2 text-left cursor-pointer"
              >
                <span
                  className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 shadow-xs"
                  style={{
                    background: "rgba(6, 182, 212, 0.22)",
                    color: "#06b6d4",
                  }}
                >
                  <FolderSync className="w-4 h-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[12.5px] font-semibold truncate">
                      {showBoardMentionSection ? "引用文件传输助手" : "文件传输助手"}
                    </span>
                    <span
                      className="text-[10px] px-1.5 py-[1px] rounded-full font-medium shrink-0"
                      style={{
                        background: "rgba(6, 182, 212, 0.18)",
                        color: "#0ea5e9",
                      }}
                    >
                      {loadingTransfer ? "加载中..." : `${transferItems.length} 项`}
                    </span>
                  </div>
                  <div className="text-[10.5px] opacity-75 truncate">
                    点此展开勾选手机↔电脑互传的图片、文档或剪贴板文字
                  </div>
                </div>
                {transferExpanded ? (
                  <ChevronDown className="w-4 h-4 opacity-70 shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 opacity-70 shrink-0" />
                )}
              </button>

              {onRefreshTransferItems && (
                <button
                  type="button"
                  onClick={onRefreshTransferItems}
                  disabled={loadingTransfer}
                  title="刷新传输助手文件列表"
                  aria-label="刷新传输助手"
                  className="spring-btn p-1.5 rounded-full opacity-70 hover:opacity-100 cursor-pointer shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingTransfer ? "animate-spin" : ""}`} />
                </button>
              )}
            </div>

            {transferExpanded && (
              <div
                className="px-2 pb-2 pt-1.5 space-y-1.5 border-t min-w-0"
                style={{ borderColor: "rgba(6, 182, 212, 0.22)" }}
              >
                {loadingTransfer && filteredTransferItems.length === 0 ? (
                  <div className="py-3 flex items-center justify-center gap-1.5 text-[11.5px] opacity-70">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>正在读取文件传输助手...</span>
                  </div>
                ) : filteredTransferItems.length === 0 ? (
                  <div className="py-2.5 px-2 text-center text-[11px] opacity-75 space-y-1.5">
                    <div>
                      {effectiveQuery
                        ? "未在传输助手中搜到匹配文件或文本"
                        : "传输助手里还没有内容，先去传几张图或文档吧～"}
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="max-h-[240px] overflow-y-auto space-y-1.5 pr-0.5">
                      {filteredTransferItems.map((item) => {
                        const checked = selectedTransferIds.includes(item.item_id);
                        const isImg = item.kind === "image";
                        const isText = item.kind === "text";
                        const primaryLabel = isText
                          ? item.body_preview?.trim() || item.name || "文本片段"
                          : item.name || "未命名文件";
                        return (
                          <div
                            key={item.item_id}
                            className="flex items-center gap-1.5 px-2 py-1.5 rounded-xl min-w-0 transition-colors"
                            style={{
                              background: checked
                                ? "rgba(6, 182, 212, 0.18)"
                                : "rgba(var(--surface-rgb), 0.56)",
                              border: `1px solid ${
                                checked ? "rgba(6, 182, 212, 0.45)" : "var(--border-subtle)"
                              }`,
                            }}
                          >
                            <button
                              type="button"
                              onClick={() => toggleTransferSelection(item.item_id)}
                              aria-label={checked ? `取消勾选 ${primaryLabel}` : `勾选 ${primaryLabel}`}
                              className="w-5 h-5 rounded-md flex items-center justify-center shrink-0 border cursor-pointer"
                              style={
                                checked
                                  ? {
                                      background: "#06b6d4",
                                      borderColor: "#06b6d4",
                                      color: "#ffffff",
                                    }
                                  : {
                                      borderColor: "var(--border-subtle)",
                                      background: "rgba(var(--surface-rgb), 0.7)",
                                    }
                              }
                            >
                              {checked && <Check className="w-3 h-3" />}
                            </button>

                            {isImg ? (
                              <PickerThumb
                                fileId={item.file_id}
                                rawThumbPath={item.thumb_url}
                                alt={item.name || "图片"}
                                sizeClass="w-11 h-11"
                                buildFileUrl={buildFileUrl}
                                loadCachedImageUrl={loadCachedImageUrl}
                                fallback={renderTransferKindIcon(item.kind)}
                                onClick={
                                  item.file_id && onOpenLightbox
                                    ? (e) => {
                                        e.stopPropagation();
                                        handleOpenTransferImageLightbox(item);
                                      }
                                    : undefined
                                }
                              />
                            ) : (
                              <span
                                className="w-9 h-9 rounded-lg shrink-0 flex items-center justify-center"
                                style={{ background: "rgba(var(--surface-muted-rgb), 0.65)" }}
                              >
                                {renderTransferKindIcon(item.kind)}
                              </span>
                            )}

                            <button
                              type="button"
                              onClick={() => toggleTransferSelection(item.item_id)}
                              className="flex-1 min-w-0 text-left cursor-pointer"
                            >
                              <div
                                className={`text-[11.5px] font-medium ${
                                  isText ? "line-clamp-2 leading-snug break-words" : "truncate"
                                }`}
                              >
                                {primaryLabel}
                              </div>
                              {!isText && item.body_preview?.trim() && (
                                <div className="text-[10.5px] opacity-75 line-clamp-1 break-words mt-0.5">
                                  {item.body_preview.trim()}
                                </div>
                              )}
                              <div className="text-[10px] opacity-65 flex items-center gap-1 min-w-0 mt-0.5">
                                <span className="truncate">
                                  {[
                                    item.bytes ? formatBytes(item.bytes) : null,
                                    formatTransferSourceLabel(item) || null,
                                    formatRelativeTimeShort(item.created_at_ms),
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                </span>
                                {item.local_cached === false && (
                                  <span
                                    className="px-1 py-px rounded text-[9px] font-medium shrink-0"
                                    style={{
                                      background: "rgba(6, 182, 212, 0.14)",
                                      color: "#0284c7",
                                    }}
                                  >
                                    按需拉取
                                  </span>
                                )}
                              </div>
                            </button>

                            {(onPreviewContextTarget || (isImg && item.file_id && onOpenLightbox)) && (
                              <button
                                type="button"
                                onClick={() => handlePreviewSingleTransferItem(item)}
                                title={isImg ? "查看大图" : "预览完整内容"}
                                aria-label={isImg ? `查看大图 ${primaryLabel}` : `预览 ${primaryLabel}`}
                                className="spring-btn p-1.5 rounded-full opacity-70 hover:opacity-100 hover:bg-black/10 cursor-pointer shrink-0"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => handleQuickAddSingleTransferItem(item)}
                              title="直接引用这一项"
                              className="spring-btn px-2 py-0.5 rounded-full text-[10.5px] font-medium flex items-center gap-0.5 cursor-pointer shrink-0"
                              style={{
                                background: "rgba(6, 182, 212, 0.18)",
                                color: "#0ea5e9",
                              }}
                            >
                              <Plus className="w-3 h-3" />
                              <span>引用</span>
                            </button>
                          </div>
                        );
                      })}
                    </div>

                    {selectedTransferIds.length > 0 && (
                      <div className="flex items-center justify-between gap-2 pt-1">
                        <span className="text-[11px] opacity-75">
                          已勾选 {selectedTransferIds.length} 项
                        </span>
                        <button
                          type="button"
                          onClick={handleConfirmSelectedTransferItems}
                          className="spring-btn px-3 py-1 rounded-full text-[11.5px] font-semibold cursor-pointer"
                          style={{ background: "#0ea5e9", color: "#ffffff" }}
                        >
                          附带已选 ({selectedTransferIds.length})
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </section>

          {/* SECTION 2.5 (Non-friend chats only): Human friend DM read-only context reference section */}
          {!isCurrentFriendChat && availableFriendEntities.length > 0 && (
            <section
              className="rounded-[18px] p-2 space-y-1.5 min-w-0"
              style={{
                background:
                  "linear-gradient(135deg, rgba(16, 185, 129, 0.10), rgba(6, 182, 212, 0.06))",
                border: "1px solid rgba(16, 185, 129, 0.30)",
              }}
            >
              <div className="flex items-center justify-between gap-2 px-1 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <User className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
                  <span className="text-[11.5px] font-semibold truncate">
                    真人好友对话（仅 AI 只读参考）
                  </span>
                </div>
                <span
                  className="text-[10px] px-1.5 py-[1px] rounded-full font-medium shrink-0"
                  style={{
                    background: "rgba(16, 185, 129, 0.16)",
                    color: "var(--ok)",
                  }}
                >
                  {filteredFriendEntities.length} 位好友
                </span>
              </div>

              {filteredFriendEntities.length === 0 ? (
                <div className="py-2.5 text-center text-[11px] opacity-65">
                  未找到匹配「{localQuery.trim()}」的好友对话
                </div>
              ) : (
                <div className="space-y-1.5 min-w-0">
                  {filteredFriendEntities.slice(0, 20).map((ent) => {
                    const friendlyTitle = getFriendlyDisplayTitle(ent, safePersonalization);
                    const avatarUrl =
                      sanitizeRasterImageDataUrl(safePersonalization.entity_avatars?.[ent.entity_id]) ||
                      sanitizeRasterImageDataUrl(ent.avatar_url);
                    const isExpanded = expandedEntityId === ent.entity_id;
                    const isPickingMsgs = pickingMsgsEntityId === ent.entity_id;
                    const statusHint = ent.last_preview?.trim()
                      ? `${ent.online ? "在线" : "离线"} · ${ent.last_preview.trim()}`
                      : ent.online
                        ? "在线 · 端到端加密好友"
                        : "离线 · 端到端加密好友";

                    return (
                      <div
                        key={ent.entity_id}
                        className="rounded-2xl overflow-hidden transition-colors min-w-0"
                        style={{
                          background: isExpanded
                            ? "rgba(16, 185, 129, 0.13)"
                            : "rgba(var(--surface-rgb), 0.62)",
                          border: `1px solid ${
                            isExpanded ? "rgba(16, 185, 129, 0.44)" : "rgba(16, 185, 129, 0.22)"
                          }`,
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            if (isExpanded) {
                              setExpandedEntityId(null);
                              setPickingMsgsEntityId(null);
                              setSelectedConvMsgIds([]);
                            } else {
                              setExpandedEntityId(ent.entity_id);
                              setPickingMsgsEntityId(null);
                              setSelectedConvMsgIds([]);
                              setConvMsgsError(null);
                            }
                          }}
                          className="w-full px-2.5 py-2 flex items-center gap-2 text-left cursor-pointer min-w-0"
                        >
                          <span
                            className="w-7 h-7 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[11px] font-semibold"
                            style={{
                              background: avatarUrl ? "transparent" : "rgba(16, 185, 129, 0.20)",
                              color: "var(--ok)",
                            }}
                          >
                            {avatarUrl ? (
                              <img
                                src={avatarUrl}
                                alt={friendlyTitle}
                                className="w-7 h-7 object-cover"
                              />
                            ) : (
                              friendlyTitle.slice(0, 1).toUpperCase()
                            )}
                          </span>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[12px] font-semibold truncate">
                                {friendlyTitle}
                              </span>
                              <span
                                className="text-[9.5px] px-1.5 py-[0.5px] rounded-full font-medium shrink-0"
                                style={{
                                  background: "rgba(16, 185, 129, 0.16)",
                                  color: "var(--ok)",
                                }}
                              >
                                真人好友
                              </span>
                              {ent.online && (
                                <span
                                  className="w-1.5 h-1.5 rounded-full shrink-0"
                                  style={{ background: "var(--ok)" }}
                                />
                              )}
                            </div>
                            <div className="text-[10.5px] opacity-70 truncate">{statusHint}</div>
                          </div>

                          {isExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5 opacity-65 shrink-0" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 opacity-65 shrink-0" />
                          )}
                        </button>

                        {isExpanded && (
                          <div
                            className="anim-pop px-2.5 pb-2.5 pt-1.5 border-t space-y-2 min-w-0"
                            style={{ borderColor: "rgba(16, 185, 129, 0.24)" }}
                          >
                            <div className="text-[10.5px] opacity-80 flex items-center gap-1">
                              <ShieldCheck className="w-3 h-3 shrink-0" style={{ color: "var(--ok)" }} />
                              <span>选择只读引用深度（仅给当前 AI 理解，绝不发给好友）：</span>
                            </div>

                            <div className="flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleAddFriendRef(ent, 0)}
                                className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                                style={{
                                  background: "rgba(var(--surface-rgb), 0.78)",
                                  border: "1px solid var(--border-subtle)",
                                  color: "var(--text-primary)",
                                }}
                              >
                                仅带名片坐标 (0 轮)
                              </button>

                              <button
                                type="button"
                                onClick={() => handleAddFriendRef(ent, 1)}
                                className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                                style={{
                                  background: "rgba(var(--surface-rgb), 0.78)",
                                  border: "1px solid var(--border-subtle)",
                                  color: "var(--text-primary)",
                                }}
                              >
                                最近 1 轮
                              </button>

                              <button
                                type="button"
                                onClick={() => handleAddFriendRef(ent, 3)}
                                className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                                style={{
                                  background: "#10b981",
                                  color: "#ffffff",
                                }}
                              >
                                <Sparkles className="w-3 h-3 shrink-0" />
                                <span>最近 3 轮 (推荐)</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => handleAddFriendRef(ent, 5)}
                                className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                                style={{
                                  background: "rgba(var(--surface-rgb), 0.78)",
                                  border: "1px solid var(--border-subtle)",
                                  color: "var(--text-primary)",
                                }}
                              >
                                最近 5 轮
                              </button>

                              <button
                                type="button"
                                onClick={() => void handleOpenSpecificMessages(ent)}
                                className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                                style={{
                                  background: isPickingMsgs
                                    ? "rgba(16, 185, 129, 0.24)"
                                    : "rgba(16, 185, 129, 0.14)",
                                  border: "1px solid rgba(16, 185, 129, 0.40)",
                                  color: "var(--text-primary)",
                                }}
                              >
                                挑具体消息
                              </button>
                            </div>

                            {isPickingMsgs &&
                              renderSpecificMessagesSelector(ent, friendlyTitle, "green")}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* SECTION 3: Cross-conversation references with 2nd-level depth picker */}
          <section className="space-y-1.5 min-w-0">
            <div className="flex items-center justify-between gap-2 px-1 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <MessageSquare className="w-3.5 h-3.5 shrink-0" style={{ color: "#8b5cf6" }} />
                <span className="text-[11.5px] font-semibold truncate">
                  引用其它对话窗口
                </span>
              </div>
              <span className="text-[10.5px] opacity-60 shrink-0">
                {filteredEntities.length} 个可选
              </span>
            </div>

            {filteredEntities.length === 0 ? (
              <div className="py-4 text-center text-[11.5px] opacity-65">
                {effectiveQuery
                  ? `未找到匹配「${localQuery.trim()}」的对话窗口`
                  : "暂无可引用的其它对话窗口"}
              </div>
            ) : (
              <div className="space-y-1.5 min-w-0">
                {filteredEntities.slice(0, 30).map((ent) => {
                  const friendlyTitle = getFriendlyDisplayTitle(ent, safePersonalization);
                  const avatarUrl = sanitizeRasterImageDataUrl(
                    safePersonalization.entity_avatars?.[ent.entity_id]
                  );
                  const isExpanded = expandedEntityId === ent.entity_id;
                  const isPickingMsgs = pickingMsgsEntityId === ent.entity_id;

                  const parsedCoords = parseEntityCoordinates(ent);
                  const metaBits = [
                    parsedCoords.machine_id ? formatMachineName(parsedCoords.machine_id) : "",
                    formatHostName(parsedCoords.host),
                    ent.workspace,
                  ].filter(Boolean);

                  return (
                    <div
                      key={ent.entity_id}
                      className="rounded-2xl overflow-hidden transition-colors min-w-0"
                      style={{
                        background: isExpanded
                          ? "rgba(139, 92, 246, 0.11)"
                          : "rgba(var(--surface-rgb), 0.56)",
                        border: `1px solid ${
                          isExpanded ? "rgba(139, 92, 246, 0.36)" : "var(--border-subtle)"
                        }`,
                      }}
                    >
                      {/* Conversation row */}
                      <button
                        type="button"
                        onClick={() => {
                          if (isExpanded) {
                            setExpandedEntityId(null);
                            setPickingMsgsEntityId(null);
                            setSelectedConvMsgIds([]);
                          } else {
                            setExpandedEntityId(ent.entity_id);
                            setPickingMsgsEntityId(null);
                            setSelectedConvMsgIds([]);
                            setConvMsgsError(null);
                          }
                        }}
                        className="w-full px-2.5 py-2 flex items-center gap-2 text-left cursor-pointer min-w-0"
                      >
                        <span
                          className="w-7 h-7 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[11px] font-semibold"
                          style={{
                            background: avatarUrl
                              ? "transparent"
                              : ent.kind === "board"
                                ? "rgba(16, 185, 129, 0.20)"
                                : "var(--accent-soft)",
                            color: ent.kind === "board" ? "var(--ok)" : "var(--accent-strong)",
                          }}
                        >
                          {avatarUrl ? (
                            <img
                              src={avatarUrl}
                              alt={friendlyTitle}
                              className="w-7 h-7 object-cover"
                            />
                          ) : ent.kind === "board" ? (
                            <Hash className="w-3.5 h-3.5" />
                          ) : (
                            friendlyTitle.slice(0, 1).toUpperCase()
                          )}
                        </span>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-[12px] font-semibold truncate">
                              {friendlyTitle}
                            </span>
                            {ent.online && (
                              <span
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ background: "var(--ok)" }}
                              />
                            )}
                          </div>
                          <div className="text-[10.5px] opacity-70 truncate">
                            {metaBits.length > 0 ? metaBits.join(" · ") : ent.entity_id}
                          </div>
                        </div>

                        {isExpanded ? (
                          <ChevronDown className="w-3.5 h-3.5 opacity-65 shrink-0" />
                        ) : (
                          <ChevronRight className="w-3.5 h-3.5 opacity-65 shrink-0" />
                        )}
                      </button>

                      {/* 2nd-level depth action bar */}
                      {isExpanded && (
                        <div
                          className="anim-pop px-2.5 pb-2.5 pt-1.5 border-t space-y-2 min-w-0"
                          style={{ borderColor: "rgba(139, 92, 246, 0.20)" }}
                        >
                          <div className="text-[10.5px] opacity-75">
                            选择引用深度（均附机器、宿主、ID 与工作区坐标）：
                          </div>

                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleAddConversationRef(ent, 0)}
                              className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                              style={{
                                background: "rgba(var(--surface-rgb), 0.78)",
                                border: "1px solid var(--border-subtle)",
                                color: "var(--text-primary)",
                              }}
                            >
                              仅附坐标名片 (0 轮)
                            </button>

                            <button
                              type="button"
                              onClick={() => handleAddConversationRef(ent, 1)}
                              className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                              style={{
                                background: "rgba(var(--surface-rgb), 0.78)",
                                border: "1px solid var(--border-subtle)",
                                color: "var(--text-primary)",
                              }}
                            >
                              最近 1 轮
                            </button>

                            <button
                              type="button"
                              onClick={() => handleAddConversationRef(ent, 3)}
                              className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-semibold flex items-center gap-1 cursor-pointer"
                              style={{
                                background: "var(--accent)",
                                color: "var(--accent-text)",
                              }}
                            >
                              <Sparkles className="w-3 h-3 shrink-0" />
                              <span>最近 3 轮 (推荐)</span>
                            </button>

                            <button
                              type="button"
                              onClick={() => handleAddConversationRef(ent, 5)}
                              className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                              style={{
                                background: "rgba(var(--surface-rgb), 0.78)",
                                border: "1px solid var(--border-subtle)",
                                color: "var(--text-primary)",
                              }}
                            >
                              最近 5 轮
                            </button>

                            <button
                              type="button"
                              onClick={() => void handleOpenSpecificMessages(ent)}
                              className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                              style={{
                                background: isPickingMsgs
                                  ? "rgba(139, 92, 246, 0.24)"
                                  : "rgba(139, 92, 246, 0.14)",
                                border: "1px solid rgba(139, 92, 246, 0.36)",
                                color: "var(--text-primary)",
                              }}
                            >
                              挑具体消息
                            </button>
                          </div>

                          {/* Specific message selector (latest 15 clean messages, pick 1~3) */}
                          {isPickingMsgs &&
                            renderSpecificMessagesSelector(ent, friendlyTitle, "purple")}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>

        {!isCurrentFriendChat && availableFriendEntities.length > 0 && (
          <div
            className="shrink-0 px-2.5 py-1.5 rounded-xl flex items-center gap-1.5 text-[10.5px] leading-snug"
            style={{
              background: "rgba(16, 185, 129, 0.10)",
              border: "1px solid rgba(16, 185, 129, 0.24)",
              color: "var(--text-secondary)",
            }}
          >
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--ok)" }} />
            <span>仅提供给当前 AI 对话查阅理解，AI 绝不会给好友发消息</span>
          </div>
        )}
      </div>
    </>
  );
}
