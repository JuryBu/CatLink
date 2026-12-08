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
    "desktop_remote_notify_clipboard",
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

function extractRustFnBody(source: string, fnSignaturePrefix: string): string {
  const startIdx = source.indexOf(fnSignaturePrefix);
  assert.ok(startIdx >= 0, `expected function "${fnSignaturePrefix}"`);
  const braceStart = source.indexOf("{", startIdx);
  assert.ok(braceStart >= 0, `expected opening brace for "${fnSignaturePrefix}"`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(startIdx, i + 1);
    }
  }
  assert.fail(`unclosed brace for "${fnSignaturePrefix}"`);
}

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
  const moveWindowBody = extractRustFnBody(chromeRs, "pub fn move_window");
  assert.ok(
    !moveWindowBody.includes("return_focus_to_moonlight_if_toolbar_focused"),
    "move_window must not steal/bounce foreground focus mid-drag"
  );

  const dragTickBody = extractRustFnBody(chromeRs, "pub fn drag_tick");
  assert.ok(
    !dragTickBody.includes("return_focus_to_moonlight_if_toolbar_focused"),
    "drag_tick must not call SetForegroundWindow / focus return mid-drag"
  );

  // Cross-thread deadlock guard (R1 B-P0-1): toolbar hide & position must be async
  const hideToolbarBody = extractRustFnBody(chromeRs, "pub fn hide_toolbar");
  assert.ok(
    hideToolbarBody.includes("ShowWindowAsync"),
    "hide_toolbar must use ShowWindowAsync to avoid cross-thread UI deadlock"
  );
  const posToolbarBody = extractRustFnBody(chromeRs, "pub fn position_toolbar_noactivate");
  assert.ok(
    posToolbarBody.includes("SWP_ASYNCWINDOWPOS"),
    "position_toolbar_noactivate must pass SWP_ASYNCWINDOWPOS"
  );

  // Exclusive fullscreen must normalize to borderless
  const normModeBody = extractRustFnBody(launcherRs, "pub fn normalize_window_mode");
  assert.ok(
    normModeBody.includes('"fullscreen" | "borderless" => "borderless"'),
    "normalize_window_mode must map fullscreen to borderless"
  );
});

