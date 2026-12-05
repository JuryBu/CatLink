import type { DirectoryEntity, NotifyMode, UiPersonalization } from "../api/types.ts";

export const TRANSFER_ENTITY_ID = "owner:transfer";
export const INBOX_ENTITY_ID = "owner:inbox";

export interface ParsedEntityCoordinates {
  machine_id?: string;
  host?: string;
  conversation_id?: string;
  board_id?: string;
}

/**
 * Extracts structured coordinates from explicit entity fields or canonical entity_id formats
 * (`conv:<machine>:<host>:<convId>` / `board:<machine>:<boardId>`), ensuring cross-window
 * references always carry complete addressing metadata for multi-machine agent lookup.
 */
export function parseEntityCoordinates(
  entity: Partial<Pick<DirectoryEntity, "entity_id" | "machine_id" | "host" | "conversation_id" | "board_id">>
): ParsedEntityCoordinates {
  let machine_id = entity.machine_id?.trim() || undefined;
  let host = entity.host?.trim() || undefined;
  let conversation_id = entity.conversation_id?.trim() || undefined;
  let board_id = entity.board_id?.trim() || undefined;
  const rawId = entity.entity_id?.trim() || "";

  if (rawId.startsWith("conv:")) {
    const parts = rawId.split(":");
    if (parts.length >= 4) {
      if (!machine_id && parts[1]) machine_id = parts[1];
      if (!host && parts[2]) host = parts[2];
      const tail = parts.slice(3).join(":");
      if (!conversation_id && tail) conversation_id = tail;
    }
  } else if (rawId.startsWith("board:")) {
    const parts = rawId.split(":");
    if (parts.length >= 3) {
      if (!machine_id && parts[1]) machine_id = parts[1];
      const tail = parts.slice(2).join(":");
      if (!board_id && tail) board_id = tail;
      if (!conversation_id && tail) conversation_id = tail;
    }
  }
  return { machine_id, host, conversation_id, board_id };
}

export function looksLikeRawConversationId(title: string, convId?: string): boolean {
  const t = title.trim();
  if (!t) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) return true;
  if (/^[0-9a-f]{24,64}$/i.test(t)) return true;
  // WSF / Devin random two-word slug IDs only when they equal the conversation_id itself
  if (convId && t === convId && /^[a-z]+-[a-z]+(?:-[a-z0-9]{1,8})?$/.test(t)) return true;
  return false;
}

export function hostFilterToApiValue(hostFilter?: string): string | undefined {
  if (!hostFilter || hostFilter === "all") return undefined;
  const lower = hostFilter.trim().toLowerCase();
  if (lower === "ag" || lower === "antigravity") return "antigravity";
  if (lower === "codex") return "codex";
  if (lower === "wsf" || lower === "windsurf" || lower === "devin") return "windsurf";
  if (lower === "cc" || lower === "claude-code") return "claude-code";
  if (lower === "dsh" || lower === "deepseek-harness") return "deepseek-harness";
  return hostFilter;
}

export const NOTIFY_MODE_META: Record<
  NotifyMode,
  { label: string; shortLabel: string; description: string }
> = {
  notify: {
    label: "正常提醒",
    shortLabel: "提醒",
    description: "显示红点数字、响铃与系统弹窗提醒",
  },
  quiet: {
    label: "提醒但免打扰",
    shortLabel: "免打扰",
    description: "保留列表轻量灰点提示，不响铃不弹窗",
  },
  assistant: {
    label: "收录到消息助手",
    shortLabel: "助手收纳",
    description: "从主消息列表折叠进「消息助手」统一查看",
  },
  mute: {
    label: "完全静音屏蔽",
    shortLabel: "静音",
    description: "静默接收记录，不计红点也不提醒",
  },
};

