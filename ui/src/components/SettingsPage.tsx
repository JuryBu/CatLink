import { BatteryCharging, Check, Copy, Link2, Plus, QrCode, RefreshCw, Shield, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { detectPlatform, readLocalGatewayBootstrap } from "../api/platform";
import type { ConnectionProfile, PairingQrPayload, RelayEndpointConfig } from "../api/types";
import { mergePairingIntoConnection, parseCatLinkPairingInput } from "../utils/pairing";

interface SettingsPageProps {
  connection: ConnectionProfile;
  connected: boolean;
  connectionDetail: string;
  onSaveConnection: (next: ConnectionProfile) => Promise<void>;
  onFetchPairingQr: () => Promise<PairingQrPayload | null>;
}

export function SettingsPage({
  connection,
  connected,
  connectionDetail,
  onSaveConnection,
  onFetchPairingQr,
}: SettingsPageProps) {
  const platform = detectPlatform();
  const [endpoints, setEndpoints] = useState<RelayEndpointConfig[]>(
    connection.endpoints.length > 0
      ? connection.endpoints
      : [{ url: "http://127.0.0.1:19800", sni: "", cert_sha256: "", label: "本机网关" }]
  );
  const [authToken, setAuthToken] = useState(connection.auth_token);
  const [notificationsEnabled, setNotificationsEnabled] = useState(connection.notifications_enabled);
  const [importText, setImportText] = useState("");
  const [pairingText, setPairingText] = useState<string | null>(null);
  const [tip, setTip] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (connection.endpoints.length > 0) {
      setEndpoints(connection.endpoints);
    }
    setAuthToken(connection.auth_token);
    setNotificationsEnabled(connection.notifications_enabled);
  }, [connection]);

  const batteryIgnored =
    platform === "android" && window.CatLinkAndroid
      ? window.CatLinkAndroid.isIgnoringBatteryOptimizations()
      : null;

  const handleSave = async () => {
    const cleaned = endpoints
      .map((e) => ({
        ...e,
        url: e.url.trim().replace(/\/+$/, ""),
        sni: (e.sni || "").trim(),
        cert_sha256: (e.cert_sha256 || "").trim().replace(/[:\s]/g, "").toLowerCase(),
        label: (e.label || "").trim(),
      }))
      .filter((e) => e.url.length > 0);
    await onSaveConnection({
      ...connection,
      endpoints: cleaned,
      auth_token: authToken.trim(),
      notifications_enabled: notificationsEnabled,
    });
    setTip("连接配置已保存并立即生效");
  };

  const handleAutoDetectDesktop = async () => {
    const info = await readLocalGatewayBootstrap();
    if (info.found && info.gateway_url && info.auth_token) {
      const nextEps = [{ url: info.gateway_url, sni: "", cert_sha256: "", label: "本机自动发现" }];
      setEndpoints(nextEps);
      setAuthToken(info.auth_token);
      await onSaveConnection({
        ...connection,
        endpoints: nextEps,
        auth_token: info.auth_token,
        notifications_enabled: notificationsEnabled,
      });
      setTip("已自动载入本机私有网关配置并建立直连");
    } else {
      setTip("未检测到本地自动引导文件，可手动填入网关地址（如 http://127.0.0.1:19800）与令牌");
    }
  };

  const handleImportPairing = async () => {
    const raw = importText.trim();
    if (!raw) return;
    try {
      const parsed = parseCatLinkPairingInput(raw);
      const nextConn = mergePairingIntoConnection(
        { ...connection, notifications_enabled: notificationsEnabled },
        parsed
      );
      setEndpoints(nextConn.endpoints);
      setAuthToken(nextConn.auth_token);
      await onSaveConnection(nextConn);
      setImportText("");
      setTip(`配对导入成功（${nextConn.endpoints.length} 条链路），正在建立加密连接！`);
    } catch (err) {
      setTip(err instanceof Error ? err.message : "配对串格式不正确，请粘贴 catlink://pair/v1 链接或 JSON");
    }
  };

  const handleGeneratePairing = async () => {
    const qr = await onFetchPairingQr();
    if (qr) {
      setPairingText(qr.uri || qr.qr_text || JSON.stringify(qr, null, 2));
      setTip("已生成手机端 3 秒配对码（含双云 443 指纹与局域网地址）");
    } else {
      const fallback = JSON.stringify(
        {
          version: 1,
          endpoints,
          auth_token: authToken,
          cluster_secret: connection.cluster_secret,
          owner_peer_id: connection.owner_peer_id,
        },
        null,
        2
      );
      setPairingText(fallback);
      setTip("已导出当前连接配对串，复制到手机端一键导入即可");
    }
  };

  const copyPairing = async () => {
    if (!pairingText) return;
    try {
      await navigator.clipboard.writeText(pairingText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <main
      className="flex-1 overflow-y-auto px-4 md:px-6 pb-28 md:pb-6"
      style={{ paddingTop: "calc(14px + var(--safe-top))" }}
    >
      <div className="max-w-3xl mx-auto space-y-4">
        <div className="glass-panel rounded-[24px] p-5 flex items-center justify-between gap-3 flex-wrap">
          <div>
            <h1 className="text-[17px] font-bold flex items-center gap-2">
              <Link2 className="w-5 h-5" style={{ color: "var(--accent)" }} />
              <span>网关连线、多云 443 配对与保活设置</span>
            </h1>
            <p className="text-[12px] mt-0.5" style={{ color: "var(--text-secondary)" }}>
              当前状态：{connected ? "已连线" : "未连接"}（{connectionDetail || "就绪"}）· 运行端：
              {platform === "tauri" ? "桌面端" : platform === "android" ? "安卓手机端" : "网页端"}
            </p>
          </div>
          {platform === "tauri" && (
            <button
              type="button"
              onClick={() => void handleAutoDetectDesktop()}
              className="glass-chrome spring-btn px-3 py-1.5 rounded-full text-[12px] flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>自动读取本机网关</span>
            </button>
          )}
        </div>

        {tip && (
          <div
            className="anim-pop glass-panel rounded-2xl px-4 py-2 text-[12px] font-medium"
            style={{ color: "var(--accent-strong)" }}
          >
            {tip}
          </div>
        )}

        {/* Android Keep-Alive Helper */}
        {platform === "android" && (
          <section className="glass-panel rounded-[24px] p-4 flex items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="font-semibold text-[13px] flex items-center gap-1.5">
                <BatteryCharging className="w-4 h-4" style={{ color: "var(--ok)" }} />
                <span>通用安卓后台保活与锁屏秒收提醒</span>
              </div>
              <div className="text-[11.5px]" style={{ color: "var(--text-secondary)" }}>
                当前电池优化白名单：{batteryIgnored ? "已放行（推荐）" : "未放行，锁屏后可能延迟收信"}
              </div>
            </div>
            <button
              type="button"
              onClick={() => window.CatLinkAndroid?.openBatteryOptimizationSettings()}
              className="spring-btn px-3 py-1.5 rounded-full text-[12px] font-medium cursor-pointer shrink-0"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              去放行保活
            </button>
          </section>
        )}

        {/* Endpoint List & Token */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-semibold">网关与双云 443 端点列表（自动故障切换）</span>
            <button
              type="button"
              onClick={() =>
                setEndpoints((prev) => [
                  ...prev,
                  { url: "", sni: "catrelay-v1.internal", cert_sha256: "", label: "备用云节点" },
                ])
              }
              className="glass-chrome spring-btn px-2.5 py-1 rounded-full text-[11.5px] flex items-center gap-1 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>新增节点</span>
            </button>
          </div>

          <div className="space-y-2.5">
            {endpoints.map((ep, idx) => (
              <div
                key={idx}
                className="p-3 rounded-2xl space-y-2"
                style={{
                  background: "rgba(var(--surface-rgb), 0.42)",
                  border: "1px solid var(--border-subtle)",
                }}
              >
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={ep.label || ""}
                    onChange={(e) =>
                      setEndpoints((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, label: e.target.value } : item))
                      )
                    }
                    placeholder="备注名（如 局域网 / 上海443）"
                    className="w-36 px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[12px]"
                    style={{ color: "var(--text-primary)" }}
                  />
                  <input
                    type="text"
                    value={ep.url}
                    onChange={(e) =>
                      setEndpoints((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, url: e.target.value } : item))
                      )
                    }
                    placeholder="http://127.0.0.1:19800 或 https://<云IP>:443"
                    className="flex-1 px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[12px]"
                    style={{ color: "var(--text-primary)" }}
                  />
                  {endpoints.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setEndpoints((prev) => prev.filter((_, i) => i !== idx))}
                      className="p-1.5 rounded-xl opacity-70 hover:opacity-100 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input
                    type="text"
                    value={ep.sni || ""}
                    onChange={(e) =>
                      setEndpoints((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, sni: e.target.value } : item))
                      )
                    }
                    placeholder="可选 TLS SNI（如 catrelay-v1.internal）"
                    className="px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[11.5px]"
                    style={{ color: "var(--text-primary)" }}
                  />
                  <input
                    type="text"
                    value={ep.cert_sha256 || ""}
                    onChange={(e) =>
                      setEndpoints((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, cert_sha256: e.target.value } : item
                        )
                      )
                    }
                    placeholder="可选纯 IP 证书 SHA-256 指纹（64 位十六进制）"
                    className="px-2.5 py-1.5 rounded-xl bg-black/5 outline-none text-[11.5px] font-mono"
                    style={{ color: "var(--text-primary)" }}
                  />
                </div>
              </div>
            ))}
          </div>

          <div className="space-y-1.5">
            <label className="text-[12px] font-medium flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5" />
              <span>访问令牌（Bearer Token · 仅存本机私有区）</span>
            </label>
            <input
              type="password"
              value={authToken}
              onChange={(e) => setAuthToken(e.target.value)}
              placeholder="填入本机网关或云阵列鉴权令牌"
              className="w-full px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12.5px] font-mono"
              style={{ color: "var(--text-primary)" }}
            />
          </div>

          <div className="flex items-center justify-between pt-1">
            <label className="flex items-center gap-2 text-[12.5px]">
              <input
                type="checkbox"
                checked={notificationsEnabled}
                onChange={(e) => setNotificationsEnabled(e.target.checked)}
                className="w-4 h-4 accent-[var(--accent)]"
              />
              <span>开启新消息系统弹窗 / 锁屏提醒</span>
            </label>
            <button
              type="button"
              onClick={() => void handleSave()}
              className="spring-btn px-4 py-2 rounded-full text-[12.5px] font-semibold cursor-pointer"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              保存并重连
            </button>
          </div>
        </section>

        {/* Fast Pairing Export / Import */}
        <section className="glass-panel rounded-[24px] p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <div className="text-[13px] font-semibold flex items-center gap-1.5">
              <QrCode className="w-4 h-4" />
              <span>一键配对导入 / 导出（手机 3 秒连上）</span>
            </div>
            <button
              type="button"
              onClick={() => void handleGeneratePairing()}
              className="glass-chrome spring-btn px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer"
            >
              导出配对配置串
            </button>
          </div>

          {pairingText && (
            <div className="space-y-1.5">
              <pre className="p-3 rounded-2xl bg-black/20 text-[11px] font-mono overflow-x-auto max-h-40 selectable-text">
                {pairingText}
              </pre>
              <button
                type="button"
                onClick={() => void copyPairing()}
                className="spring-btn px-3 py-1 rounded-full text-[11.5px] flex items-center gap-1 cursor-pointer"
                style={{ background: "var(--accent-soft)", color: "var(--accent-strong)" }}
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copied ? "已复制" : "复制配对串"}</span>
              </button>
            </div>
          )}

          <div className="flex gap-2">
            <input
              type="text"
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder="在此粘贴 catlink://pair/v1 配对链接或 JSON，一键完成多云与令牌配置..."
              className="flex-1 px-3 py-2 rounded-2xl bg-black/5 outline-none text-[12px]"
              style={{ color: "var(--text-primary)" }}
            />
            <button
              type="button"
              onClick={() => void handleImportPairing()}
              className="spring-btn px-3.5 py-2 rounded-full text-[12px] font-medium cursor-pointer shrink-0"
              style={{ background: "var(--accent)", color: "var(--accent-text)" }}
            >
              一键导入
            </button>
          </div>
        </section>
      </div>
    </main>
  );
}
