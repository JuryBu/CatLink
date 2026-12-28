# CatLink AI Agent 接入指南与开放客户端协议规范

CatLink 将 **AI Agent 与开发者自建桥接** 视为与图形界面同等重要的一等公民。本文档提供面向 AI Agent 与桥接开发者的完整接入规范，涵盖安全与防风控硬红线、开放客户端协议 v1、主流桌面 Agent 安全接入范式、五端格式清洗与混合去重规则、自建 443 云中继与配对格式、开源生态升级路径以及端到端实证验收清单。

> **逻辑云阵列选型与新朋友接入**：如果你正在帮新朋友评估「零成本扫码加入现有逻辑阵列体验」或「自租 1～2 台国内轻量云搭建专属逻辑阵列」，以及查看脱敏实测资源基线与权限边界，请先阅读配套指南 [docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md](CLOUD_ARRAY_AND_JOIN_GUIDE.md)。

> [!CAUTION]
> **安全与防风控硬红线（任何 AI Agent 与桥接实现必须无条件遵守）**
> 1. **严禁伪造或逆向上游云端 API**：禁止逆向厂商私有云端接口、提取账号 Cookie / Session Token 伪造官方客户端请求、篡改认证头或设备指纹，禁止私自并发刷取上游模型接口。所有上游模型请求必须由官方本地桌面客户端按原样发起。
> 2. **强制回环隔离与最小权限边界**：所有本机自建桥接服务必须绑定 `127.0.0.1` 回环地址，并强制启用独立高熵随机 Bearer Token 与明确白名单；`GET /api/v1/pairing/qr` 仅允许本机回环访问；面向 5G / 公网的云 RPC 通道严禁暴露 `/internal/*` 内部路由或本机绝对文件系统路径。
> 3. **严守两阶段 Fail-Closed 投递语义**：发包前建连失败（0 字节未发送）允许带抖动的指数退避重试；**发包后断流或超时（上游可能已开始执行）必须标记为 `unknown` 并回查状态，严禁对已有输出或已执行工具的回合自动重放**。
> 4. **严禁外泄敏感凭据**：禁止在日志、终端摘要或公开 Issue 中回显 `auth_token`、`cluster_secret`、配对 URI、`x-codeium-csrf-token`、非文档示例 IP 或真实用户目录路径。

---

## 1. 核心设计原则与防踩坑索引 Top 4

### 为什么不提供“一键黑盒魔改脚本”

不同开发者的操作系统、IDE 安装目录、网络代理策略与活跃会话环境差异极大，硬编码的一键式黑盒修改脚本极易破坏本机配置或误伤运行中的对话。CatLink 采用 **“开放协议 + AI Agent 一等公民”** 模式：

- **无需 fork 或重新编译 CatLink 官方客户端（Android APK / Windows EXE）**：只需在本地实现或配置符合开放协议 v1 的桥接网关，官方客户端即可通过 `GET /api/v1/bootstrap` 能力协商自动点亮对应交互组件（流式回复、停止按钮、插队/排队、选择题卡片、`/` 斜杠命令面板等）。
- **让你的 AI Agent 读完本文档再按环境施工**：遵循“先只读探测、再最小改动、最后端到端实测”的工程秩序，在零破坏前提下接入单 Agent 或升级完整开源生态。

### 防踩坑索引 Top 4

| # | 高频坑点 | 必须遵守的正确做法 |
|---|---|---|
| **1** | **盲改配置或误杀宿主进程** | **只读探测与零破坏红线**：先只读检查运行进程、监听端口、现有配置与 `/api/v1/health`；修改任何配置文件前先备份并保留独立回退路径；严禁盲杀用户正在运行的桌面 Agent / IDE 进程，严禁直接篡改宿主本地会话数据库或 JSONL 历史文件。 |
| **2** | **明文监听 `0.0.0.0` 或手机局域网偶发断流** | **严守端口与网络边界**（见下表）：纯 HTTP 仅听 `127.0.0.1`；局域网直连强制 Pinned-TLS 且服务端必须设 `keepAliveTimeout = 65s`（防止 Node.js 默认 5 秒空闲 `FIN` 与移动端连接池复用产生竞态断流）；公网 / 5G 走 `TCP :443` 证书钉扎。 |
| **3** | **超时盲重试导致重复执行或重影气泡** | **原子校验与 Fail-Closed 契约**：配置落盘使用临时文件校验后原子替换；发信/控制严格区分发包前与发包后阶段，发后超时一律标 `unknown` 回查游标；流式增量强制携带单调递增 `delta_seq` 防乱序与重复追加。 |
| **4** | **看到端口监听就宣告配置完成** | **必须通过 3 条端到端真验收命令**（见第 8 节）：完整验证 ① 健康与能力协商 → ② 真实消息收发 + 流式/状态回执 → ③ 断线重连补齐与重启恢复。 |

#### 端口与网络边界速查表

| 传输层级 | 监听与绑定要求 | TLS / 鉴权要求 | 关键运行时参数 |
|---|---|---|---|
| **本机回环（桌面端 / 本机桥）** | 仅绑定 `127.0.0.1:<port>`（例如 `127.0.0.1:19800`） | 独立随机 `Authorization: Bearer <TOKEN>`（`/api/v1/health` 可免鉴权）；`/api/v1/pairing/qr` 仅限回环 | 禁止监听 `0.0.0.0` 明文 HTTP |
| **局域网直连（LAN Wi-Fi）** | 局域网 HTTPS 端口（典型端口 `19843`） | 自签叶证书 + 客户端强制 `cert_sha256` 钉扎（默认 SNI `catlink-lan.internal`）+ Bearer Token | **服务端必须设置 `keepAliveTimeout >= 65000 ms` 且 `headersTimeout > keepAliveTimeout`**，避免移动端连接池 5s FIN 竞态 |
| **公网 / 5G 通道** | 仅开放公网 `TCP :443` | 四层零解密 SNI 复用 + 客户端叶证书 `cert_sha256` 强钉扎 + 端到端加密集群密钥 | 严禁暴露 `/internal/*`、本机文件系统路径或未鉴权管理口 |

---

## 2. 安全、隔离与两阶段 Fail-Closed 投递契约

### 2.1 认证、白名单与最小暴露面

1. **凭据隔离**：桥接侧生成的 `auth_token` 应至少为 256-bit 密码学随机值（如 64 位 hex 或 URL-safe Base64），独立存储于用户私有目录且权限收紧（POSIX `0600` / Windows 仅当前用户可读）。
2. **实体与路由白名单**：桥接只向 CatLink 暴露允许交互的实体目录（`/api/v1/directory`）与标准 `/api/v1/*` 客户端接口；不得把宿主内部管理 RPC、调试接口、原始环境变量或磁盘任意文件读写代理至 CatLink 端口。
3. **路径脱敏**：无论工作区名还是附件预览，均仅返回展示所需的叶目录名或受控 `file_id`；不要通过外网 RPC 响应返回包含本机绝对路径的内部字段。

### 2.2 两阶段 Fail-Closed 投递状态机

桥接向桌面 Agent（或向上游中继）投递用户输入与控制指令时，必须将一次请求严格拆分为两个阶段：

```text
[准备发送]
   │
   ├─(阶段 1：发包前失败 — 0 字节已发送，如 ECONNREFUSED / DNS 失败 / 本地队列校验拒绝)
   │    └─> 允许安全退避重试（带随机抖动 + 上限次数）
   │
   └─(阶段 2：请求已发出后发生超时 / EOF / RST / 进程断开)
        └─> 强制标为 `unknown`（绝不盲目重发！）
             └─> 通过只读查询接口校态（如 Codex `thread/read` / `thread/turns/list`，或网关 `since_cursor` 回查）
                  ├─ 已落盘/已开始推理/已执行工具 ─> 同步真实状态，终止重试
                  └─ 确认上游 0 副作用且未接收     ─> 仅在明确确认未送达后由用户决定或按幂等键补发
```

> [!IMPORTANT]
> 对 AI Coding Agent 而言，盲目重发一次包含写文件、执行 Shell 或调用外部 API 的指令会造成不可逆的副作用或双倍成本。**宁可向用户呈现一次明确的 `unknown` 状态并引导查态，也绝不可在发包后断流时自动重放回合。**

---

## 3. CatLink 开放客户端协议 v1（按能力自动亮灯）

