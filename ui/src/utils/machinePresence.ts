import type { AndroidOnlineMachinesSnapshot } from "../api/platform.ts";
import type {
  DirectoryEntity,
  GatewayStatusSnapshot,
  MachinePresenceEventPayload,
  OnlineBridgePeer,
} from "../api/types.ts";

export type MachinePresenceSource = "lan_ws" | "cloud_5g" | "status" | "unknown";

export interface MachinePresenceState {
  known: boolean;
  source: MachinePresenceSource;
  onlineMachines: string[];
  onlinePeers: OnlineBridgePeer[];
  updatedAtMs: number;
}

export const INITIAL_MACHINE_PRESENCE_STATE: MachinePresenceState = {
  known: false,
  source: "unknown",
  onlineMachines: [],
  onlinePeers: [],
  updatedAtMs: 0,
};

export type TargetAvailabilityKind =
  | "online"
  | "failover_online"
  | "target_machine_offline"
  | "all_machines_offline"
  | "network_offline";

export type TargetAvailabilityDotTone = "online" | "warn" | "offline";

export interface TargetAvailability {
  kind: TargetAvailabilityKind;
  canSendOnline: boolean;
  shouldQueueOutbox: boolean;
  targetMachine: string | null;
  activeMachine: string | null;
  subtitle: string;
  dotTone: TargetAvailabilityDotTone;
}

const DIRECTED_ENTITY_MACHINE_RE = /^(?:conv|board):([^:]+):/;

function normalizeMachineIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeOnlinePeers(raw: unknown): OnlineBridgePeer[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<string, OnlineBridgePeer>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<OnlineBridgePeer>;
    if (typeof rec.role === "string" && rec.role.trim().toLowerCase() === "cloud_peer") {
      continue;
    }
    const machineId = typeof rec.machine_id === "string" ? rec.machine_id.trim() : "";
    if (!machineId) continue;
    const peerId = typeof rec.peer_id === "string" ? rec.peer_id.trim() : "";
    const dedupeKey = peerId || `machine:${machineId}`;
    const rpcEntities = Array.isArray(rec.rpc_entities)
      ? rec.rpc_entities.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined;
    byKey.set(dedupeKey, {
      peer_id: peerId || machineId,
      machine_id: machineId,
      ...(typeof rec.role === "string" && rec.role.trim() ? { role: rec.role.trim() } : {}),
      ...(rpcEntities ? { rpc_entities: rpcEntities } : {}),
      ...(typeof rec.is_primary === "boolean" ? { is_primary: rec.is_primary } : {}),
      ...(typeof rec.lockscreen_rescue === "boolean"
        ? { lockscreen_rescue: rec.lockscreen_rescue }
        : {}),
    });
  }
  return Array.from(byKey.values());
}

function mergeMachinesWithPeers(machines: string[], peers: OnlineBridgePeer[]): string[] {
  const seen = new Set<string>(machines);
  const out = [...machines];
  for (const peer of peers) {
    if (peer.machine_id && !seen.has(peer.machine_id)) {
      seen.add(peer.machine_id);
      out.push(peer.machine_id);
    }
  }
  return out;
}

function resolveSource(raw: unknown, fallback: MachinePresenceSource): MachinePresenceSource {
  if (raw === "lan_ws" || raw === "cloud_5g" || raw === "status") {
    return raw;
  }
  return fallback;
}

/**
 * Returns true when the entity ID belongs to the P2P/group social domain (`dm:*`, `room:*`, `u:*`).
 */
export function isSocialEntityId(entityId: string): boolean {
  const trimmed = typeof entityId === "string" ? entityId.trim() : "";
  if (!trimmed) return false;
  if (trimmed.startsWith("dm:") && trimmed.length > 3) return true;
  if (trimmed.startsWith("room:") && trimmed.length > 5) return true;
  if (trimmed.startsWith("u:") && trimmed.length > 2) return true;
  return false;
}

/**
 * Extracts the bound desktop machine ID for directed entities (`conv:<M>:*` / `board:<M>:*`).
 * Returns `null` for machine-agnostic utilities (`owner:transfer`, `owner:inbox`) and social entities.
 */
