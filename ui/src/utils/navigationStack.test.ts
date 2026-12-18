import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeTabSwitchCleanup,
  DEFAULT_DOUBLE_BACK_WINDOW_MS,
  evaluateDoubleBackExit,
  MOBILE_FLOATING_NAV_SAFE_PB_CLASS,
  resolveChatBackTarget,
  resolveDefaultTabForEntity,
} from "./navigationStack.ts";

describe("navigationStack", () => {
  it("resolves default tab for board vs regular entity", () => {
    assert.equal(resolveDefaultTabForEntity("board:development:b1"), "boards");
    assert.equal(resolveDefaultTabForEntity("L_board_abc"), "boards");
    assert.equal(resolveDefaultTabForEntity("conv:development:codex:123"), "messages");
    assert.equal(resolveDefaultTabForEntity("owner:transfer"), "messages");
    assert.equal(resolveDefaultTabForEntity(null), "messages");
  });

  it("restores true origin tab & subviews when returning from mobile chat", () => {
    // From Contacts -> chat -> Back returns to Contacts
    assert.deepEqual(
      resolveChatBackTarget({ tab: "contacts" }, "messages"),
      {
        nextTab: "contacts",
        nextMobileInChat: false,
        nextInAssistantView: false,
        nextInArchivedView: false,
      }
    );

    // From Devices Detail -> transfer chat -> Back returns to Devices with device selected
    assert.deepEqual(
      resolveChatBackTarget({ tab: "devices", selectedRemoteDeviceId: "training" }, "messages"),
      {
        nextTab: "devices",
        nextMobileInChat: false,
        nextInAssistantView: false,
        nextInArchivedView: false,
        nextSelectedRemoteDeviceId: "training",
      }
    );

    // From Boards Archived view -> archived board chat -> Back returns to Boards Archived view
    assert.deepEqual(
      resolveChatBackTarget({ tab: "boards", inArchivedView: true }, "boards"),
      {
        nextTab: "boards",
        nextMobileInChat: false,
        nextInAssistantView: false,
        nextInArchivedView: true,
      }
    );

    // Non-chat tab origin never leaks archived/assistant flags
    assert.deepEqual(
      resolveChatBackTarget({ tab: "contacts", inArchivedView: true, inAssistantView: true }, "messages"),
      {
        nextTab: "contacts",
        nextMobileInChat: false,
        nextInAssistantView: false,
        nextInArchivedView: false,
      }
    );

    // Null origin falls back safely to current tab list
    assert.deepEqual(resolveChatBackTarget(null, "boards"), {
      nextTab: "boards",
      nextMobileInChat: false,
      nextInAssistantView: false,
      nextInArchivedView: false,
    });
  });

  it("enforces 2s double-back exit guard without false exits", () => {
    const first = evaluateDoubleBackExit(10_000, 0, DEFAULT_DOUBLE_BACK_WINDOW_MS);
    assert.equal(first.handled, true);
    assert.equal(first.shouldShowToast, true);
    assert.equal(first.nextLastBackAtMs, 10_000);

    // Within 2s window -> allow exit to background
    const secondQuick = evaluateDoubleBackExit(11_500, first.nextLastBackAtMs, DEFAULT_DOUBLE_BACK_WINDOW_MS);
    assert.equal(secondQuick.handled, false);
    assert.equal(secondQuick.shouldShowToast, false);
    assert.equal(secondQuick.nextLastBackAtMs, 0);

    // After 2s window -> prompt again
    const secondSlow = evaluateDoubleBackExit(12_500, first.nextLastBackAtMs, DEFAULT_DOUBLE_BACK_WINDOW_MS);
    assert.equal(secondSlow.handled, true);
    assert.equal(secondSlow.shouldShowToast, true);
    assert.equal(secondSlow.nextLastBackAtMs, 12_500);
  });

  it("clears cross-tab stale views on messages <-> boards and other tab switches", () => {
    const boardToMsg = computeTabSwitchCleanup("boards", "messages", true);
    assert.equal(boardToMsg.resetArchivedView, true);
    assert.equal(boardToMsg.resetAssistantView, true);
    assert.equal(boardToMsg.resetScopedSearch, true);
    assert.equal(boardToMsg.closeRightDrawer, true);
    assert.equal(boardToMsg.resetSelectedRemoteDevice, false);

    const devToMsg = computeTabSwitchCleanup("devices", "messages", false);
    assert.equal(devToMsg.resetSelectedRemoteDevice, true);
    assert.equal(devToMsg.resetActiveTerminal, true);
    assert.equal(devToMsg.closeRightDrawer, false);

    // Same-tab re-tap keeps subviews clean only on exit chat
    const sameTab = computeTabSwitchCleanup("boards", "boards", true);
    assert.equal(sameTab.resetMobileInChat, true);
    assert.equal(sameTab.resetArchivedView, false);
    assert.equal(sameTab.closeRightDrawer, false);
  });

  it("exports safe mobile bottom nav padding including --safe-bottom", () => {
    assert.ok(MOBILE_FLOATING_NAV_SAFE_PB_CLASS.includes("--safe-bottom"));
  });
});
