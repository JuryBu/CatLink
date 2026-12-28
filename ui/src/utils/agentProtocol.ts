import type {
  ChunkedTransferSummary,
  CleanMessageView,
  DirectoryEntity,
  EntityPresenceState,
  OwnerOutboundLimitsSummary,
  PresencePhase,
} from "../api/types.ts";
import {
  mergeRawAgentBlocks,
  type AgentBlockUpsertEvent,
} from "./agentBlocks.ts";
import { mergeCleanMessages, normalizeIncomingCleanMessage } from "./messageMerge.ts";

/**
 * Open capability flags declared by either the gateway (`/api/v1/bootstrap`, `/api/v1/health`)
 * or an individual entity in `/api/v1/directory`. Unknown boolean keys are preserved gracefully.
 */
export interface GatewayCapabilities {
  streaming_delta?: boolean;
  structured_blocks?: boolean;
  rich_visualizations?: boolean;
  live_run_state?: boolean;
  stop_generation?: boolean;
  explicit_interrupt?: boolean;
  interactive_questions?: boolean;
  slash_commands?: boolean;
  hybrid_dedup?: boolean;
  communication_core?: boolean;
  boards?: boolean;
  remote_control?: boolean;
  remote_terminal?: boolean;
  wireless_adb?: boolean;
  p2p_friends?: boolean;
  direct_relay_v2?: boolean;
  mixed_rooms_reserved?: boolean;
  friend_context_refs?: boolean;
  logical_array_v3?: boolean;
  tenant_isolation_v3?: boolean;
  domain_admin_console?: boolean;
  array_access_pass_v3?: boolean;
  remote_relay_tenant_tickets?: boolean;
  chunked_transfer_v1?: boolean;
  prelogon_rescue_v1?: boolean;
  origin_rehydrate_v1?: boolean;
  selective_clear_uploads_v1?: boolean;
  large_outbound_attachments_v1?: boolean;
  [extra: string]: boolean | undefined;
}

export interface GatewayBootstrapArraySummary {
  domain_id?: string;
  display_name?: string;
  domain_safety_code?: string;
  admin_role?: "domain_root" | "domain_operator" | "delegated_admin" | "none";
  admin_permissions?: string[];
  scope?: "owner" | "chat_only" | "full_tenant" | "none";
  allow_remote_relay?: boolean;
  connected_nodes_count?: number;
}

export interface GatewayBootstrapAccountSummary {
  uid: string;
  safety_code?: string;
  device_id?: string;
  display_name?: string;
  allow_direct_add?: boolean;
}

export interface GatewayBootstrapPayload {
  protocol_version?: string;
  bridge_name?: string;
  bridge_version?: string;
  machine_id?: string;
  lockscreen_rescue?: boolean;
  prelogon_rescue_installed?: boolean;
  account?: GatewayBootstrapAccountSummary;
  array_summary?: GatewayBootstrapArraySummary;
  capabilities?: GatewayCapabilities;
  chunked_max_total_bytes?: number;
  chunked_default_part_bytes?: number;
  chunked_min_part_bytes?: number;
  chunked_max_part_bytes?: number;
  chunked_transfer?: ChunkedTransferSummary;
  owner_outbound_limits?: OwnerOutboundLimitsSummary;
  feedback_endpoint?: string;
  docs_url?: string;
}

export type ConversationRunPhase =
  | "idle"
  | "queued"
  | "thinking"
  | "streaming"
  | "tool_running"
  | "waiting_input"
  | "done"
  | "error";

export interface ConversationRunStateEvent {
  entity_id: string;
  phase: ConversationRunPhase;
  detail?: string;
  turn_id?: string;
  can_stop?: boolean;
  updated_at_ms: number;
}

export interface MessageDeltaPayload {
  msg_id: string;
  entity_id: string;
  mode: "append" | "replace";
  delta: string;
  delta_seq?: number;
  status?: "streaming" | "final" | "aborted";
  turn_id?: string;
  updated_at_ms?: number;
  sender_display?: CleanMessageView["sender_display"];
  meta?: Record<string, unknown>;
}

