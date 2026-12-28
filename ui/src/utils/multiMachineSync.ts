import type { TransferItem } from "../api/types.ts";
import type { RemoteDeviceCard } from "../api/remoteTypes.ts";
import { formatMachineName } from "./entityHelpers.ts";

/**
 * Normalizes a transfer item returned by v1.6 (single-bridge) or v1.7+ (multi-machine)
 * gateways while remaining 100% backwards-compatible.
 */
export function normalizeTransferItem(raw: Partial<TransferItem> & Record<string, unknown>): TransferItem {
  const sourceMachine =
    typeof raw.source_machine === "string" && raw.source_machine.trim()
      ? raw.source_machine.trim()
      : typeof raw.from_machine === "string" && raw.from_machine.trim()
        ? raw.from_machine.trim()
        : undefined;
  const sourcePeer =
    typeof raw.source_peer === "string" && raw.source_peer.trim()
      ? raw.source_peer.trim()
      : undefined;
  const thumbUrl =
    typeof raw.thumb_url === "string" && raw.thumb_url.trim()
      ? raw.thumb_url.trim()
      : undefined;
  const localCached =
    typeof raw.local_cached === "boolean" ? raw.local_cached : undefined;
  const hasThumb =
    typeof raw.has_thumb === "boolean" ? raw.has_thumb : Boolean(thumbUrl);

  const kindRaw = raw.kind;
  const kind: TransferItem["kind"] =
    kindRaw === "image" || kindRaw === "voice" || kindRaw === "text" || kindRaw === "file"
      ? kindRaw
      : "file";

  const fileId =
    typeof raw.file_id === "string" && raw.file_id.trim()
      ? raw.file_id.trim()
      : undefined;
  const itemId =
    typeof raw.item_id === "string" && raw.item_id.trim()
      ? raw.item_id.trim()
      : fileId || String(raw.msg_id || `item_${Date.now()}`);

  return {
    item_id: itemId,
    msg_id: typeof raw.msg_id === "string" ? raw.msg_id : undefined,
    file_id: fileId,
    kind,
    name: typeof raw.name === "string" ? raw.name : "未命名文件",
    bytes: typeof raw.bytes === "number" && Number.isFinite(raw.bytes) ? raw.bytes : undefined,
    mime_type: typeof raw.mime_type === "string" ? raw.mime_type : undefined,
    sha256: typeof raw.sha256 === "string" ? raw.sha256 : undefined,
    body_preview: typeof raw.body_preview === "string" ? raw.body_preview : undefined,
    created_at_ms:
      typeof raw.created_at_ms === "number" && Number.isFinite(raw.created_at_ms)
        ? raw.created_at_ms
        : Date.now(),
    from_machine: sourceMachine,
    source_machine: sourceMachine,
    source_peer: sourcePeer,
    local_cached: localCached,
    thumb_url: thumbUrl,
    has_thumb: hasThumb || undefined,
  };
}

/**
 * Formats a concise human-readable source device badge label for multi-machine transfer items.
 */
export function formatTransferSourceLabel(
  item: Pick<TransferItem, "source_machine" | "from_machine" | "source_peer">
): string {
  const machine = (item.source_machine || item.from_machine || "").trim();
  if (machine) {
    const low = machine.toLowerCase();
    if (low === "mobile" || low === "android" || low === "phone" || low === "ios") {
      return "手机";
    }
    if (low === "development") return "开发机";
    if (low === "training") return "训练机";
    return formatMachineName(machine);
  }
  const peerRaw = (item.source_peer || "").trim();
  const peer = peerRaw.toLowerCase();
  if (peer.includes("android") || peer.includes("mobile") || peer.includes("phone")) {
    return "手机";
  }
  if (peer === "p_training" || peer === "p_train" || peer === "p_catlink_bridge_training") {
    return "训练机";
  }
  if (peer === "p_development" || peer === "p_dev" || peer === "p_catlink_bridge_development") {
    return "开发机";
  }
  const bridgePrefix = "p_catlink_bridge_";
  if (peer.startsWith(bridgePrefix) && peerRaw.length > bridgePrefix.length) {
    return formatMachineName(peerRaw.slice(bridgePrefix.length));
  }
  return "";
}

/**
 * Extracts deleted file / item IDs from a `transfer_item_deleted` realtime WebSocket payload
 * (inspects both nested `data` and top-level envelope safely).
 */
export function extractDeletedTransferFileIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];
  const out = new Set<string>();
  const collect = (obj: Record<string, unknown>) => {
    const addIfNonEmpty = (v: unknown) => {
      if (typeof v === "string" && v.trim()) out.add(v.trim());
    };
    addIfNonEmpty(obj.file_id);
    addIfNonEmpty(obj.item_id);
    if (Array.isArray(obj.file_ids)) {
      for (const v of obj.file_ids) addIfNonEmpty(v);
    }
    if (Array.isArray(obj.item_ids)) {
      for (const v of obj.item_ids) addIfNonEmpty(v);
    }
  };
  const root = payload as Record<string, unknown>;
  collect(root);
  if (root.data && typeof root.data === "object") {
    collect(root.data as Record<string, unknown>);
  }
  return Array.from(out);
}

export type OriginDownloadErrorCode =
  | "ORIGIN_FILE_MODIFIED"
  | "ORIGIN_FILE_MISSING"
  | "ORIGIN_FILE_FORBIDDEN";

/**
 * Extracts normalized uppercase gateway `error_code` / `data.error_code` / `error` from a JSON error payload.
 * Explicit `error_code` (top-level or nested under `data`) always takes precedence over generic `error`.
 */
