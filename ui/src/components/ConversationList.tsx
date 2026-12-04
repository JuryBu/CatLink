import { BellOff, Hash, Radio, Search, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { DirectoryEntity } from "../api/types";
import { formatShortTime } from "../utils/themeSchedule";

export type ListFilterKind = "all" | "inbox" | "board" | "conversation";

interface ConversationListProps {
  entities: DirectoryEntity[];
  selectedEntityId: string | null;
  mutedSet: Set<string>;
  entityAvatars: Record<string, string>;
  defaultFilter?: ListFilterKind;
  listWallpaperDataUrl: string | null;
  connected: boolean;
  onSelectEntity: (entityId: string) => void;
  onOpenSettings: () => void;
}

const FILTER_TABS: Array<{ id: ListFilterKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "inbox", label: "提醒" },
  { id: "board", label: "交流板" },
  { id: "conversation", label: "私聊" },
];

function machineTag(machineId?: string): string | null {
  if (!machineId) return null;
  const low = machineId.toLowerCase();
  if (low.includes("dev")) return "开发机";
  if (low.includes("train")) return "训练机";
  return machineId;
}

function hostTag(host?: string): string | null {
  if (!host) return null;
  const low = host.toLowerCase();
  if (low.includes("antigravity")) return "AG";
  if (low.includes("codex")) return "Codex";
  if (low.includes("windsurf") || low.includes("devin")) return "WSF";
  if (low.includes("claude")) return "CC";
  return host.toUpperCase();
}

