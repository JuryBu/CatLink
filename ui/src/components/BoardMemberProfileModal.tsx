import {
  AtSign,
  Check,
  Edit3,
  MessageCircle,
  Server,
  Sparkles,
  UserCheck,
  UserPlus,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type { DirectoryEntity } from "../api/types";
import {
  formatBoardFilterModeLabel,
  type ResolvedBoardActor,
} from "../utils/boardHelpers";
import { formatHostName, formatMachineName } from "../utils/entityHelpers";

export interface BoardMemberProfileModalProps {
  open: boolean;
  actor: ResolvedBoardActor | null;
  matchedEntity?: DirectoryEntity | null;
  currentAlias?: string;
  isInMyContacts: boolean;
  onClose: () => void;
  onSendMessage?: (entityId: string) => void;
  onMentionMember?: (actor: ResolvedBoardActor) => void;
  onToggleMyContact?: (entityId: string, add: boolean) => void;
  onRenameAlias?: (entityId: string, alias: string) => void;
}

export function BoardMemberProfileModal({
  open,
  actor,
  matchedEntity = null,
  currentAlias = "",
  isInMyContacts,
  onClose,
  onSendMessage,
  onMentionMember,
  onToggleMyContact,
  onRenameAlias,
}: BoardMemberProfileModalProps): JSX.Element | null {
  const [editingAlias, setEditingAlias] = useState(false);
  const [aliasDraft, setAliasDraft] = useState("");
  const editingAliasRef = useRef(editingAlias);
  editingAliasRef.current = editingAlias;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || !actor) {
      setEditingAlias(false);
      return;
    }
    setAliasDraft(currentAlias);
    setEditingAlias(false);
  }, [open, actor, currentAlias]);

  useEffect(() => {
    if (!open) return;
    return registerCatLinkBackHandler(() => {
      if (editingAliasRef.current) {
        setEditingAlias(false);
        return true;
      }
      onCloseRef.current();
      return true;
    }, 35);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(35)) return;
      e.preventDefault();
      e.stopPropagation();
      if (editingAliasRef.current) {
        setEditingAlias(false);
        return;
      }
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open || !actor || typeof document === "undefined") return null;

  const entityId = actor.entityId;
  const machineLabel = actor.machineId ? formatMachineName(actor.machineId) : "";
  const hostLabel = actor.host && actor.host !== "board" ? formatHostName(actor.host) : "";
  const workspace = actor.workspace || matchedEntity?.workspace || "";
  const rawTitle =
    matchedEntity?.title ||
    actor.member?.title ||
    "";
  const showOriginalTitle =
    Boolean(rawTitle) &&
    rawTitle.trim() !== actor.displayName.trim() &&
    !rawTitle.trim().startsWith("[");
  const filterBadge =
    actor.filterMode || actor.deliveryMode
      ? formatBoardFilterModeLabel(actor.filterMode, actor.deliveryMode)
      : null;

  const handleSaveAlias = () => {
    if (!entityId || !onRenameAlias) return;
    onRenameAlias(entityId, aliasDraft.trim());
    setEditingAlias(false);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[130] flex items-end sm:items-center justify-center p-3 sm:p-4"
      style={{ background: "rgba(10, 14, 24, 0.56)", backdropFilter: "blur(6px)" }}
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`成员资料：${actor.displayName}`}
    >
      <div
        className="anim-pop glass-panel w-full max-w-[380px] rounded-[26px] p-5 shadow-2xl space-y-4 overflow-hidden"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.96)",
          border: "1px solid var(--border-subtle)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top bar */}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-semibold opacity-70">成员资料</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭成员资料卡"
            className="spring-btn w-7 h-7 rounded-full flex items-center justify-center cursor-pointer opacity-75 hover:opacity-100"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.7)" }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Profile header */}
        <div className="flex items-center gap-3.5 min-w-0">
          <div
            className="w-14 h-14 rounded-full shrink-0 overflow-hidden flex items-center justify-center text-[20px] font-bold shadow-md ring-2 ring-white/25"
            style={{
              background: actor.avatarDataUrl ? "transparent" : "var(--accent-soft)",
              color: "var(--accent-strong)",
            }}
          >
            {actor.avatarDataUrl ? (
              <img
                src={actor.avatarDataUrl}
                alt={actor.displayName}
                className="w-14 h-14 object-cover"
              />
            ) : (
              actor.displayName.slice(0, 1).toUpperCase()
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <h3 className="text-[16px] font-bold truncate">{actor.displayName}</h3>
              {entityId && onRenameAlias && !editingAlias && (
                <button
                  type="button"
                  onClick={() => setEditingAlias(true)}
                  title="修改备注名"
                  className="p-1 rounded-full opacity-65 hover:opacity-100 cursor-pointer shrink-0"
                  style={{ background: "rgba(var(--surface-muted-rgb), 0.55)" }}
                >
                  <Edit3 className="w-3 h-3" />
                </button>
              )}
            </div>
            {showOriginalTitle && (
              <div className="text-[11.5px] truncate" style={{ color: "var(--text-secondary)" }}>
                原始标题：{rawTitle}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {machineLabel && (
                <span
                  className="inline-flex items-center gap-1 px-2 py-[2px] rounded-full text-[10.5px] font-medium"
                  style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                >
                  <Server className="w-2.5 h-2.5 shrink-0" />
                  {machineLabel}
                </span>
              )}
              {hostLabel && (
                <span
                  className="px-2 py-[2px] rounded-full text-[10.5px] font-medium"
                  style={{
                    background: "rgba(var(--surface-muted-rgb), 0.72)",
                    color: "var(--text-primary)",
                  }}
                >
                  {hostLabel}
                </span>
              )}
              {actor.role && (
                <span
                  className="inline-flex items-center gap-0.5 px-2 py-[2px] rounded-full text-[10.5px] font-medium"
                  style={{ background: "rgba(18, 184, 134, 0.16)", color: "var(--ok)" }}
                >
                  <Sparkles className="w-2.5 h-2.5 shrink-0" />
                  {actor.role}
                </span>
              )}
              {filterBadge && (
                <span
                  className="px-2 py-[2px] rounded-full text-[10.5px] font-medium"
                  style={{
                    background:
                      filterBadge.tone === "active"
                        ? "rgba(18, 184, 134, 0.14)"
                        : filterBadge.tone === "selective"
                          ? "rgba(245, 158, 11, 0.16)"
                          : "rgba(var(--surface-muted-rgb), 0.65)",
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
              )}
            </div>
          </div>
        </div>

        {/* Workspace & extra metadata */}
        {workspace && (
          <div
            className="rounded-2xl px-3 py-2 text-[11.5px] flex items-center justify-between gap-2"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.52)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <span style={{ color: "var(--text-secondary)" }}>工作区</span>
            <span className="font-medium truncate">{workspace}</span>
          </div>
        )}

        {/* Inline rename alias box */}
        {editingAlias && entityId && onRenameAlias && (
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={aliasDraft}
              onChange={(e) => setAliasDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSaveAlias();
                } else if (e.key === "Escape") {
                  if (e.defaultPrevented || hasCatLinkBackHandlerAbove(35)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setEditingAlias(false);
                }
              }}
              placeholder="输入个人备注名（留空恢复默认）"
              autoFocus
              className="flex-1 min-w-0 px-3 py-1.5 rounded-xl text-[12px] outline-none"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.72)",
                border: "1px solid var(--accent)",
                color: "var(--text-primary)",
              }}
            />
            <button
              type="button"
              onClick={handleSaveAlias}
              className="spring-btn px-3 py-1.5 rounded-xl text-[12px] font-semibold flex items-center gap-1 cursor-pointer shrink-0"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              <Check className="w-3.5 h-3.5" />
              保存
            </button>
          </div>
        )}

        {/* QQ-style bottom action buttons */}
        <div className="grid grid-cols-3 gap-2 pt-1">
          {entityId && onToggleMyContact ? (
            <button
              type="button"
              onClick={() => onToggleMyContact(entityId, !isInMyContacts)}
              className="spring-btn py-2.5 px-2 rounded-2xl text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              style={{
                background: isInMyContacts
                  ? "rgba(18, 184, 134, 0.16)"
                  : "rgba(var(--surface-muted-rgb), 0.72)",
                color: isInMyContacts ? "var(--ok)" : "var(--text-primary)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              {isInMyContacts ? (
                <>
                  <UserCheck className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">已在通讯录</span>
                </>
              ) : (
                <>
                  <UserPlus className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">加通讯录</span>
                </>
              )}
            </button>
          ) : (
            <div />
          )}

          {onMentionMember ? (
            <button
              type="button"
              onClick={() => {
                onMentionMember(actor);
                onClose();
              }}
              className="spring-btn py-2.5 px-2 rounded-2xl text-[12px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.72)",
                color: "var(--text-primary)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <AtSign className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-strong)" }} />
              <span className="truncate">@ TA</span>
            </button>
          ) : (
            <div />
          )}

          {entityId && actor.canJumpDirect && onSendMessage ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onSendMessage(entityId);
              }}
              className="spring-btn py-2.5 px-2 rounded-2xl text-[12px] font-bold flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
              style={{
                background: "var(--accent)",
                color: "var(--accent-text)",
              }}
            >
              <MessageCircle className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">发消息</span>
            </button>
          ) : (
            <button
              type="button"
              disabled
              className="py-2.5 px-2 rounded-2xl text-[12px] font-medium opacity-45 cursor-not-allowed"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.55)",
                color: "var(--text-secondary)",
              }}
            >
              暂不可私聊
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
