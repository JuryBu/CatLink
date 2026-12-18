import {
  AlertCircle,
  Check,
  Clock,
  Hash,
  Loader2,
  Search,
  Server,
  Sparkles,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { hasCatLinkBackHandlerAbove, registerCatLinkBackHandler } from "../api/platform";
import type { DirectoryEntity, UiPersonalization } from "../api/types";
import { parseBoardIdentityKey } from "../utils/boardHelpers";
import {
  INBOX_ENTITY_ID,
  TRANSFER_ENTITY_ID,
  formatHostName,
  formatMachineName,
  formatRelativeTimeShort,
  getFriendlyDisplayTitle,
  normalizeMachineIdKey,
  parseEntityCoordinates,
} from "../utils/entityHelpers";
import { sanitizeRasterImageDataUrl } from "../utils/storageBudget";

export interface CreateBoardModalProps {
  open: boolean;
  mode: "create" | "invite";
  boardTitle?: string;
  boardMachineId?: string;
  existingMemberEntityIds?: string[];
  entities: DirectoryEntity[];
  personalization: UiPersonalization;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmitCreate?: (payload: {
    title: string;
    machine_id: string;
    members: string[];
  }) => Promise<void> | void;
  onSubmitInvite?: (members: string[]) => Promise<void> | void;
}

const HOST_FILTER_OPTIONS = ["all", "AG", "Codex", "WSF", "CC", "DSH"] as const;
const QUICK_TOPIC_PRESETS = ["跨机协作", "临时排障", "联调验收", "方案评审", "日常同步"] as const;
const MAX_BOARD_TITLE_LEN = 48;

function normalizeHostKey(host?: string): string {
  const clean = (host || "").trim().toLowerCase();
  if (clean === "ag" || clean === "antigravity") return "antigravity";
  if (clean === "codex") return "codex";
  if (clean === "wsf" || clean === "windsurf" || clean === "devin") return "windsurf";
  if (clean === "cc" || clean === "claude-code" || clean === "claude") return "claude-code";
  if (clean === "dsh" || clean === "deepseek-harness") return "deepseek-harness";
  return clean;
}

function getEntityMatchSignature(entity: DirectoryEntity): string | null {
  const coords = parseEntityCoordinates(entity);
  if (!coords.conversation_id) return null;
  return `${normalizeMachineIdKey(coords.machine_id)}|${normalizeHostKey(coords.host)}|${coords.conversation_id}`;
}

export function CreateBoardModal({
  open,
  mode,
  boardTitle,
  boardMachineId,
  existingMemberEntityIds = [],
  entities,
  personalization,
  busy = false,
  error = null,
  onClose,
  onSubmitCreate,
  onSubmitInvite,
}: CreateBoardModalProps): JSX.Element | null {
  const isCreate = mode === "create";

  const [titleInput, setTitleInput] = useState("");
  const [targetMachine, setTargetMachine] = useState(
    normalizeMachineIdKey(boardMachineId) || "development"
  );
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [machineFilter, setMachineFilter] = useState<string>("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [submittingLocal, setSubmittingLocal] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isBusy = busy || submittingLocal;
  const busyRef = useRef(isBusy);
  busyRef.current = isBusy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Available host machines extracted dynamically from directory entities (with gentle fallback when empty)
  const hostMachineOptions = useMemo(() => {
    const set = new Set<string>();
    const addMachine = (raw?: string) => {
      const key = normalizeMachineIdKey(raw);
      if (key) set.add(key);
    };
    if (boardMachineId) addMachine(boardMachineId);
    for (const ent of entities) {
      const coords = parseEntityCoordinates(ent);
      if (coords.machine_id) addMachine(coords.machine_id);
    }
    if (set.size === 0) {
      return ["development"];
    }
    const machineOrder = (m: string) =>
      m === "development" ? 0 : m === "training" ? 1 : 2;
    return Array.from(set).sort(
      (a, b) => machineOrder(a) - machineOrder(b) || a.localeCompare(b, "zh-CN")
    );
  }, [boardMachineId, entities]);

  const filterMachineOptions = useMemo(() => {
    const set = new Set<string>();
    if (boardMachineId) {
      const key = normalizeMachineIdKey(boardMachineId);
      if (key) set.add(key);
    }
    for (const ent of entities) {
      const coords = parseEntityCoordinates(ent);
      const key = normalizeMachineIdKey(coords.machine_id);
      if (key) set.add(key);
    }
    const machineOrder = (m: string) =>
      m === "development" ? 0 : m === "training" ? 1 : 2;
    const sorted = Array.from(set).sort(
      (a, b) => machineOrder(a) - machineOrder(b) || a.localeCompare(b, "zh-CN")
    );
    return ["all", ...sorted];
  }, [boardMachineId, entities]);

  // Reset form cleanly whenever opened or mode changes
  useEffect(() => {
    if (!open) return;
    setTitleInput("");
    setTargetMachine(normalizeMachineIdKey(boardMachineId) || hostMachineOptions[0] || "development");
    setSelectedIds([]);
    setSearchQuery("");
    setMachineFilter("all");
    setHostFilter("all");
    setLocalError(null);
    setSubmittingLocal(false);

    const timer = window.setTimeout(() => {
      if (mode === "create") {
        titleInputRef.current?.focus();
      } else {
        searchInputRef.current?.focus();
      }
    }, 45);
    return () => window.clearTimeout(timer);
  }, [open, mode, boardMachineId]);

  // Self-correct host targetMachine if dynamic machine list updates while modal stays open
  // without resetting user-entered title or selected members
  useEffect(() => {
    if (open && hostMachineOptions.length > 0 && !hostMachineOptions.includes(targetMachine)) {
      setTargetMachine(hostMachineOptions[0]);
    }
  }, [open, hostMachineOptions, targetMachine]);

  const effectiveTargetMachine = hostMachineOptions.includes(targetMachine)
    ? targetMachine
    : hostMachineOptions[0] || "development";

  const effectiveMachineFilter = filterMachineOptions.includes(machineFilter)
    ? machineFilter
    : "all";

  useEffect(() => {
    if (machineFilter !== "all" && !filterMachineOptions.includes(machineFilter)) {
      setMachineFilter("all");
    }
  }, [machineFilter, filterMachineOptions]);

  // Esc dismissal + Android back stack interception
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasCatLinkBackHandlerAbove(65)) return;
      e.preventDefault();
      e.stopPropagation();
      if (!busyRef.current) onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    const unregisterBack = registerCatLinkBackHandler(() => {
      if (!busyRef.current) onCloseRef.current();
      return true;
    }, 65);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      unregisterBack();
    };
  }, [open]);

  // Build normalized existing member lookup (supports both canonical entity_id and JSON tuple keys)
  const existingLookup = useMemo(() => {
    const exactIds = new Set<string>();
    const signatures = new Set<string>();
    for (const raw of existingMemberEntityIds) {
      const clean = typeof raw === "string" ? raw.trim() : "";
      if (!clean) continue;
      exactIds.add(clean);
      const parsed = parseBoardIdentityKey(clean);
      if (parsed?.entity_id) exactIds.add(parsed.entity_id);
      if (parsed?.conversation_id) {
        signatures.add(
          `${normalizeMachineIdKey(parsed.machine_id)}|${normalizeHostKey(parsed.host)}|${parsed.conversation_id}`
        );
      }
    }
    return { exactIds, signatures };
  }, [existingMemberEntityIds]);

  const isEntityAlreadyMember = useMemo(() => {
    return (ent: DirectoryEntity): boolean => {
      if (mode !== "invite") return false;
      if (existingLookup.exactIds.has(ent.entity_id)) return true;
      const sig = getEntityMatchSignature(ent);
      if (sig && existingLookup.signatures.has(sig)) return true;
      return false;
    };
  }, [existingLookup, mode]);

  // Eligible candidate entities (strictly conv: direct conversations; excludes inbox, transfer, boards, raw peers)
  const candidateEntities = useMemo(() => {
    const base = entities.filter(
      (e) =>
        e.entity_id.startsWith("conv:") &&
        e.kind !== "inbox" &&
        e.kind !== "transfer" &&
        e.kind !== "board" &&
        e.kind !== "peer" &&
        e.kind !== "friend" &&
        e.kind !== "room" &&
        e.entity_id !== INBOX_ENTITY_ID &&
        e.entity_id !== TRANSFER_ENTITY_ID
    );
    const dedup = new Map<string, DirectoryEntity>();
    for (const ent of base) {
      if (!dedup.has(ent.entity_id)) {
        dedup.set(ent.entity_id, ent);
      }
    }
    return Array.from(dedup.values());
  }, [entities]);

  // Drop any selected IDs that became existing members or disappeared
  useEffect(() => {
    if (!open) return;
    setSelectedIds((prev) => {
      if (prev.length === 0) return prev;
      const validIds = new Set(
        candidateEntities.filter((e) => !isEntityAlreadyMember(e)).map((e) => e.entity_id)
      );
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [candidateEntities, isEntityAlreadyMember, open]);

  const entityById = useMemo(() => {
    const map = new Map<string, DirectoryEntity>();
    for (const ent of candidateEntities) {
      map.set(ent.entity_id, ent);
    }
    return map;
  }, [candidateEntities]);

  const selectedEntities = useMemo(() => {
    return selectedIds
      .map((id) => entityById.get(id))
      .filter((e): e is DirectoryEntity => Boolean(e));
  }, [entityById, selectedIds]);

  const filteredCandidates = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matched = candidateEntities.filter((ent) => {
      const coords = parseEntityCoordinates(ent);
      const mKey = normalizeMachineIdKey(coords.machine_id);
      if (effectiveMachineFilter !== "all" && mKey !== effectiveMachineFilter) return false;
      if (hostFilter !== "all" && formatHostName(coords.host) !== hostFilter) return false;
      if (!q) return true;

      const friendly = getFriendlyDisplayTitle(ent, personalization).toLowerCase();
      const customAlias = (personalization.entity_aliases?.[ent.entity_id] || "").toLowerCase();
      const hay = [
        friendly,
        customAlias,
        ent.title,
        ent.alias,
        ent.note,
        ent.workspace,
        ent.group,
        coords.machine_id,
        formatMachineName(coords.machine_id),
        coords.host,
        formatHostName(coords.host),
        coords.conversation_id,
        ent.entity_id,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });

    const sortEntities = (list: DirectoryEntity[]) =>
      [...list].sort((a, b) => {
        const sharedDiff =
          Number(b.source_kind === "shared_contact") - Number(a.source_kind === "shared_contact");
        if (sharedDiff !== 0) return sharedDiff;
        const activeDiff =
          Number(Boolean(b.online || b.running)) - Number(Boolean(a.online || a.running));
        if (activeDiff !== 0) return activeDiff;
        const timeDiff = (b.last_activity_ms || 0) - (a.last_activity_ms || 0);
        if (timeDiff !== 0) return timeDiff;
        return getFriendlyDisplayTitle(a, personalization).localeCompare(
          getFriendlyDisplayTitle(b, personalization),
          "zh-CN"
        );
      });

    const available = sortEntities(matched.filter((e) => !isEntityAlreadyMember(e)));
    const existing = sortEntities(matched.filter((e) => isEntityAlreadyMember(e)));

    const sharedAvailable = available.filter((e) => e.source_kind === "shared_contact");
    const recentAvailable = available.filter((e) => e.source_kind !== "shared_contact");

    return {
      total: matched.length,
      availableCount: available.length,
      sharedAvailable,
      recentAvailable,
      existing,
    };
  }, [
    candidateEntities,
    hostFilter,
    isEntityAlreadyMember,
    effectiveMachineFilter,
    personalization,
    searchQuery,
  ]);

  if (!open) return null;

  const toggleSelect = (entityId: string) => {
    if (isBusy) return;
    setLocalError(null);
    setSelectedIds((prev) =>
      prev.includes(entityId) ? prev.filter((id) => id !== entityId) : [...prev, entityId]
    );
  };

  const removeSelected = (entityId: string) => {
    if (isBusy) return;
    setSelectedIds((prev) => prev.filter((id) => id !== entityId));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    setLocalError(null);

    if (isCreate) {
      const cleanTitle = titleInput.trim();
      if (!cleanTitle) {
        setLocalError("请先填写交流板名称");
        titleInputRef.current?.focus();
        return;
      }
      if (!onSubmitCreate) return;
      setSubmittingLocal(true);
      try {
        await onSubmitCreate({
          title: cleanTitle,
          machine_id: effectiveTargetMachine,
          members: [...selectedIds],
        });
      } catch (err) {
        if (mountedRef.current) {
          setLocalError(err instanceof Error && err.message ? err.message : "创建交流板失败，请稍后重试");
        }
      } finally {
        if (mountedRef.current) setSubmittingLocal(false);
      }
      return;
    }

    if (selectedIds.length === 0) {
      setLocalError("请至少勾选 1 位要邀请的成员");
      return;
    }
    if (!onSubmitInvite) return;
    setSubmittingLocal(true);
    try {
      await onSubmitInvite([...selectedIds]);
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(err instanceof Error && err.message ? err.message : "邀请成员失败，请稍后重试");
      }
    } finally {
      if (mountedRef.current) setSubmittingLocal(false);
    }
  };

  const displayError = localError || error;
  const existingCount = Math.max(
    existingLookup.exactIds.size,
    candidateEntities.filter((e) => isEntityAlreadyMember(e)).length
  );
  const canSubmit = isCreate
    ? Boolean(titleInput.trim()) && !isBusy
    : selectedIds.length > 0 && !isBusy;

  const renderCandidateRow = (entity: DirectoryEntity, alreadyInBoard: boolean) => {
    const coords = parseEntityCoordinates(entity);
    const displayTitle = getFriendlyDisplayTitle(entity, personalization);
    const customAvatar = sanitizeRasterImageDataUrl(
      personalization.entity_avatars?.[entity.entity_id]
    );
    const checked = !alreadyInBoard && selectedIds.includes(entity.entity_id);
    const machineLabel = coords.machine_id ? formatMachineName(coords.machine_id) : "";
    const hostLabel = formatHostName(coords.host);
    const isShared = entity.source_kind === "shared_contact";

    return (
      <button
        key={entity.entity_id}
        type="button"
        disabled={alreadyInBoard || isBusy}
        onClick={() => toggleSelect(entity.entity_id)}
        className={`spring-btn w-full min-w-0 text-left px-2.5 py-2 rounded-[16px] flex items-center gap-2.5 transition-colors ${
          alreadyInBoard ? "opacity-55 cursor-not-allowed" : "cursor-pointer"
        }`}
        style={{
          background: checked
            ? "var(--accent-soft)"
            : alreadyInBoard
              ? "rgba(var(--surface-muted-rgb), 0.38)"
              : "rgba(var(--surface-rgb), 0.50)",
          border: checked
            ? "1.5px solid var(--accent)"
            : "1px solid var(--border-subtle)",
        }}
      >
        {/* Circular Avatar */}
        <div
          className="relative w-9 h-9 rounded-full shrink-0 flex items-center justify-center font-semibold text-[13.5px]"
          style={{
            background: customAvatar ? "transparent" : "var(--accent-soft)",
            color: "var(--accent-strong)",
          }}
        >
          {customAvatar ? (
            <img
              src={customAvatar}
              alt={displayTitle}
              className="w-9 h-9 rounded-full object-cover"
            />
          ) : (
            displayTitle.slice(0, 1).toUpperCase()
          )}
          {(entity.online || entity.running) && !alreadyInBoard && (
            <span
              className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2"
              style={{
                background: "var(--ok)",
                borderColor: "rgba(var(--surface-elevated-rgb), 0.96)",
              }}
            />
          )}
        </div>

        {/* Name + metadata badges */}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="font-semibold text-[12.5px] truncate">{displayTitle}</span>
            {entity.last_activity_ms ? (
              <span className="text-[10px] opacity-60 tabular-nums shrink-0 inline-flex items-center gap-0.5">
                <Clock className="w-2.5 h-2.5" />
                {formatRelativeTimeShort(entity.last_activity_ms)}
              </span>
            ) : null}
          </div>

          <div className="flex items-center gap-1 flex-wrap min-w-0">
            {machineLabel && (
              <span
                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium shrink-0"
                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              >
                {machineLabel}
              </span>
            )}
            {hostLabel && (
              <span
                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium opacity-85 shrink-0"
                style={{ background: "rgba(var(--surface-rgb), 0.62)" }}
              >
                {hostLabel}
              </span>
            )}
            {entity.workspace && (
              <span
                className="px-1.5 py-[1px] rounded-md text-[10px] opacity-80 truncate max-w-[132px]"
                style={{ background: "rgba(var(--surface-rgb), 0.46)" }}
                title={entity.workspace}
              >
                {entity.workspace}
              </span>
            )}
            {isShared && (
              <span
                className="px-1.5 py-[1px] rounded-md text-[10px] font-medium shrink-0"
                style={{ background: "rgba(18, 184, 134, 0.14)", color: "var(--ok)" }}
              >
                共有维护
              </span>
            )}
          </div>
        </div>

        {/* Right circular checkbox or "already in board" pill */}
        <div className="shrink-0 pl-1">
          {alreadyInBoard ? (
            <span
              className="px-2 py-0.5 rounded-full text-[10.5px] font-medium whitespace-nowrap"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.85)",
                color: "var(--text-muted)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              已在板内
            </span>
          ) : (
            <span
              aria-hidden="true"
              className="w-5 h-5 rounded-full flex items-center justify-center transition-all"
              style={{
                background: checked ? "var(--accent)" : "rgba(var(--surface-rgb), 0.55)",
                border: checked ? "1.5px solid var(--accent)" : "1.5px solid var(--border-subtle)",
                color: "var(--accent-text)",
              }}
            >
              {checked && <Check className="w-3 h-3" strokeWidth={3} />}
            </span>
          )}
        </div>
      </button>
    );
  };

  const modalContent = (
    <div
      className="fixed inset-0 z-[72] flex items-center justify-center p-2.5 sm:p-4"
      style={{
        background: "rgba(9, 13, 24, 0.56)",
        backdropFilter: "blur(8px)",
        WebkitBackdropFilter: "blur(8px)",
        paddingTop: "max(10px, var(--safe-top))",
        paddingBottom: "max(10px, var(--safe-bottom))",
      }}
      role="dialog"
      aria-modal="true"
      aria-label={isCreate ? "创建协作交流板" : "邀请成员加入交流板"}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onClose();
        }
      }}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        onClick={(e) => e.stopPropagation()}
        className="anim-pop glass-panel w-full max-w-[540px] min-w-0 rounded-[24px] sm:rounded-[26px] flex flex-col overflow-hidden shadow-2xl box-border"
        style={{
          background: "rgba(var(--surface-elevated-rgb), 0.95)",
          color: "var(--text-primary)",
          maxHeight: "min(88vh, 710px)",
        }}
      >
        {/* Header */}
        <div
          className="shrink-0 px-3.5 sm:px-4 pt-3.5 pb-2.5 flex items-center justify-between gap-2.5 border-b min-w-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <span
              className="w-9 h-9 rounded-2xl flex items-center justify-center shrink-0"
              style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
            >
              {isCreate ? <Users className="w-4.5 h-4.5" /> : <UserPlus className="w-4.5 h-4.5" />}
            </span>
            <div className="min-w-0 flex-1">
              <h2 className="text-[14.5px] sm:text-[15px] font-bold truncate leading-tight">
                {isCreate ? "创建协作交流板" : "邀请成员加入交流板"}
              </h2>
              {isCreate ? (
                <p className="text-[11px] truncate mt-0.5" style={{ color: "var(--text-secondary)" }}>
                  像拉 QQ 群一样挑选各机搭档，随时 @ 精准穿透唤醒
                </p>
              ) : (
                <div className="flex items-center gap-1.5 mt-0.5 min-w-0 flex-wrap">
                  <span
                    className="inline-flex items-center gap-0.5 text-[11px] font-medium truncate max-w-[200px]"
                    style={{ color: "var(--text-secondary)" }}
                    title={boardTitle}
                  >
                    <Hash className="w-3 h-3 shrink-0 opacity-75" />
                    <span className="truncate">{boardTitle || "当前交流板"}</span>
                  </span>
                  <span
                    className="px-1.5 py-[0.5px] rounded-full text-[10px] font-medium shrink-0 tabular-nums"
                    style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                  >
                    已有 {existingCount} 人
                  </span>
                  {boardMachineId && (
                    <span
                      className="px-1.5 py-[0.5px] rounded-full text-[10px] opacity-80 shrink-0"
                      style={{ background: "rgba(var(--surface-rgb), 0.55)" }}
                    >
                      {formatMachineName(boardMachineId)}
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onClose}
            aria-label="关闭弹窗"
            title="关闭 (Esc)"
            className="spring-btn w-8 h-8 rounded-full flex items-center justify-center opacity-70 hover:opacity-100 cursor-pointer shrink-0 disabled:opacity-40"
            style={{ background: "rgba(var(--surface-muted-rgb), 0.72)" }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Create-mode settings: Board title + quick topic presets + host machine selector */}
        {isCreate && (
          <div
            className="shrink-0 px-3.5 sm:px-4 py-2.5 space-y-2 border-b min-w-0"
            style={{
              background: "rgba(var(--surface-rgb), 0.34)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {/* Title input */}
            <div className="space-y-1.5 min-w-0">
              <div className="flex items-center justify-between gap-2 text-[11.5px] px-0.5">
                <label htmlFor="catlink-board-title-input" className="font-semibold">
                  交流板名称 <span style={{ color: "var(--danger)" }}>*</span>
                </label>
                <span className="font-mono text-[10px] opacity-55 tabular-nums">
                  {Array.from(titleInput).length}/{MAX_BOARD_TITLE_LEN}
                </span>
              </div>
              <div
                className="glass-chrome flex items-center gap-1.5 px-3 py-1.5 rounded-2xl min-w-0"
                style={{
                  background: "rgba(var(--surface-rgb), 0.76)",
                  border: "1px solid var(--border-color)",
                }}
              >
                <Hash className="w-3.5 h-3.5 opacity-60 shrink-0" />
                <input
                  id="catlink-board-title-input"
                  ref={titleInputRef}
                  type="text"
                  value={titleInput}
                  maxLength={MAX_BOARD_TITLE_LEN}
                  disabled={isBusy}
                  onChange={(e) => {
                    setTitleInput(e.target.value);
                    if (localError) setLocalError(null);
                  }}
                  placeholder="例如：跨机联调作战室、前端重构同步..."
                  className="flex-1 min-w-0 bg-transparent outline-none text-[13px] selectable-text placeholder:opacity-55"
                  style={{ color: "var(--text-primary)" }}
                />
                {titleInput && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setTitleInput("")}
                    aria-label="清空名称"
                    className="p-0.5 rounded-full opacity-55 hover:opacity-100 cursor-pointer shrink-0"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Quick topic preset pills */}
              <div className="flex items-center gap-1.5 overflow-x-auto catlink-scroll-x-custom py-0.5 min-w-0">
                <span className="text-[10.5px] opacity-60 shrink-0 inline-flex items-center gap-0.5">
                  <Sparkles className="w-3 h-3" />
                  快捷主题
                </span>
                {QUICK_TOPIC_PRESETS.map((preset) => {
                  const active = titleInput.trim() === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        setTitleInput(preset);
                        if (localError) setLocalError(null);
                      }}
                      className="spring-btn px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0 cursor-pointer whitespace-nowrap"
                      style={{
                        background: active
                          ? "var(--accent-soft)"
                          : "rgba(var(--surface-muted-rgb), 0.70)",
                        color: active ? "var(--accent-strong)" : "var(--text-secondary)",
                        border: active
                          ? "1px solid var(--accent)"
                          : "1px solid var(--border-subtle)",
                      }}
                    >
                      {preset}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Host machine selector */}
            <div className="flex items-center gap-1.5 flex-wrap min-w-0">
              <span className="text-[11px] font-medium opacity-70 inline-flex items-center gap-1 shrink-0">
                <Server className="w-3 h-3" />
                宿主机
              </span>
              {hostMachineOptions.map((machineId) => {
                const active = effectiveTargetMachine === machineId;
                return (
                  <button
                    key={machineId}
                    type="button"
                    disabled={isBusy}
                    onClick={() => setTargetMachine(machineId)}
                    className="spring-btn px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
                    style={{
                      background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.56)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                      border: active
                        ? "1px solid var(--accent)"
                        : "1px solid var(--border-subtle)",
                    }}
                  >
                    {formatMachineName(machineId)}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Selected member avatar capsule strip (QQ group chat style) */}
        {selectedEntities.length > 0 && (
          <div
            className="shrink-0 px-3.5 sm:px-4 py-2 border-b space-y-1 min-w-0"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.45)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-semibold" style={{ color: "var(--accent-strong)" }}>
                已选择 {selectedEntities.length} 位成员
              </span>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => setSelectedIds([])}
                className="spring-btn text-[10.5px] opacity-70 hover:opacity-100 cursor-pointer"
              >
                清空已选
              </button>
            </div>
            <div className="catlink-scroll-x flex items-center gap-1.5 overflow-x-auto pb-0.5 min-w-0">
              {selectedEntities.map((ent) => {
                const label = getFriendlyDisplayTitle(ent, personalization);
                const avatar = sanitizeRasterImageDataUrl(
                  personalization.entity_avatars?.[ent.entity_id]
                );
                return (
                  <span
                    key={ent.entity_id}
                    className="inline-flex items-center gap-1.5 pl-1 pr-1.5 py-0.5 rounded-full shrink-0 max-w-[168px]"
                    style={{
                      background: "rgba(var(--surface-rgb), 0.86)",
                      border: "1px solid var(--border-color)",
                    }}
                  >
                    <span
                      className="w-5 h-5 rounded-full shrink-0 flex items-center justify-center text-[10px] font-semibold overflow-hidden"
                      style={{
                        background: avatar ? "transparent" : "var(--accent-soft)",
                        color: "var(--accent-strong)",
                      }}
                    >
                      {avatar ? (
                        <img src={avatar} alt={label} className="w-5 h-5 rounded-full object-cover" />
                      ) : (
                        label.slice(0, 1).toUpperCase()
                      )}
                    </span>
                    <span className="text-[11.5px] font-medium truncate">{label}</span>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => removeSelected(ent.entity_id)}
                      aria-label={`移除 ${label}`}
                      className="spring-btn w-4 h-4 rounded-full flex items-center justify-center opacity-60 hover:opacity-100 cursor-pointer shrink-0"
                      style={{ background: "rgba(var(--surface-muted-rgb), 0.85)" }}
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {/* Search + Machine/Host Filter Capsules */}
        <div
          className="shrink-0 px-3.5 sm:px-4 py-2.5 space-y-2 border-b min-w-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          {/* Search input */}
          <div
            className="flex items-center gap-2 px-3 py-1.5 rounded-2xl min-w-0"
            style={{
              background: "rgba(var(--surface-muted-rgb), 0.72)",
              border: "1px solid var(--border-subtle)",
            }}
          >
            <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              disabled={isBusy}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索备注名、对话标题、工作区、机器或宿主..."
              className="flex-1 min-w-0 bg-transparent outline-none text-[12px] selectable-text placeholder:opacity-55"
              style={{ color: "var(--text-primary)" }}
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="清空搜索词"
                className="p-0.5 rounded-full opacity-55 hover:opacity-100 cursor-pointer shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Machine + Host filter chips */}
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-1 overflow-x-auto catlink-scroll-x-custom min-w-0">
              <span className="text-[10.5px] opacity-60 shrink-0 pr-0.5">机器</span>
              {filterMachineOptions.map((m) => {
                const active = effectiveMachineFilter === m;
                return (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMachineFilter(m)}
                    className="spring-btn px-2 py-0.5 rounded-full text-[11px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
                    style={{
                      background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.50)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                    }}
                  >
                    {m === "all" ? "全部" : formatMachineName(m)}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-1 overflow-x-auto catlink-scroll-x-custom min-w-0">
              <span className="text-[10.5px] opacity-60 shrink-0 pr-0.5">宿主</span>
              {HOST_FILTER_OPTIONS.map((h) => {
                const active = hostFilter === h;
                return (
                  <button
                    key={h}
                    type="button"
                    onClick={() => setHostFilter(h)}
                    className="spring-btn px-2 py-0.5 rounded-full text-[11px] font-medium cursor-pointer shrink-0 whitespace-nowrap"
                    style={{
                      background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.50)",
                      color: active ? "var(--accent-text)" : "var(--text-secondary)",
                    }}
                  >
                    {h === "all" ? "全部" : h}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Independent Scrollable Candidate Roster */}
        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-3 sm:px-4 py-2.5 space-y-3">
          {filteredCandidates.total === 0 ? (
            <div className="py-10 px-4 text-center space-y-1.5">
              <div className="text-[12.5px] font-semibold opacity-80">
                {searchQuery || effectiveMachineFilter !== "all" || hostFilter !== "all"
                  ? "没有找到符合筛选条件的对话"
                  : "暂无可邀请的在线或历史对话"}
              </div>
              <p className="text-[11px] opacity-60">
                {searchQuery || effectiveMachineFilter !== "all" || hostFilter !== "all"
                  ? "试试放宽机器、宿主筛选或更换关键词"
                  : isCreate
                    ? "也可以先直接创建交流板，后续再随时邀请新搭档加入"
                    : "可在通讯录刷新目录后再回来邀请"}
              </p>
            </div>
          ) : (
            <>
              {filteredCandidates.sharedAvailable.length > 0 && (
                <section className="space-y-1.5 min-w-0">
                  <div className="flex items-center justify-between px-1 text-[11px] font-semibold opacity-75">
                    <span>跨机共有维护</span>
                    <span className="tabular-nums font-normal opacity-75">
                      {filteredCandidates.sharedAvailable.length}
                    </span>
                  </div>
                  <div className="space-y-1.5 min-w-0">
                    {filteredCandidates.sharedAvailable.map((ent) =>
                      renderCandidateRow(ent, false)
                    )}
                  </div>
                </section>
              )}

              {filteredCandidates.recentAvailable.length > 0 && (
                <section className="space-y-1.5 min-w-0">
                  <div className="flex items-center justify-between px-1 text-[11px] font-semibold opacity-75">
                    <span>
                      {filteredCandidates.sharedAvailable.length > 0 ? "最近活跃与其它对话" : "可选对话"}
                    </span>
                    <span className="tabular-nums font-normal opacity-75">
                      {filteredCandidates.recentAvailable.length}
                    </span>
                  </div>
                  <div className="space-y-1.5 min-w-0">
                    {filteredCandidates.recentAvailable.map((ent) =>
                      renderCandidateRow(ent, false)
                    )}
                  </div>
                </section>
              )}

              {filteredCandidates.existing.length > 0 && (
                <section className="space-y-1.5 min-w-0">
                  <div className="flex items-center justify-between px-1 text-[11px] font-semibold opacity-60">
                    <span>已在交流板内</span>
                    <span className="tabular-nums font-normal">
                      {filteredCandidates.existing.length}
                    </span>
                  </div>
                  <div className="space-y-1.5 min-w-0">
                    {filteredCandidates.existing.map((ent) => renderCandidateRow(ent, true))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>

        {/* Inline Error Banner */}
        {displayError && (
          <div
            className="shrink-0 mx-3.5 sm:mx-4 mb-2 px-3 py-1.5 rounded-xl text-[11.5px] flex items-center gap-1.5 min-w-0"
            style={{
              background: "rgba(229, 72, 77, 0.12)",
              border: "1px solid rgba(229, 72, 77, 0.28)",
              color: "var(--danger)",
            }}
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span className="min-w-0 break-words">{displayError}</span>
          </div>
        )}

        {/* Footer Actions */}
        <div
          className="shrink-0 px-3.5 sm:px-4 py-2.5 border-t flex items-center justify-between gap-2 flex-wrap min-w-0"
          style={{
            background: "rgba(var(--surface-rgb), 0.42)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <div className="text-[11px] opacity-70 truncate min-w-0">
            {isCreate
              ? selectedIds.length > 0
                ? `将拉入 ${selectedIds.length} 位初始成员`
                : "可先建空板，或直接勾选搭档"
              : selectedIds.length > 0
                ? `已新选 ${selectedIds.length} 位成员`
                : "请勾选要邀请的新成员"}
          </div>

          <div className="flex items-center gap-2 shrink-0 ml-auto">
            <button
              type="button"
              disabled={isBusy}
              onClick={onClose}
              className="spring-btn px-3.5 py-2 rounded-full text-[12px] font-medium cursor-pointer disabled:opacity-45 whitespace-nowrap"
              style={{
                background: "rgba(var(--surface-muted-rgb), 0.82)",
                color: "var(--text-primary)",
              }}
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="spring-btn px-4 py-2 rounded-full text-[12px] font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-45 shadow-sm whitespace-nowrap"
              style={{
                background: "var(--accent)",
                color: "var(--accent-text)",
              }}
            >
              {isBusy ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  <span>{isCreate ? "创建中..." : "邀请中..."}</span>
                </>
              ) : (
                <>
                  <Check className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {isCreate
                      ? `立即创建交流板 (${selectedIds.length} 人)`
                      : `确认邀请 (${selectedIds.length} 人)`}
                  </span>
                </>
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );

  if (typeof document === "undefined") return modalContent;
  return createPortal(modalContent, document.body);
}
