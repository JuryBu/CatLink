import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CatLinkGatewayClient, type GatewayRealtimeEvent } from "./api/client";
import {
  detectPlatform,
  loadStoredState,
  notifyActiveEntityToNative,
  pushDesktopNotification,
  readLocalGatewayBootstrap,
  saveStoredState,
  syncSystemStatusBar,
  syncTrayStatus,
} from "./api/platform";
import {
  DEFAULT_CONNECTION_PROFILE,
  DEFAULT_PERSONALIZATION,
  type BackendStorageStats,
  type BundleRef,
  type CleanMessageView,
  type ConnectionProfile,
  type DirectoryEntity,
  type GatewayStatusSnapshot,
  type StateTrackEntry,
  type UiPersonalization,
} from "./api/types";
import { AppearancePage } from "./components/AppearancePage";
import { ChatView } from "./components/ChatView";
import { ConversationList } from "./components/ConversationList";
import { DevicesPage } from "./components/DevicesPage";
import { NavRail, type MainNavTab } from "./components/NavRail";
import { RightDrawer } from "./components/RightDrawer";
import { SettingsPage } from "./components/SettingsPage";
import { TitleBar } from "./components/TitleBar";
import { mergePairingIntoConnection, parseCatLinkPairingInput } from "./utils/pairing";
import { BoundedObjectUrlCache } from "./utils/storageBudget";
import { mergeMessageStateUpdate, resolveThemeBySchedule } from "./utils/themeSchedule";

