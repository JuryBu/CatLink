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

  assert.ok(platformCmds.size >= 6, `expected >= 6 desktop_remote_* commands in platform.ts, got ${platformCmds.size}`);
  assert.ok(overlayCmds.size >= 10, `expected >= 10 desktop_remote_* commands in RemoteToolbarOverlay.tsx, got ${overlayCmds.size}`);

  // Core commands required by v0.5.0+ desktop remote chrome, toolbar & Stage 1 privacy contract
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
    "desktop_remote_toggle_privacy",
    "desktop_remote_sync_privacy",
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

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depthAngle = 0;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "<") depthAngle += 1;
    else if (ch === ">") depthAngle = Math.max(0, depthAngle - 1);
    else if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBracket += 1;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (
      ch === "," &&
      depthAngle === 0 &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0
    ) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  const tail = input.slice(start);
  if (tail.trim()) parts.push(tail);
  return parts;
}

function extractRustCommandJsArgNames(modRs: string, cmdName: string): string[] {
  const re = new RegExp(
    `#\\[tauri::command\\]\\s+pub\\s+(?:async\\s+)?fn\\s+${cmdName}(?:<[^>]*>)?\\s*\\(([\\s\\S]*?)\\)\\s*(?:->|\\{)`
  );
  const match = modRs.match(re);
  assert.ok(match, `expected #[tauri::command] ${cmdName} in desktop_remote/mod.rs`);
  const args: string[] = [];
  for (const rawParam of splitTopLevelCommas(match[1])) {
    const trimmed = rawParam.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(":");
    assert.ok(colonIdx > 0, `unexpected Rust param "${trimmed}" in ${cmdName}`);
    const name = trimmed.slice(0, colonIdx).trim();
    const ty = trimmed.slice(colonIdx + 1).trim();
    if (/^(?:tauri::)?(?:AppHandle|State|Window|WebviewWindow)\b/.test(ty)) {
      continue;
    }
    args.push(name);
  }
  return args;
}

function extractJsInvokeObjectKeys(source: string, cmdName: string): string[] {
  const re = new RegExp(
    `\\b(?:tauriInvoke|invokeToolbarCommand|invoke)\\s*(?:<[^>()]*>)?\\s*\\(\\s*["']${cmdName}["']\\s*,\\s*\\{`
  );
  const match = re.exec(source);
  assert.ok(match, `expected JS invoke call with object payload for ${cmdName}`);
  const braceStart = match.index + match[0].length - 1;
  let depth = 0;
  let braceEnd = -1;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        braceEnd = i;
        break;
      }
    }
  }
  assert.ok(braceEnd > braceStart, `unclosed JS invoke object literal for ${cmdName}`);
  const body = source.slice(braceStart + 1, braceEnd);
  const keys: string[] = [];
  for (const entry of splitTopLevelCommas(body)) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const keyMatch = trimmed.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::|$)/);
    assert.ok(keyMatch, `unable to parse JS invoke key from "${trimmed}" in ${cmdName}`);
    keys.push(keyMatch[1]);
  }
  return keys;
}

function isTestSourcePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized);
  const lowerBase = base.toLowerCase();
  if (
    lowerBase.includes(".test.") ||
    lowerBase.includes(".spec.") ||
    lowerBase.endsWith("_test.rs") ||
    base.endsWith("Test.java") ||
    base.endsWith("Test.kt")
  ) {
    return true;
  }
  const segments = normalized.split("/");
  return segments.some((seg) => seg === "__tests__" || seg === "test" || seg === "androidTest");
}

