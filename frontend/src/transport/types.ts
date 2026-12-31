// 与后端（thread / conversation / gateway）对齐的协议类型。
//
// 约定：Item.raw 是后端保留的原始 ThreadItem JSON（扁平联合体，按 type 判别），
// 前端按 type 解析它自己的字段——不要在多处各写一份解析规则，统一走 lib/items.ts。

export interface ThreadMeta {
  id: string;
  name?: string;
  preview?: string;
  cwd?: string;
  model?: string;
  modelProvider?: string;
  parentThreadId?: string;
  ephemeral?: boolean;
  createdAt?: number;
  updatedAt?: number;
  sandbox?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
  collaborationMode?: string;
}

export interface Item {
  id: string;
  type: ItemType;
  startedAtMs?: number;
  completedAtMs?: number;
  raw: Record<string, unknown>;
}

export type ItemType =
  | "userMessage"
  | "hookPrompt"
  | "agentMessage"
  | "functionCallOutput"
  | "plan"
  | "reasoning"
  | "commandExecution"
  | "fileChange"
  | "mcpToolCall"
  | "dynamicToolCall"
  | "collabAgentToolCall"
  | "subAgentActivity"
  | "webSearch"
  | "imageView"
  | "sleep"
  | "imageGeneration"
  | "enteredReviewMode"
  | "exitedReviewMode"
  | "contextCompaction";

export interface Turn {
  id: string;
  clientTurnId?: string;
  status: "completed" | "interrupted" | "failed" | "inProgress" | string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  error?: string;
  items: Item[];
}

export interface PendingApproval {
  /**
   * JSON-RPC 的 id。**codex 发来的通常是数字**（实测 `{"id":0,"method":"item/...requestApproval"}`），
   * 也可能是字符串（RequestId schema 是 `string | int64`）。后端归一后以字符串下发，
   * 但 snapshot 里的原始值仍可能是数字——用 `approvalKey()` 取键，不要直接当 string 用。
   */
  requestId: string | number;
  method: string;
  params: Record<string, unknown>;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  approvalId?: string;
  receivedAtMs: number;
  /** 这条审批来自子代理 thread（父会话接管展示）。 */
  fromSubagent?: boolean;
  /** 发起审批的子代理 thread id（fromSubagent 为 true 时有值）。 */
  agentThreadId?: string;
}

/**
 * thread 级用量投影（后端 `thread.TokenUsage` 的镜像）。
 *
 * 口径（后端算好，前端只展示）：`last.inputTokens` **已含** `cachedInputTokens`
 * 与 `cacheWriteInputTokens`（都是它的子集，不是并列项）；`reasoningOutputTokens`
 * 是 `outputTokens` 的子集。`contextTokens` 是「当前上下文占用」（最近一次请求的
 * 输入侧；压缩后取压缩后的上下文大小），`cacheHitRate` = cached / inputTokens。
 */
export interface TokenUsageBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface TokenUsage {
  threadId?: string;
  turnId?: string;
  total: TokenUsageBreakdown;
  last: TokenUsageBreakdown;
  /** 上下文窗口（codex 已扣 5% 预留）；空 = 模型没报。 */
  modelContextWindow?: number | null;
  /** 当前上下文占用（最近一次请求的输入侧；压缩后 = 压缩后的上下文大小）。 */
  contextTokens: number;
  /** 最近一次请求的缓存命中率（0..1）；inputTokens 为 0 时没有。 */
  cacheHitRate?: number | null;
  updatedAtMs?: number;
}

export interface Snapshot {
  meta: ThreadMeta;
  status: string;
  activeFlags?: string[];
  turns: Turn[];
  pending?: PendingApproval[];
  tokenUsage?: TokenUsage;
  diff?: string;
  plan?: { explanation?: string | null; plan?: Array<{ step: string; status: string }> };
}

export interface Conversation {
  id: string;
  threadId?: string;
  title?: string;
  cwd?: string;
  model?: string;
  modelProvider?: string;
  effort?: string;
  /** 权限档位（4 档预设之一）；Sandbox / ApprovalPolicy / ApprovalsReviewer 是它的展开。 */
  permissionPreset?: string;
  sandbox?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
  collaborationMode?: string;
  ephemeral?: boolean;
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
  /** 整会话 decode 统计（tok/s 用）：decodeMs = 首 token → 消息完成，decodeTokens = 输出 token。 */
  sessionStats?: SessionStats;
}

export interface SessionStats {
  decodeMs: number;
  decodeTokens: number;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  last_used: string;
  exists: boolean;
}

/**
 * 「新对话用哪一档模型」：provider + model + 推理等级（对齐 ccweb / dsh 的 selected）。
 *
 * effort 的空串是**有效值**（默认档：不向 API 声明推理等级）；零值整份表示还没选过。
 * 它只决定新建对话用哪一档，已有对话读各自记录（conversation.Record）。
 */
export interface Selection {
  provider: string;
  model: string;
  effort?: string;
}

export interface ModelInfo {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string; description: string }>;
  defaultReasoningEffort?: string;
  serviceTiers?: Array<{ id: string; name: string; description: string }>;
  inputModalities?: string[];
}

// ProviderModel 是自定义提供商下一个模型的配置（对应 settings.json 的 ProviderModels）。
export interface ProviderModel {
  id: string;
  displayName?: string;
  contextWindow?: number;
  supportsImage?: boolean;
  reasoningEfforts?: string[];
  defaultEffort?: string;
}

// FetchedModel 是从提供商端点拉回来的模型（GET {base}/models）。
export interface FetchedModel {
  id: string;
  name?: string;
  contextWindow?: number;
}