export function App() {
  const [booted, setBooted] = useState(false);
  const [connection, setConnection] = useState<ConnectionProfile>(DEFAULT_CONNECTION_PROFILE);
  const [personalization, setPersonalization] = useState<UiPersonalization>(DEFAULT_PERSONALIZATION);
  const [clockTick, setClockTick] = useState(() => Date.now());

  const [activeTab, setActiveTab] = useState<MainNavTab>("messages");
  const [rightDrawerMode, setRightDrawerMode] = useState<"appearance" | "cloud">("appearance");
  const [connected, setConnected] = useState(false);
  const [connectionDetail, setConnectionDetail] = useState("初始化中...");
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusSnapshot | null>(null);
  const [entities, setEntities] = useState<DirectoryEntity[]>([]);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [mobileInChat, setMobileInChat] = useState(false);

  const [messagesByEntity, setMessagesByEntity] = useState<Record<string, CleanMessageView[]>>({});
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMoreByEntity, setHasMoreByEntity] = useState<Record<string, boolean>>({});
  const [sending, setSending] = useState(false);
  const [imageCacheBytes, setImageCacheBytes] = useState(0);
  const [backendStorage, setBackendStorage] = useState<BackendStorageStats | null>(null);

  const clientRef = useRef<CatLinkGatewayClient | null>(null);
  const imageCacheRef = useRef<BoundedObjectUrlCache>(new BoundedObjectUrlCache(36, 24 * 1024 * 1024));
  const saveUiTimerRef = useRef<number | null>(null);
  const bootstrapRetriedRef = useRef(false);
  const selectedEntityRef = useRef<string | null>(null);
  const connectionRef = useRef<ConnectionProfile>(connection);
  selectedEntityRef.current = selectedEntityId;
  connectionRef.current = connection;

  const resolvedTheme = useMemo(
    () => resolveThemeBySchedule(personalization.theme_mode, personalization.theme_schedule, new Date(clockTick)),
    [personalization.theme_mode, personalization.theme_schedule, clockTick]
  );

  // Sync theme tokens & independent transparency CSS variables to documentElement
  useEffect(() => {
    const root = document.documentElement;
    root.setAttribute("data-theme", resolvedTheme);
    root.setAttribute("data-reduced-motion", personalization.reduced_motion ? "true" : "false");
    root.style.setProperty("--chrome-alpha", String(personalization.chrome_opacity));
    root.style.setProperty("--sidebar-alpha", String(personalization.sidebar_opacity));
    root.style.setProperty("--bubble-alpha", String(personalization.bubble_opacity));
    root.style.setProperty("--panel-alpha", String(personalization.panel_opacity));
    root.style.setProperty("--glass-blur", `${personalization.glass_blur_px}px`);
    root.style.setProperty("--wallpaper-dim", String(personalization.wallpaper_dim));
    root.style.setProperty("--font-scale", String(personalization.font_scale));
    syncSystemStatusBar(resolvedTheme);
  }, [resolvedTheme, personalization]);

  // 60s Beijing clock check for automatic day/dusk/night transition
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Load persisted config + Tauri automatic local gateway bootstrap on startup
  useEffect(() => {
    let alive = true;
    (async () => {
      const stored = await loadStoredState();
      let conn = stored.connection;
      if (conn.endpoints.length === 0 || !conn.auth_token) {
        const boot = await readLocalGatewayBootstrap();
        if (boot.found && boot.gateway_url && boot.auth_token) {
          conn = {
            ...conn,
            endpoints: [{ url: boot.gateway_url, label: boot.source_label || "本机网关" }],
            auth_token: boot.auth_token,
          };
        }
      }
      if (!alive) return;
      // On mobile or narrow desktop (< 1024px), never auto-popup the overlay drawer on cold start
      const isNarrowInit = typeof window !== "undefined" && window.innerWidth < 1024;
      setConnection(conn);
      setPersonalization({
        ...stored.personalization,
        show_right_drawer: isNarrowInit ? false : stored.personalization.show_right_drawer,
      });
      setBooted(true);
    })();
    return () => {
      alive = false;
    };
  }, []);

  // Debounced persistence (250ms) so dragging sliders never spams disk/IPC with full wallpaper JSON
  const updatePersonalization = useCallback(
    (patch: Partial<UiPersonalization>) => {
      setPersonalization((prev) => {
        const next = { ...prev, ...patch };
        if (saveUiTimerRef.current !== null) {
          window.clearTimeout(saveUiTimerRef.current);
        }
        saveUiTimerRef.current = window.setTimeout(() => {
          saveUiTimerRef.current = null;
          void saveStoredState({ connection: connectionRef.current, personalization: next });
        }, 250);
        return next;
      });
    },
    []
  );

  useEffect(() => {
    return () => {
      if (saveUiTimerRef.current !== null) {
        window.clearTimeout(saveUiTimerRef.current);
      }
    };
  }, []);

  const loadCachedImageUrl = useCallback(async (rawUrl: string): Promise<string> => {
    if (!rawUrl) return "";
    const existing = imageCacheRef.current.get(rawUrl);
    if (existing) return existing;
    try {
      const resp = await fetch(rawUrl);
      if (!resp.ok) return rawUrl;
      const blob = await resp.blob();
      const objUrl = imageCacheRef.current.put(rawUrl, blob);
      setImageCacheBytes(imageCacheRef.current.stats().approxBytes);
      return objUrl;
    } catch {
      return rawUrl;
    }
  }, []);

  const handleSaveConnection = useCallback(
    async (next: ConnectionProfile) => {
      setConnection(next);
      await saveStoredState({ connection: next, personalization });
      clientRef.current?.updateProfile(next);
    },
    [personalization]
  );

  const refreshDirectoryAndStatus = useCallback(async (client: CatLinkGatewayClient) => {
    if (!client.hasCredentials()) return;
    try {
      const [st, dir, storage] = await Promise.all([
        client.fetchStatus().catch(async (err) => {
          if (
            detectPlatform() === "tauri" &&
            !bootstrapRetriedRef.current &&
            err instanceof Error &&
            /401|UNAUTH/i.test(err.message)
          ) {
            bootstrapRetriedRef.current = true;
            const boot = await readLocalGatewayBootstrap();
            if (boot.found && boot.gateway_url && boot.auth_token && boot.auth_token !== connectionRef.current.auth_token) {
              const refreshedConn: ConnectionProfile = {
                ...connectionRef.current,
                endpoints: [{ url: boot.gateway_url, label: "本机网关" }],
                auth_token: boot.auth_token,
              };
              setConnection(refreshedConn);
              void saveStoredState({ connection: refreshedConn, personalization });
            }
          }
          return null;
        }),
        client.fetchDirectory().catch(() => []),
        client.fetchStorageStats().catch(() => null),
      ]);
      if (st) setGatewayStatus(st);
      if (storage) setBackendStorage(storage);
      if (dir.length > 0) {
        setEntities((prev) => {
          const prevUnread = new Map(prev.map((e) => [e.entity_id, e.unread_count ?? 0]));
          return dir.map((item) => ({
            ...item,
            unread_count: item.unread_count ?? prevUnread.get(item.entity_id) ?? 0,
          }));
        });
        if (!selectedEntityRef.current && dir[0]) {
          setSelectedEntityId(dir[0].entity_id);
        }
      }
    } catch {
      // ignore transient error
    }
  }, []);

  const loadMessagesForEntity = useCallback(
    async (entityId: string, beforeCursor?: number) => {
      const client = clientRef.current;
      if (!client || !client.hasCredentials()) return;
      if (beforeCursor !== undefined) setLoadingMore(true);
      try {
        // Direct board posts endpoint when entity is a communication-core board
        const boardMatch = /^board:([^:]+):(.+)$/.exec(entityId);
        if (boardMatch && beforeCursor === undefined) {
          try {
            const res = await client.fetchBoardPosts(boardMatch[1], boardMatch[2], 0, 50);
            const rawPosts = res.posts || res.items || [];
            if (rawPosts.length > 0) {
              const converted: CleanMessageView[] = rawPosts.map((p, idx) => ({
                msg_id: p.post_id || `board_${boardMatch[2]}_${p.seq ?? p.floor ?? idx}`,
                target_entity: entityId,
                from_peer: p.author_title || "成员",
                from_machine: p.author_machine || boardMatch[1],
                origin_kind: "agent_peer",
                created_at_ms: p.created_at_ms || (p.created_at ? Date.parse(p.created_at) : Date.now()),
                local_cursor_seq: p.seq ?? p.floor ?? idx + 1,
                op: "board_post",
                recipients: [entityId],
                floor_number: p.floor ?? p.seq ?? idx + 1,
                body: p.body || "",
                meta: p.attachments ? { attachments: p.attachments } : {},
                sender_display: {
                  title: p.author_title || "协作板成员",
                  host: p.author_host || "board",
                  machine_id: p.author_machine || boardMatch[1],
                },
                states: [],
              }));
              setMessagesByEntity((prev) => ({ ...prev, [entityId]: converted }));
              setHasMoreByEntity((prev) => ({ ...prev, [entityId]: false }));
              return;
            }
          } catch {
            // fall back to generic ring messages
          }
        }

        const res = await client.fetchMessages({
          target_entity: entityId === "owner:inbox" ? "P_owner" : entityId,
          before_cursor: beforeCursor,
          latest: beforeCursor === undefined,
          limit: 50,
          order: "asc",
        });
        const fetched = res.messages || [];
        setHasMoreByEntity((prev) => ({
          ...prev,
          [entityId]: res.has_more !== undefined ? Boolean(res.has_more) : fetched.length >= 50,
        }));
        setMessagesByEntity((prev) => {
          const existing = prev[entityId] || [];
          const mergedMap = new Map<string, CleanMessageView>();
          for (const m of beforeCursor !== undefined ? [...fetched, ...existing] : [...existing, ...fetched]) {
            mergedMap.set(m.msg_id, m);
          }
          const sorted = Array.from(mergedMap.values()).sort(
            (a, b) => a.created_at_ms - b.created_at_ms
          );
          return { ...prev, [entityId]: sorted };
        });
        const maxCursor = fetched.reduce(
          (acc, m) => Math.max(acc, m.local_cursor_seq ?? 0),
          res.newest_cursor || res.next_cursor || 0
        );
        if (maxCursor > 0) {
          void client.markRead(entityId, maxCursor);
        }
      } finally {
        if (beforeCursor !== undefined) setLoadingMore(false);
      }
    },
    []
  );

  // Manage gateway client lifecycle & realtime WebSocket events
  useEffect(() => {
    if (!booted) return;
    const client = new CatLinkGatewayClient(connection);
    clientRef.current = client;

    const offConn = client.onConnectionChange((isOk, detail) => {
      setConnected(isOk);
      setConnectionDetail(detail);
      if (isOk) {
        void refreshDirectoryAndStatus(client);
      }
    });

    const offEv = client.onEvent((ev: GatewayRealtimeEvent) => {
      if (ev.type === "hello" && ev.data) {
        setGatewayStatus(ev.data as GatewayStatusSnapshot);
        void refreshDirectoryAndStatus(client);
      } else if ((ev.type === "message" || ev.type === "owner_notification") && ev.data) {
        const msg = ev.data as CleanMessageView;
        const eid = ev.type === "owner_notification" ? "owner:inbox" : msg.target_entity;
        setMessagesByEntity((prev) => {
          const list = prev[eid] || [];
          if (list.some((m) => m.msg_id === msg.msg_id)) return prev;
          return {
            ...prev,
            [eid]: [...list, msg].sort((a, b) => a.created_at_ms - b.created_at_ms),
          };
        });

        const isSelf =
          msg.origin_kind === "human_owner" || msg.from_peer === connectionRef.current.owner_peer_id;
        const isViewing = selectedEntityRef.current === eid && document.visibilityState === "visible";

        setEntities((prev) => {
          const exists = prev.some((e) => e.entity_id === eid);
          if (!exists) {
            return [
              {
                entity_id: eid,
                title: msg.sender_display?.title || eid,
                kind: eid.startsWith("L_board") ? "board" : "conversation",
                machine_id: msg.sender_display?.machine_id || msg.from_machine,
                host: msg.sender_display?.host,
                online: true,
                unread_count: isSelf || isViewing ? 0 : 1,
                last_preview: msg.body || "[附件]",
                last_activity_ms: msg.created_at_ms,
              },
              ...prev,
            ];
          }
          return prev.map((e) =>
            e.entity_id === eid
              ? {
                  ...e,
                  last_preview: msg.body || "[附件]",
                  last_activity_ms: msg.created_at_ms,
                  unread_count: isSelf || isViewing ? 0 : (e.unread_count ?? 0) + 1,
                }
              : e
          );
        });

        if (!isSelf && !isViewing && connectionRef.current.notifications_enabled) {
          const muted = connectionRef.current.muted_entities.includes(eid);
          if (!muted) {
            const title = msg.sender_display?.title || msg.from_peer;
            void pushDesktopNotification(title, msg.body || "收到一条新附件消息");
          }
        }
      } else if (ev.type === "state_update" && ev.data) {
        const st = ev.data as StateTrackEntry;
        setMessagesByEntity((prev) => {
          const list = prev[st.target_entity];
          if (!list) return prev;
          const updated = mergeMessageStateUpdate(list, st);
          return updated === list ? prev : { ...prev, [st.target_entity]: updated };
        });
      } else if (ev.type === "read_sync" && ev.data) {
        const d = ev.data as { entity_id?: string };
        if (d.entity_id) {
          setEntities((prev) =>
            prev.map((e) => (e.entity_id === d.entity_id ? { ...e, unread_count: 0 } : e))
          );
        }
      } else if (ev.type === "conversation_pref_updated" && ev.data) {
        const d = ev.data as { entity_id?: string; muted?: boolean; pinned?: boolean };
        if (d.entity_id) {
          const eid = d.entity_id;
          setEntities((prev) =>
            prev.map((e) =>
              e.entity_id === eid
                ? { ...e, muted: d.muted ?? e.muted, pinned: d.pinned ?? e.pinned }
                : e
            )
          );
          if (typeof d.muted === "boolean") {
            const cur = connectionRef.current;
            const nextMuted = d.muted
              ? Array.from(new Set([...cur.muted_entities, eid]))
              : cur.muted_entities.filter((id) => id !== eid);
            const nextConn = { ...cur, muted_entities: nextMuted };
            setConnection(nextConn);
            void saveStoredState({ connection: nextConn, personalization });
          }
        }
      } else if (ev.type === "directory_updated") {
        void refreshDirectoryAndStatus(client);
      } else if (ev.type === "topology_updated" || ev.type === "drain_notice" || ev.type === "peer_presence") {
        void refreshDirectoryAndStatus(client);
      } else if (ev.type === "open_entity" && ev.data) {
        const d = ev.data as { entity_id?: string };
        if (d.entity_id) {
          setActiveTab("messages");
          setSelectedEntityId(d.entity_id);
          setMobileInChat(true);
        }
      } else if (ev.type === "bridge_ready") {
        void refreshDirectoryAndStatus(client);
      } else if (ev.type === "open_pairing_uri" && ev.data) {
        const d = ev.data as { uri?: string };
        if (d.uri) {
          try {
            const parsed = parseCatLinkPairingInput(d.uri);
            const nextConn = mergePairingIntoConnection(connectionRef.current, parsed);
            setConnection(nextConn);
            void saveStoredState({ connection: nextConn, personalization });
            client.updateProfile(nextConn);
            setActiveTab("messages");
          } catch {
            setActiveTab("settings");
          }
        }
      }
    });

    if (client.hasCredentials()) {
      client.connectRealtime();
      void refreshDirectoryAndStatus(client);
    } else {
      setConnected(false);
      setConnectionDetail("待配对");
    }

    return () => {
      offConn();
      offEv();
      client.dispose();
      clientRef.current = null;
    };
  }, [booted, connection.endpoints, connection.auth_token, refreshDirectoryAndStatus]);

  // Load messages whenever selected entity changes
  useEffect(() => {
    if (!selectedEntityId) return;
    notifyActiveEntityToNative(selectedEntityId);
    setEntities((prev) =>
      prev.map((e) => (e.entity_id === selectedEntityId ? { ...e, unread_count: 0 } : e))
    );
    void loadMessagesForEntity(selectedEntityId);
  }, [selectedEntityId, loadMessagesForEntity]);

  // Android hardware/gesture back button handling
  useEffect(() => {
    window.__catlinkHandleBack = () => {
      if (mobileInChat) {
        setMobileInChat(false);
        return true;
      }
      if (activeTab !== "messages") {
        setActiveTab("messages");
        return true;
      }
      return false;
    };
    return () => {
      delete window.__catlinkHandleBack;
    };
  }, [mobileInChat, activeTab]);

  // Sync desktop tray icon status & unread count
  const { unreadMessages, unreadBoards } = useMemo(() => {
    let msgs = 0;
    let boards = 0;
    for (const e of entities) {
      const c = e.unread_count ?? 0;
      if (e.kind === "board") boards += c;
      else msgs += c;
    }
    return { unreadMessages: msgs, unreadBoards: boards };
  }, [entities]);

  useEffect(() => {
    const trayStatus = connected ? "online" : connection.endpoints.length > 0 ? "degraded" : "offline";
    void syncTrayStatus(trayStatus, unreadMessages + unreadBoards);
  }, [connected, connection.endpoints.length, unreadMessages, unreadBoards]);

  // Dispose LRU object URLs cleanly on unmount
  useEffect(() => {
    const cache = imageCacheRef.current;
    return () => cache.clear();
  }, []);

  const mutedSet = useMemo(() => new Set(connection.muted_entities), [connection.muted_entities]);
  const selectedEntity = useMemo(
    () => entities.find((e) => e.entity_id === selectedEntityId) || null,
    [entities, selectedEntityId]
  );
  const currentMessages = selectedEntityId ? messagesByEntity[selectedEntityId] || [] : [];

  const handleToggleMuteSelected = async () => {
    if (!selectedEntityId) return;
    const willMute = !mutedSet.has(selectedEntityId);
    const nextMuted = willMute
      ? [...connection.muted_entities, selectedEntityId]
      : connection.muted_entities.filter((id) => id !== selectedEntityId);
    await handleSaveConnection({ ...connection, muted_entities: nextMuted });
    await clientRef.current?.updateConversationPref(selectedEntityId, { muted: willMute });
  };

  const handleSendMessage = async (payload: {
    body: string;
    in_reply_to: string | null;
    file_ids: string[];
    bundle_ref: BundleRef | null;
  }) => {
    if (!selectedEntityId || !clientRef.current) return;
    setSending(true);
    try {
      const boardMatch = /^board:([^:]+):(.+)$/.exec(selectedEntityId);
      if (boardMatch) {
        await clientRef.current.postBoardMessage(boardMatch[1], boardMatch[2], {
          body: payload.body,
          file_ids: payload.file_ids,
          client_post_id: `catlink_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        });
        await loadMessagesForEntity(selectedEntityId);
        return;
      }

      const res = await clientRef.current.sendMessage({
        target_entity: selectedEntityId === "owner:inbox" ? "P_owner" : selectedEntityId,
        body: payload.body,
        in_reply_to: payload.in_reply_to,
        file_ids: payload.file_ids,
        bundle_ref: payload.bundle_ref,
        dedupe_key: `catlink_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      });
      if (res.message) {
        setMessagesByEntity((prev) => {
          const list = prev[selectedEntityId] || [];
          if (list.some((m) => m.msg_id === res.message.msg_id)) return prev;
          return { ...prev, [selectedEntityId]: [...list, res.message] };
        });
      }
    } finally {
      setSending(false);
    }
  };

  const wallpaperClass =
    personalization.wallpaper_preset === "custom" && personalization.custom_wallpaper_data_url
      ? ""
      : `catlink-wp-${personalization.wallpaper_preset === "custom" ? "sky-mist" : personalization.wallpaper_preset}`;

  const isChatMode = activeTab === "messages" || activeTab === "boards" || activeTab === "contacts";

  return (
    <div className={`relative w-full h-full flex flex-col overflow-hidden ${wallpaperClass}`}>
      {/* Full-Bleed Edge-to-Edge Custom Wallpaper Layer (ZERO top/bottom white slab cut!) */}
      {personalization.wallpaper_preset === "custom" && personalization.custom_wallpaper_data_url && (
        <div
          className="absolute inset-0 bg-cover bg-center pointer-events-none"
          style={{ backgroundImage: `url(${personalization.custom_wallpaper_data_url})` }}
        />
      )}

      {/* Adjustable gentle anti-glare readability veil */}
      <div
        className="absolute inset-0 pointer-events-none"
        style={{ background: `rgba(var(--dim-color), var(--wallpaper-dim))` }}
      />

      {/* Foreground App Shell */}
      <div className="relative z-10 w-full h-full flex flex-col overflow-hidden">
        <TitleBar
          connected={connected}
          status={gatewayStatus}
          resolvedTheme={resolvedTheme}
          onToggleCloudDrawer={() => {
            if (personalization.show_right_drawer && rightDrawerMode === "cloud") {
              updatePersonalization({ show_right_drawer: false });
            } else {
              setRightDrawerMode("cloud");
              updatePersonalization({ show_right_drawer: true });
            }
          }}
          onToggleAppearanceDrawer={() => {
            if (personalization.show_right_drawer && rightDrawerMode === "appearance") {
              updatePersonalization({ show_right_drawer: false });
            } else {
              setRightDrawerMode("appearance");
              updatePersonalization({ show_right_drawer: true });
            }
          }}
        />

        <div className="flex-1 flex min-h-0 overflow-hidden">
          <NavRail
            activeTab={activeTab}
            unreadMessages={unreadMessages}
            unreadBoards={unreadBoards}
            hideMobileBar={isChatMode && mobileInChat}
            onSelect={(tab) => {
              setActiveTab(tab);
              setMobileInChat(false);
            }}
          />

          {isChatMode && (
            <>
              <div className={`${mobileInChat ? "hidden md:flex" : "flex"} w-full md:w-auto min-h-0`}>
                <ConversationList
                  entities={entities}
                  selectedEntityId={selectedEntityId}
                  mutedSet={mutedSet}
                  entityAvatars={personalization.entity_avatars || {}}
                  defaultFilter={activeTab === "boards" ? "board" : "all"}
                  listWallpaperDataUrl={personalization.list_wallpaper_data_url}
                  connected={connected}
                  onSelectEntity={(eid) => {
                    setSelectedEntityId(eid);
                    setMobileInChat(true);
                  }}
                  onOpenSettings={() => {
                    setActiveTab("settings");
                    setMobileInChat(false);
                  }}
                />
              </div>

              <div className={`${mobileInChat ? "flex" : "hidden md:flex"} flex-1 min-w-0 min-h-0`}>
                <ChatView
                  entity={selectedEntity}
                  messages={currentMessages}
                  ownerPeerId={connection.owner_peer_id}
                  compactBubbles={personalization.compact_bubbles}
                  muted={selectedEntityId ? mutedSet.has(selectedEntityId) : false}
                  loadingMore={loadingMore}
                  hasMoreHistory={selectedEntityId ? Boolean(hasMoreByEntity[selectedEntityId]) : false}
                  sending={sending}
                  entityWallpaperDataUrl={
                    selectedEntityId ? personalization.entity_wallpapers[selectedEntityId] || null : null
                  }
                  entityAvatarDataUrl={
                    selectedEntityId ? personalization.entity_avatars?.[selectedEntityId] || null : null
                  }
                  ownerAvatarDataUrl={personalization.owner_avatar_data_url || null}
                  buildFileUrl={(fid) =>
                    clientRef.current ? clientRef.current.buildFileUrl(fid) : ""
                  }
                  buildEntryUrl={(bid, name) =>
                    clientRef.current ? clientRef.current.buildBundleEntryUrl(bid, name) : ""
                  }
                  loadCachedImageUrl={loadCachedImageUrl}
                  onUpdateEntityAvatar={(eid, dataUrl) => {
                    const nextMap = { ...(personalization.entity_avatars || {}) };
                    if (dataUrl) nextMap[eid] = dataUrl;
                    else delete nextMap[eid];
                    updatePersonalization({ entity_avatars: nextMap });
                  }}
                  onBackMobile={() => setMobileInChat(false)}
                  onToggleMute={() => void handleToggleMuteSelected()}
                  onToggleRightDrawer={() =>
                    updatePersonalization({ show_right_drawer: !personalization.show_right_drawer })
                  }
                  onLoadMore={() => {
                    if (!selectedEntityId) return;
                    const oldest = currentMessages[0]?.local_cursor_seq ?? undefined;
                    if (oldest && oldest > 1) {
                      void loadMessagesForEntity(selectedEntityId, oldest);
                    }
                  }}
                  onUploadFile={async (file) => {
                    if (!clientRef.current) throw new Error("网关未初始化");
                    return clientRef.current.uploadFile(file);
                  }}
                  onSendMessage={handleSendMessage}
                />
              </div>

              {personalization.show_right_drawer && (
                <RightDrawer
                  mode={rightDrawerMode}
                  personalization={personalization}
                  status={gatewayStatus}
                  activeEntityId={selectedEntityId}
                  activeEntityTitle={selectedEntity?.title || null}
                  imageCacheBytes={imageCacheBytes}
                  backendStorage={backendStorage}
                  onChangeMode={setRightDrawerMode}
                  onUpdatePersonalization={updatePersonalization}
                  onTriggerSync={async () => {
                    if (clientRef.current) {
                      await clientRef.current.triggerSync();
                      await refreshDirectoryAndStatus(clientRef.current);
                    }
                  }}
                  onDrainNode={async (nodeId) => {
                    if (clientRef.current) {
                      await clientRef.current.drainNode(nodeId);
                      await refreshDirectoryAndStatus(clientRef.current);
                    }
                  }}
                  onClearMemoryCache={async () => {
                    imageCacheRef.current.clear();
                    setImageCacheBytes(0);
                    if (clientRef.current?.hasCredentials()) {
                      await clientRef.current.clearBackendCache();
                      const nextStats = await clientRef.current.fetchStorageStats();
                      if (nextStats) setBackendStorage(nextStats);
                    }
                  }}
                  onClose={() => updatePersonalization({ show_right_drawer: false })}
                />
              )}
            </>
          )}

          {activeTab === "devices" && (
            <DevicesPage
              connected={connected}
              status={gatewayStatus}
              onSyncNow={async () => {
                if (clientRef.current) {
                  await clientRef.current.triggerSync();
                  await refreshDirectoryAndStatus(clientRef.current);
                }
              }}
            />
          )}

          {activeTab === "appearance" && (
            <AppearancePage
              personalization={personalization}
              entities={entities}
              imageCacheBytes={imageCacheBytes}
              backendStorage={backendStorage}
              onUpdate={updatePersonalization}
              onClearMemoryCache={async () => {
                imageCacheRef.current.clear();
                setImageCacheBytes(0);
                if (clientRef.current?.hasCredentials()) {
                  await clientRef.current.clearBackendCache();
                  const nextStats = await clientRef.current.fetchStorageStats();
                  if (nextStats) setBackendStorage(nextStats);
                }
              }}
            />
          )}

          {activeTab === "settings" && (
            <SettingsPage
              connection={connection}
              connected={connected}
              connectionDetail={`${connectionDetail}${detectPlatform() === "tauri" ? " · 桌面版" : ""}`}
              onSaveConnection={handleSaveConnection}
              onFetchPairingQr={async () => {
                if (!clientRef.current || !clientRef.current.hasCredentials()) return null;
                try {
                  return await clientRef.current.fetchPairingQr();
                } catch {
                  return null;
                }
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