export function extractEntityMachineId(
  entityId: string,
  entity?: Partial<DirectoryEntity> | null
): string | null {
  const trimmed = typeof entityId === "string" ? entityId.trim() : "";
  if (
    trimmed === "owner:transfer" ||
    trimmed === "owner:inbox" ||
    isSocialEntityId(trimmed)
  ) {
    return null;
  }
  if (
    entity?.kind === "transfer" ||
    entity?.kind === "inbox" ||
    entity?.kind === "friend" ||
    entity?.kind === "room"
  ) {
    return null;
  }

  const match = DIRECTED_ENTITY_MACHINE_RE.exec(trimmed);
  if (match && match[1]) {
    const parsed = match[1].trim();
    if (parsed && parsed.toLowerCase() !== "android") {
      return parsed;
    }
  }

  if (entity && (entity.kind === "conversation" || entity.kind === "board")) {
    const rawMachine = typeof entity.machine_id === "string" ? entity.machine_id.trim() : "";
    if (rawMachine && rawMachine.toLowerCase() !== "android") {
      return rawMachine;
    }
  }

  return null;
}

/**
 * Applies a `/api/v1/status` snapshot to machine presence state.
 * Legacy gateways that omit the `online_machines` array leave `known` unchanged.
 */
export function applyStatusToMachinePresence(
  prev: MachinePresenceState,
  status: Partial<GatewayStatusSnapshot> | null | undefined,
  source: MachinePresenceSource = "status"
): MachinePresenceState {
  if (!status || typeof status !== "object") {
    return prev;
  }
  if (!Array.isArray(status.online_machines)) {
    return prev;
  }

  const onlinePeers = normalizeOnlinePeers(status.online_peers);
  const onlineMachines = mergeMachinesWithPeers(
    normalizeMachineIds(status.online_machines),
    onlinePeers
  );
  return {
    known: true,
    source,
    onlineMachines,
    onlinePeers,
    updatedAtMs: Date.now(),
  };
}

/**
 * Applies a realtime `machine_presence` event (either full snapshot or single-machine delta).
 */
export function applyMachinePresenceEvent(
  prev: MachinePresenceState,
  payload: MachinePresenceEventPayload | null | undefined
): MachinePresenceState {
  if (!payload || typeof payload !== "object") {
    return prev;
  }

  const incomingSource = resolveSource(
    payload.source,
    prev.source !== "unknown" ? prev.source : "status"
  );

  // Guard against non-authoritative 5G updates overwriting an active LAN WS authoritative table.
  if (payload.authoritative === false) {
    if (prev.known && prev.source === "lan_ws" && incomingSource === "cloud_5g") {
      return prev;
    }
    return prev;
  }

  const observedAtMs =
    typeof payload.observed_at_ms === "number" &&
    Number.isFinite(payload.observed_at_ms) &&
    payload.observed_at_ms > 0
      ? payload.observed_at_ms
      : Date.now();

  const hasMachinesArray = Array.isArray(payload.online_machines);
  const rawPeers = Array.isArray(payload.online_peers)
    ? payload.online_peers
    : Array.isArray(payload.peers)
      ? payload.peers
      : undefined;

  if (hasMachinesArray || rawPeers) {
    const normalizedPeers = rawPeers
      ? normalizeOnlinePeers(rawPeers)
      : prev.onlinePeers.filter((p) =>
          hasMachinesArray ? normalizeMachineIds(payload.online_machines).includes(p.machine_id) : true
        );
    const baseMachines = hasMachinesArray ? normalizeMachineIds(payload.online_machines) : [];
    const onlineMachines = mergeMachinesWithPeers(baseMachines, normalizedPeers);
    return {
      known: true,
      source: incomingSource,
      onlineMachines,
      onlinePeers: normalizedPeers,
      updatedAtMs: observedAtMs,
    };
  }

  const singleMachine =
    typeof payload.machine_id === "string" ? payload.machine_id.trim() : "";
  if (singleMachine && typeof payload.online === "boolean") {
    if (payload.online) {
      const onlineMachines = prev.onlineMachines.includes(singleMachine)
        ? [...prev.onlineMachines]
        : [...prev.onlineMachines, singleMachine];
      return {
        known: true,
        source: incomingSource,
        onlineMachines,
        onlinePeers: [...prev.onlinePeers],
        updatedAtMs: observedAtMs,
      };
    }

    return {
      known: true,
      source: incomingSource,
      onlineMachines: prev.onlineMachines.filter((m) => m !== singleMachine),
      onlinePeers: prev.onlinePeers.filter((p) => p.machine_id !== singleMachine),
      updatedAtMs: observedAtMs,
    };
  }

  return prev;
}

/**
 * Applies a native Android online-machines snapshot while preventing dual-source conflicts.
 * Non-authoritative snapshots never overwrite an existing LAN WS table or mark legacy clouds known.
 */