CatLink 客户端不与任何单一后端强耦合。任何本地桥接或自建网关只要实现最小 HTTP + WebSocket 接口并声明 `capabilities`，官方客户端就会自动适配并亮起对应 UI 能力。

### 3.1 通用传输、信封与编码约定

- **鉴权方式**：
  - HTTP 接口在请求头携带 `Authorization: Bearer <YOUR_AUTH_TOKEN>`（仅 `GET /api/v1/health` 免鉴权）；
  - WebSocket 连接通过查询参数鉴权：`ws(s)://<host>/api/v1/ws?token=<URL_ENCODED_TOKEN>`；客户端每 `25s` 发送 `{"type":"ping"}`，若 `12s` 内未收到 `{"type":"pong"}` 或任意有效帧则主动重建连接。
- **统一响应信封**：
  - 成功：`{ "ok": true, "data": { ... } }`
  - 失败：`{ "ok": false, "error_code": "ERR_CODE", "error_message": "人类可读错误说明" }`
- **路径参数编码铁律**：`entity_id` 通常包含冒号（例如 `conv:local:codex:example-thread-01`）。凡是放入 URL 路径段 `:entityId` 或查询字符串时，**客户端与调用方都必须进行标准 URL 编码**（编码后形如 `conv%3Alocal%3Acodex%3Aexample-thread-01`），服务端路由层必须先解码再匹配实体。

### 3.2 能力协商：`GET /api/v1/bootstrap` 与降级链

客户端连接网关后优先请求 `GET /api/v1/bootstrap` 获取网关级能力声明：

```json
{
  "ok": true,
  "data": {
    "protocol_version": "1.0",
    "bridge_name": "catlink-codex-bridge",
    "bridge_version": "0.1.0",
    "machine_id": "workstation-01",
    "capabilities": {
      "streaming_delta": true,
      "live_run_state": true,
      "stop_generation": true,
      "explicit_interrupt": true,
      "interactive_questions": true,
      "structured_blocks": true,
      "rich_visualizations": true,
      "slash_commands": true,
      "hybrid_dedup": false,
      "communication_core": false
    },
    "feedback_endpoint": "/api/v1/diagnostics/client-logs",
    "docs_url": "https://github.com/JuryBu/CatLink/blob/main/docs/AGENT_GUIDE.md"
  }
}
```

**降级与合并规则（与客户端 `resolveEffectiveCapabilities` 一致）**：
1. 若网关未实现 `/api/v1/bootstrap`（局域网返回 `404` / `501` 或 5G RPC 白名单返回 `403`），客户端会静默缓存探测结果并降级检查 `GET /api/v1/health` 响应中的可选 `capabilities` 对象，不再重复打扰老网关；
2. `GET /api/v1/directory` 中的每个实体均可附带单实体级 `capabilities`、`channel_mode`（`"communication_core" | "direct_agent" | "hybrid"`），以及以下开放分类元数据（供客户端自动将 **CLI 终端会话** 与 **已归档会话** 从活跃桌面列表中清晰隔离）：
   - **CLI / 终端会话分离**：在实体上透传 `surface: "cli"`（或 `origin_surface: "cli"` / `session_kind: "cli"` / `meta.originator: "codex_cli_rs"` / `host: "codex-cli"`，或直接放入 `sections.cli`），客户端会自动将其与桌面端拆分（如 `Codex` vs `Codex CLI`、`AG` vs `AG CLI` 独立端页签与独立文件夹，行内展示 `CLI` 徽章，并在同时存在桌面与 CLI 时亮出运行形态快筛）；未携带上述字段的老网关行为 100% 保持不变。
   - **归档会话独立收纳**：在实体上透传 `archived: true`（或 `is_archived: true` / `archived_at_ms > 0` / `status: "archived"` / `meta.archived: true`，或直接放入 `sections.archived`），客户端会自动将其从常规主列表与活跃项目文件夹隔离至独立的「已归档会话」收纳区（支持按文件夹浏览、全局搜索命中及用户一键恢复）；无归档会话时收纳区自动隐藏。
3. 合并优先级为 **单实体 `capabilities` 覆盖网关全局 `capabilities`**，未知布尔键安全保留不报错。这使得同一个网关下可同时挂载“支持流式停止的 Codex 对话”与“仅基础收发的只读通知源”。

### 3.3 全部能力开关一览

| 能力键（`capabilities.*`） | 分类 | 设为 `true` 后官方客户端自动亮起的行为 |
|---|---|---|
| `streaming_delta` | Agent 交互 | 接收 `message_delta` 帧，在同一气泡内流式追加/替换渲染 Markdown 与代码块 |
| `live_run_state` | Agent 交互 | 接收 `conversation_run_state` 帧，精细显示思考中、流式回复、工具执行中、等待决策等阶段 |
| `stop_generation` | Agent 交互 | 当运行状态活跃且 `can_stop !== false` 时，发送栏亮起停止按钮，点击调用 `/stop` |
| `explicit_interrupt` | Agent 交互 | 输入栏提供“中途直插（`interrupt`）/ 空闲排队（`queue`）”发送模式切换 |
| `interactive_questions` | Agent 交互 | 将 `interactive_prompt` 渲染为可点击单选/多选卡片并支持自定义补充回复 |
| `structured_blocks` | Agent 交互 | 按统一积木块协议渲染思考过程折叠（`thinking`）、多步任务计划（`plan`）、子代理协作（`subagent`）、工具步骤（`tool_call`）、ANSI 彩色终端（`terminal`）、代码 Diff（`diff`）、危险操作审批（`approval`）、指标卡（`kv_card`）、提示框（`callout`）及任意未知新工具安全降级卡 |
| `rich_visualizations` | Agent 交互 | 点亮隔离沙盒 2D/3D 交互 HTML/Canvas/WebGL 画布（`html_widget`，支持内联 `html` ≤ 4 MiB、附件 `file_id` ≤ 25 MiB 及裸 `visualize {"path":...}` 自动配对）、离线 Mermaid 矢量图（`diagram` / ```` ```mermaid ````）、白名单 SVG 矢量图（`svg` / ```` ```svg ```` / `.svg` 附件）、轻量数据图表（`chart` / ```` ```chart ````）、多图画廊（`gallery`）与产物文件卡（`file_card`） |
| `slash_commands` | Agent 交互 | 输入 `/` 时请求 `/api/v1/commands` 并与宿主内置命令、用户自定义命令合并提示 |
| `hybrid_dedup` | Agent 交互 | 启用交流核心与原生直连双源混合视图 O(1) 主键去重与高质量气泡择优 |
| `communication_core` | 生态扩展 | 启用跨机多宿主互联、协作交流板、事件引擎、五段持久化进度轨与跨设备配置同步 |
| `boards` | 生态扩展 | 启用多 Agent 协作交流板创建、成员邀请、楼层与 `@mentions` |
| `remote_control` | 生态扩展 | 启用高刷原画远控设备卡片与会话编排 |
| `remote_terminal` | 生态扩展 | 启用零显存 ConPTY 远程终端 |
| `wireless_adb` | 生态扩展 | 启用手机前台弹窗授权的穿云无线 ADB 调试隧道 |
| `p2p_friends` | 社交 P2P | 启用类 QQ 扫码直加好友（`catlink://f1#`）与端到端加密 1v1 真人私聊（`dm:*`） |
| `direct_relay_v2` | 社交 P2P | 启用客户端独立直连逻辑云阵列 `:443`（`CRLY\x02`）与 `catlink://d1#` 新设备防穷举迁移 / 56 位应急恢复码 |
| `mixed_rooms_reserved` | 社交 P2P | 预留多人 + 各自 Agent 混合群（`room:*`）扩展槽位 |
| `friend_context_refs` | 社交 P2P | 启用在 AI 对话中 `@` 真人好友只读上下文围栏 |
| `logical_array_v3` | 逻辑阵列 | 启用逻辑阵列一等抽象与原生单进程多租户端到端零知识隔离 |
| `tenant_isolation_v3` | 逻辑阵列 | 启用不同账户间零共享电脑/AI 的严格隔离，支持免 `cluster_secret` 的 `catlink://p2#` (`v: 3`) 亲友电脑配对 |
| `domain_admin_console` | 逻辑阵列 | 启用主力电脑管理总钥匙控制台与手机日常运维证一键静默下发 / 1 秒全云挂失 |
| `array_access_pass_v3` | 逻辑阵列 | 启用 `catlink://a1#` 可撤销、限配额亲友分享通行证（`full_tenant` / `chat_only`）与离线安全码核验 |
| `remote_relay_tenant_tickets` | 逻辑阵列 | 启用按人授权的 5G 远控转发票据与跨好友弹窗批准远程协助 |
| `origin_rehydrate_v1` | 附件存储 | 启用 AI 本地原件安全索引与按需回源重下（缓存被清或 LRU 淘汰后自动复验回源，精准区分 `409 ORIGIN_FILE_MODIFIED` / `404 ORIGIN_FILE_MISSING` / `403 ORIGIN_FILE_FORBIDDEN`） |
| `selective_clear_uploads_v1` | 附件存储 | 启用 `POST /api/v1/storage/clear-cache` 的 `clear_uploads_mode: "older_images"` 分级清理（仅清理 24 小时前旧原图，保护音频、视频与文档） |
| `large_outbound_attachments_v1` | 附件存储 | 启用 AI 外发单条最多 32 件、单件 4 GiB（总计 8 GiB）大礼包零拷盘索引直发与按需 5G 8 MiB 分片流式拉取 |