test("Stage 1 desktop privacy screen control contract and cloud-array wording cleanup", () => {
  const libRs = readRepoFile("src-tauri/src/lib.rs");
  const modRs = readRepoFile("src-tauri/src/desktop_remote/mod.rs");
  const chromeRs = readRepoFile("src-tauri/src/desktop_remote/window_chrome.rs");
  const launcherRs = readRepoFile("src-tauri/src/desktop_remote/launcher.rs");
  const resizeRs = readRepoFile("src-tauri/src/desktop_remote/resize_handles.rs");
  const platformTs = readRepoFile("ui/src/api/platform.ts");
  const overlayTsx = readRepoFile("ui/src/components/RemoteToolbarOverlay.tsx");

  const registered = extractRegisteredDesktopRemoteCommands(libRs);
  const defined = extractDefinedRustCommands(modRs);

  // Privacy toggle & sync commands must be defined in mod.rs and registered in lib.rs
  for (const cmd of ["desktop_remote_toggle_privacy", "desktop_remote_sync_privacy"]) {
    assert.ok(defined.has(cmd), `mod.rs must define #[tauri::command] ${cmd}`);
    assert.ok(registered.has(cmd), `lib.rs generate_handler![] must register ${cmd}`);
  }

  // JS camelCase <-> Rust snake_case argument contract for privacy Tauri commands
  const syncRustArgs = extractRustCommandJsArgNames(modRs, "desktop_remote_sync_privacy");
  const syncJsKeys = extractJsInvokeObjectKeys(platformTs, "desktop_remote_sync_privacy");
  assert.deepEqual(
    [...syncJsKeys].sort(),
    syncRustArgs.map(snakeToCamel).sort(),
    "platform.ts desktop_remote_sync_privacy camelCase keys must match mod.rs snake_case params"
  );

  const toggleRustArgs = extractRustCommandJsArgNames(modRs, "desktop_remote_toggle_privacy");
  const toggleJsKeys = extractJsInvokeObjectKeys(overlayTsx, "desktop_remote_toggle_privacy");
  assert.deepEqual(
    [...toggleJsKeys].sort(),
    toggleRustArgs.map(snakeToCamel).sort(),
    "RemoteToolbarOverlay.tsx desktop_remote_toggle_privacy keys must match mod.rs params"
  );

  // LaunchSpec & ToolbarState carry privacy metadata & recommended_app_name with serde defaults
  assert.ok(modRs.includes("pub privacy_supported: bool"), "mod.rs LaunchSpec must include privacy_supported");
  assert.ok(modRs.includes("pub privacy_active: bool"), "mod.rs LaunchSpec must include privacy_active");
  assert.ok(modRs.includes("pub privacy_mode: String"), "mod.rs LaunchSpec must include privacy_mode");
  assert.ok(modRs.includes("pub privacy_warning: Option<String>"), "mod.rs LaunchSpec must include privacy_warning");
  assert.ok(
    modRs.includes("pub recommended_app_name: Option<String>"),
    "mod.rs LaunchSpec must include recommended_app_name"
  );

  assert.ok(
    chromeRs.includes("pub const TOOLBAR_EXPANDED_LOGICAL_W: f64 = 480.0;"),
    "window_chrome.rs must widen TOOLBAR_EXPANDED_LOGICAL_W to 480.0 for the privacy button"
  );
  assert.ok(
    resizeRs.includes("480px logical floating toolbar capsule") && !resizeRs.includes("440px"),
    "resize_handles.rs doc comment must match 480px expanded toolbar width"
  );
  assert.ok(chromeRs.includes("pub privacy_supported: bool"), "window_chrome.rs toolbar state must include privacy_supported");
  assert.ok(chromeRs.includes("pub privacy_active: bool"), "window_chrome.rs toolbar state must include privacy_active");
  assert.ok(chromeRs.includes("pub privacy_mode: String"), "window_chrome.rs toolbar state must include privacy_mode");
  assert.ok(chromeRs.includes("pub privacy_warning: Option<String>"), "window_chrome.rs toolbar state must include privacy_warning");
  assert.ok(chromeRs.includes("pub fn update_privacy_state"), "window_chrome.rs must expose update_privacy_state");
  assert.ok(chromeRs.includes("emit_toolbar_state(app, &next)"), "update_privacy_state must push immediately via emit_toolbar_state");
  const seedMatch = chromeRs.match(/pub struct ToolbarSessionSeed\s*\{[\s\S]*?\}/);
  assert.ok(seedMatch && seedMatch[0].includes("pub privacy_warning: Option<String>"), "ToolbarSessionSeed must pass through privacy_warning");

  // Launcher implements HTTP toggle, WS sync, error_message parsing, recommended_app_name, privacy_seq race guard, and zero false-green fallback
  assert.ok(launcherRs.includes("pub async fn toggle_privacy"), "launcher.rs must implement toggle_privacy");
  assert.ok(launcherRs.includes("pub fn sync_privacy_state"), "launcher.rs must implement sync_privacy_state");
  assert.ok(launcherRs.includes("/api/v1/remote/privacy"), "launcher.rs toggle_privacy must call /api/v1/remote/privacy");
  assert.ok(launcherRs.includes('"desktop-remote-privacy-changed"'), "launcher.rs must emit desktop-remote-privacy-changed to main window");
  assert.ok(launcherRs.includes("目标电脑底座暂不支持隐私黑屏"), "launcher.rs must map 404/405/501 to friendly Chinese unsupported error");
  assert.ok(launcherRs.includes("normalize_privacy_mode_wire"), "launcher.rs must provide normalize_privacy_mode_wire helper");
  assert.ok(launcherRs.includes("parse_privacy_toggle_response"), "launcher.rs must provide parse_privacy_toggle_response helper");
  assert.ok(launcherRs.includes("privacy_seq: Arc<AtomicU64>"), "launcher.rs DesktopRemoteState must guard privacy updates with atomic privacy_seq");
  assert.ok(
    launcherRs.includes("spec.recommended_app_name.as_deref()"),
    "launcher.rs launch_desktop_remote must pass spec.recommended_app_name into select_moonlight_app_name"
  );
  assert.ok(
    launcherRs.includes("privacy_warning: spec.privacy_warning.clone()"),
    "launcher.rs launch_desktop_remote must seed ToolbarSessionSeed with spec.privacy_warning"
  );
  const extractErrBody = extractRustFnBody(launcherRs, "fn extract_gateway_error_message");
  assert.ok(
    extractErrBody.includes('"error_message"') && extractErrBody.includes('"error_code"'),
    "launcher.rs extract_gateway_error_message must prioritize error_message and fall back to error_code"
  );
  const selectAppBody = extractRustFnBody(launcherRs, "pub fn select_moonlight_app_name");
  assert.ok(
    selectAppBody.includes("recommended_app_name") && selectAppBody.includes('"virtual_exclusive"'),
    "launcher.rs select_moonlight_app_name must honor recommended_app_name and virtual_exclusive privacy mode"
  );
  const parseToggleBody = extractRustFnBody(launcherRs, "pub(crate) fn parse_privacy_toggle_response");
  assert.ok(
    !parseToggleBody.includes("unwrap_or(fallback_enabled)") &&
      parseToggleBody.includes("隐私黑屏接口返回空响应") &&
      parseToggleBody.includes("网关未返回有效的隐私黑屏状态"),
    "launcher.rs parse_privacy_toggle_response must reject empty body or missing privacy_active without false-green fallback"
  );
  const togglePrivacyBody = extractRustFnBody(launcherRs, "pub async fn toggle_privacy");
  assert.ok(
    togglePrivacyBody.includes("is_device_not_found_error") &&
      togglePrivacyBody.includes("update_privacy_state(app, false, \"none\", None, Some(false))"),
    "launcher.rs toggle_privacy must exclude DEVICE_NOT_FOUND from unsupported and sync supported=false back to capsule"
  );

  // Floating capsule overlay integrates privacy button, Chinese warning translation, dismissible warning auto-collapse, and accurate tooltips
  assert.ok(overlayTsx.includes('"desktop_remote_toggle_privacy"'), "RemoteToolbarOverlay must invoke desktop_remote_toggle_privacy");
  assert.ok(overlayTsx.includes('"capture_exempt_curtain"'), "RemoteToolbarOverlay must pass capture_exempt_curtain mode");
  assert.ok(overlayTsx.includes('params.get("privacy")'), "RemoteToolbarOverlay preview must support ?privacy= query param");
  assert.ok(overlayTsx.includes('params.get("privacy_warning")'), "RemoteToolbarOverlay preview must support ?privacy_warning= query param");
  assert.ok(overlayTsx.includes('maxWidth: "472px"'), "RemoteToolbarOverlay expanded capsule maxWidth must be widened to 472px");
  assert.ok(overlayTsx.includes("零闪秒切 · 不遮开始菜单/UAC"), "RemoteToolbarOverlay tooltip must clarify curtain mode behavior");
  assert.ok(overlayTsx.includes("EyeOff") && overlayTsx.includes("Eye"), "RemoteToolbarOverlay must render Eye/EyeOff privacy icon");
  assert.ok(
    overlayTsx.includes("formatRemotePrivacyWarning"),
    "RemoteToolbarOverlay must translate raw privacy warning codes via formatRemotePrivacyWarning"
  );
  assert.ok(
    overlayTsx.includes("dismissedWarningText"),
    "RemoteToolbarOverlay must track locally dismissed warning text"
  );
  assert.ok(
    overlayTsx.includes("点击关闭隐私黑屏") &&
      overlayTsx.includes("点击开启隐私黑屏") &&
      !overlayTsx.includes("点击重新开启隐私黑屏"),
    "RemoteToolbarOverlay tooltip must distinguish active close vs inactive open actions"
  );
  const gripDownMatch = overlayTsx.match(/const handleGripPointerDown = useCallback\([\s\S]*?\n  \);/);
  const collapsedDownMatch = overlayTsx.match(/const handleCollapsedPointerDown = useCallback\([\s\S]*?\n  \);/);
  assert.ok(gripDownMatch && !gripDownMatch[0].includes("privacyErrorTimerRef"), "handleGripPointerDown must not clear privacyErrorTimerRef");
  assert.ok(collapsedDownMatch && !collapsedDownMatch[0].includes("privacyErrorTimerRef"), "handleCollapsedPointerDown must not clear privacyErrorTimerRef");

  // Batch 0 regression guard: zero remaining hardcoded "双云" strings across all 3 non-test source trees
  const scanRoots: Array<{ relDir: string; exts: Set<string> }> = [
    { relDir: "ui/src", exts: new Set([".ts", ".tsx", ".js", ".jsx", ".css"]) },
    { relDir: "src-tauri/src", exts: new Set([".rs"]) },
    { relDir: "android/app/src/main/java", exts: new Set([".java", ".kt"]) },
  ];
  const dualCloudHits: string[] = [];
  for (const { relDir, exts } of scanRoots) {
    const absRoot = path.join(REPO_ROOT, relDir);
    assert.ok(fs.existsSync(absRoot), `expected source root ${relDir} to exist`);
    let scannedCount = 0;
    const stack = [absRoot];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
          const rel = path.relative(REPO_ROOT, full);
          if (isTestSourcePath(rel)) continue;
          scannedCount += 1;
          const text = fs.readFileSync(full, "utf8");
          if (text.includes("双云")) {
            dualCloudHits.push(rel);
          }
        }
      }
    }
    assert.ok(scannedCount >= 5, `expected >= 5 non-test source files under ${relDir}, scanned ${scannedCount}`);
  }
  assert.deepEqual(
    dualCloudHits,
    [],
    `ui/src, src-tauri/src, and android/app/src/main/java non-test sources must have zero hardcoded "双云" strings, found: ${dualCloudHits.join(", ")}`
  );
  assert.ok(libRs.includes('"云阵列在线"') && libRs.includes('"● 云阵列在线"'), "lib.rs tray wording must use 云阵列在线");
  assert.ok(launcherRs.includes("正在建立云阵列 443 TLS 1.3 加密远控隧道..."), "launcher.rs tunnel wording must use 云阵列");
});

