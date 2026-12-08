import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RemoteDeviceCard } from "../api/remoteTypes.ts";
import type { ConnectionProfile } from "../api/types.ts";
import { normalizeRemoteDeviceCard } from "./remotePrefs.ts";
import {
  TERMINAL_DEFAULT_COLS,
  TERMINAL_DEFAULT_FONT_SIZE_DESKTOP,
  TERMINAL_DEFAULT_FONT_SIZE_MOBILE,
  TERMINAL_DEFAULT_ROWS,
  TERMINAL_DEFAULT_TRANSCRIPT_MAX_CHARS,
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_FONT_SIZE,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_FONT_SIZE,
  TERMINAL_MIN_ROWS,
  TERMINAL_QUICK_KEYS,
  TERMINAL_SNIPPETS,
  appendBoundedTerminalTranscript,
  canDeviceOpenTerminal,
  clampTerminalFontSize,
  formatTerminalExitSummary,
  formatTerminalShellLabel,
  getDefaultTerminalFontSize,
  getTerminalSnippetsForDevice,
  isFatalTerminalWsErrorCode,
  isTerminalSessionClosedError,
  isTerminalUnsupportedError,
  mergeOrderedTerminalChunks,
  parseTerminalWsFrame,
  resolveTerminalTheme,
  stripAnsiEscapeCodes,
  sanitizeTerminalSize,
} from "./remoteTerminal.ts";

let tsExtensionHookRegistered = false;

function ensureExtensionlessTsHook(): void {
  if (tsExtensionHookRegistered) return;
  tsExtensionHookRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      try {
        return nextResolve(specifier, context);
      } catch (err) {
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          !path.extname(specifier) &&
          context.parentURL?.startsWith("file:")
        ) {
          const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
          for (const ext of [".ts", ".tsx"]) {
            if (fs.existsSync(base + ext)) {
              return { url: pathToFileURL(base + ext).href, shortCircuit: true };
            }
          }
        }
        throw err;
      }
    },
  });
}

