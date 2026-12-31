// 过程步骤的「步骤名 / 摘要 / 状态 / 种类」——一条过程（工具调用、思考、等待…）
// 在界面上说话的唯一来源（口径对齐 ccweb 的 `toolLabel` / `toolSummary` / `toolStatus`
// 与 DSH 的 `tool-call-model`）。
//
// 以前这些散在三处：`process.itemSummary` 只给组头用；`ItemCard` 的每个卡片各自写
// 状态文案与「$ 命令 / 文件修改（N）」这类临时标题；`SimpleLine` 那几类干脆没有
// 步骤名（`sleep` 只写「等待 1.2 秒」）。结果是同一件事在组头、行标题、卡片里叫
// 三个名字，dense / detailed 两档也要各维护一套。
//
// 这里只做纯计算（不碰 React、不碰 store），卡片与组头都从这一份取：
//   - `stepTitle`   步骤名：动宾短语（运行命令 / 修改文件 / 调用 MCP 工具）；
//   - `stepSummary` 一行摘要：入参里最有信息量的那个字段（命令 / 路径 / 查询词）；
//   - `stepStatus`  状态：进行中 / 完成 / 失败 / 已中断（带 tone，供两档外壳取色）；
//   - `stepKind`    图标种类：卡片与组头按它选图标。
import type { Item } from "../transport/types";
import {
  collabView,
  commandView,
  fileChangeView,
  genericToolView,
  hookPromptText,
  imageViewPath,
  mcpCallView,
  planItemText,
  reasoningText,
  sleepView,
  str,
  subAgentActivityView,
  webSearchView,
} from "./items";
import { mcpToolSummary, mcpToolTitle, mcpKind } from "./mcpTools";

/** 步骤的图标种类（组件侧映射到具体图标）。 */
export type StepKind =
  | "command"
  | "edit"
  | "read"
  | "web"
  | "tool"
  | "plan"
  | "review"
  | "context"
  | "wait"
  | "hook"
  | "imageGen"
  | "subagents"
  | "thinking";

export type StepTone = "run" | "ok" | "fail" | "warn" | "off";

export interface StepStatus {
  tone: StepTone;
  /** 中文状态词（完成 / 失败 / 已中断…）。紧凑行只在非 ok 时显示它。 */
  label: string;
}

/** 子代理协作工具（collabAgentToolCall.tool）→ 步骤名。 */
const COLLAB_TITLES: Record<string, string> = {
  spawnAgent: "派生子代理",
  sendInput: "给子代理发消息",
  resumeAgent: "恢复子代理",
  wait: "等待子代理",
  closeAgent: "关闭子代理",
  sendMessage: "发送消息给子代理",
  followupTask: "追加子代理任务",
  interruptAgent: "中断子代理",
  listAgents: "列出子代理",
};

/** subAgentActivity.kind → 步骤名。 */
const SUBAGENT_KIND_TITLES: Record<string, string> = {
  started: "子代理已启动",
  interacted: "与子代理交互",
  interrupted: "子代理已中断",
  completed: "子代理已完成",
};

export function stepKind(it: Item): StepKind {
  switch (it.type) {
    case "commandExecution":
      return "command";
    case "fileChange":
      return "edit";
    case "webSearch":
      return "web";
    case "mcpToolCall": {
      // 内置联网搜索与原生 webSearch 归同一类（组头说「搜索了网页」）；
      // 浏览器 / Office / 第三方工具仍归「工具」。
      const v = mcpCallView(it);
      return mcpKind(v.server, v.tool) === "web" ? "web" : "tool";
    }
    case "imageView":
      return "read";
    case "plan":
      return "plan";
    case "enteredReviewMode":
    case "exitedReviewMode":
      return "review";
    case "contextCompaction":
      return "context";
    case "sleep":
      return "wait";
    case "hookPrompt":
      return "hook";
    case "imageGeneration":
      return "imageGen";
    case "collabAgentToolCall":
    case "subAgentActivity":
      return "subagents";
    case "reasoning":
      return "thinking";
    default:
      return "tool";
  }
}

/** 步骤名：一句话说清这一步在做什么（动宾短语，不是工具的内部名）。 */
export function stepTitle(it: Item): string {
  switch (it.type) {
    case "commandExecution":
      return "运行命令";
    case "fileChange":
      return "修改文件";
    case "reasoning":
      return "思考";
    case "mcpToolCall": {
      // 内置 MCP（联网搜索 / 浏览器 / Office）给具体动作名（对齐 ccweb 的 toolLabel）；
      // 第三方服务的工具名不归我们定义，不猜语义，统一写「调用 MCP 工具」。
      const v = mcpCallView(it);
      return mcpToolTitle(v.server, v.tool, v.args, v.resultText) || "调用 MCP 工具";
    }
    case "dynamicToolCall":
      return "调用动态工具";
    case "functionCallOutput":
      return "工具输出";
    case "plan":
      return "更新计划";
    case "webSearch": {
      switch (webSearchView(it).actionType) {
        case "openPage":
          return "打开网页";
        case "findInPage":
          return "页内查找";
        case "other":
          return "网页操作";
        default:
          return "搜索网页";
      }
    }
    case "imageView":
      return "查看图片";
    case "sleep":
      return "等待";
    case "hookPrompt":
      return "注入提示";
    case "imageGeneration":
      return "生成图片";
    case "enteredReviewMode":
      return "进入代码评审";
    case "exitedReviewMode":
      return "退出代码评审";
    case "contextCompaction":
      return "压缩上下文";
    case "collabAgentToolCall": {
      const tool = collabView(it).tool;
      return COLLAB_TITLES[tool] || "子代理协作";
    }
    case "subAgentActivity": {
      const kind = subAgentActivityView(it).kind;
      return SUBAGENT_KIND_TITLES[kind] || "子代理活动";
    }
    default:
      return it.type;
  }
}

