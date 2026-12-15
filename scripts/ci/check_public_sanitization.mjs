import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "target",
  ".gradle",
  "build",
]);

const SKIP_REL_PREFIXES = [
  "android/app/src/main/assets/web",
  "android/app/src/moonlight",
];

const SKIP_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".ico",
  ".icns",
  ".woff2",
  ".ttf",
  ".apk",
  ".jar",
  ".lock",
]);

const FORBIDDEN_PATTERNS = [
  { name: "Private key PEM block", regex: /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/ },
  { name: "GitHub PAT token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  {
    name: "Host user home path literal",
    regex: /(?:[A-Za-z]:\\{1,2}Users\\{1,2}(?!demo|example|user|runner|public|default|alice|bob|<USER>)[^\s\\/"':<>|]+\\{1,2}|\/(?:Users|home)\/(?!demo|example|user|runner|alice|bob|<USER>)[^\s/"':<>|]+\/)/i,
  },
  {
    name: "Windows local hostname literal",
    regex: /\bDESKTOP-[A-Z0-9]{6,}\b/,
    skipInTests: true,
  },
  {
    name: "Non-RFC3849 public IPv6 literal",
    regex: /\b(?:240[0-9a-f]|2408|2001:(?!0?db8:)|260[0-9a-f]|2a0[0-9a-f]):[0-9a-f:]{4,}/i,
  },
  {
    name: "Hardcoded bearer token literal",
    regex: /Authorization:\s*Bearer\s+(?!<|\$|demo|test|example)[A-Za-z0-9_\-\.]{24,}/i,
  },
  {
    name: "RFC1918 private LAN IPv4 literal",
    regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/,
  },
  {
    name: "Phone number literal",
    regex: /\+86[\s-]?1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}\b/,
  },
  {
    name: "Hardcoded CatLink pairing/friend/migration/array-pass URI payload",
    regex: /catlink:\/\/(?:p2|p3|pair|f1|friend|d1|a1)#[A-Za-z0-9_-]{32,}/i,
    skipInTests: true,
  },
  {
    name: "Hardcoded 56-char Crockford recovery code literal",
    regex: /\b[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){13}\b/,
    skipInTests: true,
  },
  {
    name: "Hardcoded cluster_secret literal",
    regex: /"cluster_secret"\s*:\s*"(?!<|\$|demo|test|example|\[REDACTED)[A-Za-z0-9_\-+/=]{24,}"/i,
    skipInTests: true,
  },
];

// Optional caller-supplied local patterns (never committed to public repository)
const extraEnv = process.env.CATLINK_PRIVATE_PATTERNS || "";
for (const raw of extraEnv.split(/[\r\n,;]+/)) {
  const trimmed = raw.trim();
  if (trimmed.length >= 4) {
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    FORBIDDEN_PATTERNS.push({ name: "Private env pattern", regex: new RegExp(escaped, "i") });
  }
}

const ALLOWED_IPV4_RE = /^(?:127\.0\.0\.1|0\.0\.0\.0|255\.255\.255\.255|192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+)$/;
const ANY_URL_IPV4_RE = /(?:https?|wss?|tls):\/\/(\d{1,3}(?:\.\d{1,3}){3})\b/gi;

const violations = [];
let scannedFiles = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (SKIP_REL_PREFIXES.some((p) => rel === p || rel.startsWith(`${p}/`))) continue;
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    const ext = path.extname(entry.name).toLowerCase();
    if (SKIP_EXTS.has(ext)) continue;
    if (rel === "scripts/ci/check_public_sanitization.mjs") continue;

    let content = "";
    try {
      content = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    scannedFiles += 1;

    const isTestOrFixtureFile =
      rel.startsWith("tests/fixtures/") ||
      /\.test\.[cm]?[jt]sx?$/i.test(rel) ||
      /Test\.kt$/i.test(rel) ||
      rel.includes("/src/test/") ||
      rel.startsWith("src-tauri/tests/");

    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.skipInTests && isTestOrFixtureFile) continue;
      if (rule.regex.test(content)) {
        violations.push({ file: rel, rule: rule.name });
      }
    }

    ANY_URL_IPV4_RE.lastIndex = 0;
    let m;
    while ((m = ANY_URL_IPV4_RE.exec(content)) !== null) {
      const ip = m[1];
      if (!ALLOWED_IPV4_RE.test(ip)) {
        violations.push({ file: rel, rule: `Non-RFC5737 URL IPv4 literal (${ip})` });
      }
    }
  }
}

walk(root);

if (scannedFiles < 10) {
  console.error(`FAIL: Public sanitization gate scanned too few files (${scannedFiles}); check root path.`);
  process.exit(1);
}

if (violations.length > 0) {
  console.error(`FAIL: Public sanitization gate detected ${violations.length} violation(s) across ${scannedFiles} files:`);
  for (const v of violations) {
    console.error(`  - [${v.rule}] ${v.file}`);
  }
  process.exit(1);
}

console.log(`PASS: Public repository sanitization gate (${scannedFiles} files scanned, 0 violations).`);