> **可选 `owner_outbound_limits` 元数据（`/api/v1/bootstrap` 顶层字段，配套 `large_outbound_attachments_v1`）**：网关可声明 `{ max_attachments, max_single_bytes, max_total_bytes, direct_origin_threshold_bytes }`（均为正整数），告知客户端当前 AI 外发单条数量、单件/总字节限额与大件零拷盘直索引阈值。

> **逻辑阵列本地门面与事件（当 `logical_array_v3 = true` 时生效）**：
> - 成员与接入接口：`/api/v1/array/status`、`POST /api/v1/array/pass/inspect`、`POST /api/v1/array/join`、`POST /api/v1/array/leave`（自主退出仅清云端暂存，100% 保留本地永久历史）。
> - 管理员控制接口（高危冷根操作强制 `127.0.0.1` loopback）：`/api/v1/admin/domain/{init,overview,topology/sync,passes,passes/:id/revoke,tenants,tenants/:uid,tenants/:uid/kick,delegations,delegations/:id/revoke}`。
> - 无 `cluster_secret` 亲友电脑配对格式：`catlink://p2#` 载荷带 `"v": 3`、`"d": "<domain_id>"`、`"u": "<tenant_uid>"`、`"b": "<bridge_peer_id>"` 与 `"t": "<auth_token>"`（严禁包含 `"s"`/`cluster_secret`）。
> - 逻辑阵列实时 WS 事件：`array_status_updated`、`domain_topology_updated`、`tenant_kicked`、`delegation_revoked`。

### 3.4 标准 WebSocket 实时事件帧

服务端通过 `/api/v1/ws` 推送 JSON 事件帧 `{ "type": "<event_type>", "data": { ... } }`：

#### 1. `message_delta`（流式增量帧）

支持 `mode: "append"`（增量追加）与 `mode: "replace"`（整段快照覆盖）。务必为同一条 `msg_id` 分配严格单调递增的 `delta_seq`，客户端自动丢弃旧序号或重复分片，防止网络乱序撕裂文本。

```json
{
  "type": "message_delta",
  "data": {
    "msg_id": "msg_stream_01",
    "entity_id": "conv:local:codex:example-thread-01",
    "mode": "append",
    "delta": "已完成端口探测，发现 19800 端口可用。\n",
    "delta_seq": 3,
    "status": "streaming",
    "turn_id": "turn_20260101_001",
    "updated_at_ms": 1767225603120,
    "sender_display": {
      "title": "Codex",
      "host": "codex",
      "machine_id": "workstation-01"
    },
    "meta": {}
  }
}
```

- `status` 取值：`"streaming"`（生成中）、`"final"`（正常收尾）、`"aborted"`（已被中止）。
- 字段兼容：客户端同时接受 `msg_id` / `message_id` 与 `entity_id` / `target_entity`。
- 结构化块增量：可在 `data.meta.block_deltas` 附带数组，按稳定 `id` 同步增量更新思考文本、工具输出或状态收敛。

#### 2. `message_upsert`（完整消息落盘 / 校对帧）

用于在流式结束后同步最终结构化消息，或推送非流式完整消息。同 `msg_id` 会就地合并更新而不产生重复气泡，并保留已有五段进度 `states`。

```json
{
  "type": "message_upsert",
  "data": {
    "msg_id": "msg_stream_01",
    "target_entity": "conv:local:codex:example-thread-01",
    "from_peer": "P_agent",
    "from_machine": "workstation-01",
    "origin_kind": "agent_peer",
    "created_at_ms": 1767225600000,
    "op": "chat",
    "source": "direct_agent",
    "recipients": [],
    "body": "已完成端口探测，发现 19800 端口可用。下一步将执行健康检查。",
    "meta": {
      "stream_status": "final",
      "turn_id": "turn_20260101_001"
    },
    "sender_display": {
      "title": "Codex",
      "host": "codex",
      "machine_id": "workstation-01"
    },
    "states": []
  }
}
```

#### 3. `conversation_run_state`（精细运行状态帧）

用于驱动顶栏状态提示与停止按钮显隐，会自动映射覆盖旧版 `presence_update`，避免出现双状态徽章冲突：

```json
{
  "type": "conversation_run_state",
  "data": {
    "entity_id": "conv:local:codex:example-thread-01",
    "phase": "tool_running",
    "detail": "正在运行单元测试",
    "turn_id": "turn_20260101_001",
    "can_stop": true,
    "updated_at_ms": 1767225604500
  }
}
```

- `phase` 合法枚举：`"idle"` | `"queued"` | `"thinking"` | `"streaming"` | `"tool_running"` | `"waiting_input"` | `"done"` | `"error"`。
- 当 `phase` 为 `thinking` / `streaming` / `tool_running` / `queued` 时视为活跃运行态；结合 `can_stop` 决定是否展示停止控件。

#### 4. `interactive_prompt`（交互式选择题卡片帧）

可作为独立 WS 事件推送，也可直接附着在消息的 `meta.interactive_prompt` 中随历史记录持久化回显：

```json
{
  "type": "interactive_prompt",
  "data": {
    "prompt_id": "prompt_001",
    "entity_id": "conv:local:codex:example-thread-01",
    "msg_id": "msg_q_01",
    "question": "检测到两个候选构建目标，请选择本轮验证范围：",
    "multi_select": false,
    "allow_custom_text": true,
    "status": "pending",
    "expires_at_ms": 1767226200000,
    "options": [
      {
        "id": "ui_tests",
        "label": "仅运行前端单测与脱敏门禁",
        "description": "耗时约 5 秒，适合文档与前端改动",
        "recommended": true
      },
      {
        "id": "full_build",
        "label": "执行完整桌面构建",
        "description": "包含 TypeScript 类型检查与 Vite 打包"
      }
    ]
  }
}
```

#### 5. `agent_block_upsert`（流式结构化积木块增量/更新帧 · v0.6.2）

面向任意桌面 Agent 的深度思考、工具调用、代码 Diff、操作审批以及未来新工具形态，客户端提供独立 WS 帧 `agent_block_upsert`（也可在 `message_delta.meta.block_deltas` 中随文增量附带，并在历史消息 `message.meta.blocks[]` 中原样持久回显）：

```json
{
  "type": "agent_block_upsert",
  "data": {
    "entity_id": "conv:local:codex:example-thread-01",
    "msg_id": "msg_stream_01",
    "mode": "append",
    "updated_at_ms": 1767225605120,
    "block": {
      "id": "think_01",
      "type": "thinking",
      "status": "running",
      "delta": "先检查网关心跳间隔与 TLS 证书指纹..."
    }
  }
}
```

#### 6. 通用结构化积木块与全系富可视化规范（`meta.blocks[]` · v0.8.2 全覆盖）