export function applyAndroidSnapshotToMachinePresence(
  prev: MachinePresenceState,
  snapshot: AndroidOnlineMachinesSnapshot | null | undefined,
  isLanActive: boolean
): MachinePresenceState {
  if (!snapshot || typeof snapshot !== "object") {
    return prev;
  }

  if (snapshot.authoritative !== true) {
    return prev;
  }

  const incomingSource = resolveSource(snapshot.source, "cloud_5g");
  if (isLanActive && prev.known && prev.source === "lan_ws" && incomingSource === "cloud_5g") {
    return prev;
  }

  const onlinePeers = normalizeOnlinePeers(snapshot.online_peers);
  const onlineMachines = mergeMachinesWithPeers(
    normalizeMachineIds(snapshot.online_machines),
    onlinePeers
  );
  const observedAtMs =
    typeof snapshot.observed_at_ms === "number" &&
    Number.isFinite(snapshot.observed_at_ms) &&
    snapshot.observed_at_ms > 0
      ? snapshot.observed_at_ms
      : Date.now();

  return {
    known: true,
    source: incomingSource,
    onlineMachines,
    onlinePeers,
    updatedAtMs: observedAtMs,
  };
}

/**
 * Resets presence knowledge on disconnect so reconnects to legacy gateways or source switches start clean.
 */
export function resetMachinePresenceOnDisconnect(
  _prev: MachinePresenceState
): MachinePresenceState {
  return {
    known: false,
    source: "unknown",
    onlineMachines: [],
    onlinePeers: [],
    updatedAtMs: Date.now(),
  };
}

/**
 * Formats a machine ID into a concise user-facing display label.
 */
export function formatMachineDisplayName(
  machineId: string,
  machineNames?: Record<string, string>
): string {
  const trimmed = typeof machineId === "string" ? machineId.trim() : "";
  if (!trimmed) return "";

  if (machineNames) {
    const exact = machineNames[trimmed];
    if (typeof exact === "string" && exact.trim()) {
      return exact.trim();
    }
    const lowerHit = machineNames[trimmed.toLowerCase()];
    if (typeof lowerHit === "string" && lowerHit.trim()) {
      return lowerHit.trim();
    }
  }

  const lower = trimmed.toLowerCase();
  if (lower === "development") return "开发机";
  if (lower === "training") return "训练机";
  return trimmed;
}

/**
 * Evaluates real-time sendability and concise status subtitle for any conversation, transfer, board, or social entity.
 */
