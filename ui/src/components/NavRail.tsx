import {
  BookUser,
  LayoutGrid,
  MessageCircle,
  MonitorSmartphone,
  Palette,
  Settings,
} from "lucide-react";

export type MainNavTab = "messages" | "boards" | "contacts" | "devices" | "appearance" | "settings";

interface NavRailProps {
  activeTab: MainNavTab;
  unreadMessages: number;
  unreadBoards: number;
  hasUpdateAvailable?: boolean;
  onSelect: (tab: MainNavTab) => void;
  hideMobileBar?: boolean;
  pureSocialMode?: boolean;
}

const DESKTOP_TOP_ITEMS: Array<{ id: MainNavTab; label: string; Icon: typeof MessageCircle }> = [
  { id: "messages", label: "消息", Icon: MessageCircle },
  { id: "boards", label: "交流板", Icon: LayoutGrid },
  { id: "contacts", label: "通讯录", Icon: BookUser },
  { id: "devices", label: "设备", Icon: MonitorSmartphone },
];

const DESKTOP_BOTTOM_ITEMS: Array<{ id: MainNavTab; label: string; Icon: typeof Palette }> = [
  { id: "appearance", label: "外观", Icon: Palette },
  { id: "settings", label: "设置", Icon: Settings },
];

const MOBILE_PILL_ITEMS: Array<{ id: MainNavTab; label: string; Icon: typeof MessageCircle }> = [
  { id: "messages", label: "消息", Icon: MessageCircle },
  { id: "boards", label: "交流板", Icon: LayoutGrid },
  { id: "contacts", label: "通讯录", Icon: BookUser },
  { id: "devices", label: "设备", Icon: MonitorSmartphone },
  { id: "appearance", label: "外观", Icon: Palette },
  { id: "settings", label: "设置", Icon: Settings },
];

export function NavRail({
  activeTab,
  unreadMessages,
  unreadBoards,
  hasUpdateAvailable = false,
  onSelect,
  hideMobileBar = false,
  pureSocialMode = false,
}: NavRailProps) {
  const desktopTopItems = pureSocialMode
    ? DESKTOP_TOP_ITEMS.filter((it) => it.id !== "boards" && it.id !== "devices")
    : DESKTOP_TOP_ITEMS;
  const mobilePillItems = pureSocialMode
    ? MOBILE_PILL_ITEMS.filter((it) => it.id !== "boards" && it.id !== "devices")
    : MOBILE_PILL_ITEMS;
  const badgeFor = (id: MainNavTab) => {
    if (id === "messages") return unreadMessages;
    if (id === "boards") return unreadBoards;
    return 0;
  };

  return (
    <>
      {/* Desktop Far-Left Floating Translucent Rail */}
      <aside className="hidden md:flex flex-col justify-between items-center w-[58px] lg:w-[64px] shrink-0 py-2.5 ml-2.5 lg:ml-3 mb-3 glass-sidebar rounded-[22px] z-10">
        <div className="flex flex-col items-center gap-1.5 w-full px-1.5">
          {desktopTopItems.map(({ id, label, Icon }) => {
            const active = activeTab === id;
            const badge = badgeFor(id);
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelect(id)}
                className="spring-btn relative w-full flex flex-col items-center justify-center gap-0.5 py-2 rounded-2xl cursor-pointer"
                style={{
                  background: active ? "var(--accent-soft)" : "transparent",
                  color: active ? "var(--accent-strong)" : "var(--text-secondary)",
                }}
              >
                {active && (
                  <span
                    className="absolute left-0 top-2.5 bottom-2.5 w-[3px] rounded-r-full"
                    style={{ background: "var(--accent)" }}
                  />
                )}
                <Icon className="w-[19px] h-[19px]" />
                <span className="text-[10.5px] font-medium leading-tight">{label}</span>
                {badge > 0 && (
                  <span
                    className="absolute top-1 right-1.5 min-w-[16px] h-[16px] px-1 rounded-full text-[10px] font-semibold flex items-center justify-center"
                    style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                  >
                    {badge > 99 ? "99+" : badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex flex-col items-center gap-1.5 w-full px-1.5">
          {DESKTOP_BOTTOM_ITEMS.map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => onSelect(id)}
                className="spring-btn relative w-full flex flex-col items-center justify-center gap-0.5 py-2 rounded-2xl cursor-pointer"
                style={{
                  background: active ? "var(--accent-soft)" : "transparent",
                  color: active ? "var(--accent-strong)" : "var(--text-secondary)",
                }}
              >
                <Icon className="w-[19px] h-[19px]" />
                <span className="text-[10.5px] font-medium leading-tight">{label}</span>
                {id === "settings" && hasUpdateAvailable && (
                  <span
                    aria-label="发现新版本可更新"
                    title="发现新版本可更新"
                    className="absolute top-1.5 right-2.5 w-2 h-2 rounded-full"
                    style={{
                      background: "#38bdf8",
                      boxShadow: "0 0 0 2px rgba(56, 189, 248, 0.25), 0 0 8px rgba(56, 189, 248, 0.7)",
                    }}
                  />
                )}
              </button>
            );
          })}
        </div>
      </aside>

      {/* Mobile Telegram-Style Floating Liquid Glass Bottom Pill Bar */}
      {!hideMobileBar && (
        <nav
          className="md:hidden fixed left-2.5 right-2.5 z-30 flex justify-center pointer-events-none select-none touch-none overscroll-none"
          style={{ bottom: "calc(10px + var(--safe-bottom))" }}
        >
          <div className="glass-nav-pill pointer-events-auto touch-none overscroll-none w-full max-w-[420px] rounded-full p-1.5 flex items-center justify-between gap-0.5">
            {mobilePillItems.map(({ id, label, Icon }) => {
              const active = activeTab === id;
              const badge = badgeFor(id);
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => onSelect(id)}
                  className="spring-btn relative flex-1 flex flex-col items-center justify-center py-1.5 rounded-full cursor-pointer"
                  style={{
                    background: active ? "var(--accent-soft)" : "transparent",
                    color: active ? "var(--accent-strong)" : "var(--text-secondary)",
                  }}
                >
                  <Icon className="w-[17px] h-[17px]" />
                  <span className="text-[9.5px] font-medium mt-0.5 whitespace-nowrap">{label}</span>
                  {badge > 0 && (
                    <span
                      className="absolute top-0.5 right-2.5 min-w-[15px] h-[15px] px-1 rounded-full text-[9.5px] font-semibold flex items-center justify-center"
                      style={{ background: "var(--accent)", color: "var(--accent-text)" }}
                    >
                      {badge > 99 ? "99+" : badge}
                    </span>
                  )}
                  {id === "settings" && hasUpdateAvailable && (
                    <span
                      aria-label="发现新版本可更新"
                      title="发现新版本可更新"
                      className="absolute top-1 right-3 w-2 h-2 rounded-full"
                      style={{
                        background: "#38bdf8",
                        boxShadow: "0 0 0 2px rgba(56, 189, 248, 0.25), 0 0 8px rgba(56, 189, 248, 0.7)",
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      )}
    </>
  );
}