为避免客户端与单个 Agent 的私有工具硬绑定，任意桥接只需把宿主的内部事件或可视化输出映射为以下标准积木块即可直接复用官方手机与桌面双端原生 UI（同时兼容快捷字段 `meta.thinking` / `meta.reasoning` / `meta.plan` / `meta.steps` / `meta.tool_calls` / `meta.diffs` / `meta.widgets` / `meta.artifacts` / `meta.visualizations` / `meta.approval`；客户端也会自动抽取正文围栏外 `<think>` 标签、```` ```mermaid ```` / ```` ```svg ```` / ```` ```chart ```` 代码块、GFM `> [!NOTE|TIP|IMPORTANT|WARNING|CAUTION]` 提示框，以及裸 `visualize {"path":"..."}` 指令）：

| `block.type`（含兼容别名） | 用途 | 关键字段 | 典型宿主事件映射参考 |
|---|---|---|---|
| `html_widget`（`artifact` / `visualization` / `visualize` / `html` / `widget` / `canvas`） | **隔离沙盒 2D/3D 交互式 HTML/Canvas/WebGL 画布**（气泡内联自测高 + 一键全屏拖拽旋转 + 查看源码；全局 LRU 最多 2 活跃槽位防内存暴涨） | `id`, `title`, `html?`（内联 ≤ 4 MiB）或 `file_id?`/`attachment_url?`（附件 ≤ 25 MiB）, `filename?`, `height_px?`, `badge?`, `auto_preview?` | Codex `visualize`（任务树/3D 齿轮/多方块模型）、Antigravity `generative_ui`、Claude Artifacts |
| `diagram`（`mermaid` / `flowchart` / `graph`） | 零依赖离线 Mermaid 矢量图（支持 `flowchart`/`sequenceDiagram`/`stateDiagram`/`pie`/`mindmap`/`classDiagram`/`erDiagram`/`timeline`，可放大缩放与切源码） | `id`, `code`, `title?`, `summary?` | 任意 Agent 输出架构图、时序图、状态机与流程拓扑 |
| `svg`（`vector` / `graphic`） | 白名单清洗原生 SVG 矢量图（剥除 `<script>`/`<foreignObject>`/`on*`/外链，浅深底色与全屏缩放） | `id`, `svg`, `title?`, `summary?` | Claude / Gemini / Codex 直接生成的矢量图与 `.svg` 附件 |
| `chart`（`bar_chart` / `line_chart` / `pie_chart` / `plot`） | 轻量响应式数据图表（`bar`/`line`/`area`/`pie`/`donut`/`scatter`，悬停数据提示 + 一键切数据表） | `id`, `chart_type`, `labels[]`, `series: [{name, values[], color?}]`, `unit?`, `title?` | 指标对比、基准测试结果、耗时分布 |
| `plan`（`checklist` / `todo` / `steps` / `task_list`） | 多步任务计划与实时进度条（支持流式就地刷新五态：`pending`/`in_progress`/`done`/`skipped`/`failed`） | `id`, `title`, `steps: [{id?, title, status, detail?}]`, `summary?` | Antigravity `update_steps`、Codex `update_plan`、Claude Code `TodoWrite` |
| `terminal`（`shell` / `console` / `command_output` / `bash` / `powershell`） | 专用命令执行卡，内置零 XSS ANSI 16/256/24-bit 彩色输出渲染、换行与复制 | `id`, `command`, `output`, `cwd?`, `exit_code?`, `status`, `duration_ms?` | Codex `command_execution`、AGY `run_command`、CC `Bash` |
| `subagent`（`agent_task` / `delegation` / `swarm_worker` / `worker`） | 子代理 / 多 Agent 委派协作状态卡（角色、模型、任务、耗时与回执折叠） | `id`, `role`, `task`, `model?`, `status`, `duration_ms?`, `output?` | AGY `invoke_subagent` / `swarm`、Codex Subagents、CC `Agent` |
| `thinking`（`reasoning` / `thought`） | 思考过程折叠胶囊（运行中脉动、收尾显示耗时与摘要） | `id`, `content`/`delta`, `status`, `duration_ms`, `title?`, `default_open?` | Codex `reasoning` / AGY 思考段 / DeepSeek `<think>` / Claude Thinking |
| `tool_call`（`tool` / `command` / `function_call`） | 通用工具执行步骤卡（旋转/绿勾/红叉、耗时、退出码、ANSI 彩色输出美化） | `id`, `tool_name`, `summary?`, `status`, `duration_ms?`, `args?`, `output?`, `exit_code?` | MCP 工具调用 / 通用函数调用 |
| `diff`（`file_change` / `patch`） | 文件改动 Diff 卡片（自动清理 `\\?\`、统计 `+N/-M`、红绿逐行高亮） | `id`, `file_path`, `hunks`, `additions?`, `deletions?`, `language?` | Codex `file_change` / AGY `edit_file` / CC `Edit` |
| `approval`（`permission_request` / `command_approval`） | 危险命令/写文件操作审批卡（风险分级、同步防双提交、提交即锁） | `id`, `approval_id`, `title?`, `command_or_detail`, `risk`, `status`, `options?` | Codex 执行审批请求 / CC 权限确认 / WSF 危险操作确认 |
| `callout`（`alert` / `notice` / `banner`） | 醒目语义提示框（`note`/`tip`/`important`/`warning`/`caution`，亦自动兼容 Markdown `> [!NOTE]`） | `id`, `tone`, `content`, `title?` | 风险提醒、注意事项、阶段结论高亮 |
| `gallery`（`carousel` / `media_compare` / `images`） | 多图画廊 / Before-After 对比图（点击直通 CatLink 无损灯箱） | `id`, `layout` (`grid\|compare`), `items: [{file_id?\|url?, label?, caption?}]`, `title?` | 视觉对比图、多视角截图、UI 评审图 |
| `file_card`（`artifact_file` / `attachment_card`） | 产物/报告文件卡（绑定 `file_id` 一键直达内置预览弹窗） | `id`, `name`, `file_id?`, `url?`, `bytes?`, `mime?`, `summary?`, `badge?` | 导出报告、HTML/SVG/PDF 产物 |
| `kv_card`（`status_card` / `metrics` / `card`） | 指标、构建验证或环境快照键值卡片 | `id`, `title`, `badge?`, `tone`, `summary?`, `items: [{label, value}]` | CI 结果摘要、单测统计、诊断指标卡 |
| *任意未知 `type`* | 面向未来奇特工具的安全降级折叠卡（零崩溃、零丢字段、防 XSS） | `id`, `type`, `title?`, `summary?`, 任意 JSON 字段 | 未来新增 MCP 专用工具、自定义插件块 |

##### Codex `visualize` / 3D 交互 HTML 双通道零痛对接范式（内嵌 & 附件双支持）

当本地桌面 Agent（如 Codex）产出交互式 HTML/Canvas/WebGL 可视化文件（如 `quest-ages.html`、`gear-3d.html`）时，桥接可自由二选一或同时使用：

1. **内联模式（适合 ≤ 4 MiB 自包含交互网页，零额外上传请求）**：在 `meta.blocks[]` 中直接附带：
   ```json
   {
     "id": "vis_gear_3d",
     "type": "html_widget",
     "title": "联合机床 · 传动演示",
     "filename": "gear-3d.html",
     "badge": "3D / WebGL",
     "height_px": 380,
     "html": "<!doctype html><html>...</html>"
   }
   ```
2. **附件模式（适合大体积 3D / WebGL2 网页，上限 25 MiB，同时方便下载与转发）**：通过网关附件上传获得 `file_id` 后，既可在 `meta.blocks[]` 中传入 `{"id":"vis_1","type":"html_widget","title":"联合机械加工中心","filename":"machine-3d.html","file_id":"f_xxx"}`，**也可**保留原消息正文中的 `visualize {"path":".../quest-ages.html"}` 并把同名 `.html` 文件挂在该消息的 `attachments[]` 中——CatLink 客户端会自动将两者配对成可一键启动的内联 + 全屏 3D 交互画布。
3. **沙盒安全边界**：桌面端运行于独立隔离 `catlink-preview` 自定义协议（滑动续期 TTL + 默认离线零外连 HTTP Header CSP，用户显式点击「允许外部脚本重载」后才放行 `https:`）；Android 端统一通过**零 `addJavascriptInterface` 独立原生安全容器（`AttachmentViewerActivity`）**全屏承载内联与附件 2D/3D HTML（绝不在挂载原生桥的主 WebView 内执行任意 iframe 脚本）；SVG 统一经白名单清洗并通过 `<img src="blob:...">` 内核级零脚本渲染；`attachment_url` 仅接受相对网关路径 `/api/v1/(files|bundles)/...`（客户端自动补齐认证网关前缀）。

- **流式增量专用字段（`agent_block_upsert` / `meta.block_deltas[]`）**：除通用 `delta`（追加到 `thinking.content` 或 `terminal.output`）外，大载荷与代码类积木支持专用增量键：`html_delta`（追加到 `html_widget.html`，上限 4 MiB）、`code_delta`（追加到 `diagram.code`）、`output_delta`（追加到 `tool_call.output` / `terminal.output`）、`hunks_delta`（追加到 `diff.hunks`）。
- **终态收敛与性能封顶**：单条消息上限 `48` 块、普通文本块上限 `32,000` 字符（`html_widget` 内联放宽至 `4 MiB`、附件上限 `25 MiB`；`svg` 上限 `512 KiB`）；气泡内联交互 HTML 画布受全局 LRU 封顶（最多同时活跃 `2` 个，超出自动回收最旧槽位释放内存）；当父消息达到 `stream_status: "final"` 或 `"aborted"` 时，未显式收尾的 `thinking`/`tool_call`/`terminal`/`subagent` 及 `plan.steps` 中的 `in_progress` 均会自动收敛，避免界面残留无限转圈。

### 3.5 标准 HTTP 读写与控制端点

最小可用桥接需提供只读基础端点（`GET /api/v1/health`、`GET /api/v1/directory`、`GET /api/v1/messages?target_entity=...&since_cursor=...&limit=...`）及以下写入与控制端点：

#### 1. 发送消息：`POST /api/v1/messages`

```http
POST /api/v1/messages HTTP/1.1
Authorization: Bearer <YOUR_AUTH_TOKEN>
Content-Type: application/json; charset=utf-8

