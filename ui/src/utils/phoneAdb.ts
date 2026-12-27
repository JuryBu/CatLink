export interface AdbRelayNodeView {
  node_id: string;
  host?: string;
  port?: number;
  sni?: string;
}

export interface AdbAuthRequestView {
  session_id: string;
  requester_machine: string;
  purpose: string;
  mode: "connect" | "pair";
  duration_sec: number;
  requested_at_ms: number;
  expires_at_ms: number;
  relay_node_count: number;
  relay_nodes: AdbRelayNodeView[];
}

export interface AdbActiveSessionView {
  session_id: string;
  requester_machine: string;
  purpose: string;
  mode: "connect" | "pair";
  adb_port: number | null;
  adb_pair_port: number | null;
  relay_node_id: string;
  connected_at_ms: number;
  expires_at_ms: number;
  auto_connected?: boolean | null;
  key_expired_need_pair?: boolean;
  auto_paired?: boolean | null;
  status_hint?: string | null;
}

export interface AdbDiscoverySnapshot {
  connect_ports: number[];
  pair_ports: number[];
  tcpip_5555_open: boolean;
  best_connect_port: number | null;
  best_pair_port: number | null;
  scanned_at_ms: number;
  has_wifi: boolean;
  error?: string | null;
  adb_auth_timeout_ms?: number | null;
}

export interface AndroidAdbStateSnapshot {
  status: "idle" | "pending_approval" | "connecting" | "active";
  pending_request: AdbAuthRequestView | null;
  active_session: AdbActiveSessionView | null;
  discovery: AdbDiscoverySnapshot | null;
  last_error: string | null;
  updated_at_ms: number;
  pair_assist_active?: boolean;
}

export interface PhoneDiagProbeReport {
  report_id?: string | null;
  request_id?: string | null;
  received_at?: string | null;
  device_id?: string | null;
  platform?: string | null;
  app_version?: string | null;
  reason?: string | null;
  probe?: Record<string, unknown> | null;
}

export interface PhoneDiagSummary {
  transportLabel: string;
  hasVpn: boolean;
  proxyLabel: string;
  dnsSummary: string;
  cloudSummary: string;
  batteryLabel: string;
  adbPortsLabel: string;
  collectedAtMs: number | null;
}

export const EMPTY_ANDROID_ADB_STATE: AndroidAdbStateSnapshot = {
  status: "idle",
  pending_request: null,
  active_session: null,
  discovery: null,
  last_error: null,
  updated_at_ms: 0,
};

const DEFAULT_ADB_DURATION_SEC = 900;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanNullableString(value: unknown): string | null {
  const s = cleanString(value);
  return s ? s : null;
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function sanitizePortInRange(value: unknown, min: number, max: number): number | null {
  const num = parseFiniteNumber(value);
  if (num === null || !Number.isInteger(num)) return null;
  if (num < min || num > max) return null;
  return num;
}

function sanitizeTcpPort(value: unknown): number | null {
  return sanitizePortInRange(value, 1, 65535);
}

function sanitizeAdbPort(value: unknown): number | null {
  return sanitizePortInRange(value, 1024, 65535);
}

function sanitizeAdbPortList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of value) {
    const port = sanitizeAdbPort(item);
    if (port !== null && !seen.has(port)) {
      seen.add(port);
      out.push(port);
    }
  }
  return out;
}

function sanitizeTimestampMs(value: unknown): number {
  const num = parseFiniteNumber(value);
  if (num === null || num <= 0) return 0;
  return Math.floor(num);
}

function normalizeAdbMode(value: unknown): "connect" | "pair" {
  return cleanString(value).toLowerCase() === "pair" ? "pair" : "connect";
}

function normalizeRelayNodes(raw: unknown): AdbRelayNodeView[] {
  if (!Array.isArray(raw)) return [];
  const out: AdbRelayNodeView[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const nodeId = cleanString(item.node_id ?? item.id);
    if (!nodeId) continue;
    const node: AdbRelayNodeView = { node_id: nodeId };
    const host = cleanString(item.host);
    if (host) node.host = host;
    const port = sanitizeTcpPort(item.port);
    if (port !== null) node.port = port;
    const sni = cleanString(item.sni);
    if (sni) node.sni = sni;
    out.push(node);
  }
  return out;
}