async function withStubbedFetch<T>(
  stub: typeof globalThis.fetch,
  fn: () => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function createTerminalTestProfile(): ConnectionProfile {
  return {
    auth_token: "tok_unit_test_terminal",
    endpoints: [{ url: "http://127.0.0.1:19800", label: "unit-test" }],
    selected_endpoint_index: 0,
  };
}

test("TERMINAL_QUICK_KEYS exposes required control sequences in order", () => {
  const map = new Map(TERMINAL_QUICK_KEYS.map((k) => [k.label, k.data]));
  assert.equal(map.get("Ctrl+C"), "\x03");
  assert.equal(map.get("Tab"), "\t");
  assert.equal(map.get("Esc"), "\x1b");
  assert.equal(map.get("↑"), "\x1b[A");
  assert.equal(map.get("↓"), "\x1b[B");
  assert.equal(map.get("←"), "\x1b[D");
  assert.equal(map.get("→"), "\x1b[C");
  assert.equal(map.get("Ctrl+L"), "\x0c");
  assert.equal(map.get("Ctrl+D"), "\x04");
  assert.equal(map.get("Home"), "\x1b[H");
  assert.equal(map.get("End"), "\x1b[F");
  assert.equal(TERMINAL_QUICK_KEYS.length, 11);
});

test("TERMINAL_SNIPPETS and getTerminalSnippetsForDevice adapt by platform and shell", () => {
  const ids = TERMINAL_SNIPPETS.map((s) => s.id);
  assert.ok(ids.includes("nvidia-smi"));
  assert.ok(ids.includes("ipconfig"));
  assert.ok(ids.includes("ifconfig"));
  assert.ok(ids.includes("git-status"));
  assert.ok(ids.includes("pwd"));

  const winPs = getTerminalSnippetsForDevice({ platform: "windows", os_shell: "powershell" });
  assert.ok(winPs.some((s) => s.id === "ipconfig"));
  assert.ok(!winPs.some((s) => s.id === "ifconfig"));
  assert.equal(winPs.find((s) => s.id === "pwd")?.command, "pwd");

  const winCmd = getTerminalSnippetsForDevice({ platform: "windows", os_shell: "cmd.exe" });
  assert.equal(winCmd.find((s) => s.id === "pwd")?.command, "cd");

  const linuxBash = getTerminalSnippetsForDevice({ platform: "linux", os_shell: "bash" });
  assert.ok(linuxBash.some((s) => s.id === "ifconfig"));
  assert.ok(!linuxBash.some((s) => s.id === "ipconfig"));
  assert.equal(linuxBash.find((s) => s.id === "pwd")?.command, "pwd");

  const unknownPlat = getTerminalSnippetsForDevice({});
  assert.equal(unknownPlat.length, TERMINAL_SNIPPETS.length);
});

test("sanitizeTerminalSize clamps bounds and guards against zero, negative, and NaN values", () => {
  assert.deepEqual(sanitizeTerminalSize(120, 40), { cols: 120, rows: 40 });
  assert.deepEqual(sanitizeTerminalSize(10, 3), {
    cols: TERMINAL_MIN_COLS,
    rows: TERMINAL_MIN_ROWS,
  });
  assert.deepEqual(sanitizeTerminalSize(999, 500), {
    cols: TERMINAL_MAX_COLS,
    rows: TERMINAL_MAX_ROWS,
  });
  assert.deepEqual(sanitizeTerminalSize(100.6, 30.2), { cols: 101, rows: 30 });
  assert.deepEqual(sanitizeTerminalSize(0, 0), {
    cols: TERMINAL_DEFAULT_COLS,
    rows: TERMINAL_DEFAULT_ROWS,
  });
  assert.deepEqual(sanitizeTerminalSize(-50, Number.NaN), {
    cols: TERMINAL_DEFAULT_COLS,
    rows: TERMINAL_DEFAULT_ROWS,
  });
  assert.deepEqual(sanitizeTerminalSize(Number.POSITIVE_INFINITY, undefined), {
    cols: TERMINAL_DEFAULT_COLS,
    rows: TERMINAL_DEFAULT_ROWS,
  });
});

test("clampTerminalFontSize enforces 10..22 bounds and platform defaults", () => {
  assert.equal(getDefaultTerminalFontSize("tauri"), TERMINAL_DEFAULT_FONT_SIZE_DESKTOP);
  assert.equal(getDefaultTerminalFontSize("web"), TERMINAL_DEFAULT_FONT_SIZE_DESKTOP);
  assert.equal(getDefaultTerminalFontSize("android"), TERMINAL_DEFAULT_FONT_SIZE_MOBILE);

  assert.equal(clampTerminalFontSize(14), 14);
  assert.equal(clampTerminalFontSize(13.5), 13.5);
  assert.equal(clampTerminalFontSize(4), TERMINAL_MIN_FONT_SIZE);
  assert.equal(clampTerminalFontSize(48), TERMINAL_MAX_FONT_SIZE);
  assert.equal(clampTerminalFontSize(Number.NaN, "tauri"), 13.5);
  assert.equal(clampTerminalFontSize(Number.NaN, "android"), 12.5);
  assert.equal(clampTerminalFontSize("16", "android"), 12.5);
});

test("parseTerminalWsFrame parses valid frames and safely degrades malformed or unknown inputs", () => {
  assert.deepEqual(
    parseTerminalWsFrame(JSON.stringify({ type: "output", data: "hello\r\n", seq: 7 })),
    { type: "output", data: "hello\r\n", seq: 7 }
  );

  assert.deepEqual(
    parseTerminalWsFrame(JSON.stringify({ type: "exit", code: 0, reason: "eof" })),
    { type: "exit", code: 0, reason: "eof" }
  );

  assert.deepEqual(
    parseTerminalWsFrame(JSON.stringify({ type: "exit", exit_code: 130, reason: "SIGINT" })),
    { type: "exit", code: 130, reason: "SIGINT" }
  );

  assert.deepEqual(
    parseTerminalWsFrame(JSON.stringify({ type: "error", message: "PTY 进程启动失败", code: "E_PTY" })),
    { type: "error", message: "PTY 进程启动失败", code: "E_PTY" }
  );

  assert.deepEqual(parseTerminalWsFrame(JSON.stringify({ type: "pong" })), { type: "pong" });

  assert.deepEqual(
    parseTerminalWsFrame(
      JSON.stringify({
        type: "ready",
        cols: 100,
        rows: 32,
        os_shell: "powershell",
        session_id: "term_1",
      })
    ),
    {
      type: "ready",
      cols: 100,
      rows: 32,
      os_shell: "powershell",
      session_id: "term_1",
    }
  );

  // Non-string output payload falls back safely to empty string
  assert.deepEqual(parseTerminalWsFrame(JSON.stringify({ type: "output", data: 123 })), {
    type: "output",
    data: "",
  });

  // Plain non-JSON text degrades safely into output stream without throwing
  assert.deepEqual(parseTerminalWsFrame("raw prompt output > "), {
    type: "output",
    data: "raw prompt output > ",
  });
  assert.deepEqual(parseTerminalWsFrame("{broken json"), {
    type: "output",
    data: "{broken json",
  });

  // Unknown JSON frame types & non-object JSON values degrade safely into unknown (never pollute terminal)
  assert.deepEqual(parseTerminalWsFrame(JSON.stringify({ type: "mystery", foo: 1 })), {
    type: "unknown",
    raw: JSON.stringify({ type: "mystery", foo: 1 }),
  });
  assert.deepEqual(parseTerminalWsFrame(JSON.stringify({ foo: "bar" })), {
    type: "unknown",
    raw: JSON.stringify({ foo: "bar" }),
  });
  assert.deepEqual(parseTerminalWsFrame("null"), { type: "unknown", raw: "null" });
  assert.deepEqual(parseTerminalWsFrame("[1,2,3]"), { type: "unknown", raw: "[1,2,3]" });
  assert.deepEqual(parseTerminalWsFrame(""), { type: "unknown", raw: "" });
});

test("resolveTerminalTheme returns complete high-contrast ITheme palettes for all 3 modes", () => {
  const requiredKeys = [
    "background",
    "foreground",
    "cursor",
    "cursorAccent",
    "selectionBackground",
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
  ] as const;

  const light = resolveTerminalTheme("light");
  const warm = resolveTerminalTheme("warm-dark");
  const midnight = resolveTerminalTheme("midnight-blue");

  for (const theme of [light, warm, midnight]) {
    for (const key of requiredKeys) {
      assert.equal(typeof theme[key], "string", `missing theme color: ${key}`);
      assert.ok((theme[key] as string).length > 0, `empty theme color: ${key}`);
    }
  }

  assert.notEqual(light.background, warm.background);
  assert.notEqual(warm.background, midnight.background);
  assert.notEqual(light.foreground, midnight.foreground);
});

test("stripAnsiEscapeCodes removes CSI, OSC, DCS and control noise while preserving readable text", () => {
  const sample =
    "\x1b]0;CatLink Shell\x07\x1b[1;32muser@host\x1b[0m:\x1b[34m~/work\x1b[0m$ ls\r\n" +
    "\x1b[?2004hREADME.md\tindex.ts\x1b[?2004l\r\n" +
    "\x1b]8;;https://example.com\x1b\\docs\x1b]8;;\x1b\\\r\n" +
    "\x1bP+q544e\x1b\\中文输出正常\x07";
  assert.equal(
    stripAnsiEscapeCodes(sample),
    "user@host:~/work$ ls\nREADME.md\tindex.ts\ndocs\n中文输出正常"
  );
  assert.equal(stripAnsiEscapeCodes(""), "");
});

test("appendBoundedTerminalTranscript strips ANSI and enforces strict tail ring-buffer cap", () => {
  const step1 = appendBoundedTerminalTranscript("", "\x1b[32mLine 1\x1b[0m\r\n", 20);
  assert.equal(step1, "Line 1\n");

  const step2 = appendBoundedTerminalTranscript(step1, "1234567890ABCDEFGHIJ", 20);
  assert.equal(step2.length, 20);
  assert.equal(step2, "1234567890ABCDEFGHIJ");

  // Single oversized chunk keeps only the newest trailing slice
  const huge = "A".repeat(100) + "TAIL_END";
  const capped = appendBoundedTerminalTranscript("OLD", huge, 12);
  assert.equal(capped.length, 12);
  assert.equal(capped, "AAAATAIL_END");

  // Default cap is strictly bounded to 48,000 chars
  const defaultCapped = appendBoundedTerminalTranscript(
    "X".repeat(30_000),
    "Y".repeat(30_000)
  );
  assert.equal(defaultCapped.length, TERMINAL_DEFAULT_TRANSCRIPT_MAX_CHARS);
  assert.ok(defaultCapped.endsWith("Y".repeat(30_000)));
  assert.ok(defaultCapped.startsWith("X".repeat(18_000)));

  // Empty/ANSI-only chunk still enforces cap on existing prev
  assert.equal(appendBoundedTerminalTranscript("1234567890", "\x1b[0m", 5), "67890");
});

test("formatTerminalExitSummary renders clear exit messages for zero, non-zero, and null codes", () => {
  assert.equal(formatTerminalExitSummary(0, "eof"), "终端会话已正常结束（退出码 0）");
  assert.equal(
    formatTerminalExitSummary(0, "用户主动登出"),
    "终端会话已正常结束（退出码 0 · 用户主动登出）"
  );
  assert.equal(formatTerminalExitSummary(1, null), "终端进程已退出（退出码 1）");
  assert.equal(
    formatTerminalExitSummary(137, "SIGKILL"),
    "终端进程已退出（退出码 137 · SIGKILL）"
  );
  assert.equal(formatTerminalExitSummary(null, "网络断开"), "终端会话已断开（网络断开）");
  assert.equal(formatTerminalExitSummary(undefined, undefined), "终端会话已结束");
});

test("canDeviceOpenTerminal and formatTerminalShellLabel validate host capability", () => {
  const baseDevice: RemoteDeviceCard = {
    device_id: "dev_1",
    machine_id: "workstation-1",
    name: "工作站",
    online: true,
  };

  assert.equal(canDeviceOpenTerminal(baseDevice), true);
  assert.equal(canDeviceOpenTerminal({ ...baseDevice, terminal_supported: true }), true);
  assert.equal(canDeviceOpenTerminal({ ...baseDevice, terminal_supported: false }), false);
  assert.equal(canDeviceOpenTerminal({ ...baseDevice, online: false }), false);
  assert.equal(canDeviceOpenTerminal({ ...baseDevice, online: false, terminal_supported: true }), false);
  assert.equal(canDeviceOpenTerminal(null), false);
  assert.equal(canDeviceOpenTerminal(undefined), false);

  assert.equal(formatTerminalShellLabel("pwsh.exe", "windows"), "PowerShell 7");
  assert.equal(formatTerminalShellLabel("powershell", "windows"), "PowerShell");
  assert.equal(formatTerminalShellLabel("C:\\Windows\\System32\\cmd.exe", "windows"), "CMD");
  assert.equal(formatTerminalShellLabel("/bin/zsh", "macos"), "zsh");
  assert.equal(formatTerminalShellLabel("/bin/bash", "linux"), "bash");
  assert.equal(formatTerminalShellLabel(null, "windows"), "Windows Shell");
  assert.equal(formatTerminalShellLabel(null, null), null);
});

test("mergeOrderedTerminalChunks deduplicates overlapping sequences during WS-to-poll failover", () => {
  const first = mergeOrderedTerminalChunks(
    [
      { seq: 1, data: "PS> " },
      { seq: 2, data: "nvidia-smi\r\n" },
    ],
    0
  );
  assert.deepEqual(first, { text: "PS> nvidia-smi\r\n", nextSeq: 2, acceptedCount: 2 });

  // Overlapping replay after failover skips seq <= 2 and keeps seq 3, 4
  const replay = mergeOrderedTerminalChunks(
    [
      { seq: 1, data: "DUP1" },
      { seq: 2, data: "DUP2" },
      { seq: 3, data: "GPU 0: RTX\r\n" },
      { seq: 3, data: "DUP3" },
      { seq: 4, data: "Done\r\n" },
    ],
    first.nextSeq,
    5
  );
  assert.deepEqual(replay, { text: "GPU 0: RTX\r\nDone\r\n", nextSeq: 5, acceptedCount: 2 });

  // Unsequenced plain frames still pass through without regressing cursor
  const unseq = mergeOrderedTerminalChunks([{ data: "plain" }], 5);
  assert.deepEqual(unseq, { text: "plain", nextSeq: 5, acceptedCount: 1 });
});

test("terminal error classifiers separate closed sessions, unsupported routes, and 502 timeouts", () => {
  // Closed session errors (404 SESSION_NOT_FOUND, 409 SESSION_CLOSED, 410) are NOT unsupported routes
  assert.equal(isTerminalSessionClosedError(404, "Unknown terminal session: s1", "SESSION_NOT_FOUND"), true);
  assert.equal(isTerminalUnsupportedError(404, "Unknown terminal session: s1", "SESSION_NOT_FOUND"), false);
  assert.equal(isTerminalSessionClosedError(409, "Session already closed", "SESSION_CLOSED"), true);
  assert.equal(isTerminalUnsupportedError(409, "Session already closed", "SESSION_CLOSED"), false);
  assert.equal(isTerminalSessionClosedError(410, "Gone"), true);
  assert.equal(isTerminalUnsupportedError(410, "Gone"), false);

  // 502 / 5G timeout messages containing substrings like "15012ms" or "4040ms" must NEVER misclassify as unsupported
  assert.equal(isTerminalUnsupportedError(502, "5G RPC GET /api/v1/terminal/poll 超时 (15012ms)", "CLOUD_5G_RPC_FAILED"), false);
  assert.equal(isTerminalUnsupportedError(502, "relay jitter 4040ms", "CLOUD_5G_RPC_FAILED"), false);
  assert.equal(isTerminalUnsupportedError(404, "Unknown remote device: dev_x", "DEVICE_NOT_FOUND"), false);

  // Genuine unsupported / disabled / 5G legacy whitelist rejections map to unsupported
  assert.equal(isTerminalUnsupportedError(404, "Not Found", "NOT_FOUND"), true);
  assert.equal(isTerminalUnsupportedError(501, "Not Implemented"), true);
  assert.equal(isTerminalUnsupportedError(403, "Path not allowed", "RPC_PATH_NOT_ALLOWED"), true);
  assert.equal(isTerminalUnsupportedError(403, "Terminal disabled", "TERMINAL_DISABLED"), true);

  assert.equal(isFatalTerminalWsErrorCode("SESSION_NOT_FOUND"), true);
  assert.equal(isFatalTerminalWsErrorCode("GATEWAY_CLOSED"), true);
  assert.equal(isFatalTerminalWsErrorCode("REMOTE_PROXY_FAILED"), true);
  assert.equal(isFatalTerminalWsErrorCode("TERMINAL_INPUT_TOO_LARGE"), false);
});

test("normalizeRemoteDeviceCard preserves v1.9.0 terminal, exec, and SSH metadata accurately", () => {
  const card = normalizeRemoteDeviceCard({
    device_id: "dev_train_1",
    machine_id: "training",
    display_name: "训练机",
    online: true,
    remote_ready: false,
    terminal_supported: true,
    exec_supported: true,
    ssh_supported: true,
    ssh_port: 2222,
    ssh_user: "owner",
    os_shell: "powershell",
  });

  assert.equal(card.terminal_supported, true);
  assert.equal(card.exec_supported, true);
  assert.equal(card.ssh_supported, true);
  assert.equal(card.ssh_port, 2222);
  assert.equal(card.ssh_user, "owner");
  assert.equal(card.os_shell, "powershell");

  const minimal = normalizeRemoteDeviceCard({
    device_id: "dev_minimal",
    machine_id: "lab-linux",
    ssh_port: "invalid",
    ssh_user: "   ",
    os_shell: "",
  });
  assert.equal(minimal.terminal_supported, undefined);
  assert.equal(minimal.exec_supported, undefined);
  assert.equal(minimal.ssh_supported, undefined);
  assert.equal(minimal.ssh_port, undefined);
  assert.equal(minimal.ssh_user, undefined);
  assert.equal(minimal.os_shell, undefined);
});

test("CatLinkGatewayClient terminal APIs obey v1.9.0 contract, 404/409 session closure, 403 disabled, and wait_ms clamp", async () => {
  ensureExtensionlessTsHook();
  const { CatLinkGatewayClient } = await import("../api/client.ts");
  const client = new CatLinkGatewayClient(createTerminalTestProfile());

  // 1. buildRemoteTerminalWsUrl appends token cleanly without duplicating
  assert.equal(
    client.buildRemoteTerminalWsUrl("sess_1", "/ws/terminal?session_id=sess_1"),
    "ws://127.0.0.1:19800/ws/terminal?session_id=sess_1&token=tok_unit_test_terminal"
  );
  assert.equal(
    client.buildRemoteTerminalWsUrl("sess_1", "wss://relay.example/ws/terminal?session_id=sess_1&token=custom"),
    "wss://relay.example/ws/terminal?session_id=sess_1&token=custom"
  );

  // 2. openRemoteTerminal unwraps { ok: true, data } and defaults missing transport to "ws"
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            session_id: "term_abc",
            device_id: "dev_train",
            cols: 100,
            rows: 30,
            ws_path: "/ws/terminal?session_id=term_abc",
            os_shell: "powershell",
            created_at_ms: 1700000000000,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.openRemoteTerminal({ device_id: "dev_train", cols: 100, rows: 30 });
      assert.equal(res.ok, true);
      assert.equal(res.supported, true);
      assert.equal(res.session_id, "term_abc");
      assert.equal(res.transport, "ws");
      assert.equal(res.ws_path, "/ws/terminal?session_id=term_abc");
      assert.equal(res.os_shell, "powershell");
    }
  );

  // 3. openRemoteTerminal classifies 403 TERMINAL_DISABLED and 403 RPC_PATH_NOT_ALLOWED as supported: false,
  //    while 502 with "15012ms" stays supported: true
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({ ok: false, error_code: "TERMINAL_DISABLED", error_message: "Disabled" }),
        { status: 403, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.openRemoteTerminal({ device_id: "dev_train" });
      assert.equal(res.ok, false);
      assert.equal(res.supported, false);
      assert.match(res.error || "", /禁用/);
    }
  );

  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: "CLOUD_5G_RPC_FAILED",
          error_message: "5G RPC POST /api/v1/terminal/open 超时 (15012ms)",
        }),
        { status: 502, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.openRemoteTerminal({ device_id: "dev_train" });
      assert.equal(res.ok, false);
      assert.equal(res.supported, true);
    }
  );

  // 4. pollRemoteTerminalOutput clamps wait_ms <= 8000 and handles 404 SESSION_NOT_FOUND as closed (NOT unsupported)
  let capturedPollUrl = "";
  await withStubbedFetch(
    async (input) => {
      capturedPollUrl = String(input);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            session_id: "term_abc",
            chunks: [{ seq: 2, data: "ok\r\n" }],
            next_seq: 2,
            closed: false,
            exit_code: null,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
    async () => {
      const res = await client.pollRemoteTerminalOutput({
        session_id: "term_abc",
        device_id: "dev_train",
        after_seq: 1,
        wait_ms: 15_000,
      });
      assert.equal(res.ok, true);
      assert.equal(res.chunks.length, 1);
      assert.equal(res.next_seq, 2);
      assert.match(capturedPollUrl, /wait_ms=8000/);
    }
  );

  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: "SESSION_NOT_FOUND",
          error_message: "Unknown terminal session: term_abc",
        }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.pollRemoteTerminalOutput({
        session_id: "term_abc",
        after_seq: 2,
      });
      assert.equal(res.ok, false);
      assert.equal(res.supported, true);
      assert.equal(res.closed, true);
    }
  );

  // 5. sendRemoteTerminalInput maps 409 SESSION_CLOSED and 404 SESSION_NOT_FOUND to closed: true
  await withStubbedFetch(
    async () =>
      new Response(
        JSON.stringify({ ok: false, error_code: "SESSION_CLOSED", error_message: "Closed" }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      ),
    async () => {
      const res = await client.sendRemoteTerminalInput({ session_id: "term_abc", data: "ls\r" });
      assert.equal(res.ok, false);
      assert.equal(res.closed, true);
    }
  );

  // 6. resizeRemoteTerminal & closeRemoteTerminal succeed cleanly
  await withStubbedFetch(
    async () =>
      new Response(JSON.stringify({ ok: true, data: { ok: true } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    async () => {
      assert.equal(
        await client.resizeRemoteTerminal({ session_id: "term_abc", cols: 120, rows: 40 }),
        true
      );
      assert.equal(await client.closeRemoteTerminal({ session_id: "term_abc" }), true);
    }
  );
});