{
  "target_entity": "conv:local:codex:example-thread-01",
  "body": "先暂停打包，帮我查一下脱敏检查脚本的规则。",
  "origin_kind": "human_owner",
  "dedupe_key": "cli_msg_1767225600_a1b2",
  "delivery_mode": "interrupt",
  "in_reply_to": null,
  "meta": {}
}
```

- `delivery_mode`（可选，需配合 `explicit_interrupt`）：
  - `"auto"`（默认）：交由桥接按宿主默认策略投递；
  - `"interrupt"`：中途直插当前运行回合（如映射至 Codex `turn/steer` 或先中止后重开）；
  - `"queue"`：若当前回合仍在执行，则排入队列等待当前回合自然结束后再触发。
- `dedupe_key`：强烈建议桥接按 `dedupe_key` 做服务端幂等去重。

#### 2. 停止当前生成：`POST /api/v1/conversations/:entityId/stop`

```http
POST /api/v1/conversations/conv%3Alocal%3Acodex%3Aexample-thread-01/stop HTTP/1.1
Authorization: Bearer <YOUR_AUTH_TOKEN>
Content-Type: application/json; charset=utf-8

{
  "turn_id": "turn_20260101_001",
  "reason": "user_requested"
}
```

成功响应示例：`{ "ok": true, "data": { "stopped": true, "turn_id": "turn_20260101_001" } }`；触发中止后桥接应及时补发 `conversation_run_state`（`phase: "idle"` 或 `"done"`）及对应流式消息的 `status: "aborted"` 终结帧。

#### 3. 回调选择题答案与操作审批：`POST /api/v1/conversations/:entityId/prompt-response`

```http
POST /api/v1/conversations/conv%3Alocal%3Acodex%3Aexample-thread-01/prompt-response HTTP/1.1
Authorization: Bearer <YOUR_AUTH_TOKEN>
Content-Type: application/json; charset=utf-8

{
  "prompt_id": "prompt_001",
  "selected_ids": ["ui_tests"],
  "custom_text": "顺便核对 README 链接",
  "kind": "question"
}
```

- 当回调来自 `approval` 审批积木块时，`prompt_id` 为对应 `approval_id`，`selected_ids` 为所选动作 ID（例如 `["approve_once"]` 或 `["deny"]`），并携带 `"kind": "approval"`。
> **优雅降级**：若网关未实现 `/prompt-response`（返回 `403` / `404` / `501`），CatLink 会自动将用户的选择或审批决定格式化为清晰的人类可读文本（如 `选择：仅运行前端单测与脱敏门禁` 或 `审批决定：允许本次（node scripts/migrate.mjs）`），通过 `POST /api/v1/messages` 回发给 Agent，确保用户决策永不落空。

#### 4. 获取斜杠命令 / Skill 列表：`GET /api/v1/commands?entity_id=<URL_ENCODED_ENTITY_ID>`

```json
{
  "ok": true,
  "data": {
    "commands": [
      {
        "command": "/plan",
        "label": "/plan",
        "description": "进入规划模式先输出分步方案",
        "category": "host",
        "args_hint": "<任务目标>",
        "submit_immediately": false
      },
      {
        "command": "/check-sanitize",
        "label": "/check-sanitize",
        "description": "执行公开仓隐私脱敏校验",
        "category": "skill",
        "submit_immediately": true
      }
    ]
  }
}
```

- `category` 取值：`"host"` | `"skill"` | `"custom"` | `"builtin"`。客户端会自动去重并与宿主内置常用命令合并过滤。

### 3.6 桥接开发者架构护栏（长期稳定运行必读）

1. **瞬时控制帧绝不混入聊天环形存储（Ring Store）**：
   `message_delta` 中间分片、`conversation_run_state`、`presence_update`、`ping`/`pong` 以及 RPC 瞬态响应必须仅通过内存通道/WS 广播，**绝对禁止写入持久化聊天环库**。否则单次长回复的数百条增量帧会迅速填满定长环库，经 FIFO 淘汰将真实历史聊天记录挤删。
2. **高带宽隧道与消息网关进程隔离 + 引用计数背压**：
   若桥接扩展音视频串流、远程桌面或无线 ADB 隧道，高带宽数据面必须置于独立子进程/独立 Worker 中与消息网关隔离；在多路复用流上实现背压（`pause()` / `resume()`）时，**必须采用引用计数（refcount）维护暂停原因**，禁止用单个布尔值开关——否则单条子流异常断连时可能导致上游连接永远卡在暂停态引发全链路死锁。
3. **电脑本地图片 / 视频转附件与网关超链接（切勿直传 `file:///` 或截断链接）**：
   桌面 Agent 在回复中经常输出电脑本地磁盘链接（例如 `[预览.png](file:///D:/...)` 或 `[演示.mp4](file:///D:/...)`）。手机端无法直接读取电脑本地磁盘路径，且中文路径的百分号编码在超长消息被硬截断后会产生满屏 `%E6%...` 残片。桥接侧应遵循以下规范：
   - **优先转为消息附件或网关文件链接**：检测到回复引用本机图片（`.png/.jpg/.webp/.gif`）或视频（`.mp4/.webm/.mov/.mkv`）文件时，由桥接按受控目录白名单校验后注册为可访问的 `file_id`，并在 `meta.attachments[]` 中附带附件元数据，或将正文链接改写为内嵌图 `![名称](/api/v1/files/<file_id>)`、可点播超链接 `[名称.png](/api/v1/files/<file_id>)` / `[演示.mp4](/api/v1/files/<file_id>)`（`v0.8.5+` 客户端会直接识别链接与展示名后缀，点击图片超链接弹全屏原图灯箱，点击视频超链接直接在应用内播放，点击其他网关文件直接打开应用内预览）；
   - **不要在 Markdown 链接语法中间做按字节硬截断**：若宿主回复超长需要分段或省略，请优先按完整段落边界拆分，或通过 `meta.attachments` 附带完整文档，避免从 URL 中间腰斩导致链接语法损坏与中文编码外露；
   - **安全兜底**：对于未能转换的完整 `file:///` 路径，`v0.8.5+` 客户端会在保证零 `file:` 协议执行风险的前提下自动解码中文并美化为只读「本机路径」芯片，方便一键复制路径回电脑定位。

---

## 4. 主流桌面 Agent 安全接入参考

所有桌面 Agent 接入必须遵循同一原则：**只对接宿主官方暴露的本机回环受控接口或只读本地观察源，严禁伪造云端请求或修改宿主私有存储。**

### 4.1 Codex（`codex app-server`）

