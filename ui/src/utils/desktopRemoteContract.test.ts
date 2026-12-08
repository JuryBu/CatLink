import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "../../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function extractRegisteredDesktopRemoteCommands(libRs: string): Set<string> {
  const handlerMatch = libRs.match(/tauri::generate_handler!\[([\s\S]*?)\]/);
  assert.ok(handlerMatch, "src-tauri/src/lib.rs must contain tauri::generate_handler![...]");
  const body = handlerMatch[1];
  const cmds = new Set<string>();
  const re = /desktop_remote::(desktop_remote_[a-z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    cmds.add(m[1]);
  }
  return cmds;
}

function extractFrontendDesktopRemoteCommands(source: string): Set<string> {
  const cmds = new Set<string>();
  const re = /\b(?:tauriInvoke|invokeToolbarCommand|invoke)\s*(?:<[^>()]*>)?\s*\(\s*["'](desktop_remote_[a-z0-9_]+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    cmds.add(m[1]);
  }
  return cmds;
}

function extractDefinedRustCommands(modRs: string): Set<string> {
  const cmds = new Set<string>();
  const re = /#\[tauri::command\]\s+pub\s+(?:async\s+)?fn\s+(desktop_remote_[a-z0-9_]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(modRs)) !== null) {
    cmds.add(m[1]);
  }
  return cmds;
}

test("all frontend desktop_remote_* commands are registered in lib.rs generate_handler! and defined in desktop_remote/mod.rs", () => {
  const platformTs = readRepoFile("ui/src/api/platform.ts");
  const overlayTsx = readRepoFile("ui/src/components/RemoteToolbarOverlay.tsx");
  const libRs = readRepoFile("src-tauri/src/lib.rs");
  const modRs = readRepoFile("src-tauri/src/desktop_remote/mod.rs");

  const registered = extractRegisteredDesktopRemoteCommands(libRs);
  const defined = extractDefinedRustCommands(modRs);
  const platformCmds = extractFrontendDesktopRemoteCommands(platformTs);
  const overlayCmds = extractFrontendDesktopRemoteCommands(overlayTsx);
  const allFrontendCmds = new Set<string>([...platformCmds, ...overlayCmds]);

  assert.ok(platformCmds.size >= 5, `expected >= 5 desktop_remote_* commands in platform.ts, got ${platformCmds.size}`);
  assert.ok(overlayCmds.size >= 9, `expected >= 9 desktop_remote_* commands in RemoteToolbarOverlay.tsx, got ${overlayCmds.size}`);

  // Core commands required by v0.5.0 desktop remote chrome & toolbar contract
  const requiredCommands = [
    "desktop_remote_get_status",
    "desktop_remote_ensure_runtime",
    "desktop_remote_launch",
    "desktop_remote_stop",
    "desktop_remote_sync_theme",
    "desktop_remote_toolbar_state",
    "desktop_remote_toolbar_disconnect",
    "desktop_remote_begin_drag",
    "desktop_remote_drag_tick",
    "desktop_remote_end_drag",
    "desktop_remote_toggle_maximize",
    "desktop_remote_toggle_fullscreen",
    "desktop_remote_minimize",
    "desktop_remote_focus_main",
    "desktop_remote_set_toolbar_pinned",
    "desktop_remote_set_toolbar_expanded",
  ];
  for (const cmd of requiredCommands) {
    assert.ok(allFrontendCmds.has(cmd), `frontend must invoke ${cmd}`);
  }

  for (const cmd of allFrontendCmds) {
    assert.ok(
      registered.has(cmd),
      `frontend command "${cmd}" is missing from src-tauri/src/lib.rs tauri::generate_handler![]`
    );
    assert.ok(
      defined.has(cmd),
      `frontend command "${cmd}" is missing #[tauri::command] definition in src-tauri/src/desktop_remote/mod.rs`
    );
  }
});

