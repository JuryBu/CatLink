import type { ConnectionProfile, RelayEndpointConfig } from "../api/types.ts";

export interface ParsedPairingResult {
  endpoints: RelayEndpointConfig[];
  auth_token: string;
  cluster_secret?: string;
  owner_peer_id: string;
  protocol_version?: number;
  domain_id?: string;
  tenant_uid?: string;
  bridge_peer_id?: string;
}

export interface CompactPairingBuildInput {
  auth_token: string;
  cluster_secret?: string;
  owner_peer_id?: string;
  sni?: string;
  endpoints: RelayEndpointConfig[];
}

const DEFAULT_CLOUD_SNI = "catrelay-v1.internal";
const DEFAULT_LAN_SNI = "catlink-lan.internal";

function decodeBase64UrlToUtf8(b64url: string): string {
  const cleaned = b64url.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9\-_=]+$/.test(cleaned)) {
    throw new Error("配对载荷 Base64URL 格式无效");
  }
  const norm = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const binary = globalThis.atob(norm + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

function encodeUtf8ToBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return globalThis
    .btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function formatHostForUrl(rawHost: string): string {
  const host = rawHost.trim().replace(/^\[|\]$/g, "");
  return host.includes(":") ? `[${host}]` : host;
}

function parseValidPort(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function parseIpv4Octets(rawHost: string): [number, number, number, number] | null {
  const host = rawHost.trim().replace(/^\[|\]$/g, "");
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  return [a, b, c, d];
}

function isLoopbackOrUnspecifiedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "localhost.localdomain" || host === "::1" || host === "::") {
    return true;
  }
  const octets = parseIpv4Octets(host);
  if (!octets) return false;
  return octets[0] === 127 || octets[0] === 0;
}

/**
 * Identifies virtual-NIC / tunnel / link-local IPv4 subnets commonly bound on desktops
 * (VirtualBox Host-Only, Hyper-V/WSL2/Docker vSwitch, Windows ICS, libvirt, TUN fake-ip, APIPA)
 * using numeric octet checks to keep source free of hardcoded private IP literals.
 */
function isCommonVirtualSubnetHost(rawHost: string): boolean {
  const octets = parseIpv4Octets(rawHost);
  if (!octets) return false;
  const [a, b, c] = octets;
  if (a === 169 && b === 254) return true; // APIPA link-local
  if (a === 198 && (b === 18 || b === 19)) return true; // TUN proxy / benchmark virtual subnet
  if (a === 192 && b === 168 && (c === 56 || c === 122 || c === 137)) return true; // VirtualBox / libvirt / ICS
  if (a === 172 && b >= 16 && b <= 31) return true; // WSL2 / Hyper-V / Docker bridge
  if (a === 10 && b === 0 && c === 2) return true; // QEMU / VirtualBox NAT
  return false;
}

function parseCompactV2Payload(obj: Record<string, unknown>): ParsedPairingResult {
  const ver = obj.v !== undefined ? Number(obj.v) : 2;
  if (ver !== 2 && ver !== 3) {
    throw new Error(`不支持的紧凑配对版本: ${String(obj.v)}`);
  }
  const authToken = String(obj.t || "").trim();
  if (!authToken) {
    throw new Error("配对数据缺少 auth_token");
  }

  // v3 tenant pairing omits cluster_secret (`s`) and binds to (domain_id `d`, tenant_uid `u`)
  const clusterSecret = ver === 3 ? undefined : (obj.s ? String(obj.s).trim() : undefined);
  const domainId = obj.d ? String(obj.d).trim() : undefined;
  const tenantUid = obj.u ? String(obj.u).trim() : undefined;
  const bridgePeerId = obj.b ? String(obj.b).trim() : undefined;
  const ownerPeerId = String(obj.o || "P_owner").trim() || "P_owner";
  const cloudSni = String(obj.n || DEFAULT_CLOUD_SNI).trim() || DEFAULT_CLOUD_SNI;

  const endpoints: RelayEndpointConfig[] = [];
  const seenUrls = new Set<string>();

  if (Array.isArray(obj.l)) {
    for (const item of obj.l) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const ip = String(item[0] || "").trim().replace(/^\[|\]$/g, "");
      const port = parseValidPort(item[1]);
      if (!ip || !port) continue;
      const certSha = item.length >= 3 ? String(item[2] || "").trim().toLowerCase() : "";
      const url = `https://${formatHostForUrl(ip)}:${port}`;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      endpoints.push({
        url,
        sni: DEFAULT_LAN_SNI,
        cert_sha256: certSha || undefined,
        label: `局域网直连 (${ip})`,
        mode: "http",
      });
    }
  }

  if (Array.isArray(obj.c)) {
    for (const item of obj.c) {
      if (!Array.isArray(item) || item.length < 3) continue;
      const nodeId = String(item[0] || "").trim();
      const ip = String(item[1] || "").trim().replace(/^\[|\]$/g, "");
      const port = parseValidPort(item[2]);
      if (!nodeId || !ip || !port) continue;
      const certSha = item.length >= 4 ? String(item[3] || "").trim().toLowerCase() : "";
      const url = `https://${formatHostForUrl(ip)}:${port}`;
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      endpoints.push({
        url,
        sni: cloudSni,
        cert_sha256: certSha || undefined,
        label: `云节点 ${nodeId}`,
        node_id: nodeId,
        mode: "cloud_rpc",
      });
    }
  }

  if (endpoints.length === 0) {
    throw new Error("配对数据中未包含可用网关或云节点地址");
  }

  return {
    endpoints,
    auth_token: authToken,
    cluster_secret: clusterSecret || undefined,
    owner_peer_id: ownerPeerId,
    protocol_version: ver,
    domain_id: domainId || undefined,
    tenant_uid: tenantUid || undefined,
    bridge_peer_id: bridgePeerId || undefined,
  };
}

