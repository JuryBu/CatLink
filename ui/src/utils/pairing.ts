import type { ConnectionProfile, RelayEndpointConfig } from "../api/types.ts";

export interface ParsedPairingResult {
  endpoints: RelayEndpointConfig[];
  auth_token: string;
  cluster_secret?: string;
  owner_peer_id: string;
}

function decodeBase64UrlToUtf8(b64url: string): string {
  const norm = b64url.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const binary = globalThis.atob(norm + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder("utf-8").decode(bytes);
}

export function parseCatLinkPairingInput(rawInput: string): ParsedPairingResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("配对内容为空");
  }

  let obj: Record<string, unknown>;
  if (trimmed.startsWith("catlink://pair/")) {
    const hashIdx = trimmed.indexOf("#p=");
    if (hashIdx < 0) {
      throw new Error("catlink://pair 链接缺少 #p= 载荷");
    }
    const encoded = trimmed.slice(hashIdx + 3).trim();
    const jsonStr = decodeBase64UrlToUtf8(encoded);
    obj = JSON.parse(jsonStr) as Record<string, unknown>;
  } else {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.uri === "string" && parsed.uri.startsWith("catlink://pair/")) {
      return parseCatLinkPairingInput(parsed.uri);
    }
    obj =
      parsed.payload && typeof parsed.payload === "object"
        ? (parsed.payload as Record<string, unknown>)
        : parsed;
  }

  const authToken = String(obj.auth_token || "").trim();
  if (!authToken) {
    throw new Error("配对数据缺少 auth_token");
  }

  const clusterSecret = obj.cluster_secret ? String(obj.cluster_secret).trim() : undefined;
  const ownerPeerId = String(obj.owner_entity || obj.owner_peer_id || "P_owner").trim() || "P_owner";
  const defaultSni = String(obj.sni || "catrelay-v1.internal").trim();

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

  // 2. Cloud 443 dual-cloud RPC nodes (5G / off-LAN encrypted channel)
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
          label: node.node_id || "双云443",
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

export function mergePairingIntoConnection(
  prev: ConnectionProfile,
  parsed: ParsedPairingResult
): ConnectionProfile {
  return {
    ...prev,
    endpoints: parsed.endpoints,
    auth_token: parsed.auth_token,
    cluster_secret: parsed.cluster_secret || prev.cluster_secret,
    owner_peer_id: parsed.owner_peer_id || prev.owner_peer_id,
  };
}