export interface InteractivePromptOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface InteractivePromptSpec {
  prompt_id: string;
  entity_id?: string;
  msg_id?: string;
  question: string;
  multi_select: boolean;
  allow_custom_text: boolean;
  options: InteractivePromptOption[];
  status: "pending" | "answered" | "expired" | "cancelled";
  selected_ids?: string[];
  custom_text?: string;
  expires_at_ms?: number;
}

export interface SlashCommandItem {
  command: string;
  label: string;
  description: string;
  category: "host" | "skill" | "custom" | "builtin";
  /** Optional hint appended after command (e.g. "<topic>") */
  args_hint?: string;
  /** Whether clicking inserts into draft or submits immediately */
  submit_immediately?: boolean;
}

export type MessageDeliveryMode = "auto" | "interrupt" | "queue";

export interface CapabilityDisplayDescriptor {
  key: keyof GatewayCapabilities;
  label: string;
  description: string;
  category: "agent" | "ecosystem";
}

export const CAPABILITY_CATALOG: CapabilityDisplayDescriptor[] = [
  {
    key: "streaming_delta",
    label: "流式增量回复",
    description: "支持同一消息气泡边生成边追加渲染 Markdown 与代码块",
    category: "agent",
  },
  {
    key: "structured_blocks",
    label: "通用工具与思考积木",
    description: "支持折叠思考过程、任务计划、子代理、ANSI 终端、代码 Diff、操作审批与未知工具降级",
    category: "agent",
  },
  {
    key: "rich_visualizations",
    label: "交互式 2D/3D 可视化与图表",
    description: "支持隔离沙盒 HTML/WebGL 交互画布（内联与附件双模式）、离线 Mermaid、安全 SVG 与轻量数据图表",
    category: "agent",
  },
  {
    key: "live_run_state",
    label: "实时运行状态",
    description: "实时展示思考中、工具执行中、等待决策等精细阶段",
    category: "agent",
  },
  {
    key: "stop_generation",
    label: "停止生成控制",
    description: "运行中显示停止按钮，主动中断当前模型回合",
    category: "agent",
  },
  {
    key: "explicit_interrupt",
    label: "一键插队 / 排队",
    description: "发送栏直接切换中途直插（steer）与空闲排队模式",
    category: "agent",
  },
  {
    key: "interactive_questions",
    label: "交互式选择题卡片",
    description: "将 AI 决策提问渲染为可点击单选/多选卡片并回调结果",
    category: "agent",
  },
  {
    key: "slash_commands",
    label: "斜杠命令 / Skill 面板",
    description: "输入 `/` 唤起宿主内置命令与自定义 Skill 列表",
    category: "agent",
  },
  {
    key: "hybrid_dedup",
    label: "混合聚合去重",
    description: "支持交流核心与原生直连双源汇聚时按主键自动合并去重",
    category: "agent",
  },
  {
    key: "communication_core",
    label: "交流核心生态",
    description: "跨机多宿主互联、协作交流板、事件引擎与五段持久化追踪",
    category: "ecosystem",
  },
  {
    key: "boards",
    label: "多方协作交流板",
    description: "跨机器多 Agent 群组协作、@唤醒穿透与楼层历史同步",
    category: "ecosystem",
  },
  {
    key: "remote_control",
    label: "高刷原画远控",
    description: "局域网直连或 443 加密通道控制电脑屏幕与双向剪贴板",
    category: "ecosystem",
  },
  {
    key: "remote_terminal",
    label: "零显存 ConPTY 终端",
    description: "跨机远程命令行交互与受控运维",
    category: "ecosystem",
  },
  {
    key: "wireless_adb",
    label: "穿云无线 ADB",
    description: "手机前台弹窗授权的一次性只读诊断与调试隧道",
    category: "ecosystem",
  },
  {
    key: "p2p_friends",
    label: "扫码直加好友私聊",
    description: "独立端到端加密真人 1v1 私聊与多设备漫游同步",
    category: "ecosystem",
  },
  {
    key: "direct_relay_v2",
    label: "免电脑纯端直连",
    description: "支持好友免部署电脑桥直接加密接入逻辑云阵列",
    category: "ecosystem",
  },
  {
    key: "mixed_rooms_reserved",
    label: "混合群聊底层预留",
    description: "与 AI 交流板物理分离的多人 + 各自 Agent 群聊协议底座",
    category: "ecosystem",
  },
  {
    key: "friend_context_refs",
    label: "AI 对话只读引用好友",
    description: "在 AI 对话中 @ 好友对话作为只读参考，物理禁止 AI 越权发信",
    category: "ecosystem",
  },
  {
    key: "logical_array_v3",
    label: "逻辑阵列一等抽象",
    description: "锚定不可变管理域身份与动态签名拓扑，增删换云全程无感热漂移",
    category: "ecosystem",
  },
  {
    key: "tenant_isolation_v3",
    label: "原生零信任多租户隔离",
    description: "同阵列不同用户各自独立端到端加密空间，管理员盲态且物理分库防连坐",
    category: "ecosystem",
  },
  {
    key: "domain_admin_console",
    label: "逻辑阵列分权管理台",
    description: "电脑冷根 + 手机日常操作证（1 秒挂失）分级签发通行证、调配额与移出成员",
    category: "ecosystem",
  },
  {
    key: "array_access_pass_v3",
    label: "可撤销逻辑阵列通行证",
    description: "支持扫码/粘贴 catlink://a1# 受限接入、同号多机自动漫游与自主退阵留本地史",
    category: "ecosystem",
  },
  {
    key: "remote_relay_tenant_tickets",
    label: "多租户远控单次票据",
    description: "由本域云节点按次代签带流量熔断的短期远控票据，零共享主机密钥",
    category: "ecosystem",
  },
  {
    key: "origin_rehydrate_v1",
    label: "AI 本地原件按需回源",
    description: "缓存被清或 LRU 淘汰后自动从电脑原路径安全复验回源重下（防改防删零泄路径）",
    category: "ecosystem",
  },
  {
    key: "selective_clear_uploads_v1",
    label: "分级清理历史聊天原图",
    description: "支持只清理 24 小时前旧原图而完整保留聊天音频、视频与文档附件",
    category: "ecosystem",
  },
  {
    key: "large_outbound_attachments_v1",
    label: "AI 大文件多附件直发",
    description: "支持单条最多 32 件、单件 4 GiB（总计 8 GiB）成品大礼包零拷盘索引直发与按需 5G 分片拉取",
    category: "ecosystem",
  },
];