function normalizeAuthRequest(raw: unknown): AdbAuthRequestView | null {
  if (!isRecord(raw)) return null;
  const sessionId = cleanString(raw.session_id);
  if (!sessionId) return null;

  const requesterMachine =
    cleanString(raw.requester_machine ?? raw.from_machine ?? raw.machine_id) || "unknown";
  const purpose = cleanString(raw.purpose) || "远程无线调试";
  const mode = normalizeAdbMode(raw.mode);
  const requestedAtMs = sanitizeTimestampMs(raw.requested_at_ms);
  const expiresAtMs = sanitizeTimestampMs(raw.expires_at_ms);

  const explicitDuration = parseFiniteNumber(raw.duration_sec);
  let durationSec = DEFAULT_ADB_DURATION_SEC;
  if (explicitDuration !== null && explicitDuration > 0) {
    durationSec = Math.round(explicitDuration);
  } else if (expiresAtMs > requestedAtMs && requestedAtMs > 0) {
    durationSec = Math.max(1, Math.round((expiresAtMs - requestedAtMs) / 1000));
  }

  const relayNodes = normalizeRelayNodes(raw.relay_nodes);
  const rawNodeCount = parseFiniteNumber(raw.relay_node_count);
  const relayNodeCount =
    rawNodeCount !== null && rawNodeCount >= 0
      ? Math.max(Math.round(rawNodeCount), relayNodes.length)
      : relayNodes.length;

  return {
    session_id: sessionId,
    requester_machine: requesterMachine,
    purpose,
    mode,
    duration_sec: durationSec,
    requested_at_ms: requestedAtMs,
    expires_at_ms: expiresAtMs,
    relay_node_count: relayNodeCount,
    relay_nodes: relayNodes,
  };
}

function normalizeActiveSession(raw: unknown): AdbActiveSessionView | null {
  if (!isRecord(raw)) return null;
  const sessionId = cleanString(raw.session_id);
  if (!sessionId) return null;

  const requesterMachine =
    cleanString(raw.requester_machine ?? raw.from_machine ?? raw.machine_id) || "unknown";
  const purpose = cleanString(raw.purpose);
  const mode = normalizeAdbMode(raw.mode);
  const adbPort = sanitizeAdbPort(raw.adb_port);
  const adbPairPort = sanitizeAdbPort(raw.adb_pair_port);
  const relayNodeId = cleanString(raw.relay_node_id);
  const connectedAtMs = sanitizeTimestampMs(raw.connected_at_ms);
  const expiresAtMs = sanitizeTimestampMs(raw.expires_at_ms);

  const out: AdbActiveSessionView = {
    session_id: sessionId,
    requester_machine: requesterMachine,
    purpose,
    mode,
    adb_port: adbPort,
    adb_pair_port: adbPairPort,
    relay_node_id: relayNodeId,
    connected_at_ms: connectedAtMs,
    expires_at_ms: expiresAtMs,
  };
  if (typeof raw.auto_connected === "boolean") {
    out.auto_connected = raw.auto_connected;
  }
  if (raw.key_expired_need_pair === true) {
    out.key_expired_need_pair = true;
  }
  if (typeof raw.auto_paired === "boolean") {
    out.auto_paired = raw.auto_paired;
  }
  const statusHint = cleanNullableString(raw.status_hint);
  if (statusHint !== null) {
    out.status_hint = statusHint;
  }
  return out;
}

function normalizeDiscovery(raw: unknown): AdbDiscoverySnapshot | null {
  if (!isRecord(raw)) return null;
  const connectPorts = sanitizeAdbPortList(raw.connect_ports);
  const pairPorts = sanitizeAdbPortList(raw.pair_ports);
  const tcpip5555Open = Boolean(raw.tcpip_5555_open);
  const bestConnectPort =
    sanitizeAdbPort(raw.best_connect_port) ??
    connectPorts[0] ??
    (tcpip5555Open ? 5555 : null);
  const bestPairPort = sanitizeAdbPort(raw.best_pair_port) ?? pairPorts[0] ?? null;
  const scannedAtMs = sanitizeTimestampMs(raw.scanned_at_ms);
  const hasWifi = Boolean(raw.has_wifi);
  const error = cleanNullableString(raw.error);
  const out: AdbDiscoverySnapshot = {
    connect_ports: connectPorts,
    pair_ports: pairPorts,
    tcpip_5555_open: tcpip5555Open,
    best_connect_port: bestConnectPort,
    best_pair_port: bestPairPort,
    scanned_at_ms: scannedAtMs,
    has_wifi: hasWifi,
    error,
  };
  const timeoutMs = parseFiniteNumber(raw.adb_auth_timeout_ms);
  if (timeoutMs !== null && timeoutMs >= 0) {
    out.adb_auth_timeout_ms = Math.floor(timeoutMs);
  }
  return out;
}