test("RemoteToolbarOverlay uses atomic desktop_remote_toolbar_disconnect and physical-cursor drag commands", () => {
  const overlayTsx = readRepoFile("ui/src/components/RemoteToolbarOverlay.tsx");
  const platformTs = readRepoFile("ui/src/api/platform.ts");
  const launcherRs = readRepoFile("src-tauri/src/desktop_remote/launcher.rs");

  // Toolbar overlay must delegate disconnect atomically to Rust instead of frontend emit + stop race
  assert.ok(
    overlayTsx.includes('"desktop_remote_toolbar_disconnect"'),
    "RemoteToolbarOverlay must invoke atomic desktop_remote_toolbar_disconnect"
  );
  assert.ok(
    !overlayTsx.includes('"desktop_remote_stop"'),
    "RemoteToolbarOverlay must not directly invoke desktop_remote_stop during toolbar disconnect"
  );
  assert.ok(
    !overlayTsx.includes("emitToolbarEvent"),
    "RemoteToolbarOverlay must not manually emit desktop-remote-toolbar-disconnect from the dying overlay WebView"
  );

  // Rust disconnect_from_toolbar must stop active session first, then emit event from backend
  const disconnectFnMatch = launcherRs.match(/pub async fn disconnect_from_toolbar[\s\S]*?\n    \}/);
  assert.ok(disconnectFnMatch, "launcher.rs must define disconnect_from_toolbar");
  const disconnectBody = disconnectFnMatch[0];
  const stopIdx = disconnectBody.indexOf("stop_active_with_app");
  const emitIdx = disconnectBody.indexOf("desktop-remote-toolbar-disconnect");
  assert.ok(stopIdx >= 0 && emitIdx > stopIdx, "disconnect_from_toolbar must stop active session before emitting disconnect event");

  // platform.ts disconnect listener payload must include device_id, device_name?, and session_id?
  const subFnMatch = platformTs.match(
    /export async function subscribeDesktopRemoteToolbarDisconnect[\s\S]*?\n\}/
  );
  assert.ok(subFnMatch, "platform.ts must export subscribeDesktopRemoteToolbarDisconnect");
  assert.ok(subFnMatch[0].includes("device_id"), "disconnect payload must include device_id");
  assert.ok(subFnMatch[0].includes("device_name?: string"), "disconnect payload must include device_name?: string");
  assert.ok(subFnMatch[0].includes("session_id?: string"), "disconnect payload must include session_id?: string");

  // Dragging must use GetCursorPos-based 3-step command sequence and hover debounce
  assert.ok(overlayTsx.includes('"desktop_remote_begin_drag"'));
  assert.ok(overlayTsx.includes('"desktop_remote_drag_tick"'));
  assert.ok(overlayTsx.includes('"desktop_remote_end_drag"'));
  assert.ok(overlayTsx.includes("HOVER_EXPAND_DEBOUNCE_MS"));
});

test("window_chrome.rs enforces anti-white-flash builder config, non-focus-stealing drag, and borderless fullscreen normalization", () => {
  const chromeRs = readRepoFile("src-tauri/src/desktop_remote/window_chrome.rs");
  const launcherRs = readRepoFile("src-tauri/src/desktop_remote/launcher.rs");

  assert.ok(
    chromeRs.includes(".background_color(tauri::window::Color(0, 0, 0, 0))"),
    "window_chrome.rs must set transparent background_color on toolbar WebviewWindowBuilder"
  );
  assert.ok(
    chromeRs.includes(".no_redirection_bitmap(true)"),
    "window_chrome.rs must enable no_redirection_bitmap(true) on Windows toolbar WebviewWindowBuilder"
  );
  assert.ok(
    chromeRs.includes("transparentOverlay='true'"),
    "window_chrome.rs initialization_script must eagerly set data-transparent-overlay"
  );
  assert.ok(
    chromeRs.includes("toolbar_ready"),
    "window_chrome.rs must gate initial SWP_SHOWWINDOW on toolbar_ready (with fallback)"
  );
  assert.ok(
    chromeRs.includes("SendMessageTimeoutW") && chromeRs.includes("SMTO_ABORTIFHUNG"),
    "window_chrome.rs must use SendMessageTimeoutW + SMTO_ABORTIFHUNG for cross-process WM_SETICON"
  );
  assert.ok(
    chromeRs.includes("SWP_ASYNCWINDOWPOS"),
    "window_chrome.rs must pass SWP_ASYNCWINDOWPOS on cross-process SetWindowPos calls"
  );

  // Neither move_window nor drag_tick may call return_focus_to_moonlight_if_toolbar_focused mid-drag
  const moveWindowMatch = chromeRs.match(/pub fn move_window[\s\S]*?\n    \}\n\n    \/\/\/ Starts/);
  assert.ok(moveWindowMatch, "window_chrome.rs must define move_window");
  assert.ok(
    !moveWindowMatch[0].includes("return_focus_to_moonlight_if_toolbar_focused"),
    "move_window must not steal/bounce foreground focus mid-drag"
  );

  const dragTickMatch = chromeRs.match(/pub fn drag_tick[\s\S]*?\n    \}\n\n    \/\/\/ Finishes/);
  assert.ok(dragTickMatch, "window_chrome.rs must define drag_tick");
  assert.ok(
    !dragTickMatch[0].includes("return_focus_to_moonlight_if_toolbar_focused"),
    "drag_tick must not call SetForegroundWindow / focus return mid-drag"
  );

  // Exclusive fullscreen must normalize to borderless
  const normModeMatch = launcherRs.match(/pub fn normalize_window_mode[\s\S]*?\n\}/);
  assert.ok(normModeMatch, "launcher.rs must define normalize_window_mode");
  assert.ok(
    normModeMatch[0].includes('"fullscreen" | "borderless" => "borderless"'),
    "normalize_window_mode must map fullscreen to borderless"
  );
});
