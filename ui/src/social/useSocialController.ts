import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DirectoryEntity } from "../api/types.ts";
import { classifyCatLinkUri } from "./cardUri.ts";
import { CatLinkLogicalArrayClient } from "./logicalArrayClient.ts";
import { CatLinkSocialClient } from "./socialClient.ts";
import {
  friendRecordToDirectoryEntity,
  type SocialAddFriendResult,
  type SocialFriendRecord,
  type SocialIdentityProfile,
  type SocialQuotaSummary,
} from "./socialTypes.ts";

export interface UseSocialControllerParams {
  gatewayBaseUrl?: string | null;
  gatewayAuthToken?: string | null;
  gatewayConnected: boolean;
  bridgeSupportsSocial?: boolean;
  bridgeSupportsLogicalArray?: boolean;
  bridgeAccountUid?: string | null;
  bridgeAccountDisplayName?: string | null;
  bridgeAccountSafetyCode?: string | null;
  onOpenFriendChat: (entityId: string, tempEntity?: DirectoryEntity) => void;
  onOpenGatewayPairingUri: (uri: string) => void;
  onOpenIdentitySettings: () => void;
  onShowToast?: (msg: string) => void;
}

/**
 * Modular React controller for CatLink v0.7.x social P2P identity, friends directory,
 * modals, and unified `catlink://(p2|f1|d1)` URI dispatch so App.tsx stays thin.
 */