export const BUILTIN_HOST_SLASH_COMMANDS: Record<string, SlashCommandItem[]> = {
  AG: [
    { command: "/plan", label: "/plan", description: "先做分步规划再执行", category: "builtin" },
    { command: "/compact", label: "/compact", description: "压缩整理当前对话上下文", category: "builtin" },
    { command: "/goal", label: "/goal", description: "持续长任务深度攻坚模式", category: "builtin" },
    { command: "/grill-me", label: "/grill-me", description: "交互追问对齐设计决策", category: "builtin" },
    { command: "/browser", label: "/browser", description: "启用网页浏览与交互检查", category: "builtin" },
    { command: "/schedule", label: "/schedule", description: "设置一次性定时或周期巡检", category: "builtin" },
  ],
  Codex: [
    { command: "/plan", label: "/plan", description: "进入规划模式先出方案", category: "builtin" },
    { command: "/review", label: "/review", description: "审查当前改动与潜在缺陷", category: "builtin" },
    { command: "/compact", label: "/compact", description: "压缩长对话上下文", category: "builtin" },
    { command: "/diff", label: "/diff", description: "查看当前工作区代码差异", category: "builtin" },
    { command: "/status", label: "/status", description: "查看会话与模型状态", category: "builtin" },
  ],
  CC: [
    { command: "/compact", label: "/compact", description: "压缩上下文窗口", category: "builtin" },
    { command: "/clear", label: "/clear", description: "清理当前上下文", category: "builtin" },
    { command: "/review", label: "/review", description: "代码审查", category: "builtin" },
  ],
  WSF: [
    { command: "/plan", label: "/plan", description: "制定执行计划", category: "builtin" },
    { command: "/review", label: "/review", description: "审查改动", category: "builtin" },
  ],
};