function createEmptyState(): AndroidAdbStateSnapshot {
  return {
    status: "idle",
    pending_request: null,
    active_session: null,
    discovery: null,
    last_error: null,
    updated_at_ms: 0,
  };
}

export function normalizeAndroidAdbState(raw: unknown): AndroidAdbStateSnapshot {
  let parsed: unknown = raw;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (!trimmed) return createEmptyState();
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return createEmptyState();
    }
  }

  if (!isRecord(parsed)) {
    return createEmptyState();
  }

  const pendingRequest = normalizeAuthRequest(parsed.pending_request);
  const activeSession = normalizeActiveSession(parsed.active_session);
  const discovery = normalizeDiscovery(parsed.discovery);
  const lastError = cleanNullableString(parsed.last_error);
  const updatedAtMs = sanitizeTimestampMs(parsed.updated_at_ms);

  const rawStatus = cleanString(parsed.status).toLowerCase();
  let status: AndroidAdbStateSnapshot["status"] = "idle";

  if (rawStatus === "active") {
    if (activeSession) {
      status = "active";
    } else if (pendingRequest) {
      status = "pending_approval";
    } else {
      status = "idle";
    }
  } else if (rawStatus === "connecting") {
    if (pendingRequest) {
      status = "connecting";
    } else if (activeSession) {
      status = "active";
    } else {
      status = "idle";
    }
  } else if (rawStatus === "pending_approval") {
    if (pendingRequest) {
      status = "pending_approval";
    } else if (activeSession) {
      status = "active";
    } else {
      status = "idle";
    }
  } else if (rawStatus === "idle") {
    status = "idle";
  } else if (activeSession) {
    status = "active";
  } else if (pendingRequest) {
    status = "pending_approval";
  }

  const out: AndroidAdbStateSnapshot = {
    status,
    pending_request: pendingRequest,
    active_session: activeSession,
    discovery,
    last_error: lastError,
    updated_at_ms: updatedAtMs,
  };
  if (parsed.pair_assist_active === true && status === "pending_approval") {
    out.pair_assist_active = true;
  }
  return out;
}

export function normalizeAdbPairCode(raw: string | null | undefined): string | null {
  const cleaned = cleanString(raw).replace(/[\s-]+/g, "");
  return /^\d{6}$/.test(cleaned) ? cleaned : null;
}

export function isAdbAuthTimeoutRisk(discovery: AdbDiscoverySnapshot | null | undefined): boolean {
  const ms = discovery?.adb_auth_timeout_ms;
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0;
}

export function formatAdbAuthTimeoutHint(discovery: AdbDiscoverySnapshot | null | undefined): string | null {
  if (!isAdbAuthTimeoutRisk(discovery)) return null;
  const ms = discovery!.adb_auth_timeout_ms!;
  const days = Math.max(1, Math.round(ms / 86_400_000));
  return `系统已开启 ${days} 天未连自动撤销 ADB 授权，建议在开发者选项打开「停用 adb 授权超时功能」即可永不过期`;
}

export function formatAdbCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return "00:00";
  }
  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function formatAdbModeLabel(mode: string | null | undefined): string {
  return cleanString(mode).toLowerCase() === "pair" ? "无线配对授权" : "无线调试连接";
}

export function formatAdbMachineLabel(machineId: string | null | undefined): string {
  const trimmed = cleanString(machineId);
  if (!trimmed) return "未知设备";
  const lower = trimmed.toLowerCase();
  if (lower === "development") return "开发机";
  if (lower === "training") return "训练机";
  return trimmed;
}

function mapTransportToken(token: string): { label: string | null; isVpn: boolean } {
  const normalized = token.trim().toLowerCase().replace(/^transport_/, "");
  if (!normalized || normalized === "none" || normalized === "offline") {
    return { label: null, isVpn: false };
  }
  if (normalized === "vpn") {
    return { label: null, isVpn: true };
  }
  if (normalized === "wifi" || normalized === "wi-fi" || normalized === "wlan") {
    return { label: "Wi-Fi", isVpn: false };
  }
  if (normalized === "5g" || normalized === "nr") {
    return { label: "5G 蜂窝", isVpn: false };
  }
  if (normalized === "4g" || normalized === "lte") {
    return { label: "4G 蜂窝", isVpn: false };
  }
  if (normalized === "cellular" || normalized === "mobile" || normalized === "wwan") {
    return { label: "蜂窝网络", isVpn: false };
  }
  if (normalized === "ethernet" || normalized === "lan") {
    return { label: "以太网", isVpn: false };
  }
  if (normalized === "bluetooth" || normalized === "bt") {
    return { label: "蓝牙共享", isVpn: false };
  }
  return { label: token.trim(), isVpn: false };
}

