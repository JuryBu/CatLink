import {
  bytesToHex,
  decodeBase64UrlToBytes,
  sha256BytesSync,
} from "./cardUri.ts";
import {
  DOMAIN_PERM_BITS,
  DOMAIN_PERM_KNOWN_MASK,
  type CompactOperatorCertInfo,
  type DomainAdminPermission,
  type ParsedArrayPassPreview,
} from "./arrayTypes.ts";
import type { SocialRelayNodeInfo } from "./socialTypes.ts";

const DEFAULT_RELAY_SNI = "catrelay-v1.internal";
const STRICT_BASE64URL_NO_PAD_RE = /^[A-Za-z0-9_-]+$/;
const VALID_UID_RE = /^u_[a-f0-9]{20}$/;
const DEFAULT_TENANT_QUOTA_MB = 256;

const PERM_ORDERED_ENTRIES: Array<[DomainAdminPermission, number]> = [
  ["issue_pass", DOMAIN_PERM_BITS.issue_pass],
  ["kick_tenant", DOMAIN_PERM_BITS.kick_tenant],
  ["manage_delegations", DOMAIN_PERM_BITS.manage_delegations],
  ["manage_federation", DOMAIN_PERM_BITS.manage_federation],
  ["manage_nodes", DOMAIN_PERM_BITS.manage_nodes],
  ["revoke_pass", DOMAIN_PERM_BITS.revoke_pass],
  ["set_quota", DOMAIN_PERM_BITS.set_quota],
];

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function assertNoPipe(value: string, fieldName = "field"): void {
  if (value.includes("|") || value.includes("\0")) {
    throw new Error(`DOMAIN_FIELD_INVALID: ${fieldName} must not contain '|' or NUL`);
  }
}

/**
 * JCS-Lite canonical JSON encoder per Plan_v11 §2.1:
 * - Recursively writes UTF-8 JSON without routing through JS Object key ordering
 *   (avoids V8 hoisting integer-index keys like "2" / "10" ahead of lexicographical order).
 * - Rejects floats, NaN/Infinity, undefined, non-ASCII keys, and nesting > 8.
 */
export function canonicalJsonString(value: unknown, depth = 0): string {
  if (depth > 8) {
    throw new Error("DOMAIN_FIELD_INVALID: canonical JSON nesting exceeds 8");
  }
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new Error("DOMAIN_FIELD_INVALID: canonical JSON forbids floats and unsafe integers");
    }
    return String(value);
  }
  if (t === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let i = 0; i < value.length; i++) {
      items.push(canonicalJsonString(value[i], depth + 1));
    }
    return `[${items.join(",")}]`;
  }
  if (t === "object") {
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
    for (const k of keys) {
      if (k.length === 0) {
        throw new Error("DOMAIN_FIELD_INVALID: empty object key is forbidden");
      }
      for (let i = 0; i < k.length; i++) {
        const ch = k.charCodeAt(i);
        if (ch < 0x20 || ch >= 0x7f) {
          throw new Error(`DOMAIN_FIELD_INVALID: non-printable-ASCII object key '${k}'`);
        }
      }
    }
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs: string[] = [];
    for (const k of keys) {
      pairs.push(`${JSON.stringify(k)}:${canonicalJsonString(rec[k], depth + 1)}`);
    }
    return `{${pairs.join(",")}}`;
  }
  throw new Error(`DOMAIN_FIELD_INVALID: unsupported JSON value type '${t}'`);
}

export function canonicalJsonBytes(value: unknown): Uint8Array {
  return UTF8_ENCODER.encode(canonicalJsonString(value));
}

export function deriveDomainIdFromRootPk(domainRootPkRaw32: Uint8Array): string {
  if (domainRootPkRaw32.length !== 32) {
    throw new Error("DOMAIN_FIELD_INVALID: domain_root_pk must be 32 bytes");
  }
  const digest = sha256BytesSync(domainRootPkRaw32);
  return `dom_${bytesToHex(digest).slice(0, 16)}`;
}