export function normalizeCapabilitiesMap(raw: unknown): GatewayCapabilities {
  const out: GatewayCapabilities = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "boolean") {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Merges global gateway capabilities with per-entity overrides (per-entity wins when specified).
 */
export function resolveEffectiveCapabilities(
  gatewayCaps: GatewayCapabilities | null | undefined,
  entity?: Pick<DirectoryEntity, "capabilities"> | null
): GatewayCapabilities {
  return {
    ...(gatewayCaps || {}),
    ...(entity?.capabilities ? normalizeCapabilitiesMap(entity.capabilities) : {}),
  };
}

/**
 * Normalizes a raw `message_delta` WS payload (accepting both `msg_id`/`message_id` and `target_entity`/`entity_id`).
 */
export function normalizeMessageDeltaEvent(raw: unknown): MessageDeltaPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const msgId = String(r.msg_id ?? r.message_id ?? "").trim();
  const entityId = String(r.entity_id ?? r.target_entity ?? "").trim();
  if (!msgId || !entityId) return null;

  const mode = r.mode === "replace" ? "replace" : "append";
  const delta = typeof r.delta === "string" ? r.delta : typeof r.body === "string" ? r.body : "";
  const deltaSeq =
    typeof r.delta_seq === "number" && Number.isFinite(r.delta_seq)
      ? r.delta_seq
      : typeof r.seq === "number" && Number.isFinite(r.seq)
        ? r.seq
        : undefined;
  const status =
    r.status === "final" || r.status === "aborted" || r.status === "streaming"
      ? r.status
      : "streaming";

  return {
    msg_id: msgId,
    entity_id: entityId,
    mode,
    delta,
    delta_seq: deltaSeq,
    status,
    turn_id: typeof r.turn_id === "string" ? r.turn_id : undefined,
    updated_at_ms:
      typeof r.updated_at_ms === "number" && Number.isFinite(r.updated_at_ms)
        ? r.updated_at_ms
        : Date.now(),
    sender_display:
      r.sender_display && typeof r.sender_display === "object"
        ? (r.sender_display as CleanMessageView["sender_display"])
        : undefined,
    meta: r.meta && typeof r.meta === "object" ? (r.meta as Record<string, unknown>) : undefined,
  };
}

/**
 * Applies a streaming delta or upsert frame to a conversation's message list with monotonic `delta_seq` guard
 * so out-of-order or duplicated chunks never corrupt or duplicate bubbles.
 */
