import type { Item } from "../transport/types";

// 这里是从原始 ThreadItem JSON 取字段的唯一入口。
// 19 种类型按用途分组渲染，但解析规则只写这一份，不散落在组件里。

export function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

export function strArr(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** userMessage 的文本拼接。 */
export function userMessageText(it: Item): string {
  const content = it.raw.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .filter((c) => c.type === "text")
    .map((c) => str(c.text))
    .join("");
}

/** userMessage 的本地图片附件路径。 */
export function userLocalImages(it: Item): string[] {
  const content = it.raw.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .filter((c) => c.type === "localImage")
    .map((c) => str(c.path))
    .filter(Boolean);
}

export function agentMessageText(it: Item): string {
  return str(it.raw.text);
}

/** reasoning 的摘要文本（summary[] 的 text）与正文文本（content[] 的 text）。 */
export function reasoningText(it: Item): { summary: string; content: string } {
  const summary = joinTextParts(it.raw.summary);
  const content = joinTextParts(it.raw.content);
  return { summary, content };
}

// reasoning 的 summary / content 元素有两种形态：
//   - 0.180.0 app-server 实际推的是**字符串数组**（schema: ReasoningThreadItem.summary: string[]）
//   - 也兼容 {type, text} 对象形态（老 schema / 某些兼容实现）
// 之前只认对象形态，字符串数组取到空串 → ReasoningCard 返回 null，思考过程整段不显示。
function joinTextParts(v: unknown): string {
  if (!Array.isArray(v)) return "";
  return v
    .map((p) => {
      if (typeof p === "string") return p;
      if (p && typeof p === "object") return str((p as Record<string, unknown>).text);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export interface CommandView {
  command: string;
  cwd: string;
  status: string;
  exitCode?: number;
  output: string;
  durationMs?: number;
  scriptPath?: string;
  /** 底层 PTY 进程 id（unified exec 转入后台后可用 write_stdin 继续交互）。 */
  processId?: string;
  /** 命令来源：agent / userShell / unifiedExecStartup / unifiedExecInteraction。 */
  source: string;
}

export function commandView(it: Item): CommandView {
  return {
    command: str(it.raw.command),
    cwd: str(it.raw.cwd),
    status: str(it.raw.status) || "inProgress",
    exitCode: num(it.raw.exitCode),
    output: str(it.raw.aggregatedOutput),
    durationMs: num(it.raw.durationMs),
    scriptPath: str(it.raw.scriptPath) || undefined,
    processId: str(it.raw.processId) || undefined,
    source: str(it.raw.source),
  };
}

export interface FileChangeView {
  path: string;
  kind: string;
  diff: string;
  movePath?: string;
}

/** fileChange 的 changes[]（kind 可能是 {type:"add"|"delete"|"update"} 或字符串）。 */
export function fileChangeView(it: Item): FileChangeView[] {
  const changes = it.raw.changes;
  if (!Array.isArray(changes)) return [];
  return changes
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => {
      let kind = "";
      let movePath: string | undefined;
      if (typeof c.kind === "string") kind = c.kind;
      else if (c.kind && typeof c.kind === "object") {
        const k = c.kind as Record<string, unknown>;
        kind = str(k.type);
        movePath = str(k.move_path) || undefined;
      }
      return {
        path: str(c.path),
        kind,
        diff: str(c.diff),
        movePath,
      };
    });
}

export function fileChangeStatus(it: Item): string {
  return str(it.raw.status) || "inProgress";
}

/** mcpToolCall 的视图（server / tool / 入参 / 结果文本 / 结果图片）。 */
export interface McpCallView {
  server: string;
  tool: string;
  /** 入参对象；不是对象时为 null。 */
  args: Record<string, unknown> | null;
  /** 结果里 text 内容块拼成的文本（没有结果时为空串）。 */
  resultText: string;
  /** 结果里的 image 内容块（`data:` 地址，卡片直接画）。 */
  images: string[];
  status: string;
  error: string;
  durationMs?: number;
}

/**
 * mcpToolCall 视图。
 *
 * 结果形状（schema 的 McpToolCallResult）：`{content:[{type:"text",text}|{type:"image",data,mimeType}], structuredContent}`。
 * 以前兜底卡片把整个 result 丢给 prettyJSON——既看不到图，文本也被 JSON 转义串成一片。
 * 这里把 text 块拼出来、image 块转成 data 地址；认不出的形状退回 prettyJSON（不丢内容）。
 */
export function mcpCallView(it: Item): McpCallView {
  const rawArgs = it.raw.arguments;
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : null;
  const result = it.raw.result;
  let resultText = "";
  const images: string[] = [];
  let recognized = false;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const content = (result as Record<string, unknown>).content;
    if (Array.isArray(content)) {
      recognized = true;
      const texts: string[] = [];
      for (const c of content) {
        if (!c || typeof c !== "object") continue;
        const o = c as Record<string, unknown>;
        if (o.type === "text") texts.push(str(o.text));
        else if (o.type === "image" && typeof o.data === "string" && o.data !== "") {
          const mime = str(o.mimeType) || "image/png";
          images.push(`data:${mime};base64,${o.data}`);
        }
      }
      resultText = texts.join("\n");
    }
  }
  if (!recognized && result != null) {
    // 不是标准的 McpToolCallResult（老转录 / 兼容实现）：原样显示，别当空。
    resultText = prettyJSON(result);
  }
  const errObj = it.raw.error;
  const error =
    typeof errObj === "string"
      ? errObj
      : errObj && typeof errObj === "object"
        ? str((errObj as Record<string, unknown>).message)
        : "";
  return {
    server: str(it.raw.server),
    tool: str(it.raw.tool),
    args,
    resultText,
    images,
    status: str(it.raw.status) || "inProgress",
    error,
    durationMs: num(it.raw.durationMs),
  };
}

/** MCP / dynamic / 其它工具调用的通用视图。 */
export function genericToolView(it: Item): {
  title: string;
  subtitle: string;
  input: string;
  output: string;
  status: string;
  error: string;
} {
  switch (it.type) {
    case "mcpToolCall": {
      const v = mcpCallView(it);
      return {
        title: `${v.server} / ${v.tool}`,
        subtitle: "MCP 工具",
        input: prettyJSON(it.raw.arguments),
        output: v.resultText || prettyJSON(it.raw.result),
        status: v.status,
        error: v.error,
      };
    }
    case "dynamicToolCall":
      return {
        title: `${str(it.raw.namespace)}${it.raw.namespace ? "." : ""}${str(it.raw.tool)}`,
        subtitle: "动态工具",
        input: prettyJSON(it.raw.arguments),
        output: prettyJSON(it.raw.contentItems),
        status: str(it.raw.status) || "inProgress",
        error: "",
      };
    case "functionCallOutput":
      return {
        title: `${str(it.raw.namespace)}${it.raw.namespace ? "." : ""}${str(it.raw.name)}`,
        subtitle: "工具输出",
        input: "",
        output: str(it.raw.output) || prettyJSON(it.raw.output),
        status: "completed",
        error: "",
      };
    default:
      return { title: it.type, subtitle: "", input: "", output: prettyJSON(it.raw), status: "", error: "" };
  }
}

export function prettyJSON(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** collabAgentToolCall 的视图（9 个协作工具）。 */
export interface CollabView {
  tool: string;
  status: string;
  prompt: string;
  model: string;
  reasoningEffort: string;
  senderThreadId: string;
  receiverThreadIds: string[];
  agents: Array<{ threadId: string; status: string; message: string }>;
}

export function collabView(it: Item): CollabView {
  const agentsStates = (it.raw.agentsStates ?? {}) as Record<string, unknown>;
  const agents: CollabView["agents"] = [];
  for (const [tid, v] of Object.entries(agentsStates)) {
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      agents.push({ threadId: tid, status: str(o.status), message: str(o.message) });
    } else {
      agents.push({ threadId: tid, status: str(v), message: "" });
    }
  }
  return {
    tool: str(it.raw.tool),
    status: str(it.raw.status) || "inProgress",
    prompt: str(it.raw.prompt),
    model: str(it.raw.model),
    reasoningEffort: str(it.raw.reasoningEffort),
    senderThreadId: str(it.raw.senderThreadId),
    receiverThreadIds: strArr(it.raw.receiverThreadIds),
    agents,
  };
}

/** subAgentActivity 视图。 */
export function subAgentActivityView(it: Item): {
  agentPath: string;
  agentThreadId: string;
  kind: string;
  model: string;
  reasoningEffort: string;
} {
  return {
    agentPath: str(it.raw.agentPath),
    agentThreadId: str(it.raw.agentThreadId),
    kind: str(it.raw.kind),
    model: str(it.raw.model),
    reasoningEffort: str(it.raw.reasoningEffort),
  };
}

/** webSearch 视图：action 的 query / queries / url。 */
export function webSearchView(it: Item): { query: string; actionType: string; url: string } {
  const action = (it.raw.action ?? {}) as Record<string, unknown>;
  const qs = strArr(action?.queries);
  const query = str(it.raw.query) || str(action?.query) || (qs.length ? qs.join("; ") : "");
  return {
    query,
    actionType: str(action?.type) || "search",
    url: str(action?.url),
  };
}

/** sleep 视图。 */
export function sleepView(it: Item): number {
  return num(it.raw.durationMs) ?? 0;
}

/** imageView 路径。 */
export function imageViewPath(it: Item): string {
  return str(it.raw.path);
}

/** plan item 文本（Plan 模式 <proposed_plan> 的流式产物，或 plan item）。 */
export function planItemText(it: Item): string {
  return str(it.raw.text);
}

/** hookPrompt 文本。 */
export function hookPromptText(it: Item): string {
  if (!Array.isArray(it.raw.fragments)) return "";
  return it.raw.fragments
    .map((f) => (f && typeof f === "object" ? str((f as Record<string, unknown>).text) : str(f)))
    .join("");
}

export function isFinished(status: string): boolean {
  return status !== "inProgress" && status !== "pendingInit" && status !== "running";
}