test("Stage 2 zero-GPU remote terminal lazy chunking, lifecycle guards, version alignment, and zero-WakeLock contract", () => {
  const appTsx = readRepoFile("ui/src/App.tsx");
  const viteConfigTs = readRepoFile("ui/vite.config.ts");
  const termViewTsx = readRepoFile("ui/src/components/RemoteTerminalView.tsx");
  const pkgJson = JSON.parse(readRepoFile("package.json")) as { version: string };
  const tauriConf = JSON.parse(readRepoFile("src-tauri/tauri.conf.json")) as { version: string };
  const otaCompat = JSON.parse(readRepoFile("scripts/ota-compat.json")) as {
    min_android_version_code: number;
    min_desktop_version: string;
  };
  const cargoToml = readRepoFile("Cargo.toml");
  const gradleKts = readRepoFile("android/app/build.gradle.kts");
  const updaterTs = readRepoFile("ui/src/utils/updater.ts");

  // 1. Lazy loading & dedicated vendor-xterm chunk (main bundle stays zero-xterm)
  assert.ok(
    appTsx.includes('lazy(() => import("./components/RemoteTerminalView"))'),
    "App.tsx must lazily import RemoteTerminalView"
  );
  assert.ok(
    !appTsx.includes("@xterm/xterm"),
    "App.tsx must never statically import @xterm/xterm"
  );
  assert.ok(
    viteConfigTs.includes('return "vendor-xterm"'),
    "ui/vite.config.ts must split @xterm/* into vendor-xterm chunk"
  );

  // 2. App.tsx prevents localHost ghost warmup and clears activeTerminalDeviceId on any tab switch
  assert.ok(
    appTsx.includes("partitionDevicesForPlatform") &&
      appTsx.includes("findEffectiveRemoteDevice(remoteSelectableDevices, selectedRemoteDeviceId)"),
    "App.tsx must restrict selectedRemoteDevice to remoteSelectableDevices so desktop localHost never triggers GPU warmup"
  );
  assert.ok(
    appTsx.includes('if (activeTab !== "devices" && activeTerminalDeviceId !== null)'),
    "App.tsx must clear activeTerminalDeviceId whenever leaving the devices tab via any route"
  );

  // 3. RemoteTerminalView R1 hardening guards
  assert.ok(termViewTsx.includes("wsPongTimerRef"), "RemoteTerminalView must enforce WS pong timeout watchdog");
  assert.ok(termViewTsx.includes("mergeOrderedTerminalChunks"), "RemoteTerminalView must deduplicate seq across WS/poll failover");
  assert.ok(termViewTsx.includes("term.paste("), "RemoteTerminalView must use xterm.paste() for Bracketed Paste protection");
  assert.ok(
    termViewTsx.includes("effectivePlatform !== \"android\""),
    "RemoteTerminalView must skip guaranteed-401 local bridge WS handshake on Android"
  );
  assert.ok(
    termViewTsx.includes("isFatalTerminalWsErrorCode"),
    "RemoteTerminalView must terminate fatal WS error frames without blind poll fallback"
  );

  // 4. Unified version alignment across all manifests + native versionCode gate check
  const expectedVer = pkgJson.version;
  assert.equal(tauriConf.version, expectedVer, "tauri.conf.json version must match package.json");
  assert.equal(otaCompat.min_desktop_version, expectedVer, "ota-compat.json min_desktop_version must match package.json");
  assert.ok(cargoToml.includes(`version = "${expectedVer}"`), "Cargo.toml workspace version must match package.json");
  assert.ok(gradleKts.includes(`versionName = "${expectedVer}"`), "build.gradle.kts versionName must match package.json");
  assert.ok(
    updaterTs.includes(`APP_FALLBACK_VERSION = "${expectedVer}"`),
    "updater.ts APP_FALLBACK_VERSION must match package.json"
  );
  const gradleVcMatch = gradleKts.match(/versionCode\s*=\s*(\d+)/);
  assert.ok(gradleVcMatch, "build.gradle.kts must declare versionCode");
  const gradleVersionCode = Number(gradleVcMatch[1]);
  assert.ok(
    otaCompat.min_android_version_code >= 27 && otaCompat.min_android_version_code <= gradleVersionCode,
    `min_android_version_code (${otaCompat.min_android_version_code}) must stay >= 27 (native probe/ADB/multi-tap floor) and <= build.gradle.kts versionCode (${gradleVersionCode})`
  );

  // 5. Strict 0 WAKE_LOCK across Android main source & manifest
  const androidMainRoot = path.join(REPO_ROOT, "android/app/src/main");
  const wakeLockHits: string[] = [];
  const walk = [androidMainRoot];
  while (walk.length > 0) {
    const dir = walk.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "assets" || entry.name === "moonlight") continue;
        walk.push(full);
      } else if (entry.isFile() && /\.(kt|java|xml)$/i.test(entry.name)) {
        const content = fs.readFileSync(full, "utf8");
        if (/WAKE_LOCK|newWakeLock|PowerManager\.WakeLock/i.test(content)) {
          wakeLockHits.push(path.relative(REPO_ROOT, full));
        }
      }
    }
  }
  assert.deepEqual(wakeLockHits, [], `Android main sources must contain 0 WakeLock references, found: ${wakeLockHits.join(", ")}`);
});