export function applyMessageDeltaToList(
  list: CleanMessageView[],
  delta: MessageDeltaPayload,
  fallbackEntity?: Pick<DirectoryEntity, "title" | "host" | "machine_id"> | null
): { nextList: CleanMessageView[]; applied: boolean } {
  const idx = list.findIndex((m) => m.msg_id === delta.msg_id);
  const nowMs = delta.updated_at_ms || Date.now();

  if (idx >= 0) {
    const prev = list[idx];
    const prevStatus =
      typeof prev.meta?.stream_status === "string" ? prev.meta.stream_status : undefined;
    const prevIsTerminal = prevStatus === "final" || prevStatus === "aborted";
    const incomingStatus = delta.status || "streaming";
    const prevSeq =
      typeof prev.meta?.delta_seq === "number" && Number.isFinite(prev.meta.delta_seq)
        ? (prev.meta.delta_seq as number)
        : -1;

    // Never resurrect a finalized/aborted bubble with late streaming frames
    if (prevIsTerminal && incomingStatus === "streaming") {
      return { nextList: list, applied: false };
    }

    // Monotonic sequence guard: drop stale/duplicate delta_seq chunks; allow pure status convergence only when delta is empty
    if (delta.delta_seq !== undefined && prevSeq >= 0 && delta.delta_seq <= prevSeq) {
      const isPureStatusFinalizer =
        !prevIsTerminal &&
        (incomingStatus === "final" || incomingStatus === "aborted") &&
        delta.delta === "";
      if (!isPureStatusFinalizer) {
        return { nextList: list, applied: false };
      }
    }

    // Also guard duplicate terminal append without delta_seq (e.g. replayed identical final frame)
    if (prevIsTerminal && delta.mode === "append") {
      return { nextList: list, applied: false };
    }

    const nextBody =
      delta.mode === "replace"
        ? delta.delta
        : `${prev.body || ""}${delta.delta}`;
    const incomingMeta = delta.meta ? { ...delta.meta } : {};
    const mergedBlocks =
      incomingMeta.block_deltas !== undefined
        ? mergeRawAgentBlocks(prev.meta?.blocks, incomingMeta.block_deltas, delta.mode)
        : incomingMeta.blocks !== undefined
          ? incomingMeta.blocks
          : prev.meta?.blocks;
    delete incomingMeta.block_deltas;

    const nextMeta: Record<string, unknown> = {
      ...(prev.meta || {}),
      ...incomingMeta,
      ...(mergedBlocks !== undefined ? { blocks: mergedBlocks } : {}),
      stream_status: incomingStatus,
      ...(delta.delta_seq !== undefined ? { delta_seq: Math.max(prevSeq, delta.delta_seq) } : {}),
      ...(delta.turn_id ? { turn_id: delta.turn_id } : {}),
      stream_updated_at_ms: nowMs,
    };

    const updated: CleanMessageView = {
      ...prev,
      body: nextBody,
      meta: nextMeta,
      sender_display: delta.sender_display || prev.sender_display,
    };
    const nextList = [...list];
    nextList[idx] = updated;
    return { nextList, applied: true };
  }

  // Create a brand new streaming message bubble
  const initialMeta = delta.meta ? { ...delta.meta } : {};
  const initialBlocks =
    initialMeta.block_deltas !== undefined
      ? mergeRawAgentBlocks([], initialMeta.block_deltas, delta.mode)
      : initialMeta.blocks;
  delete initialMeta.block_deltas;

  const created: CleanMessageView = {
    msg_id: delta.msg_id,
    target_entity: delta.entity_id,
    from_peer: "agent_stream",
    from_machine: delta.sender_display?.machine_id || fallbackEntity?.machine_id || "local",
    origin_kind: "agent_peer",
    created_at_ms: nowMs,
    op: "chat",
    source: "direct_agent",
    recipients: [],
    body: delta.delta,
    meta: {
      ...initialMeta,
      ...(initialBlocks !== undefined ? { blocks: initialBlocks } : {}),
      stream_status: delta.status || "streaming",
      ...(delta.delta_seq !== undefined ? { delta_seq: delta.delta_seq } : {}),
      ...(delta.turn_id ? { turn_id: delta.turn_id } : {}),
      stream_updated_at_ms: nowMs,
    },
    sender_display: delta.sender_display || {
      title: fallbackEntity?.title || "Agent",
      host: fallbackEntity?.host || "",
      machine_id: fallbackEntity?.machine_id || "local",
    },
    states: [],
  };

  return {
    nextList: [...list, created].sort((a, b) => a.created_at_ms - b.created_at_ms),
    applied: true,
  };
}

/**
 * Applies a standalone `agent_block_upsert` WS event to upsert/append one structured block
 * (thinking / tool_call / diff / approval / kv_card / unknown) onto a target message bubble.
 */
export function applyAgentBlockUpsertToList(
  list: CleanMessageView[],
  evt: AgentBlockUpsertEvent,
  fallbackEntity?: Pick<DirectoryEntity, "title" | "host" | "machine_id"> | null
): CleanMessageView[] {
  const idx = list.findIndex((m) => m.msg_id === evt.msg_id);
  const nowMs = evt.updated_at_ms || Date.now();
  const mode = evt.mode === "append" ? "append" : "replace";

  if (idx >= 0) {
    const prev = list[idx];
    const nextBlocks = mergeRawAgentBlocks(prev.meta?.blocks, [evt.block], mode);
    const next = [...list];
    next[idx] = {
      ...prev,
      meta: {
        ...(prev.meta || {}),
        blocks: nextBlocks,
        stream_updated_at_ms: nowMs,
      },
      sender_display: evt.sender_display || prev.sender_display,
    };
    return next;
  }

  const nextBlocks = mergeRawAgentBlocks([], [evt.block], mode);
  const created: CleanMessageView = {
    msg_id: evt.msg_id,
    target_entity: evt.entity_id,
    from_peer: "agent_stream",
    from_machine: evt.sender_display?.machine_id || fallbackEntity?.machine_id || "local",
    origin_kind: "agent_peer",
    created_at_ms: nowMs,
    op: "chat",
    source: "direct_agent",
    recipients: [],
    body: "",
    meta: {
      blocks: nextBlocks,
      stream_status: "streaming",
      stream_updated_at_ms: nowMs,
    },
    sender_display: evt.sender_display || {
      title: fallbackEntity?.title || "Agent",
      host: fallbackEntity?.host || "",
      machine_id: fallbackEntity?.machine_id || "local",
    },
    states: [],
  };
  return [...list, created].sort((a, b) => a.created_at_ms - b.created_at_ms);
}

