import type { CleanMessageView, OwnerProfileSyncPayload, UiPersonalization } from "../api/types.ts";
import type { RemoteDeviceCard } from "../api/remoteTypes.ts";

const INTERNAL_CONTROL_OPS = new Set([
  "catlink_device_presence",
  "catlink_profile_sync",
  "catlink_avatar_sync",
  "catlink_thumb_sync",
  "catlink_read_sync",
  "catlink_transfer_tombstone",
  "catlink_remote_clipboard",
  "catlink_remote_signal",
  "catlink_rpc_req",
  "catlink_rpc_reply",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

export interface ProfileSyncGuardResult {
  accept: boolean;
  reason: "ok" | "stale_or_equal" | "incomplete_schema" | "destructive_wipe_guard";
}

function countRichPersonalAssets(
  src: {
    owner_avatar_data_url?: unknown;
    entity_avatars?: unknown;
    entity_aliases?: unknown;
    custom_stickers?: unknown;
  },
  opts?: { ignoreEntityAvatars?: boolean }
): number {
  let score = 0;
  if (typeof src.owner_avatar_data_url === "string" && src.owner_avatar_data_url.trim().startsWith("data:image/")) {
    score += 1;
  }
  if (!opts?.ignoreEntityAvatars && isPlainObject(src.entity_avatars)) {
    score += Object.values(src.entity_avatars).filter(
      (v) => typeof v === "string" && v.trim().startsWith("data:image/")
    ).length;
  }
  if (isPlainObject(src.entity_aliases)) {
    score += Object.values(src.entity_aliases).filter(
      (v) => typeof v === "string" && v.trim().length > 0
    ).length;
  }
  if (Array.isArray(src.custom_stickers)) {
    score += src.custom_stickers.length;
  }
  return score;
}

/**
 * Guards local user personalization (avatars, aliases, stickers, contacts) against
 * malformed/partial remote sync snapshots (e.g. a staging smoke payload containing only
 * `{ display_name, updated_at_ms }`) or accidental all-at-once destructive wipes.
 */
export function evaluateRemoteProfileSync(
  local: Pick<
    UiPersonalization,
    | "profile_updated_at_ms"
    | "owner_avatar_data_url"
    | "entity_avatars"
    | "entity_aliases"
    | "custom_stickers"
  >,
  remote: OwnerProfileSyncPayload & { explicit_reset?: boolean; avatars_managed_separately?: boolean },
  opts?: { avatarsManagedSeparately?: boolean }
): ProfileSyncGuardResult {
  if (!isPlainObject(remote)) {
    return { accept: false, reason: "incomplete_schema" };
  }
  const remoteTs = Number(remote.updated_at_ms || 0);
  const localTs = Number(local.profile_updated_at_ms || 0);
  if (!Number.isFinite(remoteTs) || remoteTs <= localTs) {
    return { accept: false, reason: "stale_or_equal" };
  }

  const separateAvatars = Boolean(opts?.avatarsManagedSeparately || remote.avatars_managed_separately);

  // Must carry the canonical CatLink frontend profile snapshot schema
  const hasCanonicalSchema =
    typeof remote.version === "number" &&
    Number.isFinite(remote.version) &&
    remote.version >= 1 &&
    typeof remote.owner_display_name === "string" &&
    isPlainObject(remote.entity_aliases) &&
    (separateAvatars || isPlainObject(remote.entity_avatars)) &&
    Array.isArray(remote.pinned_entities);

  if (!hasCanonicalSchema) {
    return { accept: false, reason: "incomplete_schema" };
  }

  // Protect rich local user assets from being silently wiped to zero in a single sync frame
  const localAssetScore = countRichPersonalAssets(local, { ignoreEntityAvatars: separateAvatars });
  const remoteAssetScore = countRichPersonalAssets(remote, { ignoreEntityAvatars: separateAvatars });
  if (localAssetScore >= 2 && remoteAssetScore === 0 && remote.explicit_reset !== true) {
    return { accept: false, reason: "destructive_wipe_guard" };
  }

  return { accept: true, reason: "ok" };
}

/**
 * Returns true if a realtime or fetched message is an internal CatLink control/sync frame
 * or staging presence JSON that must NEVER be rendered in owner:inbox or chat bubbles.
 */
export function isInternalControlOrStagingLeakMessage(
  msg: Pick<CleanMessageView, "origin_kind" | "from_peer" | "from_machine" | "body" | "meta"> & {
    op?: string;
  }
): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg.origin_kind === "system_control") return true;

  const op =
    (typeof msg.op === "string" ? msg.op.trim() : "") ||
    (typeof msg.meta?.op === "string" ? msg.meta.op.trim() : "");
  if (op && INTERNAL_CONTROL_OPS.has(op)) return true;

  const peer = String(msg.from_peer || "").trim().toLowerCase();
  const machine = String(msg.from_machine || "").trim().toLowerCase();
  const body = String(msg.body || "").trim();

  // Detect raw device presence JSON frames leaked from older bridge versions or staging peers
  if (body.startsWith("{") && body.endsWith("}")) {
    const looksLikeDevicePresenceJson =
      body.includes('"device_id"') &&
      (body.includes('"apollo_ports"') ||
        body.includes('"relay_nodes"') ||
        body.includes('"lan_tls_port"') ||
        body.includes('"remote_ready"'));
    if (looksLikeDevicePresenceJson) return true;
  }

  if ((peer.includes("_staging") || machine.includes("_staging")) && body.startsWith("{")) {
    return true;
  }

  return false;
}

export interface DevicePartitionResult {
  remoteTargets: RemoteDeviceCard[];
  localHost: RemoteDeviceCard | null;
}

/**
 * On desktop (Tauri) clients, separates the current local computer out of the remote-controllable
 * target list so users don't see "self" as a remote desktop target. On mobile/web, all hosts stay
 * in `remoteTargets`.
 */
export function partitionDevicesForPlatform(
  devices: RemoteDeviceCard[],
  opts: {
    platform: "tauri" | "android" | "web";
    localMachineId?: string | null;
    localPeerId?: string | null;
  }
): DevicePartitionResult {
  if (opts.platform !== "tauri") {
    return { remoteTargets: devices, localHost: null };
  }
  const localMachine = String(opts.localMachineId || "").trim().toLowerCase();
  const localPeer = String(opts.localPeerId || "").trim().toLowerCase();
  if (!localMachine && !localPeer) {
    return { remoteTargets: devices, localHost: null };
  }

  let localHost: RemoteDeviceCard | null = null;
  const remoteTargets: RemoteDeviceCard[] = [];

  for (const dev of devices) {
    const devMachine = String(dev.machine_id || "").trim().toLowerCase();
    const devPeer = String(dev.peer_id || "").trim().toLowerCase();
    const devId = String(dev.device_id || "").trim().toLowerCase();
    const isSelf =
      (localPeer && devPeer === localPeer) ||
      (localMachine && (devMachine === localMachine || devId === `dev_${localMachine}`));
    if (isSelf && !localHost) {
      localHost = dev;
    } else if (!isSelf) {
      remoteTargets.push(dev);
    }
  }

  return { remoteTargets, localHost };
}