function summarizeNetworkSection(rawNetwork: unknown): {
  transportLabel: string;
  hasVpn: boolean;
  proxyLabel: string;
} {
  if (!isRecord(rawNetwork)) {
    return {
      transportLabel: "未知网络",
      hasVpn: false,
      proxyLabel: "未采集",
    };
  }

  const labels: string[] = [];
  const pushLabel = (label: string | null) => {
    if (label && !labels.includes(label)) {
      labels.push(label);
    }
  };

  let hasVpn = Boolean(
    rawNetwork.has_vpn ?? rawNetwork.vpn_active ?? rawNetwork.is_vpn ?? rawNetwork.vpn
  );

  const transportList = Array.isArray(rawNetwork.active_transports)
    ? rawNetwork.active_transports
    : Array.isArray(rawNetwork.transports)
      ? rawNetwork.transports
      : null;
  if (transportList) {
    for (const item of transportList) {
      if (typeof item !== "string") continue;
      const mapped = mapTransportToken(item);
      if (mapped.isVpn) hasVpn = true;
      pushLabel(mapped.label);
    }
  }

  const primaryTransport = cleanString(
    rawNetwork.active_transport ?? rawNetwork.transport ?? rawNetwork.type
  );
  if (primaryTransport) {
    for (const part of primaryTransport.split(/[+,/|]/)) {
      const mapped = mapTransportToken(part);
      if (mapped.isVpn) hasVpn = true;
      pushLabel(mapped.label);
    }
  }

  if (rawNetwork.has_wifi === true || rawNetwork.is_wifi === true) {
    pushLabel("Wi-Fi");
  }
  if (rawNetwork.has_cellular === true || rawNetwork.is_cellular === true) {
    pushLabel("蜂窝网络");
  }
  if (rawNetwork.has_ethernet === true || rawNetwork.is_ethernet === true) {
    pushLabel("以太网");
  }

  const cellularGen = cleanString(rawNetwork.cellular_generation ?? rawNetwork.network_subtype);
  if (cellularGen && labels.includes("蜂窝网络")) {
    const idx = labels.indexOf("蜂窝网络");
    labels[idx] = `蜂窝网络 (${cellularGen})`;
  }

  let transportLabel =
    labels.length > 0 ? labels.join(" + ") : hasVpn ? "VPN 通道" : "无可用网络";

  const validated = rawNetwork.validated ?? rawNetwork.is_validated;
  if (validated === false && transportLabel !== "无可用网络") {
    transportLabel = `${transportLabel}（未验证外网）`;
  }

  let proxyLabel = "直连（无系统代理）";
  const rawProxy = rawNetwork.proxy ?? rawNetwork.http_proxy;
  if (isRecord(rawProxy)) {
    const pacUrl = cleanString(rawProxy.pac_url ?? rawProxy.pac);
    const host = cleanString(rawProxy.host);
    const port = sanitizeTcpPort(rawProxy.port);
    if (pacUrl) {
      proxyLabel = "PAC 自动代理";
    } else if (host) {
      proxyLabel = port !== null ? `${host}:${port}` : host;
    } else if (rawProxy.enabled === true) {
      proxyLabel = "已开启系统代理";
    }
  } else if (typeof rawProxy === "string") {
    const cleaned = rawProxy.trim();
    const lower = cleaned.toLowerCase();
    if (cleaned && lower !== "none" && lower !== "direct" && lower !== "off") {
      proxyLabel = cleaned;
    }
  } else {
    const proxyHost = cleanString(rawNetwork.proxy_host);
    const proxyPort = sanitizeTcpPort(rawNetwork.proxy_port);
    if (proxyHost) {
      proxyLabel = proxyPort !== null ? `${proxyHost}:${proxyPort}` : proxyHost;
    } else if (rawNetwork.has_proxy === true) {
      proxyLabel = "已开启系统代理";
    }
  }

  return { transportLabel, hasVpn, proxyLabel };
}

