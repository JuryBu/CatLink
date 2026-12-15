import type {
  CatLinkUriClassification,
  ParsedFriendCardPreview,
  ParsedMigrationPreview,
  SocialRelayNodeInfo,
} from "./socialTypes.ts";

/**
 * Crockford Base32 alphabet locked by CatLink v2 contract (32 chars, no I/L/O/U).
 */
export const CROCKFORD_B32_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_DECODE_MAP: Record<string, number> = (() => {
  const m: Record<string, number> = {};
  for (let i = 0; i < CROCKFORD_B32_ALPHABET.length; i++) {
    m[CROCKFORD_B32_ALPHABET[i]] = i;
  }
  m["I"] = 1;
  m["L"] = 1;
  m["O"] = 0;
  return m;
})();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure-JS synchronous SHA-256 so card preview and recovery code checksums work everywhere without async/node deps. */
export function sha256BytesSync(data: Uint8Array): Uint8Array {
  const len = data.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const padLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(padLen);
  buf.set(data);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(padLen - 8, bitLenHi, false);
  dv.setUint32(padLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < padLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, h0, false); odv.setUint32(4, h1, false);
  odv.setUint32(8, h2, false); odv.setUint32(12, h3, false);
  odv.setUint32(16, h4, false); odv.setUint32(20, h5, false);
  odv.setUint32(24, h6, false); odv.setUint32(28, h7, false);
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function decodeBase64UrlToBytes(input: string): Uint8Array | null {
  const clean = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!clean || !/^[A-Za-z0-9+/=]+$/.test(clean)) return null;
  const padded = clean.length % 4 === 0 ? clean : clean + "=".repeat(4 - (clean.length % 4));
  try {
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function deriveUidFromEd25519Pk(ed25519Pk: Uint8Array): string {
  const digest = sha256BytesSync(ed25519Pk);
  return "u_" + bytesToHex(digest).slice(0, 20);
}

export function deriveSafetyCodeFromPublicKeys(ed25519Pk: Uint8Array, x25519Pk: Uint8Array): string {
  const combined = new Uint8Array(ed25519Pk.length + x25519Pk.length);
  combined.set(ed25519Pk, 0);
  combined.set(x25519Pk, ed25519Pk.length);
  const hex = bytesToHex(sha256BytesSync(combined)).slice(0, 12).toUpperCase();
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

/** Formats a 56-char Crockford Base32 recovery code into 14 hyphenated groups of 4. */
export function formatRecoveryCodeGroups(code: string): string {
  const clean = normalizeRecoveryCodeRaw(code);
  const groups: string[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    groups.push(clean.slice(i, i + 4));
  }
  return groups.join("-");
}

export function normalizeRecoveryCodeRaw(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s\-_]+/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

/**
 * Validates a 56-character Crockford Base32 recovery code (`32B seed + 3B SHA256("CATLINK-REC-V2" || seed)[0..3]`).
 */
export function validateRecoveryCode(input: string): {
  valid: boolean;
  normalized?: string;
  formatted?: string;
  seed?: Uint8Array;
  error?: string;
} {
  const norm = normalizeRecoveryCodeRaw(input);
  if (norm.length !== 56) {
    return { valid: false, error: `恢复码应为 56 位字符（当前 ${norm.length} 位）` };
  }
  const bytes = new Uint8Array(35);
  let bitBuf = 0;
  let bitCnt = 0;
  let byteIdx = 0;
  for (let i = 0; i < norm.length; i++) {
    const val = CROCKFORD_DECODE_MAP[norm[i]];
    if (val === undefined) {
      return { valid: false, error: `恢复码含无效字符「${norm[i]}」` };
    }
    bitBuf = (bitBuf << 5) | val;
    bitCnt += 5;
    if (bitCnt >= 8) {
      bitCnt -= 8;
      bytes[byteIdx++] = (bitBuf >>> bitCnt) & 0xff;
    }
  }
  const seed = bytes.slice(0, 32);
  const chk = bytes.slice(32, 35);
  const prefix = new TextEncoder().encode("CATLINK-REC-V2");
  const payload = new Uint8Array(prefix.length + seed.length);
  payload.set(prefix, 0);
  payload.set(seed, prefix.length);
  const expected = sha256BytesSync(payload);
  if (chk[0] !== expected[0] || chk[1] !== expected[1] || chk[2] !== expected[2]) {
    return { valid: false, error: "恢复码校验失败，请核对是否抄错个别字符" };
  }
  return {
    valid: true,
    normalized: norm,
    formatted: formatRecoveryCodeGroups(norm),
    seed,
  };
}

export function encodeRecoveryCodeFromSeed(seed32: Uint8Array): string {
  if (seed32.length !== 32) {
    throw new Error("account_master_seed must be 32 bytes");
  }
  const prefix = new TextEncoder().encode("CATLINK-REC-V2");
  const payload = new Uint8Array(prefix.length + 32);
  payload.set(prefix, 0);
  payload.set(seed32, prefix.length);
  const chk = sha256BytesSync(payload).slice(0, 3);
  const raw35 = new Uint8Array(35);
  raw35.set(seed32, 0);
  raw35.set(chk, 32);

  let out = "";
  let bitBuf = 0;
  let bitCnt = 0;
  for (let i = 0; i < raw35.length; i++) {
    bitBuf = (bitBuf << 8) | raw35[i];
    bitCnt += 8;
    while (bitCnt >= 5) {
      bitCnt -= 5;
      out += CROCKFORD_B32_ALPHABET[(bitBuf >>> bitCnt) & 0x1f];
    }
  }
  return formatRecoveryCodeGroups(out);
}

/**
 * Pure client-side preview parser for compact binary `catlink://f1#<base64url>` friend card URIs.
 * Full Ed25519 signature verification is always enforced natively/in Bridge before connecting.
 */
export function parseFriendCardUriPreview(uri: string, nowMs = Date.now()): ParsedFriendCardPreview {
  const empty: ParsedFriendCardPreview = {
    valid: false,
    version: 0,
    reusable: false,
    has_admission: false,
    uid: "",
    safety_code: "",
    ed25519_pk_hex: "",
    x25519_pk_hex: "",
    card_ver: 0,
    cid_hex: "",
    expires_at_ms: 0,
    expired: false,
    display_name: "",
    relays: [],
  };
  const trimmed = uri.trim();
  const m = trimmed.match(/^catlink:\/\/(?:f1|friend)#([A-Za-z0-9_-]+)$/i);
  if (!m) {
    return { ...empty, error: "不是有效的猫猫连线好友名片码（应以 catlink://f1# 开头）" };
  }
  const raw = decodeBase64UrlToBytes(m[1]);
  if (!raw || raw.length < 150) {
    return { ...empty, error: "好友名片码内容不完整或已损坏" };
  }
  try {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const dec = new TextDecoder("utf-8", { fatal: true });
    let off = 0;
    const ensure = (n: number) => {
      if (off + n > raw.length) throw new Error("名片字段长度越界");
    };
    ensure(2);
    const version = raw[off++];
    const flags = raw[off++];
    if (version !== 1) return { ...empty, error: `暂不支持的名片版本 v${version}` };
    const hasAdmission = (flags & 0x01) !== 0;
    const reusable = (flags & 0x02) !== 0;

    ensure(64);
    const edPk = raw.slice(off, off + 32); off += 32;
    const xPk = raw.slice(off, off + 32); off += 32;

    ensure(16);
    const cardVer = dv.getUint32(off, false); off += 4;
    const cidBytes = raw.slice(off, off + 8); off += 8;
    const cardExpSec = dv.getUint32(off, false); off += 4;

    ensure(1);
    const nameLen = raw[off++];
    ensure(nameLen);
    const displayName = dec.decode(raw.slice(off, off + nameLen)); off += nameLen;

    ensure(1);
    const relayCnt = raw[off++];
    if (relayCnt < 1 || relayCnt > 8) throw new Error("入口节点数量异常（需 1～8 个节点）");
    const relays: SocialRelayNodeInfo[] = [];
    for (let i = 0; i < relayCnt; i++) {
      ensure(1);
      const idLen = raw[off++];
      ensure(idLen + 1);
      const nodeId = dec.decode(raw.slice(off, off + idLen)); off += idLen;
      const addrType = raw[off++];
      let host = "";
      if (addrType === 4) {
        ensure(4);
        host = `${raw[off]}.${raw[off + 1]}.${raw[off + 2]}.${raw[off + 3]}`;
        off += 4;
      } else if (addrType === 6) {
        ensure(16);
        const segs: string[] = [];
        for (let k = 0; k < 8; k++) segs.push(dv.getUint16(off + k * 2, false).toString(16));
        host = segs.join(":");
        off += 16;
      } else if (addrType === 1) {
        ensure(1);
        const hLen = raw[off++];
        ensure(hLen);
        host = dec.decode(raw.slice(off, off + hLen));
        off += hLen;
      } else {
        throw new Error(`未知节点地址类型 ${addrType}`);
      }
      ensure(2 + 32 + 1);
      const port = dv.getUint16(off, false); off += 2;
      const certSha = bytesToHex(raw.slice(off, off + 32)); off += 32;
      const sniLen = raw[off++];
      let sni = "catrelay-v1.internal";
      if (sniLen > 0) {
        ensure(sniLen);
        sni = dec.decode(raw.slice(off, off + sniLen));
        off += sniLen;
      }
      relays.push({ node_id: nodeId, host, port, cert_sha256: certSha, sni });
    }

    let admission: ParsedFriendCardPreview["admission"] = undefined;
    if (hasAdmission) {
      ensure(10);
      const admVer = raw[off++];
      if (admVer !== 1) throw new Error(`不支持的入驻券版本 v${admVer}`);
      const tidHex = bytesToHex(raw.slice(off, off + 8)); off += 8;
      const issuerLen = raw[off++];
      ensure(issuerLen + 4 + 2 + 64);
      const issuerNodeId = dec.decode(raw.slice(off, off + issuerLen)); off += issuerLen;
      const admExpSec = dv.getUint32(off, false); off += 4;
      const maxUses = dv.getUint16(off, false); off += 2;
      off += 64; // adm_sig verified natively
      admission = {
        tid_hex: `adm_${tidHex}`,
        issuer_node_id: issuerNodeId,
        expires_at_ms: admExpSec * 1000,
        max_uses: maxUses,
      };
    }

    ensure(64);
    off += 64; // card_sig verified natively
    if (off !== raw.length) {
      return { ...empty, error: "好友名片码尾部含多余字节" };
    }

    const uid = deriveUidFromEd25519Pk(edPk);
    const safetyCode = deriveSafetyCodeFromPublicKeys(edPk, xPk);
    const expiresAtMs = cardExpSec > 0 ? cardExpSec * 1000 : 0;
    const expired = expiresAtMs > 0 && nowMs > expiresAtMs;

    return {
      valid: true,
      version,
      reusable,
      has_admission: hasAdmission,
      uid,
      safety_code: safetyCode,
      ed25519_pk_hex: bytesToHex(edPk),
      x25519_pk_hex: bytesToHex(xPk),
      card_ver: cardVer,
      cid_hex: `cp_${bytesToHex(cidBytes)}`,
      expires_at_ms: expiresAtMs,
      expired,
      display_name: displayName || `好友 · ${uid.slice(2, 8).toUpperCase()}`,
      relays,
      admission,
    };
  } catch (err) {
    return { ...empty, error: err instanceof Error ? err.message : "无法解析好友名片码" };
  }
}

export function parseMigrationUriPreview(uri: string, nowMs = Date.now()): ParsedMigrationPreview {
  const trimmed = uri.trim();
  const m = trimmed.match(/^catlink:\/\/d1#([A-Za-z0-9_-]+)$/i);
  if (!m) {
    return { valid: false, version: 0, expires_at_ms: 0, expired: false, error: "不是有效的设备迁移码（应以 catlink://d1# 开头）" };
  }
  const raw = decodeBase64UrlToBytes(m[1]);
  if (!raw || raw.length < 70) {
    return { valid: false, version: 0, expires_at_ms: 0, expired: false, error: "设备迁移码不完整或已损坏" };
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const version = raw[0];
  if (version !== 1) {
    return { valid: false, version, expires_at_ms: 0, expired: false, error: `不支持的迁移码版本 v${version}` };
  }
  // Golden layout: prefix=[0:u8 v=1][1:u8 flags][2..34:32B account_ed25519_pk][34..50:16B transfer_key]
  // [50..62:12B nonce_12][62..66:u32be exp_sec][66:u8 tok_len][67..67+L:enroll_tok_utf8]; tail=[u16be ct_len][ct]
  const transferKey = raw.slice(34, 50);
  const expSec = dv.getUint32(62, false);
  const tokLen = raw[66];
  if (67 + tokLen + 2 > raw.length) {
    return { valid: false, version, expires_at_ms: 0, expired: false, error: "设备迁移码结构长度异常" };
  }
  const ctLen = dv.getUint16(67 + tokLen, false);
  if (67 + tokLen + 2 + ctLen !== raw.length || ctLen < 16) {
    return { valid: false, version, expires_at_ms: 0, expired: false, error: "设备迁移码密文段长度不匹配" };
  }
  const tokBytes = raw.slice(67, 67 + tokLen);
  const confirmPrefix = new TextEncoder().encode("CATLINK-D1-CONFIRM-V1|");
  const comb = new Uint8Array(confirmPrefix.length + transferKey.length + tokBytes.length);
  comb.set(confirmPrefix, 0);
  comb.set(transferKey, confirmPrefix.length);
  comb.set(tokBytes, confirmPrefix.length + transferKey.length);
  const digest = sha256BytesSync(comb);
  const num = (new DataView(digest.buffer, digest.byteOffset, digest.byteLength).getUint32(0, false)) % 1000000;
  const confirmCode = String(num).padStart(6, "0");
  const expiresAtMs = expSec * 1000;
  return {
    valid: true,
    version,
    expires_at_ms: expiresAtMs,
    expired: expiresAtMs > 0 && nowMs > expiresAtMs,
    confirm_code: confirmCode,
  };
}

export function isSupportedCatLinkScanPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^catlink:\/\/(?:p2|p3|pair|f1|friend|d1|a1)(?:$|[/#?].*)/i.test(trimmed)) return true;
  if (validateRecoveryCode(trimmed).valid) return true;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      return Boolean(obj.endpoints || obj.url || obj.auth_token || obj.token);
    } catch {
      return false;
    }
  }
  return false;
}

export function classifyCatLinkUri(raw: string, nowMs = Date.now()): CatLinkUriClassification {
  const trimmed = raw.trim();
  if (/^catlink:\/\/(?:f1|friend)#/i.test(trimmed)) {
    return {
      kind: "friend_card",
      raw: trimmed,
      preview: parseFriendCardUriPreview(trimmed, nowMs),
    };
  }
  if (/^catlink:\/\/d1#/i.test(trimmed)) {
    return {
      kind: "device_migration",
      raw: trimmed,
      preview: parseMigrationUriPreview(trimmed, nowMs),
    };
  }
  if (/^catlink:\/\/a1#/i.test(trimmed)) {
    return { kind: "array_pass", raw: trimmed };
  }
  if (/^catlink:\/\/(?:p2|p3|pair)/i.test(trimmed)) {
    return { kind: "gateway_pairing", raw: trimmed };
  }
  const rec = validateRecoveryCode(trimmed);
  if (rec.valid && rec.formatted) {
    return { kind: "recovery_code", raw: trimmed, normalized: rec.formatted };
  }
  return { kind: "unknown", raw: trimmed };
}

/** Redacts all CatLink sensitive URIs (`p2|p3|pair|f1|d1|a1`) and 56-char Crockford recovery codes in logs/feedback. */
export function redactSocialSecretsInText(input: string): string {
  if (!input) return input;
  let out = input.replace(
    /catlink:\/\/(?:p2|p3|pair|f1|friend|d1|a1)[^\s"'<>)]*/gi,
    "catlink://<redacted>"
  );
  // Mask 56-char Crockford recovery codes (hyphenated, space/underscore separated, or contiguous)
  out = out.replace(
    /\b[0-9A-HJKMNP-TV-Z]{4}(?:[\s_-][0-9A-HJKMNP-TV-Z]{4}){13}\b/gi,
    "<redacted-recovery-code>"
  );
  out = out.replace(
    /(?<![A-Za-z0-9])[0-9A-HJKMNP-TV-Z]{56}(?![A-Za-z0-9])/gi,
    "<redacted-recovery-code>"
  );
  return out;
}