1. **本地观察（只读事件流映射）**：
   通过本机回环 JSON-RPC 订阅 `codex app-server` 原生事件并映射为 CatLink v1 帧：
   - `thread/status/changed`、`turn/started`、`turn/completed` → `conversation_run_state`（精确更新 `phase`、`turn_id` 与 `can_stop`）；
   - `item/started` / `item/completed` 及文本增量事件 → `message_delta`（同项绑定固定 `msg_id` 与递增 `delta_seq`）及结束时的 `message_upsert`；
   - `reasoning`、`command_execution`、`mcp_tool_call`、`file_change`、`update_plan`、子代理与命令审批请求 → 对应映射为 `agent_block_upsert` / `meta.blocks[]` 中的 `thinking`、`terminal`/`tool_call`、`diff`、`plan`、`subagent` 与 `approval` 积木块（审批结果经 `/prompt-response` 且 `kind: "approval"` 回调）；
   - `visualize {"path":"...*.html"}` 2D/3D 交互可视化网页 → 读取本地 `.html` 后通过 `html_widget` 内联 `html` 字段或上传为消息附件（保留 `visualize` 指令或传入 `file_id`），手机与电脑端即可原生运行 2D 图表与 3D WebGL 旋转交互。
2. **标准 RPC 控制流**：
   执行发送或控制前，遵循 **`thread/resume` 探态 → 决策调用** 流程：
   - 空闲状态：调用 `turn/start` 启动新回合；
   - 运行中平滑插话：调用 `turn/steer` 并携带 `expectedTurnId`；
   - 运行中显式打断：调用 `turn/interrupt` 中止当前回合。
3. **不可见上下文注入的零篡改原则**：
   若桥接需要注入系统提醒或辅助元信息而不希望干扰用户阅读，**只能在桥接侧或 UI 投影层依据 `clientUserMessageId` 将辅助消息隐藏/折叠**，严禁直接修改 Codex 本地 SQLite 会话库或 JSONL 记录文件。
4. **理解 Codex 提问推进机制与正确交互范式**：
   当 Codex 未挂起阻塞等待交互式回调工具，而是在自然语言回复中向用户提问后结束（或继续自动推进）回合时，用户随后的回复本质上是一条新的用户回合消息，而不是阻塞工具的同步返回值。因此在实现 CatLink `explicit_interrupt` 时，应严格区分两种语义：
   - **中途直插（`delivery_mode: "interrupt"` / Steer）**：当回合仍在运行，优先调用 `turn/steer`（带 `expectedTurnId`）把纠偏意图送入当前回合；若需要彻底取消原任务路线并换方向，采用**显式两步法**：先调 `turn/interrupt` 确认旧回合终止，再调 `turn/start` 开启新回合。
   - **空闲排队（`delivery_mode: "queue"`）**：桥接在本地有序队列中缓存该条消息，监听到 `turn/completed` 后再调用 `turn/start` 顺序投递。
5. **断线重连校态兜底**：
   当本机 JSON-RPC 连接意外断开并重连时，必须先调用 `thread/read` 与 `thread/turns/list` 核对当前线程与最新回合真实状态，再补发缺失的 `message_upsert` 与最新 `conversation_run_state`，绝不自动重发上一条 `turn/start`。

### 4.2 Antigravity（`language_server`）

1. **只读发现本地回环端点与会话 CSRF 令牌**：
   通过只读方式检测本机运行中的 Antigravity `language_server` 回环端口与本地会话 CSRF 令牌，仅经本地受控原生对话 RPC 执行查询与投递；严禁抓取云端登录 Cookie 或绕过桌面宿主直接请求云端模型。
2. **严格区分「内存活跃热对话」与「重启未加载冷对话（`NOT_LOADED`）」**：
   Antigravity 重启后，历史对话通常处于磁盘冷态，仅在被打开或按需加载后才进入内存。当查询返回 `NOT_LOADED` 时，桥接必须将其视为**有效但待唤醒的冷会话**，保留在目录列表中并标注状态，切勿误判为“对话已删除”而清空本地绑定或丢弃用户消息。
3. **执行器断流 Fail-Closed**：
   Antigravity 回合执行期间若本地 RPC 响应超时或连接中断，后端推理与工具调用可能仍在继续执行。桥接必须立即标记该投递为 `unknown`，转而只读轮询对话轨迹与运行态确认结果，严禁自动重复投递。

### 4.3 Windsurf / Devin（WSF）与 Claude Code（CC）

1. **工作区名称抽取规范**：
   - 始终优先读取会话元数据中的真实 `cwd` 字段提取工作区目录名，**绝不对宿主将路径字符替换压缩后的不可逆编码目录名做反向猜测还原**；
   - 抽取路径时先剥离 Windows 扩展长度前缀 `\\?\`，对 `file:///` URI 执行 `decodeURIComponent` 并清理前导盘符斜杠（如 `/D:/repo` → `D:/repo`），仅向目录暴露干净的叶目录名。
2. **合并流式分片防“碎气泡”**：
   对于 WSF 等逐块推送中间输出的宿主，桥接必须按 `streamingMessageId` 将同一回复的所有分片映射到同一个 CatLink `msg_id`，使用递增 `delta_seq` 推送 `message_delta`，避免界面刷出大量单句碎片气泡。
3. **凭证脱敏与脏标题过滤**：
   - 转发桌面原始日志或消息正文前，务必脱敏意外混入的 `x-codeium-csrf-token` 等本地认证头；
   - 为对话自动提取首句标题时，跳过 `<CONTEXT_SUMMARY>` 压缩摘要块、系统 XML 注入块与 `# Files pasted by the user:` 模板头，确保左侧会话列表标题始终清晰可读。

---

## 5. 五端原生格式清洗与混合聚合去重规范

### 5.1 内置五端原生格式清洗管线（v0.6.0）

CatLink v0.6.0 内置面向 Codex / Antigravity / Claude Code / Windsurf (WSF) / DeepSeek Harness (DSH) 五端原生消息流的“剥洋葱”清洗管线（`ui/src/utils/nativeAgentFormat.ts`），桥接侧无需重复编写复杂正则即可获得高可读性呈现：

- **Codex 划词批注卡片**：自动剥离 `Response annotations:` 英文提示模板，并将 `<response-annotations>[...]</response-annotations>` JSON 渲染为结构化“原文引用 + 批注说明”卡片；若 JSON 截断或格式损坏，自动触发安全回退保留原文，绝不静默丢字。
- **Codex 上下文附件芯片**：识别 `# Files pasted by the user:` / `# Files mentioned by the user:` / `# Context from my IDE setup:` 与 `# My request(?: for Codex)?:` 分界，将文件列表收拢为轻量附件芯片，正文仅保留真实用户请求。
- **Antigravity 外壳与 26 类系统 XML 块折叠**：自动解包 `<USER_REQUEST>` 与 `<ADDITIONAL_METADATA>` 中的 `@[Quote]` 引用片段，折叠 `<environment_context>`、`<permissions instructions>`、`<CONTEXT_SUMMARY>`、`<INSTRUCTIONS>`、`<task-notification>` 等系统注入块；同时自动掩码残留 `x-codeium-csrf-token`、美化 `<image name=[Image #1] path="...">` 占位标记并折叠超 2 KiB 内联 Base64 数据。
- **脏标题自动清洗**：自动清理目录标题中的 `\\?\`、`file:///`、`<USER_REQUEST>` 与 `# Files pasted by the user:` 前缀，同时对正常人工标题保持原样。

### 5.2 「交流核心 + 原生直连」混合聚合去重规范

当用户在同一个会话中同时开启「交流核心（`communication_core`）」与「本地桌面 Agent 原生直连（`direct_agent`）」时，同一条经交流核心转送的消息可能同时出现在双源流中。CatLink v0.6.0 已实现 O(1) 主键去重与择优合并（`deduplicateHybridMessages`），桥接开发者遵循以下元数据规范即可实现零重影混合视图：

1. **抑制取代列表（最高优先级）**：若新消息携带 `meta.replaces_message_ids: ["old_id_1", ...]`，被列出的旧消息 ID 将直接抑制，不再渲染。
2. **O(1) 主键对齐优先级**：
   - 第一优先：`meta.canonical_message_id` → 归并键 `canon:<id>`；
   - 第二优先：`meta.comm_core_message_id` 或原生消息正文中包含的锚点行：
     ```text
     [COMMUNICATION_CORE message_id=<uuid> delivery_id=<uuid>]
     ```
     → 自动提取 `message_id` 归并至 `comm:<uuid>`；
   - 第三优先：消息顶层 `dedupe_key` → 归并键 `dedupe:<key>`；
   - 最终兜底：消息自身 `msg_id` → 归并键 `id:<msg_id>`。