function summarizeDnsSection(rawDns: unknown): string {
  const entries: Array<Record<string, unknown>> = [];

  if (Array.isArray(rawDns)) {
    for (const item of rawDns) {
      if (isRecord(item)) entries.push(item);
    }
  } else if (isRecord(rawDns)) {
    if (Array.isArray(rawDns.results)) {
      for (const item of rawDns.results) {
        if (isRecord(item)) entries.push(item);
      }
    } else if (Array.isArray(rawDns.probes)) {
      for (const item of rawDns.probes) {
        if (isRecord(item)) entries.push(item);
      }
    } else {
      for (const [host, value] of Object.entries(rawDns)) {
        if (isRecord(value)) {
          entries.push({ host, ...value });
        }
      }
    }
  }

  if (entries.length === 0) {
    return "未探测";
  }

  let okCount = 0;
  const latencies: number[] = [];
  for (const item of entries) {
    const hasIps =
      (Array.isArray(item.addresses) && item.addresses.length > 0) ||
      (Array.isArray(item.ips) && item.ips.length > 0) ||
      (parseFiniteNumber(item.ip_count) ?? 0) > 0;
    const isOk =
      item.ok === true ||
      item.success === true ||
      (item.ok === undefined && item.success === undefined && !cleanString(item.error) && hasIps);
    if (isOk) okCount += 1;

    const rtt = parseFiniteNumber(item.latency_ms ?? item.rtt_ms ?? item.elapsed_ms);
    if (isOk && rtt !== null && rtt >= 0) {
      latencies.push(rtt);
    }
  }

  const total = entries.length;
  const avgMs =
    latencies.length > 0
      ? Math.round(latencies.reduce((sum, v) => sum + v, 0) / latencies.length)
      : null;

  if (okCount === 0) {
    return `0/${total} 解析失败`;
  }
  if (okCount === total) {
    return avgMs !== null ? `${okCount}/${total} 成功 · 均耗 ${avgMs}ms` : `${okCount}/${total} 全部成功`;
  }
  const failed = total - okCount;
  return avgMs !== null
    ? `${okCount}/${total} 成功（${failed} 项失败）· 均耗 ${avgMs}ms`
    : `${okCount}/${total} 成功（${failed} 项失败）`;
}

function summarizeCloudArraySection(rawCloud: unknown): string {
  const nodes: Array<Record<string, unknown>> = [];
  let activeNodeId = "";
  let explicitTotal: number | null = null;
  let explicitReachable: number | null = null;

  if (Array.isArray(rawCloud)) {
    for (const item of rawCloud) {
      if (isRecord(item)) nodes.push(item);
    }
  } else if (isRecord(rawCloud)) {
    activeNodeId = cleanString(rawCloud.active_node_id ?? rawCloud.selected_node_id);
    explicitTotal = parseFiniteNumber(
      rawCloud.total_nodes ?? rawCloud.node_count ?? rawCloud.endpoints_count
    );
    explicitReachable = parseFiniteNumber(rawCloud.reachable_count ?? rawCloud.healthy_count);
    const list = Array.isArray(rawCloud.nodes)
      ? rawCloud.nodes
      : Array.isArray(rawCloud.node_probes)
        ? rawCloud.node_probes
        : Array.isArray(rawCloud.probes)
          ? rawCloud.probes
          : [];
    for (const item of list) {
      if (isRecord(item)) nodes.push(item);
    }
  }

  if (nodes.length > 0) {
    let okCount = 0;
    let bestLatency: number | null = null;
    for (const node of nodes) {
      const status = cleanString(node.status).toLowerCase();
      const reachable =
        node.reachable === true ||
        node.ok === true ||
        node.connected === true ||
        status === "ok" ||
        status === "connected" ||
        status === "online";
      if (reachable) {
        okCount += 1;
        const ms = parseFiniteNumber(node.latency_ms ?? node.rtt_ms ?? node.tls_ms);
        if (ms !== null && ms >= 0 && (bestLatency === null || ms < bestLatency)) {
          bestLatency = Math.round(ms);
        }
      }
      if (!activeNodeId && (node.active === true || node.connected === true)) {
        activeNodeId = cleanString(node.node_id ?? node.id);
      }
    }
    const total = Math.max(nodes.length, explicitTotal !== null ? Math.round(explicitTotal) : 0);
    const parts = [`云阵列 ${okCount}/${total} 节点可达`];
    if (activeNodeId) parts.push(`当前 ${activeNodeId}`);
    if (bestLatency !== null) parts.push(`最低 ${bestLatency}ms`);
    return parts.join(" · ");
  }

  if (explicitTotal !== null && explicitTotal > 0) {
    const total = Math.round(explicitTotal);
    const okCount =
      explicitReachable !== null ? Math.max(0, Math.min(total, Math.round(explicitReachable))) : 0;
    const parts = [`云阵列 ${okCount}/${total} 节点可达`];
    if (activeNodeId) parts.push(`当前 ${activeNodeId}`);
    return parts.join(" · ");
  }

  return "云阵列状态未采集";
}