test("Stage 3 phone read-only diagnostic probe & popup-authorized cross-cloud wireless ADB contract", () => {
  const cloud5gKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/CloudRelay5gTransport.kt");
  const pushSvcKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/RelayPushService.kt");
  const pinnedTlsKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/PinnedTlsClient.kt");
  const mainActKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/MainActivity.kt");
  const tunnelProtoKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/remote/RemoteTunnelProtocol.kt");
  const adbTunnelKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/adb/AdbReverseRelayTunnel.kt");
  const adbMgrKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/adb/AdbAuthorizationManager.kt");
  const probeKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/diag/PhoneDiagnosticProbe.kt");
  const appTsx = readRepoFile("ui/src/App.tsx");

  // 1. 5G control-frame handlers with strict sync_proof_v2 verification
  assert.ok(cloud5gKt.includes('"catlink_phone_diag_request"') && cloud5gKt.includes("verifyDiagRequestProof"));
  assert.ok(cloud5gKt.includes('"catlink_adb_auth_request"') && cloud5gKt.includes("verifyAuthRequestProof"));
  assert.ok(cloud5gKt.includes('"catlink_adb_revoked"') && cloud5gKt.includes("verifyRevokedProof"));

  // 2. RelayPushService handles realtime events & deterministic shutdown cleanup
  assert.ok(pushSvcKt.includes('evType == "phone_diag_request"'));
  assert.ok(pushSvcKt.includes('evType == "adb_auth_request"'));
  assert.ok(pushSvcKt.includes('evType == "adb_revoked"'));
  assert.ok(pushSvcKt.includes("AdbAuthorizationManager.shutdownAll(this)"));

  // 3. PinnedTlsClient 5G RPC timeout covers /adb/respond pairing + auto-pair window & /adb/upgrade-to-pair
  assert.ok(pinnedTlsKt.includes('pathOnly.endsWith("/adb/respond") -> 50_000L'));
  assert.ok(pinnedTlsKt.includes('pathOnly.endsWith("/adb/upgrade-to-pair")'));
  assert.ok(pinnedTlsKt.includes('pathOnly.endsWith("/terminal/poll")'));

  // 4. Reverse ADB tunnel supports host role and restricts forwarding strictly to 127.0.0.1 allowlisted ports
  assert.ok(tunnelProtoKt.includes("fun buildRoleHandshakeBytes("));
  assert.ok(adbTunnelKt.includes('buildRoleHandshakeBytes("host"'));
  assert.ok(adbTunnelKt.includes("127.0.0.1") && adbTunnelKt.includes("allowedPorts"));
  assert.ok(adbMgrKt.includes("PENDING_APPROVAL") && adbMgrKt.includes("verifyAuthRequestProof"));
  assert.ok(adbMgrKt.includes("ACTION_ADB_SUBMIT_PAIR_CODE") && adbMgrKt.includes("armPairAssist"));
  assert.ok(adbMgrKt.includes("upgradeActiveSessionToPairAsync") && adbMgrKt.includes("/api/v1/adb/upgrade-to-pair"));
  assert.ok(pushSvcKt.includes("ACTION_ADB_SUBMIT_PAIR_CODE") && pushSvcKt.includes("RemoteInput.getResultsFromIntent"));
  assert.ok(probeKt.includes("catlink_phone_diag_request") && probeKt.includes("/api/v1/diagnostics/client-logs"));

  // 5. MainActivity JS bridge & App.tsx UI surfaces wired
  assert.ok(mainActKt.includes("fun approveWirelessAdb(") && mainActKt.includes("fun revokeWirelessAdb("));
  assert.ok(mainActKt.includes("fun startWirelessAdbPairAssist(") && mainActKt.includes("fun upgradeWirelessAdbToPair("));
  assert.ok(appTsx.includes("<AdbAuthModal") && appTsx.includes("<AdbActiveBanner"));
});

