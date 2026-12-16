import type { DirectoryEntity, UiPersonalization } from "../api/types.ts";
import {
  INBOX_ENTITY_ID,
  TRANSFER_ENTITY_ID,
  compareConversationListByRecency,
  formatEntityHostBucket,
  getDisplayTitle,
  getEffectiveNotifyMode,
  isEntityCliSession,
  isFriendEntity,
  isRoomEntity,
  isSocialEntityId,
  normalizeMachineIdKey,
} from "./entityHelpers.ts";

export type ConversationListViewMode = "timeline" | "folder_recent" | "folder_fixed";

export const LIST_VIEW_MODE_META: Record<
  ConversationListViewMode,
  { label: string; shortLabel: string; description: string }
> = {
  timeline: {
    label: "时间流",
    shortLabel: "时间流",
    description: "按最近真实消息时间排列（经典聊天列表）",
  },
  folder_recent: {
    label: "固定文件夹 · 内部时间流",
    shortLabel: "文件夹·最近",
    description: "按工作区折叠分组且文件夹顺序固定，组内按最新消息排序",
  },
  folder_fixed: {
    label: "固定文件夹 · 内部固定序",
    shortLabel: "文件夹·固定",
    description: "文件夹与组内对话顺序均固定不乱跳，支持手动调整顺序",
  },
};

export interface ScopedWorkspaceOption {
  /** Composite key `${hostTag}::${workspaceName}` so identically named workspaces across hosts never collide */
  key: string;
  hostTag: string;
  workspace: string;
  /** Human label shown in dropdown; includes host badge when multiple hosts share the same workspace name */
  label: string;
  count: number;
}

export interface ConversationFolderGroup {
  key: string;
  workspace: string;
  hostTag: string;
  /** Distinct software host tags present inside this folder (useful when merged across hosts) */
  hostTags?: string[];
  label: string;
  kind: "friend" | "room" | "workspace" | "board" | "unassigned";
  items: DirectoryEntity[];
  unreadTotal: number;
  unreadNotifyTotal: number;
  unreadQuietTotal: number;
  latestActivityMs: number;
}

export interface FolderPartitionResult {
  /** Built-in pinned-top utilities (File Transfer Assistant, Owner Inbox) that stay outside workspace folders */
  pinnedUtilities: DirectoryEntity[];
  folders: ConversationFolderGroup[];
}

const HOST_CANONICAL_ORDER = [
  "AG",
  "AG CLI",
  "Codex",
  "Codex CLI",
  "WSF",
  "WSF CLI",
  "CC",
  "CC CLI",
  "DSH",
  "DSH CLI",
  "CLI",
];
const UNASSIGNED_WORKSPACE_TOKEN = "__unassigned__";
const BOARDS_FOLDER_KEY = "__boards__";
export const SOCIAL_FRIENDS_FOLDER_KEY = "social::friends";
export const SOCIAL_ROOMS_FOLDER_KEY = "social::rooms";
const MERGED_SCOPE_PREFIX = "merged::";

function sortHostTagsCanonically(tags: Iterable<string>): string[] {
  return Array.from(new Set(tags))
    .filter((t) => Boolean(t && t !== "通用"))
    .sort((a, b) => {
      const ia = HOST_CANONICAL_ORDER.indexOf(a);
      const ib = HOST_CANONICAL_ORDER.indexOf(b);
      const ra = ia >= 0 ? ia : 99;
      const rb = ib >= 0 ? ib : 99;
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b, "zh-CN");
    });
}

export function normalizeListViewMode(raw: unknown): ConversationListViewMode {
  if (raw === "folder_recent" || raw === "folder_fixed" || raw === "timeline") {
    return raw;
  }
  return "timeline";
}

export function normalizeWorkspaceLabel(
  entity: Pick<DirectoryEntity, "workspace" | "group"> & { entity_id?: string },
  customEntityFolders?: Record<string, string>
): string {
  const custom = entity.entity_id ? customEntityFolders?.[entity.entity_id]?.trim() : "";
  const ws = (custom || entity.workspace || entity.group || "").trim();
  if (!ws) return "";
  // Normalize Windows/POSIX trailing slashes while preserving readable folder name
  const cleaned = ws.replace(/[\\/]+$/, "");
  // If backend sends full disk path like `D:\Projects\Foo`, display leaf folder name for clean grouping
  if (/^[A-Za-z]:\\/.test(cleaned) || cleaned.startsWith("/")) {
    const parts = cleaned.split(/[\\/]+/).filter(Boolean);
    if (parts.length >= 2) {
      return parts[parts.length - 1];
    }
  }
  return cleaned;
}