function summarizePowerSection(rawPower: unknown): string {
  if (!isRecord(rawPower)) {
    return "电源信息未采集";
  }
  const parts: string[] = [];
  const pct = parseFiniteNumber(
    rawPower.battery_pct ?? rawPower.battery_percent ?? rawPower.level ?? rawPower.percent
  );
  if (pct !== null && pct >= 0 && pct <= 100) {
    parts.push(`电量 ${Math.round(pct)}%`);
  }
  const charging = rawPower.charging ?? rawPower.is_charging;
  if (charging === true) {
    parts.push("充电中");
  }
  const optIgnored =
    rawPower.ignoring_battery_optimizations ??
    rawPower.battery_opt_ignored ??
    rawPower.doze_whitelist;
  if (optIgnored === true) {
    parts.push("已豁免省电优化");
  } else if (optIgnored === false) {
    parts.push("未豁免省电优化");
  }
  if (rawPower.power_save_mode === true || rawPower.is_power_save === true) {
    parts.push("省电模式开启");
  }
  if (rawPower.background_keep_alive === true) {
    parts.push("后台常驻已开");
  } else if (rawPower.background_keep_alive === false) {
    parts.push("省电划卡即退");
  }
  return parts.length > 0 ? parts.join(" · ") : "电源信息未采集";
}

function summarizeAdbSection(rawAdb: unknown): string {
  if (!isRecord(rawAdb)) {
    return "未探测 ADB 端口";
  }

  const connectPorts = sanitizeAdbPortList(rawAdb.connect_ports);
  const pairPorts = sanitizeAdbPortList(rawAdb.pair_ports);
  const bestConnect = sanitizeAdbPort(rawAdb.best_connect_port);
  const bestPair = sanitizeAdbPort(rawAdb.best_pair_port);
  const tcpip5555Open = Boolean(rawAdb.tcpip_5555_open);

  if (bestConnect !== null && !connectPorts.includes(bestConnect)) {
    connectPorts.unshift(bestConnect);
  }
  if (tcpip5555Open && !connectPorts.includes(5555)) {
    connectPorts.push(5555);
  }
  if (bestPair !== null && !pairPorts.includes(bestPair)) {
    pairPorts.unshift(bestPair);
  }

  const segments: string[] = [];
  if (connectPorts.length > 0) {
    const formatted = connectPorts.map((p) => (p === 5555 && tcpip5555Open ? ":5555(待命)" : `:${p}`));
    segments.push(`连接 ${formatted.join(", ")}`);
  }
  if (pairPorts.length > 0) {
    segments.push(`配对 ${pairPorts.map((p) => `:${p}`).join(", ")}`);
  }

  if (segments.length > 0) {
    return segments.join(" · ");
  }

  const err = cleanString(rawAdb.error);
  if (err) {
    return `未检测到端口（${err}）`;
  }
  return "未检测到本机无线调试端口";
}

export function summarizePhoneDiagProbe(
  probe: Record<string, unknown> | null | undefined
): PhoneDiagSummary {
  if (!isRecord(probe)) {
    return {
      transportLabel: "未知网络",
      hasVpn: false,
      proxyLabel: "未采集",
      dnsSummary: "未探测",
      cloudSummary: "云阵列状态未采集",
      batteryLabel: "电源信息未采集",
      adbPortsLabel: "未探测 ADB 端口",
      collectedAtMs: null,
    };
  }

  const { transportLabel, hasVpn, proxyLabel } = summarizeNetworkSection(probe.network);
  const dnsSummary = summarizeDnsSection(probe.dns_probes);
  const cloudSummary = summarizeCloudArraySection(probe.cloud_array);
  const batteryLabel = summarizePowerSection(probe.power);
  const adbPortsLabel = summarizeAdbSection(probe.adb);
  const rawTs = parseFiniteNumber(probe.collected_at_ms ?? probe.timestamp_ms);
  const collectedAtMs = rawTs !== null && rawTs > 0 ? Math.floor(rawTs) : null;

  return {
    transportLabel,
    hasVpn,
    proxyLabel,
    dnsSummary,
    cloudSummary,
    batteryLabel,
    adbPortsLabel,
    collectedAtMs,
  };
}