test("v0.5.1 desktop remote wires 8-edge transparent resize handles, bidirectional image/text clipboard sync, and native 30s heartbeat", () => {
  const modRs = readRepoFile("src-tauri/src/desktop_remote/mod.rs");
  const chromeRs = readRepoFile("src-tauri/src/desktop_remote/window_chrome.rs");
  const resizeRs = readRepoFile("src-tauri/src/desktop_remote/resize_handles.rs");
  const clipRs = readRepoFile("src-tauri/src/desktop_remote/clipboard_sync.rs");
  const launcherRs = readRepoFile("src-tauri/src/desktop_remote/launcher.rs");
  const appTsx = readRepoFile("ui/src/App.tsx");

  // Module declarations
  assert.ok(modRs.includes("mod resize_handles;"), "mod.rs must declare resize_handles");
  assert.ok(modRs.includes("mod clipboard_sync;"), "mod.rs must declare clipboard_sync");

  // 8-edge transparent Win32 resize handles wired into window_chrome lifecycle with deadlock-free shutdown
  assert.ok(resizeRs.includes("LWA_ALPHA"), "resize_handles.rs must set alpha=1 layered window hit zone");
  assert.ok(resizeRs.includes("WS_EX_NOACTIVATE"), "resize_handles.rs must be non-activating");
  assert.ok(resizeRs.includes("compute_top_handle_pill_exclusion"), "resize_handles.rs must carve top capsule exclusion");
  assert.ok(resizeRs.includes("compute_scaled_min_size"), "resize_handles.rs must scale min width by DPI");
  const shutdownBody = extractRustFnBody(resizeRs, "fn perform_shutdown_on_thread");
  assert.ok(
    !shutdownBody.includes("finish_active_drag("),
    "perform_shutdown_on_thread must not invoke full finish_active_drag (prevents cross-thread join deadlock)"
  );
  // Zero-TDR guard (v0.5.2): handle_mouse_move must ONLY update lightweight preview outline, NEVER call SetWindowPos on Moonlight mid-drag
  const mouseMoveBody = extractRustFnBody(resizeRs, "fn handle_mouse_move");
  assert.ok(
    !mouseMoveBody.includes("SetWindowPos("),
    "handle_mouse_move must NOT call SetWindowPos on Moonlight mid-drag (causes GPU driver TDR 0x141)"
  );
  assert.ok(
    mouseMoveBody.includes("show_preview_outline("),
    "handle_mouse_move must update the lightweight rubber-band preview outline"
  );
  assert.ok(
    resizeRs.includes("finalize_committed_resize_rect") && resizeRs.includes("should_lock_aspect_for_edge"),
    "resize_handles.rs must commit even-aligned DXGI-safe rect on mouse-up and default corners to aspect lock"
  );
  const overlayTsx = readRepoFile("ui/src/components/RemoteToolbarOverlay.tsx");
  assert.ok(
    overlayTsx.includes("handleCollapsedPointerDown") && overlayTsx.includes("COLLAPSED_DRAG_THRESHOLD_PX"),
    "RemoteToolbarOverlay must support direct window drag right from the collapsed top capsule handle"
  );
  assert.ok(chromeRs.includes("ResizeHandlesController::spawn"), "window_chrome.rs must spawn ResizeHandlesController");
  assert.ok(chromeRs.includes("ctrl.shutdown()"), "window_chrome.rs must deterministically shutdown resize handles");
  assert.ok(chromeRs.includes("resolve_tracked_fullscreen_and_maximized"), "window_chrome.rs must distinguish free resize to work area from explicit maximize");

  // Bidirectional text + PNG/DIB clipboard sync contract with Bridge v1.7.7 (6s fallback + 16MP cap + terminal 404/413 guard)
  assert.ok(clipRs.includes("/api/v1/remote/clipboard/image"), "clipboard_sync.rs must use binary PNG image endpoint");
  assert.ok(clipRs.includes("catlink_desktop"), "clipboard_sync.rs must tag origin_device_id=catlink_desktop");
  assert.ok(clipRs.includes("Duration::from_millis(6_000)"), "clipboard_sync.rs fallback poll interval must be widened to 6000ms");
  assert.ok(clipRs.includes("is_terminal_remote_image_http_status"), "clipboard_sync.rs must guard 404/413 terminal errors from infinite retry");
  assert.ok(clipRs.includes("is_meaningful_clipboard_text"), "clipboard_sync.rs must filter U+FFFC placeholder text");
  assert.ok(clipRs.includes("dib_bytes_to_png") && clipRs.includes("png_bytes_to_dib32"), "clipboard_sync.rs must handle pure-Rust DIB/PNG conversion");
  assert.ok(clipRs.includes("ClipboardLoopGuard"), "clipboard_sync.rs must enforce hash/seq anti-loop guard");

  // Native Rust 30s remote heartbeat + bounded stderr tail capture tied to Moonlight lifecycle & frontend anti-cancel guard
  assert.ok(launcherRs.includes("spawn_remote_heartbeat_task"), "launcher.rs must spawn native Tokio 30s heartbeat");
  assert.ok(launcherRs.includes("spawn_clipboard_sync_task"), "launcher.rs must spawn native clipboard sync task");
  assert.ok(launcherRs.includes("drain_reader_tail_bounded"), "launcher.rs must capture bounded Moonlight stderr tail");
  assert.ok(launcherRs.includes("/api/v1/remote/signal"), "launcher.rs heartbeat must target /api/v1/remote/signal");
  assert.ok(appTsx.includes("remote_clipboard"), "App.tsx must forward WS remote_clipboard to desktop_remote_notify_clipboard");
  assert.ok(appTsx.includes("desktopRemoteRunningRef"), "App.tsx must guard warmup cancel against active desktop remote sessions");
  assert.ok(appTsx.includes("remoteLaunchingDeviceIdRef"), "App.tsx must scope active remote launch guard to target deviceId");
});