export interface ProviderInfo {
  id: string;
  name?: string;
  canEdit?: boolean;
  baseUrl?: string;
  // authMode：none / environmentVariable（env_key）/ externallyConfigured（config 里存了密钥）。
  authMode?: string;
  envKey?: string;
  // models 是自定义提供商的模型配置（openai 为空：模型来自 model/list 目录）。
  models?: ProviderModel[];
}

export interface ProviderListResponse {
  data: ProviderInfo[];
}

// TurnInputItem 是 turn/start.input 的结构化输入项（codex 的 UserInput 联合体）。
//   - text：正文（后端会把 text 参数拼在最前，这里一般不需要）；
//   - localImage：服务器上的图片路径（上传后拿到的绝对路径）；
//   - skill：技能（name + SKILL.md 路径），本轮显式引用该技能；
//   - mention：文件引用（name + 绝对路径）。
export type TurnInputItem =
  | { type: "text"; text: string }
  | { type: "localImage"; path: string }
  | { type: "skill"; name: string; path: string }
  | { type: "mention"; name: string; path: string };

export interface SkillInfo {
  name: string;
  description?: string;
  path: string;
  scope?: string;
  enabled: boolean;
}

// ---- 「设置 → 运行时」：内置托管运行时的统一门面（GET /api/runtimes/registry） ----

/** 内置运行时 id（顺序与后端 runtimereg.order 一致；本应用不托管 sandbox）。 */
export type BuiltinRuntimeId =
  | "node"
  | "python"
  | "libs"
  | "browser"
  | "office"
  | "fonts"
  | "gh"
  | "glab"
  | "lark-cli"
  | "dws"
  | "wecom-cli";

/** 某一步骤的安装/更新进度（与 runtimereg.Job 对齐）。 */
export interface RuntimeJobStatus {
  /** "" | downloading | extracting | installing | done | error | cancelled */
  phase: string;
  note: string;
  error: string;
  running: boolean;
  progress?: number;
  total?: number;
}

/** 内置托管运行时行（`GET /api/runtimes/registry` 的 builtin 项）。 */
export interface BuiltinRuntimeItem {
  id: BuiltinRuntimeId;
  version: string;
  installed: boolean;
  size_bytes: number;
  outdated?: string;
  latest?: string;
  update_available: boolean;
  check_error?: string;
  stale_versions?: string[];
  job: RuntimeJobStatus;
  can_install: boolean;
  can_cancel: boolean;
  can_update: boolean;
  can_check: boolean;
  can_prune: boolean;
  can_remove: boolean;
  flags?: string[];
  notes?: string[];
}

/** `GET /api/runtimes/registry` 的全量快照。 */
export interface RuntimeRegistrySnapshot {
  builtin: BuiltinRuntimeItem[];
  supported: boolean;
  node_ready?: boolean;
  python_ready?: boolean;
}

// ---- MCP 服务器（「MCP 服务器」页，GET /api/mcp） ----

/** 一条 MCP 服务配置（凭据已由后端掩码成 redacted；保存时原样回传表示沿用旧值）。 */
export interface McpServer {
  name: string;
  enabled: boolean;
  /** stdio | http */
  type: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  envVars?: string[];
  cwd?: string;
  url?: string;
  bearerTokenEnvVar?: string;
  httpHeaders?: Record<string, string>;
  envHttpHeaders?: Record<string, string>;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
  enabledTools?: string[];
  disabledTools?: string[];
  /** 本应用自己维护的服务（codexwebui-browser / codexwebui-office）：只可探测与启停。 */
  builtin?: boolean;
}

export interface McpOAuthInfo {
  callbackUrl?: string;
  callbackPort?: number;
}

/** `GET /api/mcp` 的返回。 */
export interface McpListResponse {
  /** 用户级（全局）服务：可增删改、可启停。 */
  servers: McpServer[];
  /** 项目级（<cwd>/.codex/config.toml）：只读展示。 */
  project: McpServer[];
  projectPath?: string;
  /** 非空表示项目层存在但未被加载（项目未信任）。 */
  projectDisabledReason?: string;
  configPath?: string;
  oauth?: McpOAuthInfo;
}

/** `POST /api/mcp/probe` 的返回（一次真实探测）。 */
export interface McpProbe {
  ok: boolean;
  latency_ms: number;
  error?: string;
  runtime_status?: string;
  auth_status?: string;
  server_name?: string;
  server_version?: string;
  tools?: string[];
  resources?: string[];
  tools_error?: string;
}

/** 某个 thread 视角下单个服务的运行态（GET /api/mcp/status）。 */
export interface McpRuntimeEntry {
  runtimeStatus: string;
  authStatus?: string;
  tools?: string[];
  toolsError?: string;
}

/** `GET /api/mcp/auth/status` 的返回（OAuth 轮询）。 */
export interface McpAuthStatus {
  pending: boolean;
  success: boolean;
  error?: string;
  name?: string;
}

/**
 * 待处理请求的键（审批 / 提问的 requestId 归一）。
 *
 * codex 服务端请求的 `id` 是 JSON-RPC id，**实测是数字**（0、1…），也可能是字符串；
 * 后端按 `thread.ApprovalKey` 归一成字符串下发，但历史 snapshot / 旧服务端可能还是数字。
 * 前端一律过这里：`String(0)` → `"0"`，否则 `0` 会被 `if (!requestId)` 当假值丢掉
 * （症状：审批不自动显示，发条消息带回 snapshot 才出现）。
 */
export function approvalKey(id: string | number | null | undefined): string {
  if (id === null || id === undefined) return "";
  return String(id);
}
