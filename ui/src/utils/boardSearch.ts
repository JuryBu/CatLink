import type { DirectoryEntity, MessageSearchHit, UiPersonalization } from "../api/types.ts";
import { isOwnerSubscribedToBoard } from "./boardHelpers.ts";
import {
  formatMachineName,
  getFriendlyDisplayTitle,
  isEntityArchived,
  normalizeMachineIdKey,
} from "./entityHelpers.ts";
import { matchesAllTokens, tokenizeSearchQuery } from "./messageSearch.ts";

export type BoardStatusFilter = "all" | "active" | "archived" | "joined" | "spectate";

export type BoardMatchReason =
  | "title"
  | "member"
  | "machine"
  | "preview"
  | "post"
  | "status";

export interface BoardSearchMatchMeta {
  board: DirectoryEntity;
  reasons: BoardMatchReason[];
  matchedMembers: string[];
  postHits: MessageSearchHit[];
  archived: boolean;
  joined: boolean;
  score: number;
}

export interface BoardSearchFilterOptions {
  query: string;
  machineFilter: string;
  statusFilter: BoardStatusFilter;
  personalization: UiPersonalization;
  postHitsByBoard?: Record<string, MessageSearchHit[]>;
}

export function isBoardEntityId(entityId: string | null | undefined): boolean {
  if (typeof entityId !== "string") return false;
  return entityId.startsWith("board:") || entityId.startsWith("L_board");
}

export function isBoardDirectoryEntity(entity: DirectoryEntity | null | undefined): boolean {
  if (!entity) return false;
  return entity.kind === "board" || isBoardEntityId(entity.entity_id);
}

/**
 * Checks whether a single board matches the active machine and status filters.
 */
export function matchesBoardScopeFilters(
  board: DirectoryEntity,
  machineFilter: string,
  statusFilter: BoardStatusFilter,
  personalization: UiPersonalization
): boolean {
  if (!isBoardDirectoryEntity(board)) return false;
  if (
    machineFilter &&
    machineFilter !== "all" &&
    normalizeMachineIdKey(board.machine_id) !== normalizeMachineIdKey(machineFilter)
  ) {
    return false;
  }
  const archived = isEntityArchived(board, personalization);
  const joined = isOwnerSubscribedToBoard(board);
  if (statusFilter === "active" && archived) return false;
  if (statusFilter === "archived" && !archived) return false;
  if (statusFilter === "joined" && !joined) return false;
  if (statusFilter === "spectate" && joined) return false;
  return true;
}

/**
 * Collects readable searchable labels for all known board members.
 */
export function collectBoardMemberLabels(board: DirectoryEntity): string[] {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const m of board.members || []) {
    const primary = (m.alias || m.display_name || m.title || "").trim();
    if (primary && !seen.has(primary.toLowerCase())) {
      seen.add(primary.toLowerCase());
      labels.push(primary);
    }
  }
  return labels;
}

/**
 * Multi-token fuzzy matcher across all connected machines' collaboration boards:
 * matches board title, custom alias, board_id, machine id/label, member names/workspaces,
 * latest preview, status keywords, AND optional cross-machine remote board post hits.
 */