/**
 * Applies a full `message_upsert` event (merges into existing message with same `msg_id`, or appends if new).
 */
export function applyMessageUpsertToList(
  list: CleanMessageView[],
  rawIncoming: CleanMessageView
): CleanMessageView[] {
  const incoming = normalizeIncomingCleanMessage(rawIncoming);
  const idx = list.findIndex((m) => m.msg_id === incoming.msg_id);
  if (idx < 0) {
    return [...list, incoming].sort((a, b) => a.created_at_ms - b.created_at_ms);
  }
  const prev = list[idx];
  const baseMerged = mergeCleanMessages(prev, incoming);
  const merged: CleanMessageView = {
    ...baseMerged,
    meta: {
      ...(baseMerged.meta || {}),
      ...(incoming.meta?.stream_status ? {} : { stream_status: "final" }),
    },
  };
  const next = [...list];
  next[idx] = merged;
  return next;
}

export function normalizeRunStateEvent(raw: unknown): ConversationRunStateEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const entityId = String(r.entity_id ?? r.target_entity ?? "").trim();
  if (!entityId) return null;

  const rawPhase = String(r.phase ?? r.state ?? r.status ?? "").trim().toLowerCase();
  const validPhases: ConversationRunPhase[] = [
    "idle",
    "queued",
    "thinking",
    "streaming",
    "tool_running",
    "waiting_input",
    "done",
    "error",
  ];
  const phase: ConversationRunPhase = validPhases.includes(rawPhase as ConversationRunPhase)
    ? (rawPhase as ConversationRunPhase)
    : rawPhase === "running" || rawPhase === "in_progress" || rawPhase === "inprogress"
      ? "thinking"
      : rawPhase === "typing"
        ? "streaming"
        : "idle";

  return {
    entity_id: entityId,
    phase,
    detail: typeof r.detail === "string" && r.detail.trim() ? r.detail.trim() : undefined,
    turn_id: typeof r.turn_id === "string" ? r.turn_id : undefined,
    can_stop: typeof r.can_stop === "boolean" ? r.can_stop : undefined,
    updated_at_ms:
      typeof r.updated_at_ms === "number" && Number.isFinite(r.updated_at_ms)
        ? r.updated_at_ms
        : Date.now(),
  };
}

/**
 * Converts a rich `conversation_run_state` event into CatLink's `EntityPresenceState`
 * so legacy presence views and new run-state views never fight or show duplicate badges.
 */
export function runStateToPresence(ev: ConversationRunStateEvent): EntityPresenceState {
  let phase: PresencePhase = "idle";
  let defaultText = "";

  switch (ev.phase) {
    case "thinking":
      phase = "thinking";
      defaultText = "正在思考...";
      break;
    case "streaming":
      phase = "typing";
      defaultText = "正在流式回复...";
      break;
    case "tool_running":
      phase = "thinking";
      defaultText = "正在执行工具...";
      break;
    case "waiting_input":
      phase = "queued";
      defaultText = "等待你的选择或回复...";
      break;
    case "queued":
      phase = "queued";
      defaultText = "已入队等待执行...";
      break;
    case "error":
      phase = "idle";
      defaultText = ev.detail || "回合异常中止";
      break;
    default:
      phase = "idle";
      defaultText = "";
      break;
  }

  return {
    phase,
    text: ev.detail || defaultText || undefined,
    updated_at_ms: ev.updated_at_ms,
    custom_note: Boolean(ev.detail),
  };
}

export function isRunStateActive(ev: ConversationRunStateEvent | null | undefined): boolean {
  if (!ev) return false;
  return (
    ev.phase === "thinking" ||
    ev.phase === "streaming" ||
    ev.phase === "tool_running" ||
    ev.phase === "queued"
  );
}

/**
 * Extracts and validates an `InteractivePromptSpec` from either a WS event or `message.meta.interactive_prompt`.
 */
