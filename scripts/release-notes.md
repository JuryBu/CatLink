## CatLink v0.6.2 更新说明

### 1. 开放协议新增通用结构化积木块层（`meta.blocks[]` + `agent_block_upsert`）
面向 Codex、Antigravity、Claude Code、Windsurf 及任意自定义桌面 Agent，客户端新增与具体宿主解耦的通用结构化积木块渲染与流式增量协议（能力键 `structured_blocks`，自检矩阵升级至 13 项），无需为不同 Agent 的专有工具反复修改客户端：
- **深度思考折叠胶囊（`thinking`）**：支持 `meta.blocks[]`、`meta.thinking`/`meta.reasoning` 与正文围栏代码块之外的 `<think>`/`<thought>`/`<thinking>` 标签自动抽取（含流式未闭合思考块实时推理显示与耗时胶囊）。
- **通用工具调用步骤条（`tool_call`）**：展示运行态动画、成功/报错/取消状态、耗时与非零退出码，点击按需展开入参与截断保护的执行输出（单块超 4,000 字自动折行折叠，防长日志卡顿）。
- **代码改动 Diff 卡片（`diff`）**：自动清洗路径前缀、统计 `+N/-M` 改动行数，并以绿/红逐行高亮和横向滚动呈现，不撑爆窄屏手机视图。
- **危险操作审批卡（`approval`）**：支持低/中/高风险视觉分级、同步防双提交锁与提交即锁定态；优先回调 `POST /api/v1/conversations/:entityId/prompt-response`（附 `kind: "approval"`），老桥不支持时自动降级发送清晰文本审批回复。
- **指标状态卡（`kv_card`）与未知新工具安全降级卡**：对未来任意新增未知 `block.type` 自动渲染为可展开的结构化只读摘要卡片，零报错、不丢字段、不触发 XSS；父消息到达 `final`/`aborted` 终态时自动收敛残留运行态，避免无限转圈。

### 2. 权威 Agent 接入指南与文档同步升级
- [docs/AGENT_GUIDE.md](https://github.com/JuryBu/CatLink/blob/main/docs/AGENT_GUIDE.md) 补全 `structured_blocks` 能力项、`agent_block_upsert` 流式帧、`meta.blocks[]` 6 类标准 Schema 及主流桌面 Agent 1:1 映射参考。

> 本版为纯前端与协议层升级（`min_android_version_code` 保持 `38` 不变）：已安装 `v0.6.0` / `v0.6.1` 的手机端进「设置 -> 关于与版本更新」可直接走轻流量 Web 热更新秒级升级；已安装 `v0.6.0` / `v0.6.1` 的 Windows 桌面版支持应用内一键原地自动更新。