export function useSocialController({
  gatewayBaseUrl,
  gatewayAuthToken,
  gatewayConnected,
  bridgeSupportsSocial,
  bridgeSupportsLogicalArray,
  bridgeAccountUid,
  bridgeAccountDisplayName,
  bridgeAccountSafetyCode,
  onOpenFriendChat,
  onOpenGatewayPairingUri,
  onOpenIdentitySettings,
  onShowToast,
}: UseSocialControllerParams) {
  const socialClient = useMemo(() => new CatLinkSocialClient(), []);
  socialClient.updateContext({
    baseUrl: gatewayBaseUrl,
    authToken: gatewayAuthToken,
    gatewayConnected,
    bridgeSupportsSocial: Boolean(bridgeSupportsSocial),
    bridgeAccountUid,
    bridgeAccountDisplayName,
    bridgeAccountSafetyCode,
  });

  const arrayClient = useMemo(() => new CatLinkLogicalArrayClient(), []);
  arrayClient.updateContext({
    baseUrl: gatewayBaseUrl,
    authToken: gatewayAuthToken,
    gatewayConnected,
    bridgeSupportsSocial: Boolean(bridgeSupportsSocial),
    bridgeSupportsLogicalArray: Boolean(bridgeSupportsLogicalArray),
    bridgeAccountUid,
    bridgeAccountDisplayName,
    bridgeAccountSafetyCode,
  });

  const [socialSupported, setSocialSupported] = useState(false);
  const [socialIdentity, setSocialIdentity] = useState<SocialIdentityProfile | null>(null);
  const [socialQuota, setSocialQuota] = useState<SocialQuotaSummary | null>(null);
  const [socialFriends, setSocialFriends] = useState<SocialFriendRecord[]>([]);
  const [socialLoading, setSocialLoading] = useState(false);

  const [friendCardModalOpen, setFriendCardModalOpen] = useState(false);
  const [addFriendModalOpen, setAddFriendModalOpen] = useState(false);
  const [addFriendInitialUri, setAddFriendInitialUri] = useState<string>("");
  const [arrayPassModalOpen, setArrayPassModalOpen] = useState(false);
  const [arrayPassInitialUri, setArrayPassInitialUri] = useState<string>("");
  const [unifiedScannerOpen, setUnifiedScannerOpen] = useState(false);

  const refreshInFlightRef = useRef<Promise<void> | null>(null);

  const refreshSocialState = useCallback(async () => {
    if (refreshInFlightRef.current) return refreshInFlightRef.current;
    const task = (async () => {
      setSocialLoading(true);
      try {
        const idRes = await socialClient.getIdentity();
        setSocialSupported(idRes.supported);
        if (idRes.supported && idRes.profile) {
          setSocialIdentity(idRes.profile);
          const [friends, quota] = await Promise.all([
            socialClient.listFriends(true).catch(() => null),
            socialClient.getQuota().catch(() => null),
          ]);
          if (friends !== null) setSocialFriends(friends);
          if (quota) setSocialQuota(quota);
        }
      } finally {
        setSocialLoading(false);
        refreshInFlightRef.current = null;
      }
    })();
    refreshInFlightRef.current = task;
    return task;
  }, [socialClient]);

  // Initial & connection/capability-change probe
  useEffect(() => {
    void refreshSocialState();
  }, [
    refreshSocialState,
    gatewayBaseUrl,
    gatewayAuthToken,
    gatewayConnected,
    bridgeSupportsSocial,
    bridgeAccountUid,
  ]);

  const socialFriendEntities = useMemo<DirectoryEntity[]>(
    () => socialFriends.map(friendRecordToDirectoryEntity),
    [socialFriends]
  );

  const socialConnected = Boolean(socialIdentity?.social_connected);
  const selfUid = socialIdentity?.uid || null;

  const openFriendCard = useCallback(() => {
    setFriendCardModalOpen(true);
  }, []);

  const openAddFriend = useCallback((initialUri?: string) => {
    setAddFriendInitialUri(initialUri?.trim() || "");
    setAddFriendModalOpen(true);
  }, []);

  const handleFriendAdded = useCallback(
    (res: SocialAddFriendResult) => {
      setSocialFriends((prev) => {
        const exists = prev.some((f) => f.entity_id === res.entity_id || f.peer_uid === res.peer_uid);
        if (exists) {
          return prev.map((f) =>
            f.entity_id === res.entity_id || f.peer_uid === res.peer_uid ? res.friend : f
          );
        }
        return [res.friend, ...prev];
      });
      setAddFriendModalOpen(false);
      setAddFriendInitialUri("");
      const entity = friendRecordToDirectoryEntity(res.friend);
      onOpenFriendChat(res.entity_id, entity);
      onShowToast?.(res.already_added ? `已打开好友「${entity.title}」` : `已添加好友「${entity.title}」`);
      void refreshSocialState();
    },
    [onOpenFriendChat, onShowToast, refreshSocialState]
  );

  const handleUpdateFriendAlias = useCallback(
    async (peerUid: string, alias: string) => {
      const updated = await socialClient.updateFriendAlias(peerUid, alias);
      setSocialFriends((prev) =>
        prev.map((f) => (f.peer_uid === peerUid ? { ...f, ...updated, alias: alias.trim() || undefined } : f))
      );
      onShowToast?.("好友备注已更新");
    },
    [onShowToast, socialClient]
  );

  const handleToggleBlockFriend = useCallback(
    async (peerUid: string, blocked: boolean) => {
      await socialClient.setFriendBlocked(peerUid, blocked);
      setSocialFriends((prev) =>
        prev.map((f) =>
          f.peer_uid === peerUid ? { ...f, blocked, status: blocked ? "blocked" : "active" } : f
        )
      );
      onShowToast?.(blocked ? "已拉黑该好友，对方将无法再向你发消息" : "已解除拉黑");
    },
    [onShowToast, socialClient]
  );

  const handleRemoveFriend = useCallback(
    async (peerUid: string) => {
      await socialClient.removeFriend(peerUid);
      setSocialFriends((prev) => prev.filter((f) => f.peer_uid !== peerUid));
      onShowToast?.("已删除该好友");
    },
    [onShowToast, socialClient]
  );

  const handleRouteCatLinkUri = useCallback(
    (rawUri: string): boolean => {
      const trimmed = rawUri.trim();
      if (!trimmed) return false;
      const classified = classifyCatLinkUri(trimmed);
      if (classified.kind === "friend_card") {
        setAddFriendInitialUri(trimmed);
        setAddFriendModalOpen(true);
        return true;
      }
      if (classified.kind === "device_migration") {
        void (async () => {
          try {
            const prof = await socialClient.applyMigrationQr(trimmed);
            setSocialIdentity(prof);
            onShowToast?.("新设备迁移成功，正在同步你的好友与历史记录");
            await refreshSocialState();
            onOpenIdentitySettings();
          } catch (err) {
            onShowToast?.(err instanceof Error ? err.message : "设备迁移码无效或已过期");
            onOpenIdentitySettings();
          }
        })();
        return true;
      }
      if (classified.kind === "recovery_code") {
        onOpenIdentitySettings();
        onShowToast?.("已识别到 56 位应急恢复码，请在「好友名片与电子身份证 → 恢复旧账号」中确认导入");
        return true;
      }
      if (classified.kind === "array_pass") {
        setArrayPassInitialUri(trimmed);
        setArrayPassModalOpen(true);
        return true;
      }
      if (classified.kind === "gateway_pairing") {
        onOpenGatewayPairingUri(trimmed);
        return true;
      }
      return false;
    },
    [onOpenGatewayPairingUri, onOpenIdentitySettings, onShowToast, refreshSocialState, socialClient]
  );

  const openJoinArrayPass = useCallback((initialUri?: string) => {
    setArrayPassInitialUri(initialUri ?? "");
    setArrayPassModalOpen(true);
  }, []);

  return {
    socialClient,
    arrayClient,
    socialSupported,
    socialIdentity,
    setSocialIdentity,
    socialQuota,
    socialFriends,
    socialFriendEntities,
    socialLoading,
    socialConnected,
    selfUid,
    friendCardModalOpen,
    setFriendCardModalOpen,
    addFriendModalOpen,
    setAddFriendModalOpen,
    addFriendInitialUri,
    setAddFriendInitialUri,
    arrayPassModalOpen,
    setArrayPassModalOpen,
    arrayPassInitialUri,
    setArrayPassInitialUri,
    openJoinArrayPass,
    unifiedScannerOpen,
    setUnifiedScannerOpen,
    openFriendCard,
    openAddFriend,
    refreshSocialState,
    handleFriendAdded,
    handleUpdateFriendAlias,
    handleToggleBlockFriend,
    handleRemoveFriend,
    handleRouteCatLinkUri,
  };
}
