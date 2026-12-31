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
  requestId: string;
  method: string;
  params: Record<string, unknown>;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  approvalId?: string;
  receivedAtMs: number;
}

export interface TokenUsage {
  threadId?: string;
  tokenUsage?: {
    total?: { totalTokens?: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number };
    last?: { totalTokens?: number; inputTokens?: number; outputTokens?: number };
    modelContextWindow?: number | null;
  };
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
  sandbox?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
  collaborationMode?: string;
  ephemeral?: boolean;
  pinned?: boolean;
  archived?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  last_used: string;
  exists: boolean;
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
  defaultProviderId?: string;
  canChangeDefault?: boolean;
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

// 沙箱三档 × 审批策略（design.md §4.1）。
export const SANDBOX_MODES = [
  { value: "read-only", label: "只读", hint: "沙箱内不能写文件" },
  { value: "workspace-write", label: "工作区可写", hint: "只能写工作目录" },
  { value: "danger-full-access", label: "完全访问", hint: "不受沙箱限制，慎用" },
] as const;

export const APPROVAL_POLICIES = [
  { value: "untrusted", label: "严格询问", hint: "只有已知安全命令自动放行" },
  { value: "on-request", label: "按需询问", hint: "模型判断越界时请求审批" },
  { value: "never", label: "从不询问", hint: "不弹审批，直接按沙箱策略执行" },
] as const;

export const APPROVAL_REVIEWERS = [
  { value: "user", label: "我来审批" },
  { value: "auto_review", label: "自动审查子代理" },
] as const;