export function extractFileFetchErrorCode(rawBodyText?: string | null): string {
  if (!rawBodyText) return "";
  const trimmed = rawBodyText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error_code?: unknown;
        error?: unknown;
        data?: { error_code?: unknown };
      };
      if (typeof parsed.error_code === "string" && parsed.error_code.trim()) {
        return parsed.error_code.trim().toUpperCase();
      }
      if (typeof parsed.data?.error_code === "string" && parsed.data.error_code.trim()) {
        return parsed.data.error_code.trim().toUpperCase();
      }
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim().toUpperCase();
      }
    } catch {
      // ignore non-JSON bodies
    }
  }
  return "";
}

export function isAuthoritativeOriginErrorCode(code: string): code is OriginDownloadErrorCode {
  return (
    code === "ORIGIN_FILE_MODIFIED" ||
    code === "ORIGIN_FILE_MISSING" ||
    code === "ORIGIN_FILE_FORBIDDEN"
  );
}

/**
 * Translates gateway file-fetch HTTP failures (including v1.7 503 SOURCE_MACHINE_OFFLINE
 * and v3.1.13 origin-rehydration codes) into concise, actionable user-facing Chinese messages.
 */
export function parseFileFetchErrorHint(status: number, rawBodyText?: string | null): string {
  const code = extractFileFetchErrorCode(rawBodyText);
  let sourceMachine = "";
  let serverMsg = "";

  if (rawBodyText && rawBodyText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawBodyText) as {
        error_message?: unknown;
        message?: unknown;
        source_machine?: unknown;
        data?: { source_machine?: unknown };
      };

      if (typeof parsed.source_machine === "string" && parsed.source_machine.trim()) {
        sourceMachine = parsed.source_machine.trim();
      } else if (typeof parsed.data?.source_machine === "string" && parsed.data.source_machine.trim()) {
        sourceMachine = parsed.data.source_machine.trim();
      }

      if (typeof parsed.error_message === "string" && parsed.error_message.trim()) {
        serverMsg = parsed.error_message.trim();
      } else if (typeof parsed.message === "string" && parsed.message.trim()) {
        serverMsg = parsed.message.trim();
      }
    } catch {
      // ignore non-JSON bodies
    }
  }

  const label = sourceMachine ? formatTransferSourceLabel({ source_machine: sourceMachine }) : "";

  if (
    code === "SOURCE_MACHINE_OFFLINE" ||
    (status === 503 && rawBodyText?.includes("SOURCE_MACHINE_OFFLINE"))
  ) {
    return label
      ? `来源设备（${label}）当前离线，上线后可自动拉取`
      : "来源设备当前离线，上线后可自动拉取";
  }

  // Bridge v3.1.13 origin rehydration errors (MUST be checked before generic 401/403/404/409 handling)
  if (
    code === "ORIGIN_FILE_MODIFIED" ||
    (status === 409 && rawBodyText?.includes("ORIGIN_FILE_MODIFIED"))
  ) {
    return label
      ? `${label} 上的原文件已被修改，为保障安全已拒绝重新拉取`
      : "电脑上的原文件已被修改，为保障安全已拒绝重新拉取";
  }
  if (
    code === "ORIGIN_FILE_MISSING" ||
    (status === 404 && rawBodyText?.includes("ORIGIN_FILE_MISSING"))
  ) {
    return label
      ? `${label} 上的原始文件已被删除或移动，无法重新下载`
      : "电脑上的原始文件已被删除或移动，无法重新下载";
  }
  if (
    code === "ORIGIN_FILE_FORBIDDEN" ||
    (status === 403 && rawBodyText?.includes("ORIGIN_FILE_FORBIDDEN"))
  ) {
    return label
      ? `${label} 上的原文件受安全策略保护，无法重新拉取`
      : "电脑上的原文件受安全策略保护，无法重新拉取";
  }

  if (status === 410 || code === "ORIGINAL_EVICTED") {
    return "该文件已超过缓存保留周期或已被清理";
  }
  if (status === 401) {
    return "访问认证已过期，请刷新会话后重试";
  }
  if (status === 403) {
    return "访问权限不足或连接凭证已变化，请刷新连接后重试";
  }
  if (status === 404) {
    return "文件不存在或已被其他设备清理";
  }
  if (status === 409) {
    return serverMsg || "文件状态冲突，请稍后重试";
  }
  if (status === 503) {
    return serverMsg || "来源设备暂不可达，请稍后重试";
  }
  return serverMsg || `文件拉取失败 (HTTP ${status})`;
}

/**
 * Single source of truth for whether a device card can initiate remote desktop streaming
 * or host warmup/prepare calls.
 */
export function isDeviceRemoteReady(
  device: Pick<RemoteDeviceCard, "online" | "remote_ready" | "apollo_installed"> | null | undefined
): boolean {
  if (!device || !device.online) return false;
  if (device.remote_ready === false) return false;
  if (device.apollo_installed === false) return false;
  return true;
}

/**
 * True when a device explicitly disables remote streaming (regardless of online/offline state,
 * and never falsely triggered while a fallback card is still syncing).
 */
export function isDeviceRemoteExplicitlyDisabled(
  device: Pick<RemoteDeviceCard, "remote_ready" | "apollo_installed" | "is_fallback"> | null | undefined,
  loadingDevices = false
): boolean {
  if (!device) return false;
  if (device.is_fallback && loadingDevices) return false;
  return device.remote_ready === false || device.apollo_installed === false;
}
