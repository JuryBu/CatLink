import type { MainNavTab } from "../components/NavRail";

/**
 * Captures where the user entered a chat (or scoped chat search) from on mobile,
 * so pressing Back returns them to their true origin instead of unconditionally
 * dropping them onto the Messages list.
 */
export interface ChatReturnOrigin {
  tab: MainNavTab;
  inAssistantView?: boolean;
  inArchivedView?: boolean;
  selectedRemoteDeviceId?: string | null;
  restoreChatEntityId?: string | null;
}

export interface ChatReturnResolution {
  nextTab: MainNavTab;
  nextMobileInChat: boolean;
  nextInAssistantView: boolean;
  nextInArchivedView: boolean;
  nextSelectedRemoteDeviceId?: string | null;
}

export interface DoubleBackExitState {
  lastBackAtMs: number;
}

export interface DoubleBackExitDecision {
  /** True when the first back press should be consumed and show a toast instead of exiting. */
  handled: boolean;
  /** True when caller should show the "press back again to exit" toast. */
  shouldShowToast: boolean;
  /** Next timestamp to persist for subsequent back presses. */
  nextLastBackAtMs: number;
}

export const DEFAULT_DOUBLE_BACK_WINDOW_MS = 2000;

/**
 * Resolves the target tab for an entity when no explicit origin needs to be preserved.
 */
export function resolveDefaultTabForEntity(entityId: string | null | undefined): "messages" | "boards" {
  if (typeof entityId === "string" && (entityId.startsWith("board:") || entityId.startsWith("L_board"))) {
    return "boards";
  }
  return "messages";
}

/**
 * Computes where pressing Back from mobile chat view should land.
 */
export function resolveChatBackTarget(
  origin: ChatReturnOrigin | null,
  currentTab: MainNavTab
): ChatReturnResolution {
  if (!origin) {
    return {
      nextTab: currentTab,
      nextMobileInChat: false,
      nextInAssistantView: false,
      nextInArchivedView: false,
    };
  }
  const res: ChatReturnResolution = {
    nextTab: origin.tab,
    nextMobileInChat: false,
    nextInAssistantView: Boolean(origin.inAssistantView && (origin.tab === "messages" || origin.tab === "boards")),
    nextInArchivedView: Boolean(origin.inArchivedView && (origin.tab === "messages" || origin.tab === "boards")),
  };
  if (origin.tab === "devices" && origin.selectedRemoteDeviceId !== undefined) {
    res.nextSelectedRemoteDeviceId = origin.selectedRemoteDeviceId;
  }
  return res;
}

/**
 * Pure state machine for "press Back again within windowMs to leave the app".
 */
export function evaluateDoubleBackExit(
  nowMs: number,
  lastBackAtMs: number,
  windowMs: number = DEFAULT_DOUBLE_BACK_WINDOW_MS
): DoubleBackExitDecision {
  const safeNow = Number.isFinite(nowMs) ? nowMs : 0;
  const safeLast = Number.isFinite(lastBackAtMs) ? lastBackAtMs : 0;
  const elapsed = safeNow - safeLast;
  if (safeLast > 0 && elapsed >= 0 && elapsed <= windowMs) {
    return {
      handled: false,
      shouldShowToast: false,
      nextLastBackAtMs: 0,
    };
  }
  return {
    handled: true,
    shouldShowToast: true,
    nextLastBackAtMs: safeNow,
  };
}

export interface TabSwitchCleanupPlan {
  resetMobileInChat: boolean;
  resetAssistantView: boolean;
  resetArchivedView: boolean;
  resetScopedSearch: boolean;
  resetSelectedRemoteDevice: boolean;
  resetActiveTerminal: boolean;
  closeRightDrawer: boolean;
  clearChatReturnOrigin: boolean;
}

/**
 * Determines which ephemeral sub-states must reset when switching primary bottom/rail tabs.
 * Prevents stale sub-views (e.g., Archived view, Message Assistant, Scoped Search, narrow RightDrawer)
 * from bleeding across Messages <-> Boards or other tabs.
 */
export function computeTabSwitchCleanup(
  prevTab: MainNavTab,
  nextTab: MainNavTab,
  isNarrowViewport: boolean
): TabSwitchCleanupPlan {
  const tabChanged = prevTab !== nextTab;
  const leavingDevices = prevTab === "devices" && nextTab !== "devices";
  return {
    resetMobileInChat: true,
    resetAssistantView: tabChanged,
    resetArchivedView: tabChanged,
    resetScopedSearch: tabChanged,
    resetSelectedRemoteDevice: leavingDevices,
    resetActiveTerminal: leavingDevices,
    closeRightDrawer: isNarrowViewport && tabChanged,
    clearChatReturnOrigin: true,
  };
}

/**
 * Reusable mobile bottom padding utility class that always clears both the floating NavRail
 * and system bottom gesture/3-button navigation insets (`--safe-bottom`).
 */
export const MOBILE_FLOATING_NAV_SAFE_PB_CLASS = "pb-[calc(7.5rem+var(--safe-bottom))]";