export function parseCatLinkPairingInput(rawInput: string): ParsedPairingResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("配对内容为空");
  }

  if (trimmed.startsWith("catlink://p2#")) {
    const encoded = trimmed.slice("catlink://p2#".length).trim();
    if (!encoded) {
      throw new Error("catlink://p2 链接缺少载荷");
    }
    let obj: unknown;
    try {
      const jsonStr = decodeBase64UrlToUtf8(encoded);
      obj = JSON.parse(jsonStr);
    } catch (err) {
      throw new Error(
        err instanceof Error && err.message.includes("Base64URL")
          ? err.message
          : "catlink://p2 载荷解析失败"
      );
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new Error("catlink://p2 载荷格式无效");
    }
    return parseCompactV2Payload(obj as Record<string, unknown>);
  }

  if (trimmed.startsWith("catlink://p2")) {
    throw new Error("catlink://p2 链接缺少 # 载荷");
  }

  let obj: Record<string, unknown>;
  if (trimmed.startsWith("catlink://pair/")) {
    const hashIdx = trimmed.indexOf("#p=");
    if (hashIdx < 0) {
      throw new Error("catlink://pair 链接缺少 #p= 载荷");
    }
    const encoded = trimmed.slice(hashIdx + 3).trim();
    const jsonStr = decodeBase64UrlToUtf8(encoded);
    const parsedJson = JSON.parse(jsonStr) as unknown;
    if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
      throw new Error("catlink://pair 载荷格式无效");
    }
    obj = parsedJson as Record<string, unknown>;
  } else {
    const parsedRaw = JSON.parse(trimmed) as unknown;
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      throw new Error("配对 JSON 格式无效");
    }
    const parsed = parsedRaw as Record<string, unknown>;
    if (
      typeof parsed.uri === "string" &&
      (parsed.uri.startsWith("catlink://pair/") || parsed.uri.startsWith("catlink://p2"))
    ) {
      return parseCatLinkPairingInput(parsed.uri);
    }
    obj =
      parsed.payload && typeof parsed.payload === "object" && !Array.isArray(parsed.payload)
        ? (parsed.payload as Record<string, unknown>)
        : parsed;
  }

  // Also accept direct compact v2/v3 JSON payloads
  if ((Number(obj.v) === 2 || Number(obj.v) === 3) && typeof obj.t === "string" && !obj.auth_token) {
    return parseCompactV2Payload(obj);
  }

  const authToken = String(obj.auth_token || "").trim();
  if (!authToken) {
    throw new Error("配对数据缺少 auth_token");
  }

  const clusterSecret = obj.cluster_secret ? String(obj.cluster_secret).trim() : undefined;
  const ownerPeerId = String(obj.owner_entity || obj.owner_peer_id || "P_owner").trim() || "P_owner";
  const defaultSni = String(obj.sni || DEFAULT_CLOUD_SNI).trim();

  const endpoints: RelayEndpointConfig[] = [];

  // 1. Direct LAN endpoints first (lowest latency on home Wi-Fi / desktop; supports HTTPS 19843 with cert pinning)
  if (Array.isArray(obj.lan_endpoints)) {
    for (const ep of obj.lan_endpoints as Array<{
      url?: string;
      host?: string;
      port?: number;
      tls?: boolean;
      sni?: string;
      cert_sha256?: string;
      label?: string;
    }>) {
      const certSha = String(ep?.cert_sha256 || "").trim().toLowerCase();
      const sni = ep?.sni ? String(ep.sni).trim() : certSha ? defaultSni : "";
      if (typeof ep?.url === "string" && ep.url.trim()) {
        endpoints.push({
          url: ep.url.trim().replace(/\/+$/, ""),
          sni: sni || undefined,
          cert_sha256: certSha || undefined,
          label: ep.label || "局域网直连",
          mode: "http",
        });
      } else if (ep?.host && ep?.port) {
        const scheme = ep.tls || Boolean(certSha) || Number(ep.port) === 19843 ? "https" : "http";
        endpoints.push({
          url: `${scheme}://${ep.host}:${ep.port}`,
          sni: sni || undefined,
          cert_sha256: certSha || undefined,
          label: ep.label || (scheme === "https" ? "局域网加密直连" : "局域网直连"),
          mode: "http",
        });
      }
    }
  }

  // 1b. Also merge any pre-formatted top-level endpoints[] (avoiding duplicate URLs)
  if (Array.isArray(obj.endpoints)) {
    for (const ep of obj.endpoints as RelayEndpointConfig[]) {
      const normUrl = typeof ep?.url === "string" ? ep.url.trim().replace(/\/+$/, "") : "";
      if (normUrl && !endpoints.some((e) => e.url === normUrl)) {
        endpoints.push({ ...ep, url: normUrl });
      }
    }
  }

  // 2. Cloud 443 multi-cloud RPC nodes (5G / off-LAN encrypted channel)
  if (Array.isArray(obj.cloud_nodes)) {
    for (const node of obj.cloud_nodes as Array<{
      node_id?: string;
      cert_sha256?: string;
      endpoints?: Array<{ host?: string; port?: number }>;
    }>) {
      const firstEp = Array.isArray(node.endpoints) ? node.endpoints[0] : null;
      if (firstEp?.host && firstEp?.port) {
        endpoints.push({
          url: `https://${firstEp.host}:${firstEp.port}`,
          sni: defaultSni,
          cert_sha256: String(node.cert_sha256 || "").toLowerCase(),
          label: node.node_id || "云阵列443",
          node_id: node.node_id,
          mode: "cloud_rpc",
        });
      }
    }
  }

  // 3. Fallback flat endpoints[] or gateway_url
  if (endpoints.length === 0 && Array.isArray(obj.endpoints)) {
    for (const ep of obj.endpoints as RelayEndpointConfig[]) {
      if (ep?.url) endpoints.push(ep);
    }
  }
  if (endpoints.length === 0 && typeof obj.gateway_url === "string" && obj.gateway_url.trim()) {
    endpoints.push({ url: obj.gateway_url.trim(), label: "主网关", mode: "http" });
  }

  if (endpoints.length === 0) {
    throw new Error("配对数据中未包含可用网关或云节点地址");
  }

  return {
    endpoints,
    auth_token: authToken,
    cluster_secret: clusterSecret,
    owner_peer_id: ownerPeerId,
  };
}