export function parseInteractivePrompt(raw: unknown, fallbackMsgId?: string): InteractivePromptSpec | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const question = String(r.question ?? r.title ?? r.prompt ?? "").trim();
  const rawOptions = Array.isArray(r.options) ? r.options : [];
  if (!question && rawOptions.length === 0) return null;

  const options: InteractivePromptOption[] = [];
  for (let i = 0; i < rawOptions.length; i++) {
    const entry = rawOptions[i];
    if (typeof entry === "string" && entry.trim()) {
      options.push({ id: `opt_${i + 1}`, label: entry.trim() });
    } else if (entry && typeof entry === "object") {
      const rec = entry as Record<string, unknown>;
      const label = String(rec.label ?? rec.title ?? rec.text ?? rec.id ?? "").trim();
      if (!label) continue;
      options.push({
        id: String(rec.id ?? `opt_${i + 1}`).trim() || `opt_${i + 1}`,
        label,
        description:
          typeof rec.description === "string" && rec.description.trim()
            ? rec.description.trim()
            : undefined,
        recommended: Boolean(rec.recommended),
      });
    }
  }
  if (options.length === 0) return null;

  const promptId = String(r.prompt_id ?? r.id ?? fallbackMsgId ?? `prompt_${Date.now()}`).trim();
  const status =
    r.status === "answered" || r.status === "expired" || r.status === "cancelled"
      ? r.status
      : "pending";

  return {
    prompt_id: promptId,
    entity_id: typeof r.entity_id === "string" ? r.entity_id : typeof r.target_entity === "string" ? r.target_entity : undefined,
    msg_id: typeof r.msg_id === "string" ? r.msg_id : fallbackMsgId,
    question: question || "请选择一项继续：",
    multi_select: Boolean(r.multi_select ?? r.is_multi_select),
    allow_custom_text: r.allow_custom_text !== false,
    options,
    status,
    selected_ids: Array.isArray(r.selected_ids)
      ? r.selected_ids.filter((v): v is string => typeof v === "string")
      : undefined,
    custom_text: typeof r.custom_text === "string" ? r.custom_text : undefined,
    expires_at_ms:
      typeof r.expires_at_ms === "number" && Number.isFinite(r.expires_at_ms)
        ? r.expires_at_ms
        : undefined,
  };
}

/**
 * Formats a clean human-readable fallback message when a gateway does not implement `/prompt-response`.
 */
export function formatInteractivePromptFallbackAnswer(
  prompt: InteractivePromptSpec,
  selectedIds: string[],
  customText?: string
): string {
  const labels = selectedIds
    .map((id) => prompt.options.find((o) => o.id === id)?.label || id)
    .filter(Boolean);
  const parts: string[] = [];
  if (labels.length > 0) {
    parts.push(`选择：${labels.join("、")}`);
  }
  const trimmedCustom = (customText || "").trim();
  if (trimmedCustom) {
    parts.push(labels.length > 0 ? `补充：${trimmedCustom}` : trimmedCustom);
  }
  return parts.join("\n") || "确认继续";
}

/**
 * Merges remote slash commands reported by the gateway with host builtins and user custom commands,
 * then filters by the active `/` query prefix.
 */
export function mergeAndFilterSlashCommands(params: {
  remoteCommands?: SlashCommandItem[];
  hostTag?: string;
  customCommands?: SlashCommandItem[];
  query: string;
}): SlashCommandItem[] {
  const seen = new Set<string>();
  const merged: SlashCommandItem[] = [];
  const push = (item: SlashCommandItem) => {
    const cmd = item.command.trim().startsWith("/") ? item.command.trim() : `/${item.command.trim()}`;
    if (!cmd || cmd === "/") return;
    const key = cmd.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...item, command: cmd, label: item.label || cmd });
  };

  for (const r of params.remoteCommands || []) push(r);
  for (const c of params.customCommands || []) push(c);
  const hostBuiltins = params.hostTag ? BUILTIN_HOST_SLASH_COMMANDS[params.hostTag] || [] : [];
  for (const b of hostBuiltins) push(b);

  const q = params.query.trim().toLowerCase().replace(/^\/+/, "");
  if (!q) return merged;
  return merged.filter(
    (item) =>
      item.command.toLowerCase().includes(q) ||
      item.label.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q)
  );
}