3. **双源冲突择优策略**：当两条消息命中同一归并键时，客户端按质量得分自动保留更优的一条——**优先保留无原始转送封套、来源为 `communication_core`、带有五段送达进度 `states` 且处于 `final` 终态的结构化气泡**。

> [!WARNING]
> **视觉归属安全边界（严禁冒充人类本人直发）**
> 当桥接或客户端剥离 `[COMMUNICATION_CORE ...]` 转送封套时，**必须完整保留消息的真实来源分类（`human_message` / `agent_message` / `external_event`）及对应的「代理转送 / 外部事件」视觉徽章**。绝不可因清除了封套文本，就把其他 AI Agent 转发的指令或定时外部事件误渲染为“用户本人直接发送的消息”。

---

## 6. 自建 443 云中继与局域网配对指南

若需要在外出 5G / 异地网络下随时连接家中或实验室的多台机器，可部署无状态轻量化云中继 `cat-relay-server`（配套开源仓提供源码与构建脚本），仅需一台普通低配公网 VPS 即可承载。

### 6.1 无状态 `cat-relay-server` 部署参考

示例启动命令（下文公网 IP 采用 RFC 5737 文档示例地址 `198.51.100.20`，实际部署时请替换为你的服务器地址）：

```bash
cat-relay-server \
  --listen 127.0.0.1:18443 \
  --data-dir /var/lib/cat-relay \
  --node-id relay-node-01 \
  --cluster-secret-file /etc/cat-relay/cluster.secret \
  --public-endpoint 198.51.100.20:443 \
  --ttl-days 7 \
  --max-disk-mb 512
```

- **获取证书钉扎指纹**：执行 `cat-relay-server --data-dir /var/lib/cat-relay --print-fingerprint` 打印叶证书 64 位小写 SHA-256 指纹，供配对载荷使用。
- **容量与内存封顶**：
  - `--ttl-days 7` 与 `--max-disk-mb 512` 限制密文离线队列留存天数与磁盘上限，防止磁盘打满；
  - 建议在 `systemd` 单元中配置 `MemoryMax=256M` 与 `Restart=on-failure`，中继常驻内存通常仅十余至数十 MB。

### 6.2 `:443` 四层零解密 SNI 复用与证书隔离

在仅开放公网 `TCP :443` 的环境下，推荐使用四层流代理（如 Nginx `stream` 模块 + `ssl_preread on` 或 HAProxy TCP 模式）依据 TLS ClientHello 中的 SNI 透传分流，入口代理层**不持有业务私钥、零 TLS 解密**：

| SNI 路由标识 | 用途通道 | 证书与隔离要求 |
|---|---|---|
| `catrelay-v1.internal` | CatLink 消息中继与加密云 RPC | 独立 TLS 叶证书 + 客户端强制校验 `cert_sha256` |
| `catremote-v1.internal` | 远控高刷串流 / 受控隧道通道 | **独立证书与私钥，严禁与 `catrelay-v1.internal` 混用证书** |

> **客户端安全校验**：CatLink 客户端（特别是 Android 原生 TLS 桥）在建立连接时强制验证对端叶证书的 `cert_sha256` 是否与配对记录完全一致；证书不匹配时立即中断连接，拒绝静默回退或信任未知 CA。

### 6.3 紧凑配对 URI（`catlink://p2#...`）与桌面自动引导

#### 紧凑配对格式 v2

CatLink 使用紧凑型 URI 生成低密度、易扫码的配对二维码：

```text
catlink://p2#<base64url(JSON)>
```

解码后的 JSON 结构如下（示例使用 RFC 5737 保留地址，请按实际替换）：

```json
{
  "v": 2,
  "t": "<YOUR_AUTH_TOKEN>",
  "s": "<OPTIONAL_CLUSTER_SECRET>",
  "o": "P_owner",
  "n": "catrelay-v1.internal",
  "l": [
    ["198.51.100.20", 19843, "<LAN_LEAF_CERT_SHA256>"]
  ],
  "c": [
    ["relay-node-01", "203.0.113.10", 443, "<CLOUD_LEAF_CERT_SHA256>"]
  ],
  "b": "optional-bridge-hint"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `v` | 是 | 紧凑配对协议版本号：`2`（自用集群）或 `3`（逻辑阵列免 `cluster_secret` 亲友电脑） |
| `t` | 是 | 网关认证令牌 `auth_token` |
| `s` | 否 | 跨机端到端加密集群密钥 `cluster_secret`（仅多云生态需要） |
| `o` | 否 | 所有者标识 `owner_peer_id`，省略时默认 `"P_owner"` |
| `n` | 否 | 云节点 TLS SNI，省略时默认 `"catrelay-v1.internal"` |
| `l` | 否 | 局域网 Pinned-TLS 端点数组 `[[host, port, cert_sha256?], ...]`（默认 LAN SNI 为 `catlink-lan.internal`） |
| `c` | 否 | 443 云节点数组 `[[node_id, host, port, cert_sha256?], ...]`；**纯局域网或纯本机自建桥可设为 `[]` 或直接省略** |
| `b` | 否 | 可选扩展引导提示字段，旧版本客户端安全忽略 |

#### 桌面端免扫码自动引导（`catlink-bootstrap.json`）

对于在同一台电脑上自建本地桥接的场景，桌面端（Tauri）启动时会按以下优先级自动探测本地引导配置，实现零扫码直连：

1. 环境变量 `CATLINK_GATEWAY_URL` 与 `CATLINK_GATEWAY_TOKEN`；
2. 环境变量 `CATLINK_BOOTSTRAP_PATH` 指定的 JSON 文件路径；
3. 客户端数据目录 `<app_data_dir>/gateway-bootstrap.json`；
4. 用户私有目录 `<HOME>/.gemini/private/cloud-relay/`，按序兼容 `app-gateway-client.json` → `catlink-bootstrap.json` → `catlink-bridge-config.json` → `catlink-client.json`（若本机已存在其它生态引导文件且希望覆盖，推荐使用第 2 条 `CATLINK_BOOTSTRAP_PATH` 或第 3 条 `<app_data_dir>/gateway-bootstrap.json` 置顶）。

`catlink-bootstrap.json` 最小示例：

```json
{
  "gateway_url": "http://127.0.0.1:19800",
  "auth_token": "<YOUR_AUTH_TOKEN>",
  "machine_id": "workstation-01"
}
```

---

## 7. 推荐升级完整开源生态（交流核心 + 猫猫云梯）

若你只需要手机/桌面端临时操控本机单个桌面 Agent，按第 3～4 节实现一个轻量本地桥即可开箱即用；如果你希望实现**多台主机、多种 AI 宿主之间的协同编排与全天候可达**，推荐直接部署配套开源交流核心与网络底座：

### 单 Agent 自建直连桥 vs 完整开源交流核心生态

| 能力维度 | 单 Agent 本地自建直连桥 | 完整交流核心生态 (`JuryBu/MCP-SKILL-RULES_packages`) |
|---|---|---|
| **架构与资源开销** | 仅服务单机单宿主 | **纯 Rust 单二进制（常驻内存约 20–30 MB）**，单机部署即得完整底座 |
| **跨机多宿主互联** | 仅限单机回环 / 单局域网 | 开发机、训练机、笔记本多机直连 + 443 多云阵列自动路由 |
| **多 Agent 协作交流板** | 无（仅 1 对 1 会话） | 原生支持群聊交流板、楼层追踪、`@mentions` 精确穿透唤醒与跨机附件共享 |
| **事件与定时引擎** | 需自行维护脚本 | 内置万能事件钩子与**跨重启持久化定时引擎** |
| **分级通讯录与寻址** | 原始实体 ID | 稳定别名、分组备注、跨机坐标寻址，彻底告别手抄 UUID |
| **送达可观测性** | 仅基础发送回执 | **五段持久化送达状态机**（云存 → 达机 → 入核 → 注入 → 处理完成） |
| **容灾与自愈** | 单点链路 | 多云节点 EWMA 测速择优、热插拔排空（drain）与断线区间自动补齐 |

### 生态仓库导航

- **交流核心与规则技能生态**：[JuryBu/MCP-SKILL-RULES_packages](https://github.com/JuryBu/MCP-SKILL-RULES_packages) — 纯 Rust 跨机多宿主消息中枢、协作交流板、事件/定时引擎、通讯录与多云中继组件。
- **猫猫云梯（CatCloud）**：[JuryBu/CatCloud](https://github.com/JuryBu/CatCloud) — 开源桌面代理与智能分流客户端，提供 AI 域名独立分流、国内 443 提速中转、三档零干扰测速与完整 AI Agent 听诊 CLI（`catcloud --json`），为多机远程 AI 协同提供稳定低延迟网络底座。

---

## 8. 端到端真验收 3 步自检清单与离线图文反馈

### 8.1 AI Agent 配完必跑的 3 条真验收清单

严禁仅凭服务进程启动或端口处于监听态就向用户汇报“已配通”。请按顺序执行以下 3 项端到端实证验收（以 `BASE_URL="http://127.0.0.1:19800"` 为例，请用环境变量传入 `$CATLINK_TOKEN`，勿将真实令牌写入脚本历史）：

#### 验收 1：健康探针、能力协商与目录核对

```bash
# 1. 免鉴权探活
curl -fsS "${BASE_URL}/api/v1/health"