function resolveEntityHostTag(
  entity: Pick<
    DirectoryEntity,
    | "entity_id"
    | "kind"
    | "host"
    | "machine_id"
    | "conversation_id"
    | "surface"
    | "origin_surface"
    | "session_kind"
    | "meta"
  >
): string {
  return formatEntityHostBucket(entity).trim();
}

export function normalizeHostBucket(host?: string): string {
  if (!host || !host.trim()) return "通用";
  const formatted = formatEntityHostBucket({
    entity_id: "",
    kind: "conversation",
    host,
  }).trim();
  return formatted || "通用";
}

export interface SurfaceVarietySummary {
  hasCli: boolean;
  hasDesktop: boolean;
  cliCount: number;
  desktopCount: number;
}

/**
 * Inspects conversation entities to see whether both desktop/IDE and CLI sessions coexist,
 * allowing UI controls to surface CLI/desktop quick filters only when relevant.
 */
export function detectSurfaceVariety(entities: DirectoryEntity[]): SurfaceVarietySummary {
  let cliCount = 0;
  let desktopCount = 0;
  for (const e of entities) {
    if (
      e.entity_id === TRANSFER_ENTITY_ID ||
      e.entity_id === INBOX_ENTITY_ID ||
      e.kind === "transfer" ||
      e.kind === "inbox" ||
      e.kind === "friend" ||
      e.kind === "room" ||
      e.kind === "board" ||
      isSocialEntityId(e.entity_id)
    ) {
      continue;
    }
    if (isEntityCliSession(e)) {
      cliCount += 1;
    } else {
      desktopCount += 1;
    }
  }
  return {
    hasCli: cliCount > 0,
    hasDesktop: desktopCount > 0,
    cliCount,
    desktopCount,
  };
}

export function makeWorkspaceScopeKey(host?: string, workspace?: string): string {
  const hostTag = normalizeHostBucket(host);
  const ws = (workspace || "").trim() || UNASSIGNED_WORKSPACE_TOKEN;
  return `${hostTag}::${ws}`;
}

export function makeMergedWorkspaceScopeKey(workspace?: string): string {
  const ws = (workspace || "").trim() || UNASSIGNED_WORKSPACE_TOKEN;
  return `${MERGED_SCOPE_PREFIX}${ws.toLowerCase()}`;
}

export function parseWorkspaceScopeKey(key: string): { hostTag: string; workspace: string; merged?: boolean } | null {
  if (!key || key === "all") return null;
  if (key.startsWith(MERGED_SCOPE_PREFIX)) {
    return {
      hostTag: "",
      workspace: key.slice(MERGED_SCOPE_PREFIX.length),
      merged: true,
    };
  }
  const idx = key.indexOf("::");
  if (idx < 0) {
    // Legacy plain workspace string compatibility
    return { hostTag: "", workspace: key };
  }
  return {
    hostTag: key.slice(0, idx),
    workspace: key.slice(idx + 2),
  };
}

/**
 * Returns dynamic host tabs actually present in the catalog (plus "all"), ordered by canonical host precedence.
 */
export function buildDynamicHostTabs(
  entities: DirectoryEntity[],
  machineFilter = "all"
): Array<{ id: string; label: string; count: number }> {
  const counts = new Map<string, number>();
  let total = 0;

  for (const e of entities) {
    if (
      e.entity_id === TRANSFER_ENTITY_ID ||
      e.entity_id === INBOX_ENTITY_ID ||
      e.kind === "friend" ||
      e.kind === "room" ||
      isSocialEntityId(e.entity_id)
    ) {
      continue;
    }
    if (
      machineFilter !== "all" &&
      normalizeMachineIdKey(e.machine_id) !== machineFilter
    ) {
      continue;
    }
    const h = resolveEntityHostTag(e);
    if (!h) continue;
    counts.set(h, (counts.get(h) || 0) + 1);
    total += 1;
  }

  const orderedHosts = Array.from(counts.keys()).sort((a, b) => {
    const ia = HOST_CANONICAL_ORDER.indexOf(a);
    const ib = HOST_CANONICAL_ORDER.indexOf(b);
    const ra = ia >= 0 ? ia : 99;
    const rb = ib >= 0 ? ib : 99;
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b, "zh-CN");
  });

  return [
    { id: "all", label: "全部端", count: total },
    ...orderedHosts.map((h) => ({ id: h, label: h, count: counts.get(h) || 0 })),
  ];
}