/** 一步过程的一行摘要（行标题 / 组头共用）：入参里最有信息量的那个字段。 */
export function stepSummary(it: Item): string {
  switch (it.type) {
    case "commandExecution":
      return firstLine(commandView(it).command);
    case "fileChange":
      return firstLine(
        fileChangeView(it)
          .map((c) => c.path)
          .filter(Boolean)
          .join(", "),
      );
    case "webSearch": {
      const v = webSearchView(it);
      return firstLine(v.query || v.url);
    }
    case "imageView":
      return firstLine(imageViewPath(it));
    case "sleep":
      return `${(sleepView(it) / 1000).toFixed(1)}s`;
    case "plan":
      return firstLine(planItemText(it));
    case "reasoning": {
      const { summary, content } = reasoningText(it);
      return firstLine(summary || content);
    }
    case "hookPrompt":
      return firstLine(hookPromptText(it));
    case "enteredReviewMode":
    case "exitedReviewMode":
      return firstLine(str(it.raw.review));
    case "imageGeneration":
      return firstLine(str(it.raw.revisedPrompt) || str(it.raw.status));
    case "mcpToolCall": {
      const v = mcpCallView(it);
      const summary = mcpToolSummary(v.server, v.tool, v.args);
      // 内置工具认得出目标就给目标（搜索词 / 地址 / ref / 文件名），没有目标时为空
      // （`browser_close` 这类无参调用，与 ccweb 一致不给副标题）；
      // 第三方服务的工具名不归我们定义，仍给 `server / tool`（老口径）。
      return firstLine(summary || (mcpKind(v.server, v.tool) === "" ? `${v.server} / ${v.tool}` : ""));
    }
    case "dynamicToolCall":
    case "functionCallOutput":
      return firstLine(genericToolView(it).title);
    // 子代理：组头 / 行标题要一句人话摘要。以前走 default 读 raw.review → 空串，
    // 简洁档组头只剩「正在协调子代理」四个字。
    case "collabAgentToolCall": {
      const v = collabView(it);
      return firstLine(v.prompt || v.model || v.tool);
    }
    case "subAgentActivity": {
      const v = subAgentActivityView(it);
      return firstLine(v.agentPath || v.agentThreadId || v.kind);
    }
    default:
      return "";
  }
}

function firstLine(s: string): string {
  const line = (s || "").split("\n").find((l) => l.trim()) ?? "";
  return line.trim().replace(/\s+/g, " ");
}

/**
 * 一步过程的状态。
 *
 * 三档色（run / fail / warn）之外都是 ok：紧凑行只显示非 ok 的那几档（一屏十几行
 * 每行都挂一个「完成」是噪音，对齐 ccweb 的 ToolShell）；详细档的卡片照旧带状态胶囊。
 */
export function stepStatus(it: Item): StepStatus {
  switch (it.type) {
    case "commandExecution": {
      const v = commandView(it);
      return statusOf(v.status, v.exitCode);
    }
    case "fileChange":
      return statusOf(str(it.raw.status) || "inProgress");
    case "mcpToolCall": {
      // error 是对象 `{message}`（schema 的 McpToolCallError），走 mcpCallView 取 message。
      const v = mcpCallView(it);
      const s = statusOf(v.status);
      return v.error !== "" && s.tone === "ok" ? { tone: "fail", label: "失败" } : s;
    }
    case "dynamicToolCall": {
      const s = statusOf(str(it.raw.status) || "inProgress");
      if (it.raw.success === false && s.tone === "ok") return { tone: "fail", label: "失败" };
      return s;
    }
    case "imageGeneration":
      return statusOf(str(it.raw.status) || "completed");
    case "collabAgentToolCall":
      return statusOf(str(it.raw.status) || "inProgress");
    case "reasoning":
    case "webSearch":
    case "imageView":
    case "sleep":
    case "hookPrompt":
    case "enteredReviewMode":
    case "exitedReviewMode":
    case "contextCompaction":
    case "plan":
      // 这些类型协议里没有 status：只有 item 的完成时间能说明它还在不在跑。
      return it.completedAtMs == null && it.startedAtMs != null
        ? { tone: "run", label: "进行中…" }
        : { tone: "ok", label: "完成" };
    default:
      return statusOf(str(it.raw.status) || "completed");
  }
}

function statusOf(status: string, exitCode?: number): StepStatus {
  switch (status) {
    case "inProgress":
    case "pendingInit":
    case "running":
      return { tone: "run", label: "执行中…" };
    case "completed":
      return exitCode != null && exitCode !== 0
        ? { tone: "fail", label: `退出码 ${exitCode}` }
        : { tone: "ok", label: "完成" };
    case "failed":
    case "errored":
      return { tone: "fail", label: exitCode != null ? `失败 (${exitCode})` : "失败" };
    case "declined":
      return { tone: "fail", label: "已拒绝" };
    case "interrupted":
    case "shutdown":
      return { tone: "warn", label: "已中断" };
    case "notFound":
      return { tone: "fail", label: "找不到" };
    default:
      return { tone: "off", label: status };
  }
}

/** 一步是否还在跑（没有终态）。 */
export function stepRunning(it: Item): boolean {
  return stepStatus(it).tone === "run";
}

/** fileChange 的增删行数合计（卡片标题行右侧的 +N −M）。 */
export function fileChangeStat(it: Item): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const change of fileChangeView(it)) {
    for (const line of change.diff.split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
      if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
    }
  }
  return { added, removed };
}
