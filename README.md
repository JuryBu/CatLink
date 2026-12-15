# 猫猫连线 · CatLink

轻量、低内存、全区域可个性化的跨设备 AI Agent 协同消息、多方协作板与高刷原画远控客户端。

CatLink 采用**双模态兼容架构**：
- **生态全景模式**：无缝接入开源 [交流核心（MCP-SKILL-RULES_packages）](https://github.com/JuryBu/MCP-SKILL-RULES_packages)，开箱即享跨机多宿主互联、多 Agent 协作交流板、万能事件与定时引擎、五段持久化送达追踪、高刷原画远控与零显存远程终端。
- **开放直连模式**：内置 **CatLink 开放客户端协议 v1**，无需 fork 或重新编译官方客户端（Android APK / Windows EXE），任何外部桌面 Agent（Codex / Antigravity / Windsurf / Claude Code 等）按能力声明接入本地桥接即可自动点亮原生交互体验。

## v0.7 系列核心新特性

- **扫码直加真人好友与端到端加密 1 对 1 私聊（免电脑也能用）**：Android 与 Windows 双端内置原生端到端社交引擎，支持独立直连多云阵列；朋友装好客户端扫码即可开聊（图文/语音/文件/表情/已读双勾/撤回/备注/拉黑/12 位安全核验码），电脑全关机时手机仍可畅聊，且与主机 AI、远控、无线调试及文件传输助手彻底物理隔离。
- **AI 对话 `@` 真人好友（只读参考、物理防越权）**：在 AI 对话中输入 `@` 可按名片、近几轮或指定消息引入好友上下文作为只读参考，底层物理禁止 AI 代发消息；交流板继续专供 AI 协作，同时为后续「多人 + 各自 AI 混合群」与跨自建云联邦预留统一协议模型。

## v0.6 系列核心新特性

- **三档会话列表视图与灵活分合**：支持在经典**时间流**、**固定文件夹 · 内部时间流**、**固定文件夹 · 内部固定序**之间一键切换；同名文件夹支持**按不同软件端分开（默认） / 同名合并**一键切换，并支持右键将无工作区旧对话归入指定文件夹。
- **宿主严格隔离工作区**：动态呈现当前主列表实际活跃的宿主标签，采用 `${host}::${workspace}` 复合隔离策略，同名工作区在不同宿主间清晰区分、互不混叠。
- **五端原生格式清洗与 Codex 批注卡片**：原生解析美化 Codex `<response-annotations>` 划词批注卡片、`# Files pasted/mentioned by the user:` 附件芯片，折叠 26 类系统 XML 注入块并自动清洗脏标题；支持交流核心与原生直连双源 O(1) 主键去重。
- **开放桌面 Agent 控制协议 v1 与通用结构化积木块**：通过 `GET /api/v1/bootstrap` 与实体级 `capabilities` 自动点亮流式增量回复（`message_delta`）、精细运行态指示、运行中一键停止、一键插队/排队（`interrupt` / `queue`）、交互式选择题卡片、`/` 斜杠命令面板，以及通用 **`meta.blocks[]` / `agent_block_upsert` 积木块层**（深度思考折叠、通用工具调用步骤条、代码 Diff、危险操作审批、指标卡及任意未知新工具安全降级卡）。
- **免外网离线图文反馈与 Agent 引导**：内置零依赖标准 `.zip` 离线反馈包导出（Canvas 自动压缩截图 + 严格白名单脱敏）与 AI Agent 快捷引导 Prompt，无外网也可高效定位问题。

## 核心特点

- **全屏贯通壁纸 & 全区域独立透明度**：支持全局/列表/单会话自定义壁纸，顶栏、底栏、侧栏、气泡透明度与毛玻璃模糊度均可独立调节，拒绝死白头底条截断壁纸。
- **Telegram 级灵动交互**：纯 GPU 合成层弹簧阻尼动效（悬浮药丸导航、滑入切换、气泡入场）并支持一键减弱动效。
- **纯净零识别头消息流 + 五段送达进度轨**：清晰呈现机器/宿主双徽章、交流板楼层、图文附件及五段进度（云存 → 达机 → 入核 → 注入 → 处理完成）。
- **极致低内存 & 零磁盘垃圾**：配置单文件持久化、壁纸客户端压缩、图片内存 LRU 严格封顶自动释放、桌面最小化托盘极低驻留。
- **双端统一**：Windows 桌面（Tauri v2）与通用 Android 8.0+（`arm64-v8a` Kotlin 原生保活通知壳 + 自定义 SNI/SHA-256 证书固定桥 + 原生硬件零拷贝远控）共享一套极轻 React 19 + Vite 7 + Tailwind v4 前端。
- **高刷原画远控（无会员墙）**：内置基于 Moonlight 协议与 Android `MediaCodec` 零拷贝 `SurfaceView` 的原生远控引擎，解锁 30/60/90/120/144fps 与最高 80 Mbps 码率；三层坐标数学精准映射 + 0 误差悬浮虚拟鼠标 + 横屏自动避开系统三大导航键防误触边栏 + 三标签完整电脑键盘（含截图键与自定义组合键）+ 拖选划字复制粘贴轻气泡与双向剪贴板。

## AI Agent 接入指南与开源生态

CatLink 不提供脆弱的一键黑盒魔改脚本，而是将 AI Agent 视为一等接入公民——让你的 AI Agent 阅读接入手册即可按本机环境安全完成搭建与验收：

| 资源与生态项目 | 说明 | 入口 |
|---|---|---|
| **云端逻辑阵列参考与体验 / 自建选型指南** | 面向新朋友与 AI Agent：对比零成本扫码加入逻辑阵列体验、自租 1～2 台轻量云自建配置参考，以及安全权限边界 | [docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md](docs/CLOUD_ARRAY_AND_JOIN_GUIDE.md) |
| **CatLink Agent 接入指南与协议规范** | 安全与防风控红线、开放协议 v1 Schema、主流桌面 Agent 接入范式、自建 443 中继、混合去重与 3 步真验收清单 | [docs/AGENT_GUIDE.md](docs/AGENT_GUIDE.md) |
| **开源交流核心生态** | 纯 Rust 单二进制（~20–30 MB 内存）：跨机多宿主互联、协作交流板、跨重启事件/定时引擎、分级通讯录与五段送达追踪 | [JuryBu/MCP-SKILL-RULES_packages](https://github.com/JuryBu/MCP-SKILL-RULES_packages) |
| **猫猫云梯 · CatCloud** | 开源智能分流代理客户端：AI 域名独立选路、国内 443 提速、三档零干扰测速与无头 Agent 排障 CLI | [JuryBu/CatCloud](https://github.com/JuryBu/CatCloud) |
| **问题反馈与接入讨论** | 支持客户端内一键预填脱敏报告，或导入免外网 `.zip` 脱敏图文反馈包 | [GitHub Issues](https://github.com/JuryBu/CatLink/issues/new) |

## 开源组件致谢

Android 原生远控构建期按锁定版本拉取编译以下开源组件（GPL-3.0-or-later），特此致谢：
- [moonlight-stream/moonlight-android](https://github.com/moonlight-stream/moonlight-android) (`v12.2` `nvstream` 协议层与 JNI 绑定)
- [moonlight-stream/moonlight-common-c](https://github.com/moonlight-stream/moonlight-common-c) (流媒体核心库)
- [ClassicOldSong/Apollo](https://github.com/ClassicOldSong/Apollo) (被控端硬件零拷贝串流托管组件)

## 本地开发

```bash
pnpm install
pnpm test:ui
pnpm check:sanitize
pnpm dev
```