/**
 * Builds workspace filter options strictly scoped by the active machine and host filters,
 * and disambiguates identically named workspaces across different hosts (e.g. Codex vs AG).
 */
export function buildScopedWorkspaceOptions(
  entities: DirectoryEntity[],
  machineFilter = "all",
  hostFilter = "all",
  splitByHost = true,
  customEntityFolders?: Record<string, string>
): ScopedWorkspaceOption[] {
  const buckets = new Map<string, { hostTag: string; workspace: string; count: number }>();
  const hostsPerWorkspace = new Map<string, Set<string>>();
  const mergeAcrossHosts = !splitByHost && hostFilter === "all";

  for (const e of entities) {
    if (
      e.entity_id === TRANSFER_ENTITY_ID ||
      e.entity_id === INBOX_ENTITY_ID ||
      e.kind === "friend" ||
      e.kind === "room" ||
      isSocialEntityId(e.entity_id)
    ) {
      continue;
    }
    if (
      machineFilter !== "all" &&
      normalizeMachineIdKey(e.machine_id) !== machineFilter
    ) {
      continue;
    }
    const hostTag = resolveEntityHostTag(e);
    if (hostFilter !== "all" && hostTag !== hostFilter) {
      continue;
    }
    const ws = normalizeWorkspaceLabel(e, customEntityFolders);
    if (!ws) continue;

    const bucketHost = hostTag || "通用";
    const key = mergeAcrossHosts
      ? makeMergedWorkspaceScopeKey(ws)
      : makeWorkspaceScopeKey(bucketHost, ws);
    const existing = buckets.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      buckets.set(key, {
        hostTag: mergeAcrossHosts ? "" : bucketHost,
        workspace: ws,
        count: 1,
      });
    }
    let hostSet = hostsPerWorkspace.get(ws.toLowerCase());
    if (!hostSet) {
      hostSet = new Set<string>();
      hostsPerWorkspace.set(ws.toLowerCase(), hostSet);
    }
    hostSet.add(bucketHost);
  }

  const showHostDisambiguator = hostFilter === "all" && !mergeAcrossHosts;
  return Array.from(buckets.entries())
    .map(([key, info]) => {
      const multiHostCollision = (hostsPerWorkspace.get(info.workspace.toLowerCase())?.size || 0) > 1;
      const label =
        showHostDisambiguator && multiHostCollision
          ? `${info.hostTag} · ${info.workspace}`
          : info.workspace;
      return {
        key,
        hostTag: info.hostTag,
        workspace: info.workspace,
        label,
        count: info.count,
      };
    })
    .sort((a, b) => {
      const wsCmp = a.workspace.localeCompare(b.workspace, "zh-CN");
      if (wsCmp !== 0) return wsCmp;
      return a.hostTag.localeCompare(b.hostTag, "zh-CN");
    });
}

export function matchesWorkspaceScopeFilter(
  entity: DirectoryEntity,
  workspaceScopeKey: string,
  customEntityFolders?: Record<string, string>
): boolean {
  if (!workspaceScopeKey || workspaceScopeKey === "all") return true;
  const parsed = parseWorkspaceScopeKey(workspaceScopeKey);
  if (!parsed) return true;
  const ws = normalizeWorkspaceLabel(entity, customEntityFolders);
  if (parsed.merged) {
    return ws.toLowerCase() === parsed.workspace.toLowerCase();
  }
  if (ws !== parsed.workspace) return false;
  if (!parsed.hostTag) return true;
  const entityHost = resolveEntityHostTag(entity) || "通用";
  return entityHost === parsed.hostTag;
}

