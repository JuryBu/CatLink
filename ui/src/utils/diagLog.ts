/**
 * Bounded in-memory diagnostic ring buffer for CatLink frontend (Windows Desktop + Android WebView + Web).
 * Captures network transitions, WS reconnects, slow/failed API calls, and uncaught JS errors
 * with strict secret redaction so owners can sync diagnostic reports to the home desktop in one click.
 */

export interface DiagLogEntry {
  ts: string;
  level: "INFO" | "WARN" | "ERROR";
  tag: string;
  msg: string;
}

const MAX_ENTRIES = 220;
const MAX_LINE_LEN = 320;
const entries: DiagLogEntry[] = [];
let globalHooksInstalled = false;

export function redactSensitiveText(raw: string): string {
  if (!raw) return "";
  let s = String(raw);
  s = s.replace(/catlink:\/\/(?:p2|p3|pair|f1|friend|d1|a1)[^\s"'<>]+/gi, "catlink://[REDACTED]");
  s = s.replace(/\b[0-9A-HJKMNP-TV-Z]{4}(?:[\s_-][0-9A-HJKMNP-TV-Z]{4}){13}\b/gi, "[REDACTED_RECOVERY_CODE]");
  s = s.replace(/(?<![A-Za-z0-9])[0-9A-HJKMNP-TV-Z]{56}(?![A-Za-z0-9])/gi, "[REDACTED_RECOVERY_CODE]");
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
  s = s.replace(/([?&](?:token|auth_token|secret|cluster_secret|device_enroll_token)=)[^&\s"']+/gi, "$1[REDACTED]");
  s = s.replace(
    /(\b(?:auth_token|cluster_secret|token_proof|token_proof_v2|hmac|password|account_master_seed|master_seed|wrapped_master_seed|device_ed25519_seed|wrapped_device_seed|recovery_code|file_key_b64|file_key_hex|ed25519_id_sk|x25519_id_sk|device_ed25519_sk|device_enroll_token|account_sync_key|local_store_key|dm_epoch_key|room_epoch_key|transfer_key|d1_key|socialReadToken|domain_root_seed|domain_root_sk|wrapped_domain_root_seed|tenant_root_key|lan_auth_key|operator_ed25519_sk|operator_ed25519_seed|array_access_pass_b64|access_pass_a1|access_pass_uri|tenant_grant_cert|operator_cert|delegation_cert|operator_delegation_cert|hook_token)\s*[=:]\s*)[^\s,"';&}]+/gi,
    "$1[REDACTED]"
  );
  s = s.replace(
    /("(?:auth_token|cluster_secret|token_proof|token_proof_v2|hmac|password|account_master_seed|master_seed|wrapped_master_seed|device_ed25519_seed|wrapped_device_seed|recovery_code|file_key_b64|file_key_hex|ed25519_id_sk|x25519_id_sk|device_ed25519_sk|device_enroll_token|account_sync_key|local_store_key|dm_epoch_key|room_epoch_key|transfer_key|d1_key|socialReadToken|domain_root_seed|domain_root_sk|wrapped_domain_root_seed|tenant_root_key|lan_auth_key|operator_ed25519_sk|operator_ed25519_seed|array_access_pass_b64|access_pass_a1|access_pass_uri|tenant_grant_cert|operator_cert|delegation_cert|operator_delegation_cert|hook_token)"\s*:\s*")[^"]+"/gi,
    '$1[REDACTED]"'
  );
  if (s.length > MAX_LINE_LEN) {
    s = `${s.slice(0, MAX_LINE_LEN - 3)}...`;
  }
  return s;
}

function formatClock(now = new Date()): string {
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  const ms = String(now.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function appendDiagLog(
  level: "INFO" | "WARN" | "ERROR",
  tag: string,
  message: string
): void {
  const cleanMsg = redactSensitiveText(message);
  const entry: DiagLogEntry = {
    ts: formatClock(),
    level,
    tag: String(tag || "APP").slice(0, 24),
    msg: cleanMsg,
  };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
  try {
    const bridge = (
      globalThis as unknown as {
        window?: {
          CatLinkAndroid?: {
            appendClientLog?: (lvl: string, t: string, m: string) => void;
          };
        };
      }
    ).window?.CatLinkAndroid;
    if (bridge && typeof bridge.appendClientLog === "function") {
      bridge.appendClientLog(entry.level, entry.tag, entry.msg);
    }
  } catch {
    // ignore bridge logging error
  }
}

export function formatFrontendDiagLogs(): string {
  if (entries.length === 0) return "(no frontend diagnostic entries)";
  return entries.map((e) => `[${e.ts}] [${e.level}] [${e.tag}] ${e.msg}`).join("\n");
}

export function getDiagLogCount(): number {
  return entries.length;
}

export function installGlobalFrontendErrorHooks(): void {
  if (globalHooksInstalled || typeof window === "undefined") return;
  globalHooksInstalled = true;
  window.addEventListener("error", (ev) => {
    const msg = ev.message || (ev.error instanceof Error ? ev.error.message : "window error");
    const loc = ev.filename ? ` @ ${ev.filename.split("/").pop()}:${ev.lineno}:${ev.colno}` : "";
    appendDiagLog("ERROR", "WINDOW_ERR", `${msg}${loc}`);
  });
  window.addEventListener("unhandledrejection", (ev) => {
    const reason =
      ev.reason instanceof Error
        ? `${ev.reason.name}: ${ev.reason.message}`
        : String(ev.reason ?? "unhandled rejection");
    appendDiagLog("ERROR", "PROMISE_REJ", reason);
  });
}