export function deriveDomainSafetyCodeFromRootPk(domainRootPkRaw32: Uint8Array): string {
  if (domainRootPkRaw32.length !== 32) {
    throw new Error("DOMAIN_FIELD_INVALID: domain_root_pk must be 32 bytes");
  }
  const prefix = UTF8_ENCODER.encode("CAT-DOMAIN-SAFETY-V3|");
  const buf = new Uint8Array(prefix.length + 32);
  buf.set(prefix, 0);
  buf.set(domainRootPkRaw32, prefix.length);
  const hex = bytesToHex(sha256BytesSync(buf)).slice(0, 12).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

export function permMaskToPermissions(
  permMask: number,
  kind?: "domain_operator" | "cross_domain_delegate"
): DomainAdminPermission[] {
  if (!Number.isInteger(permMask) || permMask < 0 || permMask > 0xffff) {
    throw new Error("INVALID_PERMISSION_MASK: perm_mask out of u16 range");
  }
  if ((permMask & ~DOMAIN_PERM_KNOWN_MASK) !== 0) {
    throw new Error("INVALID_PERMISSION_MASK: unknown permission bits set");
  }
  if (kind === "domain_operator" && (permMask & DOMAIN_PERM_BITS.manage_delegations) !== 0) {
    throw new Error("INVALID_PERMISSION_MASK: domain_operator must not hold manage_delegations");
  }
  const out: DomainAdminPermission[] = [];
  for (const [name, bit] of PERM_ORDERED_ENTRIES) {
    if ((permMask & bit) !== 0) out.push(name);
  }
  return out;
}

export function permissionsToPermMask(
  permissions: readonly DomainAdminPermission[],
  kind?: "domain_operator" | "cross_domain_delegate"
): number {
  let mask = 0;
  for (const perm of permissions) {
    const bit = DOMAIN_PERM_BITS[perm];
    if (!bit) {
      throw new Error(`INVALID_PERMISSION_MASK: unknown permission '${String(perm)}'`);
    }
    mask |= bit;
  }
  // Re-validate kind constraint
  permMaskToPermissions(mask, kind);
  return mask;
}

function formatIpv6(bytes16: Uint8Array): string {
  const words: number[] = [];
  for (let i = 0; i < 16; i += 2) {
    words.push((bytes16[i] << 8) | bytes16[i + 1]);
  }
  // RFC 5952 §4.2: compress the longest run of >= 2 consecutive zero 16-bit fields (leftmost wins ties).
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (words[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen++;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen < 2) {
    return words.map((w) => w.toString(16)).join(":");
  }
  const left = words.slice(0, bestStart).map((w) => w.toString(16)).join(":");
  const right = words.slice(bestStart + bestLen).map((w) => w.toString(16)).join(":");
  return `${left}::${right}`;
}

class BinaryReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  public offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.offset;
  }

  readU8(): number {
    if (this.remaining < 1) throw new Error("A1_INVALID: truncated u8");
    return this.bytes[this.offset++];
  }

  readU16(): number {
    if (this.remaining < 2) throw new Error("A1_INVALID: truncated u16");
    const v = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return v;
  }

  readU32(): number {
    if (this.remaining < 4) throw new Error("A1_INVALID: truncated u32");
    const v = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readBytes(len: number): Uint8Array {
    if (len < 0 || this.remaining < len) throw new Error("A1_INVALID: truncated bytes");
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  readUtf8(len: number): string {
    return UTF8_DECODER.decode(this.readBytes(len));
  }
}

export function decodeRelaysBinAt(reader: BinaryReader): SocialRelayNodeInfo[] {
  const cnt = reader.readU8();
  if (cnt < 1 || cnt > 8) {
    throw new Error(`A1_INVALID: bootstrap relay count ${cnt} out of 1..8`);
  }
  const relays: SocialRelayNodeInfo[] = [];
  for (let i = 0; i < cnt; i++) {
    const idLen = reader.readU8();
    if (idLen < 1 || idLen > 64) {
      throw new Error("A1_INVALID: relay node_id length out of 1..64");
    }
    const nodeId = reader.readUtf8(idLen);
    assertNoPipe(nodeId, "node_id");
    const addrType = reader.readU8();
    let host = "";
    if (addrType === 4) {
      const ip = reader.readBytes(4);
      host = `${ip[0]}.${ip[1]}.${ip[2]}.${ip[3]}`;
    } else if (addrType === 6) {
      host = formatIpv6(reader.readBytes(16));
    } else if (addrType === 1) {
      const hostLen = reader.readU8();
      if (hostLen < 1 || hostLen > 128) {
        throw new Error("A1_INVALID: relay host length out of 1..128");
      }
      host = reader.readUtf8(hostLen);
    } else {
      throw new Error(`A1_INVALID: unsupported relay addr_type ${addrType}`);
    }
    const port = reader.readU16();
    if (port < 1) {
      throw new Error("A1_INVALID: relay port must be 1..65535");
    }
    const certSha256 = bytesToHex(reader.readBytes(32));
    const sniLen = reader.readU8();
    if (sniLen > 128) {
      throw new Error("A1_INVALID: relay sni length exceeds 128");
    }
    const sni = sniLen === 0 ? DEFAULT_RELAY_SNI : reader.readUtf8(sniLen);
    relays.push({
      node_id: nodeId,
      host,
      port,
      cert_sha256: certSha256,
      sni,
    });
  }
  return relays;
}

/**
 * Parses a compact `catlink://a1#<base64url>` logical-array access pass URI per Plan_v11 §2.4.
 * Performs strict structural, bounds, flag, and zero-trailing-byte validation for offline preview.
 * Cryptographic Ed25519 signature verification runs on the native/Bridge runtime upon inspect/join.
 */
export function parseArrayPassUriPreview(
  rawUri: string,
  nowSec = Math.floor(Date.now() / 1000)
): {
  valid: boolean;
  preview?: ParsedArrayPassPreview;
  error_code?: string;
  error?: string;
} {
  const trimmed = rawUri.trim();
  const match = /^catlink:\/\/a1#(.+)$/i.exec(trimmed);
  if (!match) {
    return { valid: false, error_code: "A1_INVALID", error: "不是有效的 catlink://a1# 逻辑阵列通行证" };
  }
  const b64Payload = match[1].trim();
  if (!STRICT_BASE64URL_NO_PAD_RE.test(b64Payload)) {
    return {
      valid: false,
      error_code: "A1_INVALID",
      error: "通行证 Base64URL 载荷格式无效（禁止填充符或非法字符）",
    };
  }
  const bytes = decodeBase64UrlToBytes(b64Payload);
  if (!bytes || bytes.length < 120) {
    return { valid: false, error_code: "A1_INVALID", error: "通行证字节长度不足" };
  }

  try {
    const reader = new BinaryReader(bytes);
    const v = reader.readU8();
    if (v !== 1) {
      return { valid: false, error_code: "A1_INVALID", error: `不支持的通行证版本 v=${v}` };
    }
    const flags = reader.readU8();
    if ((flags & 0xc0) !== 0) {
      return {
        valid: false,
        error_code: "UNSUPPORTED_A1_FLAGS",
        error: "通行证包含未知保留能力位，请升级 CatLink 客户端后重试",
      };
    }

    const hasBoundUid = (flags & 0x01) !== 0;
    const allowFullTenant = (flags & 0x02) !== 0;
    const allowRemoteRelay = (flags & 0x04) !== 0;
    const hasLabel = (flags & 0x08) !== 0;
    const signedByOperator = (flags & 0x10) !== 0;
    const hasDomainName = (flags & 0x20) !== 0;

    const domainRootPkRaw = reader.readBytes(32);
    const domainRootPk = bytesToHex(domainRootPkRaw);
    const domainId = deriveDomainIdFromRootPk(domainRootPkRaw);
    const domainSafetyCode = deriveDomainSafetyCodeFromRootPk(domainRootPkRaw);

    const passIdRaw = reader.readBytes(16);
    const passId = `ap_${bytesToHex(passIdRaw)}`;

    const issuedAtSec = reader.readU32();
    const expSec = reader.readU32();
    if (issuedAtSec <= 0 || expSec <= issuedAtSec) {
      return { valid: false, error_code: "A1_INVALID", error: "通行证有效期无效（签发或过期时间非法）" };
    }
    const ttlSec = expSec - issuedAtSec;
    if (!hasBoundUid && ttlSec > 86_400) {
      return { valid: false, error_code: "A1_INVALID", error: "未绑定账号的开放通行证有效期不能超过 24 小时" };
    }
    if (ttlSec > 365 * 86_400) {
      return { valid: false, error_code: "A1_INVALID", error: "通行证有效期不能超过 365 天" };
    }

    const maxUses = reader.readU16();
    if (maxUses < 1) {
      return { valid: false, error_code: "A1_INVALID", error: "通行证可用次数不能为 0" };
    }

    const quotaMb = reader.readU32();
    if (quotaMb !== 0 && (quotaMb < 32 || quotaMb > 8192)) {
      return { valid: false, error_code: "A1_INVALID", error: "通行证配额超出 32..8192 MiB 合法范围" };
    }

    let boundUid: string | null = null;
    if (hasBoundUid) {
      const uidLen = reader.readU8();
      if (uidLen !== 22) {
        return { valid: false, error_code: "A1_INVALID", error: "定向通行证绑定账号长度无效" };
      }
      boundUid = reader.readUtf8(uidLen);
      if (!VALID_UID_RE.test(boundUid)) {
        return { valid: false, error_code: "A1_INVALID", error: "定向通行证绑定账号格式无效" };
      }
    }

    let label = "";
    if (hasLabel) {
      const labelLen = reader.readU8();
      if (labelLen < 1 || labelLen > 64) {
        return { valid: false, error_code: "A1_INVALID", error: "通行证备注长度超出 1..64 字节" };
      }
      label = reader.readUtf8(labelLen);
    }

    let domainName = "";
    if (hasDomainName) {
      const nameLen = reader.readU8();
      if (nameLen < 1 || nameLen > 64) {
        return { valid: false, error_code: "A1_INVALID", error: "逻辑阵列名称长度超出 1..64 字节" };
      }
      domainName = reader.readUtf8(nameLen);
    }

    let operatorCert: CompactOperatorCertInfo | null = null;
    if (signedByOperator) {
      // Fixed 116 bytes: 52B operator_core_bin + 64B op_root_sig
      const opV = reader.readU8();
      const kindCode = reader.readU8();
      const dlgIdRaw = reader.readBytes(8);
      const delegateePkRaw = reader.readBytes(32);
      const permMask = reader.readU16();
      const opIssuedAtSec = reader.readU32();
      const opExpSec = reader.readU32();
      const opRootSigRaw = reader.readBytes(64);

      if (opV !== 1 || kindCode !== 1) {
        return {
          valid: false,
          error_code: "A1_INVALID",
          error: "通行证携带的日常运维证版本或类型无效",
        };
      }
      if ((permMask & DOMAIN_PERM_BITS.issue_pass) === 0) {
        return {
          valid: false,
          error_code: "DELEGATION_PERMISSION_DENIED",
          error: "该运维证未获授签发通行证权限",
        };
      }
      const permissions = permMaskToPermissions(permMask, "domain_operator");
      if (opExpSec <= opIssuedAtSec) {
        return {
          valid: false,
          error_code: "A1_INVALID",
          error: "日常运维证有效期无效",
        };
      }
      operatorCert = {
        v: opV,
        kind_code: kindCode,
        kind: "domain_operator",
        delegation_id: `dlg_${bytesToHex(dlgIdRaw)}`,
        delegatee_pk: bytesToHex(delegateePkRaw),
        perm_mask: permMask,
        permissions,
        issued_at_sec: opIssuedAtSec,
        exp_sec: opExpSec,
        op_root_sig_hex: bytesToHex(opRootSigRaw),
      };
    }

    const bootstrapNodes = decodeRelaysBinAt(reader);
    const passSigHex = bytesToHex(reader.readBytes(64));

    if (reader.remaining !== 0) {
      return {
        valid: false,
        error_code: "A1_INVALID",
        error: `通行证末尾存在 ${reader.remaining} 字节未解析尾随垃圾数据`,
      };
    }

    const effectiveQuotaMb = quotaMb > 0 ? quotaMb : DEFAULT_TENANT_QUOTA_MB;
    return {
      valid: true,
      preview: {
        v,
        flags,
        domain_id: domainId,
        domain_root_pk: domainRootPk,
        domain_safety_code: domainSafetyCode,
        domain_name: domainName || `逻辑阵列 ${domainId.slice(4, 10)}`,
        pass_id: passId,
        scope: allowFullTenant ? "full_tenant" : "chat_only",
        allow_full_tenant: allowFullTenant,
        allow_remote_relay: allowRemoteRelay,
        issued_at_sec: issuedAtSec,
        exp_sec: expSec,
        issued_at_ms: issuedAtSec * 1000,
        expires_at_ms: expSec * 1000,
        max_uses: maxUses,
        quota_mb: quotaMb,
        quota_bytes: effectiveQuotaMb * 1024 * 1024,
        bound_uid: boundUid,
        label,
        signed_by_operator: signedByOperator,
        operator_cert: operatorCert,
        bootstrap_nodes: bootstrapNodes,
        bootstrap_nodes_count: bootstrapNodes.length,
        pass_sig_hex: passSigHex,
        raw_uri: trimmed,
        expired: nowSec > expSec,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = msg.startsWith("INVALID_PERMISSION_MASK")
      ? "INVALID_PERMISSION_MASK"
      : msg.startsWith("DOMAIN_FIELD_INVALID")
        ? "DOMAIN_FIELD_INVALID"
        : "A1_INVALID";
    return { valid: false, error_code: code, error: msg };
  }
}

export function formatDomainPermissionLabel(perm: DomainAdminPermission): string {
  switch (perm) {
    case "issue_pass":
      return "签发通行证";
    case "revoke_pass":
      return "吊销通行证";
    case "set_quota":
      return "调整成员配额";
    case "kick_tenant":
      return "移出成员";
    case "manage_nodes":
      return "管理云节点";
    case "manage_federation":
      return "管理合并阵列";
    case "manage_delegations":
      return "管理委派授权";
    default:
      return String(perm);
  }
}

export function translateArrayErrorMessage(errorCode?: string, fallback?: string): string {
  switch ((errorCode || "").trim().toUpperCase()) {
    case "UNSUPPORTED_A1_FLAGS":
      return "通行证包含更高版本的能力位，请先更新 CatLink 客户端";
    case "A1_INVALID":
      return "逻辑阵列通行证格式无效或签名损坏，请确认完整粘贴";
    case "PASS_EXPIRED":
      return "该逻辑阵列通行证已过期，请向管理员重新获取";
    case "PASS_REVOKED":
      return "该逻辑阵列通行证已被管理员撤销";
    case "PASS_EXHAUSTED":
      return "该通行证使用次数已用尽";
    case "PASS_BOUND_UID_MISMATCH":
      return "该通行证已定向绑定给其他账号，当前账号无法使用";
    case "TENANT_KICKED":
      return "你已被该逻辑阵列管理员移出";
    case "TENANT_PASS_PREDATES_KICK":
      return "旧通行证在移出前签发已作废，需要管理员签发新通行证方可重新接入";
    case "GRANT_EXPIRED":
      return "逻辑阵列凭证已过期，请重新接入或联系管理员";
    case "LOOPBACK_ONLY":
      return "此项高危管理操作仅允许在管理员主力电脑本机执行";
    case "ADMIN_SIGNATURE_REQUIRED":
      return "无管理员权限，无法执行该管理操作";
    case "DELEGATION_REVOKED":
      return "当前设备的日常运维证已被主力电脑挂失吊销";
    case "DELEGATION_PERMISSION_DENIED":
      return "当前设备的日常运维证未被授予该项操作权限";
    case "DOMAIN_NOT_INITIALIZED":
      return "当前逻辑阵列尚未在主力电脑初始化管理域，请先在主力电脑初始化";
    case "DOMAIN_ALREADY_INITIALIZED":
      return "当前逻辑阵列管理域已完成初始化";
    case "DOMAIN_INIT_INCOMPLETE_NODES":
      return "尚有活跃云节点未连通，无法完成初始化，请稍后重试";
    case "DOMAIN_CAS_AUTHORITY_UNAVAILABLE":
      return "权威核验节点暂时不可达，为防通行证重复核销请稍后重试";
    case "EPOCH_CONFLICT":
      return "逻辑阵列拓扑已被更新，请刷新后重试";
    case "TENANT_BUNDLE_MUST_BE_CBIN_V2":
      return "逻辑阵列要求所有附件必须端到端加密传输";
    default:
      return fallback && fallback.trim() ? fallback.trim() : "操作未能完成，请稍后重试";
  }
}