/**
 * Moves `sourceKey` immediately before or after `targetKey` while preserving the relative
 * positions of all hidden/filtered keys already persisted in `persistedOrder`.
 */
export function moveOrderedKeyToIndex(
  currentDisplayedKeys: string[],
  persistedOrder: string[] | undefined,
  sourceKey: string,
  targetKey: string,
  position: "before" | "after"
): string[] {
  const fullOrder = Array.from(
    new Set([
      ...(Array.isArray(persistedOrder) ? persistedOrder : []),
      ...currentDisplayedKeys,
    ])
  );
  if (!sourceKey || !targetKey || sourceKey === targetKey) return fullOrder;
  const sourceIdx = fullOrder.indexOf(sourceKey);
  if (sourceIdx < 0 || !fullOrder.includes(targetKey)) return fullOrder;

  const withoutSource = fullOrder.filter((k) => k !== sourceKey);
  const targetIdx = withoutSource.indexOf(targetKey);
  if (targetIdx < 0) return fullOrder;

  const insertAt = position === "after" ? targetIdx + 1 : targetIdx;
  withoutSource.splice(insertAt, 0, sourceKey);
  return withoutSource;
}

/**
 * Reorders an item key within the currently visible slice while preserving the relative positions
 * of all hidden/filtered keys already persisted in `persistedOrder`.
 */
export function reorderOrderedKeys(
  currentDisplayedKeys: string[],
  persistedOrder: string[] | undefined,
  targetKey: string,
  direction: "up" | "down" | "top"
): string[] {
  const displayedSet = new Set(currentDisplayedKeys);
  const fullOrder = Array.from(
    new Set([
      ...(Array.isArray(persistedOrder) ? persistedOrder : []),
      ...currentDisplayedKeys,
    ])
  );
  const idx = fullOrder.indexOf(targetKey);
  if (idx < 0) return fullOrder;

  if (direction === "top") {
    const firstVisibleIdx = fullOrder.findIndex((k) => displayedSet.has(k));
    if (firstVisibleIdx < 0 || firstVisibleIdx === idx) return fullOrder;
    const copy = [...fullOrder];
    copy.splice(idx, 1);
    const insertAt = firstVisibleIdx > idx ? firstVisibleIdx - 1 : firstVisibleIdx;
    copy.splice(insertAt, 0, targetKey);
    return copy;
  }

  let neighborIdx = -1;
  if (direction === "up") {
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (displayedSet.has(fullOrder[i])) {
        neighborIdx = i;
        break;
      }
    }
  } else {
    for (let i = idx + 1; i < fullOrder.length; i += 1) {
      if (displayedSet.has(fullOrder[i])) {
        neighborIdx = i;
        break;
      }
    }
  }
  if (neighborIdx < 0) return fullOrder;
  const copy = [...fullOrder];
  [copy[idx], copy[neighborIdx]] = [copy[neighborIdx], copy[idx]];
  return copy;
}

/**
 * Groups visible conversation entities into workspace folders separated by host when multiple hosts
 * share identically named workspaces, supporting both `folder_recent` and `folder_fixed` ordering.
 */