test("v0.5.11 desktop smooth compositing, MPO preservation, idle animation pause, and offline KaTeX bundle guards", () => {
  const launcherRs = readRepoFile("src-tauri/src/desktop_remote/launcher.rs");
  const chromeRs = readRepoFile("src-tauri/src/desktop_remote/window_chrome.rs");
  const overlayTsx = readRepoFile("ui/src/components/RemoteToolbarOverlay.tsx");
  const themeCss = readRepoFile("ui/src/styles/theme.css");
  const appTsx = readRepoFile("ui/src/App.tsx");
  const viteConfigTs = readRepoFile("ui/vite.config.ts");
  const katexLoaderTs = readRepoFile("ui/src/utils/katexLoader.ts");

  // 1. Windowed Moonlight disables double-VSync/frame-pacing stalls on Windows DWM
  const streamArgsBody = extractRustFnBody(launcherRs, "pub fn build_moonlight_stream_args_with_profile");
  assert.ok(
    streamArgsBody.includes('display_mode_flag == "windowed"') &&
      streamArgsBody.includes('"--no-vsync"') &&
      streamArgsBody.includes('"--no-frame-pacing"'),
    "launcher.rs must pass --no-vsync and --no-frame-pacing in windowed mode"
  );

  // 2. window_chrome.rs preserves Win10 MPO/Direct Flip: no GDI SetWindowRgn clipping, border-proximity handles, OnceLock DPI cache
  assert.ok(!chromeRs.includes("SetWindowRgn("), "window_chrome.rs must not clip D3D11 Moonlight window via GDI SetWindowRgn");
  assert.ok(chromeRs.includes("pub fn is_cursor_near_resize_border"), "window_chrome.rs must gate layered resize handles on cursor border proximity");
  assert.ok(chromeRs.includes("OnceLock"), "window_chrome.rs must cache GetDpiForWindow via OnceLock");
  assert.ok(chromeRs.includes("select_tracking_interval_ms"), "window_chrome.rs must adapt poll interval between foreground (60ms) and unfocused (200ms)");

  // 3. Floating toolbar overlay runs at 0fps idle (no infinite keyframe pulse, no cross-process backdropFilter)
  assert.ok(!overlayTsx.includes("catlinkRemotePulse"), "RemoteToolbarOverlay must not run an infinite pulse animation");
  assert.ok(!overlayTsx.includes("backdropFilter"), "RemoteToolbarOverlay must not apply redundant cross-process backdropFilter");

  // 4. Main window drops idle GPU/renderer burn when hidden/blurred or streaming remote desktop
  assert.ok(themeCss.includes('data-window-blurred="true"') && themeCss.includes('data-remote-active="true"'));
  assert.ok(!themeCss.includes("will-change: transform, opacity;"), "theme.css must not pin permanent will-change layers on every bubble");
  assert.ok(appTsx.includes("data-window-blurred") && appTsx.includes("data-remote-active"));

  // 5. Offline KaTeX splits into lazy vendor-katex chunk with woff2-only fonts and trust: false
  assert.ok(viteConfigTs.includes('return "vendor-katex"') && viteConfigTs.includes("katexWoff2OnlyPlugin"));
  assert.ok(katexLoaderTs.includes("trust: false") && katexLoaderTs.includes("throwOnError: false"));
});