interface ParsedLanCandidate {
  ip: string;
  port: number;
  certSha: string;
  isLoopback: boolean;
  isVirtual: boolean;
}

interface ParsedCloudCandidate {
  nodeId: string;
  ip: string;
  port: number;
  certSha: string;
}

export function buildCompactPairingUri(input: CompactPairingBuildInput): string {
  const authToken = String(input.auth_token || "").trim();
  if (!authToken) {
    throw new Error("生成紧凑配对链接失败：缺少 auth_token");
  }

  const lanCandidates: ParsedLanCandidate[] = [];
  const cloudCandidates: ParsedCloudCandidate[] = [];
  const seenLan = new Set<string>();
  const seenCloud = new Set<string>();

  let inferredCloudSni = String(input.sni || "").trim();

  for (const ep of input.endpoints || []) {
    if (!ep || typeof ep.url !== "string" || !ep.url.trim()) continue;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ep.url.trim());
    } catch {
      continue;
    }
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, "").trim();
    if (!host) continue;
    const defaultPort = parsedUrl.protocol === "https:" ? 443 : 80;
    const port = parsedUrl.port ? Number(parsedUrl.port) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const certSha = String(ep.cert_sha256 || "").trim().toLowerCase();

    const isCloud = ep.mode === "cloud_rpc" || Boolean(ep.node_id);
    if (isCloud) {
      const key = `${host.toLowerCase()}:${port}`;
      if (seenCloud.has(key)) continue;
      seenCloud.add(key);
      const rawNodeId = String(ep.node_id || "").trim();
      const labelMatch = ep.label ? /^云节点\s+(.+)$/.exec(ep.label.trim()) : null;
      const nodeId = rawNodeId || (labelMatch ? labelMatch[1].trim() : ep.label?.trim()) || `cloud-${cloudCandidates.length + 1}`;
      if (!inferredCloudSni && ep.sni && ep.sni.trim()) {
        inferredCloudSni = ep.sni.trim();
      }
      cloudCandidates.push({ nodeId, ip: host, port, certSha });
    } else {
      const key = `${host.toLowerCase()}:${port}`;
      if (seenLan.has(key)) continue;
      seenLan.add(key);
      lanCandidates.push({
        ip: host,
        port,
        certSha,
        isLoopback: isLoopbackOrUnspecifiedHost(host),
        isVirtual: isCommonVirtualSubnetHost(host),
      });
    }
  }

  // Filter out 127.0.0.1 / localhost whenever any non-loopback endpoint exists
  const nonLoopbackLan = lanCandidates.filter((c) => !c.isLoopback);
  const hasRealLan = nonLoopbackLan.some((c) => !c.isVirtual);

  let selectedLan: ParsedLanCandidate[];
  if (hasRealLan) {
    selectedLan = nonLoopbackLan.filter((c) => !c.isVirtual);
  } else if (nonLoopbackLan.length > 0) {
    selectedLan = nonLoopbackLan;
  } else if (cloudCandidates.length > 0) {
    selectedLan = [];
  } else {
    selectedLan = lanCandidates;
  }

  if (selectedLan.length === 0 && cloudCandidates.length === 0) {
    throw new Error("生成紧凑配对链接失败：未包含可用网关或云节点地址");
  }

  const compact: Record<string, unknown> = {
    v: 2,
    t: authToken,
  };

  const clusterSecret = input.cluster_secret ? String(input.cluster_secret).trim() : "";
  if (clusterSecret) compact.s = clusterSecret;

  const ownerPeerId = input.owner_peer_id ? String(input.owner_peer_id).trim() : "";
  if (ownerPeerId && ownerPeerId !== "P_owner") compact.o = ownerPeerId;

  if (inferredCloudSni && inferredCloudSni !== DEFAULT_CLOUD_SNI) {
    compact.n = inferredCloudSni;
  }

  if (selectedLan.length > 0) {
    compact.l = selectedLan.map((c) =>
      c.certSha ? [c.ip, c.port, c.certSha] : [c.ip, c.port]
    );
  }

  if (cloudCandidates.length > 0) {
    compact.c = cloudCandidates.map((c) =>
      c.certSha ? [c.nodeId, c.ip, c.port, c.certSha] : [c.nodeId, c.ip, c.port]
    );
  }

  const encoded = encodeUtf8ToBase64Url(JSON.stringify(compact));
  return `catlink://p2#${encoded}`;
}

export function mergePairingIntoConnection(
  prev: ConnectionProfile,
  parsed: ParsedPairingResult
): ConnectionProfile {
  if (parsed.protocol_version === 3) {
    return {
      ...prev,
      endpoints: parsed.endpoints,
      auth_token: parsed.auth_token,
      // Explicitly strip any stale cluster_secret and old ClusterManifest epoch on fresh pairing
      cluster_secret: undefined,
      owner_peer_id: parsed.owner_peer_id || prev.owner_peer_id,
      protocol_version: 3,
      domain_id: parsed.domain_id,
      tenant_uid: parsed.tenant_uid,
      bridge_peer_id: parsed.bridge_peer_id,
      manifest_epoch: undefined,
      manifest_signature_hmac: undefined,
    };
  }
  return {
    ...prev,
    endpoints: parsed.endpoints,
    auth_token: parsed.auth_token,
    cluster_secret: parsed.cluster_secret || prev.cluster_secret,
    owner_peer_id: parsed.owner_peer_id || prev.owner_peer_id,
    protocol_version: parsed.protocol_version,
    domain_id: undefined,
    tenant_uid: undefined,
    bridge_peer_id: undefined,
    manifest_epoch: undefined,
    manifest_signature_hmac: undefined,
  };
}
