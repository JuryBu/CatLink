import type { PageWallpaperSlot } from "../api/types.ts";

export type WallpaperCropTarget = "global" | PageWallpaperSlot;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/**
 * Computes the real CSS container aspect ratio (width / height) for each wallpaper target,
 * matching the responsive breakpoints in ConversationList, ChatView, and App layout so
 * what the user frames in WallpaperCropModal matches the rendered panel 1:1.
 */
export function computeWallpaperTargetAspect(
  target: WallpaperCropTarget,
  viewportWidth: number,
  viewportHeight: number
): number {
  const vw = Math.max(320, Number.isFinite(viewportWidth) ? viewportWidth : 390);
  const vh = Math.max(480, Number.isFinite(viewportHeight) ? viewportHeight : 844);

  // Mobile (< 768px): every page renders full-bleed edge-to-edge
  if (vw < 768) {
    return clamp(vw / vh, 0.36, 0.85);
  }

  // Desktop (>= 768px): matches TitleBar (44px) + bottom margin (12px) and NavRail (~74px)
  const panelH = Math.max(360, vh - 56);
  // Matches ConversationList: md:w-[244px] lg:w-[286px] xl:w-[310px]
  const sidebarW = vw >= 1280 ? 310 : vw >= 1024 ? 286 : 244;

  switch (target) {
    case "messages":
      return clamp(sidebarW / panelH, 0.24, 0.85);
    case "chat": {
      const chatW = Math.max(320, vw - sidebarW - 106);
      return clamp(chatW / panelH, 0.65, 2.2);
    }
    case "contacts":
    case "settings": {
      const pageW = Math.max(320, vw - 94);
      return clamp(pageW / panelH, 0.8, 2.2);
    }
    case "global":
    default:
      return clamp(vw / vh, 0.8, 2.4);
  }
}