test("v0.5.12 Android system share target (ShareIngressActivity trampoline, anti-confused-deputy, generation ordering), theme-safe modal, and zero-WakeLock contract", () => {
  const manifestXml = readRepoFile("android/app/src/main/AndroidManifest.xml");
  const shareMgrKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/IncomingShareManager.kt");
  const shareIngressKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/ShareIngressActivity.kt");
  const mainActKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/MainActivity.kt");
  const adbTunnelKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/adb/AdbReverseRelayTunnel.kt");
  const shareModalTsx = readRepoFile("ui/src/components/ShareTargetModal.tsx");
  const appTsx = readRepoFile("ui/src/App.tsx");

  assert.ok(!manifestXml.includes("WAKE_LOCK"), "AndroidManifest must maintain zero WAKE_LOCK");
  assert.ok(
    manifestXml.includes('android:name=".files.ShareIngressActivity"') &&
      manifestXml.includes('android:noHistory="true"') &&
      manifestXml.includes('android:excludeFromRecents="true"') &&
      manifestXml.includes("android.intent.action.SEND") &&
      manifestXml.includes("android.intent.action.SEND_MULTIPLE"),
    "AndroidManifest must route ACTION_SEND/MULTIPLE through translucent noHistory ShareIngressActivity"
  );
  assert.ok(
    shareIngressKt.includes("IncomingShareManager.handleIncomingIntent") &&
      shareIngressKt.includes("FLAG_ACTIVITY_NEW_TASK") &&
      shareIngressKt.includes("FLAG_ACTIVITY_SINGLE_TOP"),
    "ShareIngressActivity must capture URI grant synchronously and launch single MainActivity task"
  );
  assert.ok(
    shareMgrKt.includes('== "content"') &&
      shareMgrKt.includes("isOwnPackageAuthority(") &&
      shareMgrKt.includes("shareGeneration = AtomicLong(0L)") &&
      shareMgrKt.includes("MAX_SINGLE_FILE_BYTES = 4L * 1024L * 1024L * 1024L") &&
      shareMgrKt.includes("MAX_BATCH_TOTAL_BYTES = 4L * 1024L * 1024L * 1024L") &&
      shareMgrKt.includes("MIN_FREE_STORAGE_RESERVE_BYTES = 256L * 1024L * 1024L") &&
      shareMgrKt.includes("FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY") &&
      shareMgrKt.includes("buildNotFoundResponse()"),
    "IncomingShareManager must enforce content://, own-package provider block, generation guard, 4 GiB / 256 MiB reserve caps, and 404 fallback"
  );
  assert.ok(
    mainActKt.includes("EXTRA_FROM_SHARE_INGRESS") &&
      mainActKt.includes("fun getPendingShareJson()") &&
      mainActKt.includes("fun consumePendingShare("),
    "MainActivity must wire ShareIngressActivity replay and JS bridge"
  );
  assert.ok(
    adbTunnelKt.includes("Local ADB connect 127.0.0.1:") &&
      adbTunnelKt.includes("AtomicLong(0L)"),
    "AdbReverseRelayTunnel must atomically rate-limit local loopback connect failure logs"
  );
  assert.ok(
    !shareModalTsx.includes("--surface-solid") &&
      shareModalTsx.includes("var(--surface-elevated-rgb)") &&
      shareModalTsx.includes("registerCatLinkBackHandler"),
    "ShareTargetModal must use real theme surface tokens (readable in light/dark themes) and register Android back handler"
  );
  assert.ok(
    appTsx.includes("<ShareTargetModal") &&
      appTsx.includes('ev.type === "incoming_share"') &&
      appTsx.includes("fetchSingleSharedFileAsBrowserFile") &&
      appTsx.includes("immediate: true"),
    "App.tsx must stream share files one-by-one, skip burst merge on direct share, and consume strictly by batchId"
  );
});