export function filterAndRankBoards(
  entities: DirectoryEntity[],
  options: BoardSearchFilterOptions
): BoardSearchMatchMeta[] {
  const { query, machineFilter, statusFilter, personalization, postHitsByBoard = {} } = options;
  const tokens = tokenizeSearchQuery(query);
  const results: BoardSearchMatchMeta[] = [];

  for (const board of entities) {
    if (!matchesBoardScopeFilters(board, machineFilter, statusFilter, personalization)) {
      continue;
    }
    const archived = isEntityArchived(board, personalization);
    const joined = isOwnerSubscribedToBoard(board);
    const postHits = postHitsByBoard[board.entity_id] || [];

    if (tokens.length === 0) {
      results.push({
        board,
        reasons: [],
        matchedMembers: [],
        postHits,
        archived,
        joined,
        score: (archived ? 0 : 100) + (joined ? 20 : 0),
      });
      continue;
    }

    const displayTitle = getFriendlyDisplayTitle(board, personalization);
    const customAlias = personalization.entity_aliases?.[board.entity_id] || "";
    const machineLabel = board.machine_id ? formatMachineName(board.machine_id) : "";
    const titleHaystack = [
      displayTitle,
      customAlias,
      board.alias || "",
      board.title || "",
      board.board_id || "",
      board.entity_id,
      "交流板 board",
    ]
      .filter(Boolean)
      .join(" ");
    const machineHaystack = [board.machine_id || "", machineLabel].filter(Boolean).join(" ");
    const previewHaystack = [board.last_preview || "", board.note || ""].filter(Boolean).join(" ");
    const statusHaystack = [
      archived ? "归档 已归档 archived" : "活跃 active",
      joined ? "已加入 joined" : "未加入 旁观 可旁观 spectate",
    ].join(" ");

    const matchedMembers: string[] = [];
    const memberHaystackParts: string[] = [];
    for (const m of board.members || []) {
      const mText = [
        m.alias,
        m.display_name,
        m.title,
        m.workspace,
        m.machine_id,
        m.machine_id ? formatMachineName(m.machine_id) : "",
        m.host,
      ]
        .filter(Boolean)
        .join(" ");
      if (!mText) continue;
      memberHaystackParts.push(mText);
      const label = (m.alias || m.display_name || m.title || "").trim();
      if (label && tokens.some((tok) => mText.toLowerCase().includes(tok))) {
        if (!matchedMembers.includes(label)) matchedMembers.push(label);
      }
    }
    const memberHaystack = memberHaystackParts.join(" ");
    const combinedHaystack = [
      titleHaystack,
      machineHaystack,
      memberHaystack,
      previewHaystack,
      statusHaystack,
    ]
      .filter(Boolean)
      .join(" ");

    const metadataMatched = matchesAllTokens(combinedHaystack, tokens);
    const postMatched = postHits.length > 0;
    if (!metadataMatched && !postMatched) {
      continue;
    }

    const reasons: BoardMatchReason[] = [];
    let score = archived ? 0 : 30;
    if (matchesAllTokens(titleHaystack, tokens)) {
      reasons.push("title");
      score += 120;
    } else if (tokens.some((tok) => titleHaystack.toLowerCase().includes(tok))) {
      reasons.push("title");
      score += 65;
    }
    if (matchedMembers.length > 0) {
      reasons.push("member");
      score += 75;
    }
    if (postMatched) {
      reasons.push("post");
      score += 90 + Math.min(30, postHits.length * 5);
    }
    if (tokens.some((tok) => previewHaystack.toLowerCase().includes(tok))) {
      reasons.push("preview");
      score += 40;
    }
    if (tokens.some((tok) => machineHaystack.toLowerCase().includes(tok))) {
      reasons.push("machine");
      score += 30;
    }
    if (reasons.length === 0 && metadataMatched) {
      reasons.push("status");
      score += 20;
    }

    results.push({
      board,
      reasons,
      matchedMembers: matchedMembers.slice(0, 4),
      postHits,
      archived,
      joined,
      score,
    });
  }

  return results.sort((a, b) => {
    if (tokens.length > 0 && b.score !== a.score) return b.score - a.score;
    const tDiff = (b.board.last_activity_ms || 0) - (a.board.last_activity_ms || 0);
    if (tDiff !== 0) return tDiff;
    return getFriendlyDisplayTitle(a.board, personalization).localeCompare(
      getFriendlyDisplayTitle(b.board, personalization),
      "zh-CN"
    );
  });
}

/**
 * Merges deduplicated board post search hits from multiple machines/queries into
 * a board_entity_id -> sorted hits map (most recent / highest floor first).
 */