export function getDisplayTitle(
  entity: Pick<DirectoryEntity, "entity_id" | "title" | "alias" | "conversation_id">,
  personalization: Pick<UiPersonalization, "entity_aliases" | "resolved_titles">
): string {
  const customAlias = personalization.entity_aliases?.[entity.entity_id]?.trim();
  if (customAlias) return customAlias;
  const resolved = personalization.resolved_titles?.[entity.entity_id]?.trim();
  if (resolved && !looksLikeRawConversationId(resolved, entity.conversation_id)) {
    return resolved;
  }
  if (entity.alias?.trim()) return entity.alias.trim();
  return entity.title || entity.entity_id;
}

export function getFriendlyDisplayTitle(
  entity: Pick<DirectoryEntity, "entity_id" | "title" | "alias" | "conversation_id" | "machine_id" | "host">,
  personalization: Pick<UiPersonalization, "entity_aliases" | "resolved_titles">
): string {
  const raw = getDisplayTitle(entity, personalization);
  if (!looksLikeRawConversationId(raw, entity.conversation_id)) return raw;
  const m = formatMachineName(entity.machine_id);
  const h = formatHostName(entity.host);
  const shortId = raw.slice(0, 8);
  return h ? `${m} ${h} · ${shortId}` : `${m} · ${shortId}`;
}

export function formatMachineName(machineId?: string): string {
  if (!machineId) return "本机";
  if (machineId === "development") return "开发机";
  if (machineId === "training") return "训练机";
  return machineId;
}

export function formatHostName(host?: string): string {
  if (!host) return "";
  const lower = host.toLowerCase();
  if (lower === "antigravity" || lower === "ag") return "AG";
  if (lower === "codex") return "Codex";
  if (lower === "windsurf" || lower === "wsf" || lower === "devin") return "WSF";
  if (lower === "claude-code" || lower === "cc") return "CC";
  if (lower === "deepseek-harness" || lower === "dsh") return "DSH";
  return host;
}

export function formatRelativeTimeShort(ts?: number): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function getEffectiveNotifyMode(
  entityId: string,
  personalization: Pick<UiPersonalization, "entity_notify_modes">,
  mutedSet: Set<string>
): NotifyMode {
  const explicit = personalization.entity_notify_modes?.[entityId];
  if (explicit) return explicit;
  if (mutedSet.has(entityId)) return "quiet";
  return "notify";
}

export function isEntityInMyContacts(
  entity: DirectoryEntity,
  personalization: Pick<UiPersonalization, "my_contact_ids" | "removed_contact_ids">,
  chattedEntityIds: Set<string>
): boolean {
  if (entity.kind === "inbox" || entity.kind === "board" || entity.kind === "transfer") return false;
  if (entity.entity_id === TRANSFER_ENTITY_ID || entity.entity_id === INBOX_ENTITY_ID) return false;
  if (personalization.removed_contact_ids.includes(entity.entity_id)) return false;
  if (personalization.my_contact_ids.includes(entity.entity_id)) return true;
  if (entity.source_kind === "shared_contact") return true;
  if (chattedEntityIds.has(entity.entity_id) || Boolean(entity.last_preview?.trim())) return true;
  return false;
}

export function shouldShowInMainMessages(
  entity: DirectoryEntity,
  personalization: Pick<
    UiPersonalization,
    "pinned_entities" | "hidden_from_messages" | "entity_notify_modes" | "my_contact_ids"
  >,
  chattedEntityIds: Set<string>,
  mutedSet: Set<string>
): boolean {
  if (entity.kind === "inbox" || entity.kind === "transfer" || entity.entity_id === TRANSFER_ENTITY_ID) {
    return true;
  }
  const mode = getEffectiveNotifyMode(entity.entity_id, personalization, mutedSet);
  if (mode === "assistant") return false;
  if (personalization.hidden_from_messages.includes(entity.entity_id) && (entity.unread_count ?? 0) === 0) {
    return false;
  }
  if (personalization.pinned_entities.includes(entity.entity_id) || entity.pinned) return true;
  if ((entity.unread_count ?? 0) > 0) return true;
  if (chattedEntityIds.has(entity.entity_id) || Boolean(entity.last_preview?.trim())) {
    return true;
  }
  if (entity.kind === "board") return true;
  if (personalization.my_contact_ids.includes(entity.entity_id)) return true;
  return false;
}