export function ConversationList({
  entities,
  selectedEntityId,
  mutedSet,
  entityAvatars,
  defaultFilter = "all",
  listWallpaperDataUrl,
  connected,
  onSelectEntity,
  onOpenSettings,
}: ConversationListProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ListFilterKind>(defaultFilter);

  useEffect(() => {
    setFilter(defaultFilter);
  }, [defaultFilter]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entities
      .filter((e) => {
        if (filter === "board" && e.kind !== "board") return false;
        if (filter === "inbox" && e.kind !== "inbox" && e.kind !== "event") return false;
        if (filter === "conversation" && e.kind !== "conversation" && e.kind !== "peer") return false;
        if (!q) return true;
        return (
          e.title.toLowerCase().includes(q) ||
          e.entity_id.toLowerCase().includes(q) ||
          (e.machine_id || "").toLowerCase().includes(q) ||
          (e.last_preview || "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => (b.last_activity_ms || 0) - (a.last_activity_ms || 0));
  }, [entities, filter, query]);

  return (
    <section
      className="relative flex flex-col w-full md:w-[238px] lg:w-[278px] xl:w-[304px] shrink-0 h-full md:h-auto md:mb-3 md:ml-2.5 md:rounded-[22px] overflow-hidden glass-sidebar"
      style={
        listWallpaperDataUrl
          ? {
              backgroundImage: `linear-gradient(rgba(var(--surface-rgb), var(--sidebar-alpha)), rgba(var(--surface-rgb), var(--sidebar-alpha))), url(${listWallpaperDataUrl})`,
              backgroundSize: "cover",
              backgroundPosition: "center",
            }
          : undefined
      }
    >
      {/* Mobile floating top header inside list view (no opaque white slab!) */}
      <div
        className="md:hidden flex items-center justify-between px-4 pb-2 shrink-0"
        style={{ paddingTop: "calc(12px + var(--safe-top))" }}
      >
        <div className="flex items-center gap-2">
          <span className="font-bold text-[17px] tracking-tight">猫猫连线</span>
        </div>
        <button
          type="button"
          onClick={onOpenSettings}
          className="glass-chrome spring-btn flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
        >
          <span
            className="w-2 h-2 rounded-full"
            style={{ background: connected ? "var(--ok)" : "var(--danger)" }}
          />
          <Radio className="w-3 h-3 opacity-80" />
          <span>{connected ? "443 在线" : "待配对"}</span>
        </button>
      </div>

      {/* Search pill & category pills */}
      <div className="px-3 pt-3 pb-2 space-y-2 shrink-0">
        <div className="glass-chrome flex items-center gap-2 px-3 py-1.5 rounded-full">
          <Search className="w-3.5 h-3.5 opacity-60 shrink-0" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索对话、机器或交流板..."
            className="w-full bg-transparent outline-none text-[12.5px] placeholder:opacity-55"
            style={{ color: "var(--text-primary)" }}
          />
        </div>

        <div className="flex items-center gap-1">
          {FILTER_TABS.map((t) => {
            const active = filter === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setFilter(t.id)}
                className="spring-btn flex-1 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
                style={{
                  background: active ? "var(--accent)" : "rgba(var(--surface-rgb), 0.35)",
                  color: active ? "var(--accent-text)" : "var(--text-secondary)",
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable conversation list (mobile bottom feather prevents text bleeding behind bottom nav pill) */}
      <div className="catlink-mobile-list-fade flex-1 overflow-y-auto px-2 pb-28 md:pb-3 space-y-1">
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center space-y-2 opacity-75">
            <Sparkles className="w-6 h-6 mx-auto opacity-60" />
            <div className="text-[13px] font-medium">
              {connected ? "暂无匹配会话" : "尚未连接消息网关"}
            </div>
            <p className="text-[11.5px] leading-relaxed opacity-75">
              {connected
                ? "收到新消息或从通讯录发起直连后，会话会立刻出现在这里。"
                : "前往「设置」填入或扫码配对本地/双云网关，即刻接收全机消息。"}
            </p>
            {!connected && (
              <button
                type="button"
                onClick={onOpenSettings}
                className="spring-btn mt-1 px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer"
                style={{ background: "var(--accent)", color: "var(--accent-text)" }}
              >
                去配对连线
              </button>
            )}
          </div>
        ) : (
          filtered.map((item) => {
            const selected = item.entity_id === selectedEntityId;
            const muted = Boolean(item.muted || mutedSet.has(item.entity_id));
            const mTag = machineTag(item.machine_id);
            const hTag = hostTag(item.host);
            const unread = item.unread_count ?? 0;
            const customAvatar = entityAvatars[item.entity_id] || null;

            return (
              <button
                key={item.entity_id}
                type="button"
                onClick={() => onSelectEntity(item.entity_id)}
                className="spring-btn w-full text-left px-3 py-2.5 rounded-[16px] flex items-start gap-2.5 cursor-pointer"
                style={{
                  background: selected
                    ? "rgba(var(--surface-rgb), calc(var(--bubble-alpha) * 0.92))"
                    : "transparent",
                  border: selected ? "1px solid var(--border-color)" : "1px solid transparent",
                  boxShadow: selected ? "0 4px 14px rgba(10, 20, 40, 0.08)" : "none",
                }}
              >
                {/* Avatar circle (supports per-entity custom uploaded avatar) */}
                <div
                  className="relative w-10 h-10 rounded-[14px] shrink-0 flex items-center justify-center font-semibold text-[14px]"
                  style={{
                    background: customAvatar
                      ? "transparent"
                      : item.kind === "board"
                        ? "rgba(16, 185, 129, 0.18)"
                        : item.kind === "inbox"
                          ? "rgba(245, 158, 11, 0.20)"
                          : "var(--accent-soft)",
                    color: item.kind === "board" ? "var(--ok)" : "var(--accent-strong)",
                  }}
                >
                  {customAvatar ? (
                    <img
                      src={customAvatar}
                      alt={item.title}
                      className="w-10 h-10 rounded-[14px] object-cover"
                    />
                  ) : item.kind === "board" ? (
                    <Hash className="w-4 h-4" />
                  ) : (
                    item.title.slice(0, 1).toUpperCase()
                  )}
                  {item.online && (
                    <span
                      className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2"
                      style={{
                        background: "var(--ok)",
                        borderColor: "rgba(var(--surface-rgb), 0.9)",
                      }}
                    />
                  )}
                </div>

                {/* Meta & clean preview */}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="font-semibold text-[13px] truncate">{item.title}</span>
                    {item.last_activity_ms ? (
                      <span className="text-[10.5px] opacity-60 shrink-0">
                        {formatShortTime(item.last_activity_ms)}
                      </span>
                    ) : null}
                  </div>

                  {/* Machine + Host / Board Floor micro badges (ZERO ugly text prefix!) */}
                  <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                    {item.kind === "board" && (
                      <span
                        className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                        style={{ background: "rgba(16, 185, 129, 0.16)", color: "var(--ok)" }}
                      >
                        交流板
                      </span>
                    )}
                    {item.kind === "board" && item.latest_floor ? (
                      <span
                        className="px-1.5 py-[1px] rounded-md text-[10px] font-medium opacity-75"
                        style={{ background: "rgba(var(--surface-rgb), 0.45)" }}
                      >
                        #{item.latest_floor}
                      </span>
                    ) : null}
                    {mTag && (
                      <span
                        className="px-1.5 py-[1px] rounded-md text-[10px] font-medium"
                        style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
                      >
                        {mTag}
                      </span>
                    )}
                    {hTag && (
                      <span
                        className="px-1.5 py-[1px] rounded-md text-[10px] font-medium opacity-80"
                        style={{ background: "rgba(var(--surface-rgb), 0.48)" }}
                      >
                        {hTag}
                      </span>
                    )}
                    {muted && <BellOff className="w-3 h-3 opacity-55 ml-0.5" />}
                  </div>

                  <div className="flex items-center justify-between gap-2 mt-1">
                    <p
                      className="text-[11.5px] truncate"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {item.last_preview || "点击进入纯净聊天流"}
                    </p>
                    {unread > 0 && (
                      <span
                        className="min-w-[18px] h-[18px] px-1.5 rounded-full text-[10.5px] font-semibold flex items-center justify-center shrink-0"
                        style={{
                          background: muted ? "rgba(128,148,178,0.45)" : "var(--accent)",
                          color: muted ? "var(--text-primary)" : "var(--accent-text)",
                        }}
                      >
                        {unread > 99 ? "99+" : unread}
                      </span>
                    )}
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