export function groupBoardPostHitsByEntity(
  hitBatches: MessageSearchHit[][]
): Record<string, MessageSearchHit[]> {
  const seen = new Set<string>();
  const map: Record<string, MessageSearchHit[]> = {};
  for (const batch of hitBatches) {
    for (const hit of batch || []) {
      if (!hit || !isBoardEntityId(hit.entity_id)) continue;
      const key = `${hit.entity_id}:${hit.msg_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!map[hit.entity_id]) map[hit.entity_id] = [];
      map[hit.entity_id].push(hit);
    }
  }
  for (const list of Object.values(map)) {
    list.sort(
      (a, b) =>
        (b.created_at_ms || 0) - (a.created_at_ms || 0) ||
        (b.floor_number ?? b.local_cursor_seq ?? 0) - (a.floor_number ?? a.local_cursor_seq ?? 0)
    );
  }
  return map;
}

/**
 * Computes which target machines and/or specific remote board entities should be queried
 * to achieve full cross-machine board post coverage without requiring gateway changes.
 */
export function planCrossMachineBoardSearchTargets(params: {
  entities: DirectoryEntity[];
  onlineMachines: string[];
  presenceKnown?: boolean;
  primaryMachineId?: string | null;
  machineFilter?: string;
  supportsPerMachineTargetHeader: boolean;
  maxRemotePerBoardFallback?: number;
}): {
  targetMachines: string[];
  fallbackBoardEntityIds: string[];
  includeDefaultGlobalScan: boolean;
} {
  const {
    entities,
    onlineMachines,
    presenceKnown = false,
    primaryMachineId,
    machineFilter = "all",
    supportsPerMachineTargetHeader,
    maxRemotePerBoardFallback = 12,
  } = params;
  const normFilter =
    machineFilter && machineFilter !== "all" ? normalizeMachineIdKey(machineFilter) : "";
  const normPrimary = primaryMachineId ? normalizeMachineIdKey(primaryMachineId) : "";

  const boards = entities
    .filter((e) => isBoardDirectoryEntity(e))
    .filter((e) => !normFilter || normalizeMachineIdKey(e.machine_id) === normFilter);

  const onlineSet = new Set(
    (onlineMachines || []).map((m) => normalizeMachineIdKey(m)).filter(Boolean)
  );
  // When presence is definitively known and zero machines are online, never waste requests
  if (presenceKnown && onlineSet.size === 0) {
    return {
      targetMachines: [],
      fallbackBoardEntityIds: [],
      includeDefaultGlobalScan: false,
    };
  }

  const isMachineAllowed = (m: string): boolean => {
    if (!m) return false;
    if (onlineSet.size > 0) return onlineSet.has(m);
    return !presenceKnown;
  };

  const boardMachines = new Set(
    boards.map((b) => normalizeMachineIdKey(b.machine_id)).filter(Boolean)
  );

  if (supportsPerMachineTargetHeader) {
    const candidates = new Set<string>();
    for (const m of boardMachines) {
      if (isMachineAllowed(m)) candidates.add(m);
    }
    if (normFilter) {
      // Strictly honor single-machine filter: never leak another machine if filtered machine is offline
      if (candidates.size === 0 && isMachineAllowed(normFilter)) {
        candidates.add(normFilter);
      }
      return {
        targetMachines: Array.from(candidates).sort(),
        fallbackBoardEntityIds: [],
        includeDefaultGlobalScan: false,
      };
    }
    for (const m of onlineSet) {
      candidates.add(m);
    }
    if (candidates.size === 0 && normPrimary && isMachineAllowed(normPrimary)) {
      candidates.add(normPrimary);
    }
    return {
      targetMachines: Array.from(candidates).sort(),
      fallbackBoardEntityIds: [],
      includeDefaultGlobalScan: candidates.size === 0 && !presenceKnown,
    };
  }

  // LAN / single-gateway desktop mode: the local gateway scans its own local boards in one global call,
  // and any board belonging to a different machine can be queried individually via entity_id=board:<m>:<id>.
  const remoteBoards = boards
    .filter((b) => {
      const m = normalizeMachineIdKey(b.machine_id);
      if (!m) return false;
      if (normPrimary && m === normPrimary) return false;
      return isMachineAllowed(m);
    })
    .sort((a, b) => (b.last_activity_ms || 0) - (a.last_activity_ms || 0))
    .slice(0, maxRemotePerBoardFallback)
    .map((b) => b.entity_id);

  const shouldScanPrimary = !normFilter || !normPrimary || normFilter === normPrimary;
  return {
    targetMachines: shouldScanPrimary && normPrimary && isMachineAllowed(normPrimary) ? [normPrimary] : [],
    fallbackBoardEntityIds: remoteBoards,
    includeDefaultGlobalScan: shouldScanPrimary && !normPrimary,
  };
}