# 2. 鉴权拉取能力声明，确认 protocol_version 与 capabilities 字段生效
curl -fsS -H "Authorization: Bearer ${CATLINK_TOKEN}" \
  "${BASE_URL}/api/v1/bootstrap"

# 3. 拉取实体目录，核对至少存在 1 个合法 entity_id 且无真实隐私路径泄漏
curl -fsS -H "Authorization: Bearer ${CATLINK_TOKEN}" \
  "${BASE_URL}/api/v1/directory"
```

**通过标准**：3 个请求均返回 HTTP `200` 与 `"ok": true`；客户端状态面板正确点亮已声明的能力标签，目录实体 `workspace` 仅显示叶目录名。

#### 验收 2：真实消息收发 + 流式增量与控制回执校验

```bash
# 对含冒号的 entity_id 执行 URL 编码，如 conv%3Alocal%3Acodex%3Aexample-thread-01
# 1. 发送带唯一 dedupe_key 的真实探针消息
curl -fsS -X POST "${BASE_URL}/api/v1/messages" \
  -H "Authorization: Bearer ${CATLINK_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "target_entity": "conv:local:codex:example-thread-01",
    "body": "CatLink 端到端连通性自检：请简短回复 OK。",
    "origin_kind": "human_owner",
    "dedupe_key": "verify-e2e-001",
    "delivery_mode": "auto"
  }'

# 2. 若声明 slash_commands=true，校验命令列表接口
curl -fsS -H "Authorization: Bearer ${CATLINK_TOKEN}" \
  "${BASE_URL}/api/v1/commands?entity_id=conv%3Alocal%3Acodex%3Aexample-thread-01"
```

**通过标准**：在 `/api/v1/ws` 实时通道中观测到 `conversation_run_state` 完整流转（如 `thinking` → `streaming` → `done`/`idle`），`message_delta` 保持单调递增 `delta_seq` 并以 `status: "final"` 收尾，重复使用相同 `dedupe_key` 提交不会产生双份气泡；若声明 `stop_generation=true`，另须实测 `POST /api/v1/conversations/<URL_ENCODED_ENTITY_ID>/stop` 能真实中断生成并回落至空闲态。

#### 验收 3：断线重连补齐与重启恢复校验

```bash
# 主动断开 WS 或重启本地桥接后，用上次游标回拉增量消息
curl -fsS -H "Authorization: Bearer ${CATLINK_TOKEN}" \
  "${BASE_URL}/api/v1/messages?target_entity=conv%3Alocal%3Acodex%3Aexample-thread-01&since_cursor=0&limit=20"
```

**通过标准**：
- 桥接重启或网络抖动恢复后，CatLink 自动重连 WS 并通过 `since_cursor` 完整补齐断线期间消息；
- 聊天界面无重复气泡、无空白碎气泡，且历史消息未被高频控制帧从环库中挤删；
- 重启后不存在自动重放旧用户回合的行为（严格符合 Fail-Closed 契约）。

### 8.2 多机活机自动顶班、粘滞头与离线待发箱契约（v0.9.0+）

若你的环境挂载了同账号下的多台主机网关（例如主力机 + 远端机），按以下轻量协议即可获得零轮询的活机顶班与离线自动补投能力：

1. **零轮询在线主机感知**：
   - `GET /api/v1/status` 与 `/api/v1/ws` 首帧 `hello` 可选返回 `online_machines: string[]` 与 `online_peers: [{ peer_id, machine_id, role, rpc_entities, is_primary }]`；
   - 主机上下线时经 WS 推送 `machine_presence` 事件：`{ "type": "machine_presence", "data": { "machine_id": "...", "online": true, "online_machines": [...], "online_peers": [...], "observed_at_ms": 1730000000000 } }`；
   - 仅当服务端显式声明 `online_machines` 或广播 `machine_presence` 时，客户端才启用权威离线拦截；未实现该扩展的老网关自动保持 100% 向后兼容。
2. **多附件同机粘滞与 CORS 头**：
   - 网关应在 CORS 中允许请求头 `X-CatLink-Target-Machine` 并暴露响应头 `X-CatLink-Handled-Machine`、`X-CatLink-Handled-Peer`（建议同时在 `/api/v1/files/upload` 等 JSON 响应的 `data.handled_by_machine` 中回传处理机 ID）；
   - 客户端同条多附件消息在首个附件上传后，自动锁定同一 `X-CatLink-Target-Machine` 完成剩余附件、缩略图与 `POST /api/v1/messages` 提交，避免附件与消息分裂至不同主机导致 `400 UPLOADED_FILE_NOT_FOUND`。
3. **跨机已读同步防序号污染**：
   - 各主机环库 `local_cursor_seq` 独立递增。副机顶班处理 `POST /api/v1/conversations/:entityId/read` 时，若请求携带 `source_machine`（与本机不同）以及时间戳/消息锚点 `read_until_ts_ms`、`read_msg_id`，网关应优先按锚点换算本机序号，避免将外机高序号写入本地导致未读数永久归零。
4. **离线快速返回与幂等补投**：
   - 目标机离线返回 `HTTP 503` 与 `error_code: "TARGET_MACHINE_OFFLINE"`（无任何活机返回 `"NO_ONLINE_BRIDGE"`），客户端 0ms 转入本地待发箱（Outbox），并复用入队时生成的固定 `dedupe_key`（交流板复用 `client_post_id`，并在帖子列表透出 `origin_client_post_id` 供断流后安全核对去重）。

### 8.3 免外网脱敏图文反馈包与问题上报

在无外网或无法直连 GitHub 的环境下排查接入与界面问题时，可直接使用 CatLink v0.6.0 内置的**离线图文反馈打包**能力：

- **一键导出标准 `.zip` 反馈包**（零外部依赖生成 `catlink-feedback-YYYYMMDD-HHmm.zip`，单包体积硬封顶 `8 MiB`）：
  - `feedback.md`：结构化问题描述、CatLink 版本、平台、连接状态、已点亮 `capabilities` 清单与末尾 80 行脱敏运行日志；
  - `manifest.json`：机器可读清单（`schema: "catlink-feedback/v1"`）；
  - `diag-logs.txt`（可选）：完整脱敏客户端诊断日志；
  - `screenshots/`：浏览器端 Canvas 自动缩放压缩的截图（最长边 `<= 1440px`，目标单图 `<= 260 KB`，WebP/JPEG 自动回退），清晰可读且零流量负担。
- **严格白名单脱敏管道**：所有导出文本与日志自动保留回环地址（`127.0.0.1`、`0.0.0.0`、`::1`、`localhost`），自动掩码全部其余 IPv4（`A.B.C.*`）与 IPv6（`a:b::*`）、用户目录名（`<USER>`）、长数字账号段（`<ACCT_ID>`），以及配对码、`Bearer` 令牌、`cluster_secret`、`x-codeium-csrf-token` 等全部敏感凭据。
- **公开反馈入口**：
  - 有外网环境可直接前往 [CatLink GitHub Issues](https://github.com/JuryBu/CatLink/issues/new) 提交问题（客户端内置一键预填安全脱敏 Issue 链接，支持 `bug` / `enhancement` / `ux` / `agent-integration` 分类）；
  - 无外网环境可将导出的脱敏 `.zip` 包经任意离线渠道传递或交由辅助 Agent 分析。