test("v0.5.13 Android Open-With content:// receiver (no web URL hijack), anti-self-loop chooser, and full in-app forwarding contract", () => {
  const manifestXml = readRepoFile("android/app/src/main/AndroidManifest.xml");
  const attachMgrKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/CatLinkAttachmentManager.kt");
  const viewerKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/AttachmentViewerActivity.kt");
  const shareMgrKt = readRepoFile("android/app/src/main/java/io/github/jurybu/catlink/files/IncomingShareManager.kt");
  const shareModalTsx = readRepoFile("ui/src/components/ShareTargetModal.tsx");
  const bubbleTsx = readRepoFile("ui/src/components/MessageBubble.tsx");
  const fileSheetTsx = readRepoFile("ui/src/components/FileActionSheet.tsx");
  const fileModalTsx = readRepoFile("ui/src/components/FileAttachmentModal.tsx");
  const lightboxTsx = readRepoFile("ui/src/components/ImageLightboxModal.tsx");
  const chatViewTsx = readRepoFile("ui/src/components/ChatView.tsx");
  const appTsx = readRepoFile("ui/src/App.tsx");
  const buildGradle = readRepoFile("android/app/build.gradle.kts");

  assert.ok(!manifestXml.includes("WAKE_LOCK"), "AndroidManifest must stay strictly 0 WAKE_LOCK");
  assert.ok(
    manifestXml.includes('android:name=".files.OpenInCatLinkAlias"') &&
      manifestXml.includes('android:targetActivity=".files.ShareIngressActivity"') &&
      manifestXml.includes("android.intent.action.VIEW") &&
      manifestXml.includes("android.intent.category.BROWSABLE") &&
      manifestXml.includes('android:scheme="content"'),
    "AndroidManifest must register OpenInCatLinkAlias for content:// ACTION_VIEW with BROWSABLE (QQ/WeChat Open-With)"
  );
  // Ensure OpenInCatLinkAlias does not hijack http/https web links
  const aliasStart = manifestXml.indexOf(".files.OpenInCatLinkAlias");
  const aliasEnd = manifestXml.indexOf("</activity-alias>", aliasStart);
  const aliasBlock = aliasStart >= 0 && aliasEnd > aliasStart ? manifestXml.slice(aliasStart, aliasEnd) : "";
  assert.ok(
    aliasBlock.length > 0 &&
      !aliasBlock.includes('scheme="http"') &&
      !aliasBlock.includes('scheme="https"') &&
      !aliasBlock.includes('scheme="file"'),
    "OpenInCatLinkAlias must never register http/https/file schemes"
  );
  assert.ok(
    attachMgrKt.includes("EXTRA_EXCLUDE_COMPONENTS") &&
      attachMgrKt.includes("OpenInCatLinkAlias") &&
      attachMgrKt.includes("ShareIngressActivity") &&
      attachMgrKt.includes("info.activityInfo?.packageName != appCtx.packageName") &&
      attachMgrKt.includes("shareInlineDataImageAsync"),
    "CatLinkAttachmentManager must exclude CatLink self-targets in both */* fallback probe and chooser, and support inline data:image external share"
  );
  assert.ok(
    viewerKt.includes("triggerInAppForward") &&
      viewerKt.includes("stageInAppForwardFromViewer") &&
      viewerKt.includes("activeEntityInUi") &&
      shareMgrKt.includes("fun stageInAppForwardFromViewer") &&
      shareMgrKt.includes("sourceEntityId"),
    "AttachmentViewerActivity must provide in-app forwarding with sourceEntityId via IncomingShareManager"
  );
  assert.ok(
    shareModalTsx.includes('payload.mode === "forward"') &&
      shareModalTsx.includes("pickDefaultShareTargetEntityId") &&
      shareModalTsx.includes("resolvePreviewUrl"),
    "ShareTargetModal must support forward mode, skip source entity by default, and resolve authenticated thumbnails"
  );
  assert.ok(
    bubbleTsx.includes("onForwardMessage") &&
      bubbleTsx.includes("onForwardImage") &&
      bubbleTsx.includes("onShareImageExternal") &&
      fileSheetTsx.includes("onForwardInApp") &&
      fileModalTsx.includes("onForwardInApp") &&
      lightboxTsx.includes("onForwardImage") &&
      lightboxTsx.includes("onShareImageExternal") &&
      chatViewTsx.includes("onOpenInAppForward") &&
      chatViewTsx.includes("handleShareImageExternal"),
    "All in-app forwarding & external image sharing entry points (bubble, image menu, file sheet, file preview modal, lightbox) must be wired"
  );
  const platformTs = readRepoFile("ui/src/api/platform.ts");
  const convListTsx = readRepoFile("ui/src/components/ConversationList.tsx");
  assert.ok(
    platformTs.includes("decodeSafeDataImageToFile") &&
      appTsx.includes("handleOpenInAppForward") &&
      appTsx.includes("GatewayHttpError") &&
      appTsx.includes("UPLOADED_FILE_NOT_FOUND") &&
      appTsx.includes("skipBurstFlush: true") &&
      appTsx.includes('source_scope !== "transfer"'),
    "App.tsx & platform.ts must decode data:image without violating Tauri CSP, detect GatewayHttpError UPLOADED_FILE_NOT_FOUND, isolate transfer tombstones, and skip burst flush"
  );
  assert.ok(
    convListTsx.includes("getConversationListDisplayTimestamp") &&
      convListTsx.includes("compareConversationListByRecency"),
    "ConversationList must display and sort by real chat last_message_at_ms instead of IDE background heartbeat"
  );
  assert.ok(
    buildGradle.includes("org.bouncycastle:bcutil-jdk18on:1.80") &&
      buildGradle.includes("resolutionStrategy.eachDependency"),
    "build.gradle.kts must pin BouncyCastle 1.80 via eachDependency to prevent Maven Central dynamic-range 429 failures"
  );
});