export function evaluateTargetAvailability(params: {
  entityId: string;
  entity?: Partial<DirectoryEntity> | null;
  connected: boolean;
  socialConnected?: boolean;
  isAndroidNativeSocial?: boolean;
  pureSocialMode?: boolean;
  presence: MachinePresenceState;
  machineNames?: Record<string, string>;
  knownMachines?: string[];
}): TargetAvailability {
  const {
    entityId,
    entity,
    connected,
    socialConnected,
    isAndroidNativeSocial,
    pureSocialMode,
    presence,
    machineNames,
    knownMachines,
  } = params;

  // Social domain rule: bypass bridge machine presence completely; never route social chats into bridge outbox.
  if (
    isSocialEntityId(entityId) ||
    entity?.kind === "friend" ||
    entity?.kind === "room"
  ) {
    const isSocialOnline =
      isAndroidNativeSocial || pureSocialMode
        ? Boolean(socialConnected)
        : socialConnected !== undefined
          ? Boolean(socialConnected) && connected
          : connected;

    if (isSocialOnline) {
      return {
        kind: "online",
        canSendOnline: true,
        shouldQueueOutbox: false,
        targetMachine: null,
        activeMachine: null,
        subtitle: "实时在线",
        dotTone: "online",
      };
    }

    return {
      kind: "network_offline",
      canSendOnline: false,
      shouldQueueOutbox: false,
      targetMachine: null,
      activeMachine: null,
      subtitle: "未连网 · 暂不可发送",
      dotTone: "offline",
    };
  }

  const targetMachine = extractEntityMachineId(entityId, entity);

  if (!connected) {
    return {
      kind: "network_offline",
      canSendOnline: false,
      shouldQueueOutbox: true,
      targetMachine,
      activeMachine: null,
      subtitle: "未连网 · 发送将自动暂存",
      dotTone: "offline",
    };
  }

  // Legacy gateway compatibility: when machine presence is unknown, treat connected link as online.
  if (!presence.known) {
    return {
      kind: "online",
      canSendOnline: true,
      shouldQueueOutbox: false,
      targetMachine,
      activeMachine: targetMachine,
      subtitle: targetMachine
        ? `经 ${formatMachineDisplayName(targetMachine, machineNames)} 实时同步`
        : "手机↔电脑实时同步",
      dotTone: "online",
    };
  }

  // Machine-agnostic entities (`owner:transfer` / `owner:inbox`)
  if (!targetMachine) {
    if (presence.onlineMachines.length === 0) {
      return {
        kind: "all_machines_offline",
        canSendOnline: false,
        shouldQueueOutbox: true,
        targetMachine: null,
        activeMachine: null,
        subtitle: "电脑均离线 · 发送将自动暂存",
        dotTone: "warn",
      };
    }

    const onlineSet = new Set(presence.onlineMachines);
    const primaryPeer = presence.onlinePeers.find(
      (p) => p.is_primary === true && onlineSet.has(p.machine_id)
    );
    const activeMachine = primaryPeer ? primaryPeer.machine_id : presence.onlineMachines[0];
    const activePeer =
      primaryPeer || presence.onlinePeers.find((p) => p.machine_id === activeMachine);
    const isActivePrimary = activePeer?.is_primary === true;

    const knownSet = new Set<string>();
    if (Array.isArray(knownMachines)) {
      for (const m of knownMachines) {
        if (typeof m === "string" && m.trim()) knownSet.add(m.trim());
      }
    }
    if (machineNames) {
      for (const m of Object.keys(machineNames)) {
        if (m.trim()) knownSet.add(m.trim());
      }
    }
    const hasOtherOfflineMachine = Array.from(knownSet).some((m) => !onlineSet.has(m));
    const explicitNonPrimary = activePeer?.is_primary === false;
    const isFailover = !isActivePrimary && (explicitNonPrimary || hasOtherOfflineMachine);

    const activeName = formatMachineDisplayName(activeMachine, machineNames);
    if (isFailover) {
      return {
        kind: "failover_online",
        canSendOnline: true,
        shouldQueueOutbox: false,
        targetMachine: null,
        activeMachine,
        subtitle: `经 ${activeName} 实时同步`,
        dotTone: "online",
      };
    }

    return {
      kind: "online",
      canSendOnline: true,
      shouldQueueOutbox: false,
      targetMachine: null,
      activeMachine,
      subtitle:
        presence.onlineMachines.length > 1
          ? "手机↔电脑实时同步"
          : `经 ${activeName} 实时同步`,
      dotTone: "online",
    };
  }

  // Machine-bound directed entities (`conv:<M>:*` / `board:<M>:*`)
  if (presence.onlineMachines.includes(targetMachine)) {
    return {
      kind: "online",
      canSendOnline: true,
      shouldQueueOutbox: false,
      targetMachine,
      activeMachine: targetMachine,
      subtitle: `经 ${formatMachineDisplayName(targetMachine, machineNames)} 实时同步`,
      dotTone: "online",
    };
  }

  const targetName = formatMachineDisplayName(targetMachine, machineNames);
  return {
    kind: "target_machine_offline",
    canSendOnline: false,
    shouldQueueOutbox: true,
    targetMachine,
    activeMachine: null,
    subtitle: `${targetName} 离线 · 发送将自动暂存`,
    dotTone: "offline",
  };
}

/**
 * Returns true only when an entity is bound to a specific desktop machine that is authoritatively known offline.
 * Always returns false for social entities and machine-agnostic utilities (`owner:transfer` / `owner:inbox`).
 */
export function isEntityMachineOffline(
  entityId: string,
  entity: Partial<DirectoryEntity> | null | undefined,
  presence: MachinePresenceState
): boolean {
  if (!presence.known) return false;
  if (
    isSocialEntityId(entityId) ||
    entity?.kind === "friend" ||
    entity?.kind === "room"
  ) {
    return false;
  }
  const targetMachine = extractEntityMachineId(entityId, entity);
  if (!targetMachine) return false;
  return !presence.onlineMachines.includes(targetMachine);
}

/**
 * Produces a concise top-bar presence capsule label suitable for 360px mobile viewports.
 */
export function formatTopBarPresenceLabel(params: {
  connected: boolean;
  socialConnected?: boolean;
  presence: MachinePresenceState;
  compact?: boolean;
  pureSocialMode?: boolean;
}): string {
  const { connected, socialConnected, presence, pureSocialMode } = params;

  if (pureSocialMode) {
    return socialConnected ? "在线" : "未连网";
  }

  if (!connected) {
    return "未连网";
  }

  if (!presence.known) {
    return "在线";
  }

  const count = presence.onlineMachines.length;
  if (count === 0) {
    return "电脑离线";
  }

  return `${count}台在线`;
}