export function groupConversationsIntoFolders(
  entities: DirectoryEntity[],
  mode: Exclude<ConversationListViewMode, "timeline">,
  personalization: Pick<
    UiPersonalization,
    "pinned_entities" | "entity_aliases" | "resolved_titles" | "folder_order" | "folder_item_order"
  > &
    Partial<Pick<UiPersonalization, "entity_notify_modes" | "folder_split_by_host" | "custom_entity_folders">>,
  hostFilter = "all",
  mutedSet: Set<string> = new Set()
): FolderPartitionResult {
  const splitByHost = personalization.folder_split_by_host !== false;
  const customFolders = personalization.custom_entity_folders;
  const pinnedUtilities: DirectoryEntity[] = [];
  const folderMap = new Map<
    string,
    {
      key: string;
      workspace: string;
      hostTag: string;
      hostTagSet: Set<string>;
      kind: "friend" | "room" | "workspace" | "board" | "unassigned";
      items: DirectoryEntity[];
    }
  >();
  const hostsPerWorkspace = new Map<string, Set<string>>();

  for (const e of entities) {
    if (e.entity_id === TRANSFER_ENTITY_ID || e.entity_id === INBOX_ENTITY_ID || e.kind === "transfer" || e.kind === "inbox") {
      pinnedUtilities.push(e);
      continue;
    }

    if (isFriendEntity(e)) {
      let bucket = folderMap.get(SOCIAL_FRIENDS_FOLDER_KEY);
      if (!bucket) {
        bucket = {
          key: SOCIAL_FRIENDS_FOLDER_KEY,
          workspace: "真人好友",
          hostTag: "",
          hostTagSet: new Set<string>(),
          kind: "friend",
          items: [],
        };
        folderMap.set(SOCIAL_FRIENDS_FOLDER_KEY, bucket);
      }
      bucket.items.push(e);
      continue;
    }

    if (isRoomEntity(e)) {
      let bucket = folderMap.get(SOCIAL_ROOMS_FOLDER_KEY);
      if (!bucket) {
        bucket = {
          key: SOCIAL_ROOMS_FOLDER_KEY,
          workspace: "混合群聊",
          hostTag: "",
          hostTagSet: new Set<string>(),
          kind: "room",
          items: [],
        };
        folderMap.set(SOCIAL_ROOMS_FOLDER_KEY, bucket);
      }
      bucket.items.push(e);
      continue;
    }

    if (e.kind === "board") {
      let bucket = folderMap.get(BOARDS_FOLDER_KEY);
      if (!bucket) {
        bucket = {
          key: BOARDS_FOLDER_KEY,
          workspace: "协作交流板",
          hostTag: "",
          hostTagSet: new Set<string>(),
          kind: "board",
          items: [],
        };
        folderMap.set(BOARDS_FOLDER_KEY, bucket);
      }
      bucket.items.push(e);
      continue;
    }

    const hostTag = resolveEntityHostTag(e) || "通用";
    const ws = normalizeWorkspaceLabel(e, customFolders);
    const isUnassigned = !ws;
    const key = splitByHost
      ? isUnassigned
        ? makeWorkspaceScopeKey(hostTag, UNASSIGNED_WORKSPACE_TOKEN)
        : makeWorkspaceScopeKey(hostTag, ws)
      : isUnassigned
        ? makeMergedWorkspaceScopeKey(UNASSIGNED_WORKSPACE_TOKEN)
        : makeMergedWorkspaceScopeKey(ws);

    if (!isUnassigned) {
      let set = hostsPerWorkspace.get(ws.toLowerCase());
      if (!set) {
        set = new Set<string>();
        hostsPerWorkspace.set(ws.toLowerCase(), set);
      }
      set.add(hostTag);
    }

    let bucket = folderMap.get(key);
    if (!bucket) {
      bucket = {
        key,
        workspace: isUnassigned ? "其他对话" : ws,
        hostTag: splitByHost ? hostTag : "",
        hostTagSet: new Set<string>(),
        kind: isUnassigned ? "unassigned" : "workspace",
        items: [],
      };
      folderMap.set(key, bucket);
    }
    if (hostTag && hostTag !== "通用") {
      bucket.hostTagSet.add(hostTag);
    }
    bucket.items.push(e);
  }

  const pinnedSet = new Set(personalization.pinned_entities || []);
  const folderOrderList = Array.isArray(personalization.folder_order) ? personalization.folder_order : [];
  const folderOrderRank = new Map<string, number>();
  folderOrderList.forEach((k, idx) => folderOrderRank.set(k, idx));

  const itemOrderMap = personalization.folder_item_order || {};
  const showHostDisambiguator = hostFilter === "all" && splitByHost;

  const folders: ConversationFolderGroup[] = Array.from(folderMap.values()).map((bucket) => {
    const customItemOrder = Array.isArray(itemOrderMap[bucket.key]) ? itemOrderMap[bucket.key] : [];
    const customRank = new Map<string, number>();
    customItemOrder.forEach((id, idx) => customRank.set(id, idx));

    const sortedItems = [...bucket.items].sort((a, b) => {
      const aPin = pinnedSet.has(a.entity_id) ? 0 : 1;
      const bPin = pinnedSet.has(b.entity_id) ? 0 : 1;
      if (aPin !== bPin) return aPin - bPin;

      if (mode === "folder_fixed") {
        const ra = customRank.has(a.entity_id) ? customRank.get(a.entity_id)! : Number.MAX_SAFE_INTEGER;
        const rb = customRank.has(b.entity_id) ? customRank.get(b.entity_id)! : Number.MAX_SAFE_INTEGER;
        if (ra !== rb) return ra - rb;
        // Stable deterministic fixed order by title then entity_id so new messages never cause jitter
        const titleCmp = getDisplayTitle(a, personalization).localeCompare(
          getDisplayTitle(b, personalization),
          "zh-CN"
        );
        if (titleCmp !== 0) return titleCmp;
        return a.entity_id.localeCompare(b.entity_id);
      }

      // folder_recent: items inside the fixed folder follow real message recency
      const recencyCmp = compareConversationListByRecency(a, b);
      if (recencyCmp !== 0) return recencyCmp;
      return getDisplayTitle(a, personalization).localeCompare(
        getDisplayTitle(b, personalization),
        "zh-CN"
      );
    });

    let unreadNotifyTotal = 0;
    let unreadQuietTotal = 0;
    for (const item of sortedItems) {
      const cnt = item.unread_count ?? 0;
      if (cnt <= 0) continue;
      const notifyTier = getEffectiveNotifyMode(
        item.entity_id,
        { entity_notify_modes: personalization.entity_notify_modes || {} },
        mutedSet
      );
      if (notifyTier === "mute") continue;
      if (notifyTier === "quiet") {
        unreadQuietTotal += cnt;
      } else {
        unreadNotifyTotal += cnt;
      }
    }
    const unreadTotal = unreadNotifyTotal + unreadQuietTotal;
    const latestActivityMs = sortedItems.reduce(
      (max, item) => Math.max(max, item.last_message_at_ms ?? 0, item.last_activity_ms ?? 0),
      0
    );

    const hostTags = sortHostTagsCanonically(bucket.hostTagSet);
    const resolvedHostTag = splitByHost
      ? bucket.hostTag
      : hostTags.length === 1
        ? hostTags[0]
        : "";
    const multiHostCollision =
      bucket.kind === "workspace" &&
      (hostsPerWorkspace.get(bucket.workspace.toLowerCase())?.size || 0) > 1;
    const label =
      bucket.kind === "friend"
        ? "真人好友"
        : bucket.kind === "room"
          ? "混合群聊"
          : bucket.kind === "board"
            ? "协作交流板"
            : bucket.kind === "unassigned"
              ? showHostDisambiguator && bucket.hostTag !== "通用"
                ? `${bucket.hostTag} · 其他对话`
                : "其他对话"
              : showHostDisambiguator && multiHostCollision
                ? `${bucket.hostTag} · ${bucket.workspace}`
                : bucket.workspace;

    return {
      key: bucket.key,
      workspace: bucket.workspace,
      hostTag: resolvedHostTag,
      hostTags,
      label,
      kind: bucket.kind,
      items: sortedItems,
      unreadTotal,
      unreadNotifyTotal,
      unreadQuietTotal,
      latestActivityMs,
    };
  });

  // Fixed folder order: explicit user order first, then deterministic kind/name order (never jumps on incoming messages!)
  folders.sort((a, b) => {
    const ra = folderOrderRank.has(a.key) ? folderOrderRank.get(a.key)! : Number.MAX_SAFE_INTEGER;
    const rb = folderOrderRank.has(b.key) ? folderOrderRank.get(b.key)! : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;

    const kindRank = (k: ConversationFolderGroup["kind"]) =>
      k === "friend" ? 0 : k === "room" ? 1 : k === "workspace" ? 2 : k === "board" ? 3 : 4;
    const kr = kindRank(a.kind) - kindRank(b.kind);
    if (kr !== 0) return kr;

    const wsCmp = a.workspace.localeCompare(b.workspace, "zh-CN");
    if (wsCmp !== 0) return wsCmp;
    return a.hostTag.localeCompare(b.hostTag, "zh-CN");
  });

  // Keep transfer assistant before inbox in utilities
  pinnedUtilities.sort((a, b) => {
    const rank = (e: DirectoryEntity) =>
      e.entity_id === TRANSFER_ENTITY_ID || e.kind === "transfer" ? 0 : 1;
    return rank(a) - rank(b);
  });

  return { pinnedUtilities, folders };
}
