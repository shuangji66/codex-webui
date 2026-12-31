// 过程分组：决定「思考过程 / 工具调用」在对话里怎么排（口径对齐 ccweb / DSH）。
//
//   - 同一轮内相邻的过程内容（思考 + 工具）合成一个「过程组」（仅「简洁」档）；
//   - 一条 agentMessage 回复结束前面的组（回复本身不进组，始终可见）；
//   - 组头用**人话摘要**（已读取文件并运行了命令），不是工具名计数；
//   - 组是否还在跑由调用方传入（这一轮还没结束 + 组里有未完成的工具）。
//
// 两条轴，互不影响：
//   - **展示档位**（lib/viewMode）决定「展开后每一步怎么画」：简洁按组折成一行摘要、
//     标准不分组一步一行、详细直接铺开完整卡片；
//   - **收起**是轮级的（collapseTiming）：把整轮的过程收进轮首一行，只剩正文输出；
//     点开那一行才按上面的档位把思维链与工具调用还原回原来的位置。
//
// 分组只影响渲染：Item 本身、id、顺序、转录回放都不动。
import type { Item, Turn } from "../transport/types";
import {
  collabView,
  commandView,
  fileChangeView,
  genericToolView,
  imageViewPath,
  planItemText,
  reasoningText,
  sleepView,
  str,
  subAgentActivityView,
  webSearchView,
} from "./items";

/** 工具按「用户在做什么」归类，组头文案与图标都用它。 */
export type ToolCategory =
  | "commands"
  | "edit"
  | "read"
  | "webSearch"
  | "tools"
  | "plan"
  | "review"
  | "context"
  | "wait"
  | "hook"
  | "imageGen"
  | "subagents"
  | "analysis";

const CATEGORY_TEXT: Record<ToolCategory, { running: [string, string]; done: [string, string] }> = {
  commands: { running: ["正在运行命令", "Running commands"], done: ["执行了命令", "Ran commands"] },
  edit: { running: ["正在修改文件", "Editing files"], done: ["修改了文件", "Edited files"] },
  read: { running: ["正在查看文件", "Viewing files"], done: ["查看了文件", "Viewed files"] },
  webSearch: { running: ["正在搜索网页", "Searching the web"], done: ["搜索了网页", "Searched the web"] },
  tools: { running: ["正在调用工具", "Calling tools"], done: ["调用了工具", "Called tools"] },
  plan: { running: ["正在更新计划", "Updating the plan"], done: ["更新了计划", "Updated the plan"] },
  review: { running: ["正在评审代码", "Reviewing code"], done: ["评审了代码", "Reviewed code"] },
  context: { running: ["已压缩上下文", "Compacted context"], done: ["已压缩上下文", "Compacted context"] },
  wait: { running: ["正在等待", "Waiting"], done: ["等待了一会儿", "Waited"] },
  hook: { running: ["正在准备提示", "Preparing prompt"], done: ["注入了提示", "Injected prompt"] },
  imageGen: { running: ["正在生成图片", "Generating images"], done: ["生成了图片", "Generated images"] },
  subagents: { running: ["正在协调子代理", "Coordinating subagents"], done: ["协调了子代理", "Coordinated subagents"] },
  analysis: { running: ["正在思考", "Thinking"], done: ["完成了思考", "Finished thinking"] },
};

/** 过程项：一轮里「可以收起来」的东西。正文（agentMessage）与用户消息不算。 */
const PROCESS_TYPES = new Set<string>([
  "reasoning",
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "functionCallOutput",
  "webSearch",
  "imageView",
  "sleep",
  "imageGeneration",
  "enteredReviewMode",
  "exitedReviewMode",
  "contextCompaction",
  "plan",
  "hookPrompt",
  "collabAgentToolCall",
  "subAgentActivity",
]);

export function isProcessItem(it: Item): boolean {
  return PROCESS_TYPES.has(it.type);
}

export function itemCategory(it: Item): ToolCategory {
  switch (it.type) {
    case "commandExecution":
      return "commands";
    case "fileChange":
      return "edit";
    case "webSearch":
      return "webSearch";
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
      return "analysis";
    default:
      return "tools";
  }
}

/** 一步过程的一行摘要（组头 / 行标题用）。 */
export function itemSummary(it: Item): string {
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
    case "mcpToolCall":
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
      return firstLine(str(it.raw.review) || str(it.raw.revisedPrompt));
  }
}

function firstLine(s: string): string {
  const line = (s || "").split("\n").find((l) => l.trim()) ?? "";
  return line.trim().replace(/\s+/g, " ");
}

/** 一条过程是否还在跑（没有终态）。 */
export function itemRunning(it: Item): boolean {
  if (it.completedAtMs != null) return false;
  const status = str(it.raw.status);
  if (!status) return false;
  return status === "inProgress" || status === "pendingInit" || status === "running";
}

export type ProcessEntry =
  | { type: "item"; key: string; start: number; item: Item }
  /** 连续的多条 reasoning：codex 一次思考常被拆成几块，界面上不该各占一行。 */
  | { type: "thinking"; key: string; start: number; items: Item[] }
  /** 连续的过程条目（≥2 条才成组；单独一步直接按行显示，省一次点击）。仅「简洁」档。 */
  | { type: "process"; key: string; start: number; items: Item[] };

/**
 * 把一轮的条目折成「行」。
 *
 * `group` 只有「简洁」档传 true（折成一行组头，点开看每一步）；标准档与详细档传 false
 * ——标准一步一行、详细一张卡片一步，都不需要组头。
 */
export function buildProcessRows(items: Item[], group = false): ProcessEntry[] {
  const rows: ProcessEntry[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (isProcessItem(item)) {
      let end = i;
      while (end + 1 < items.length && isProcessItem(items[end + 1])) end += 1;
      const run = items.slice(i, end + 1);
      // 纯思考的连续块合并成一行就够了，成组只给「有工具」的过程：一整组只有
      // 「完成了思考」四个字，不如直接显示思考行 + 首行预览。
      const hasTool = run.some((it) => it.type !== "reasoning");
      if (group && hasTool && run.length >= 2) {
        rows.push({ type: "process", key: `process-${item.id}`, start: i, items: run });
        i = end + 1;
        continue;
      }
      // 不成组（标准 / 详细档，或只有一步 / 纯思考）：连续的 reasoning 仍合并成一行，
      // 其余逐条摊开。
      let k = i;
      while (k <= end) {
        if (items[k].type === "reasoning") {
          let r = k;
          while (r + 1 <= end && items[r + 1].type === "reasoning") r += 1;
          if (r > k) {
            rows.push({
              type: "thinking",
              key: `thinking-${items[k].id}`,
              start: k,
              items: items.slice(k, r + 1),
            });
          } else {
            rows.push({ type: "item", key: items[k].id, start: k, item: items[k] });
          }
          k = r + 1;
          continue;
        }
        rows.push({ type: "item", key: items[k].id, start: k, item: items[k] });
        k += 1;
      }
      i = end + 1;
      continue;
    }
    rows.push({ type: "item", key: item.id, start: i, item });
    i += 1;
  }
  return rows;
}

/** 组里各类工具各出现几次：按次数降序、同次数按首次出现的先后。 */
export function groupCategories(items: Item[]): Array<{ category: ToolCategory; count: number }> {
  const counts = new Map<ToolCategory, { count: number; first: number }>();
  items.forEach((item, index) => {
    // 思考不计入类别（组头说「读文件、跑命令」就够了，把「思考」并列进去只会稀释它）。
    if (item.type === "reasoning") return;
    const category = itemCategory(item);
    const current = counts.get(category);
    if (current) current.count += 1;
    else counts.set(category, { count: 1, first: index });
  });
  return [...counts.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[1].first - b[1].first)
    .map(([category, value]) => ({ category, count: value.count }));
}

export function dominantCategory(items: Item[]): ToolCategory {
  return groupCategories(items)[0]?.category ?? "analysis";
}

/** 组里正在跑的那一步（组头在「标准」档显示它的摘要）。 */
export function runningItem(items: Item[]): Item | undefined {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (itemRunning(items[i])) return items[i];
  }
  return undefined;
}

/** 组头：进行中取「正在跑的那一步 + 摘要」，已结束按类别次数拼一句人话。 */
export function groupTitle(items: Item[], phase: "running" | "done", locale: string): string {
  if (phase === "running") {
    const running = runningItem(items);
    const category = running ? itemCategory(running) : "analysis";
    const label = categoryLabel(category, "running", locale);
    const detail = running ? itemSummary(running) : "";
    return detail ? `${label} · ${detail}` : label;
  }
  const categories = groupCategories(items).map((entry) => entry.category);
  if (categories.length === 0) return categoryLabel("analysis", "done", locale);
  const parts = categories.slice(0, 3).map((category) => categoryLabel(category, "done", locale));
  const title = joinDone(parts, locale);
  return categories.length > 3 ? (locale === "en" ? `${title}, etc.` : `${title}等`) : title;
}

function categoryLabel(category: ToolCategory, phase: "running" | "done", locale: string): string {
  const [zh, en] = CATEGORY_TEXT[category][phase];
  return locale === "en" ? en : zh;
}

function joinDone(parts: string[], locale: string): string {
  if (parts.length === 1) return parts[0];
  if (locale === "en") {
    const [first, ...rest] = parts;
    const lowered = rest.map((part) => part.charAt(0).toLowerCase() + part.slice(1));
    if (lowered.length === 1) return `${first} and ${lowered[0]}`;
    return `${first}, ${lowered.slice(0, -1).join(", ")} and ${lowered[lowered.length - 1]}`;
  }
  if (parts.length === 2) {
    const second = parts[1].startsWith("已") ? parts[1].slice(1) : parts[1];
    return `${parts[0]}并${second}`;
  }
  return parts.join("，");
}

// ---- 轮级收起 ----

/** 一轮的结局：正常收尾 / 被中断 / 出错。 */
export type TurnOutcome = "ok" | "stopped" | "failed";

const UNFINISHED = new Set(["", "inprogress", "pendinginit", "running", "active"]);

export function turnFinished(turn: Turn): boolean {
  const status = (turn.status || "").toLowerCase();
  if (status !== "") return !UNFINISHED.has(status);
  // 历史回放（thread/turns/list）个别版本不带 status：有结束时间或时长就当已结束，
  // 否则整段历史的过程永远摊着、收不起来。
  return turn.completedAt != null || turn.durationMs != null;
}

export function turnOutcome(turn: Turn): TurnOutcome {
  const status = (turn.status || "").toLowerCase();
  if (status === "interrupted") return "stopped";
  if (status === "failed" || status === "error") return "failed";
  return "ok";
}

export function turnProcessItems(turn: Turn): Item[] {
  return turn.items.filter(isProcessItem);
}

/**
 * 每一轮此刻是不是「收起态」——过程（思考 + 工具）收进轮首那一行。
 *
 * 这是渲染与「仅最终回答」共用的**唯一**判据：收起行画不画、过渡正文藏不藏，都从这
 * 一份结果推导（两边各算一遍会出现「过程回来了、过渡正文还是不在」的半展开状态）。
 *
 * 规则，顺序不能换：
 *   ① 没有过程的轮永远不算收起（纯问答没有那一行可点）；
 *   ② 还在跑的轮永远不算收起（把正在执行的步骤藏起来等于让人不知道它在干什么）；
 *   ③ 没做完的轮（被中断 / 出错）永远不算收起——没有「结论」，藏掉过程只剩半截话；
 *   ④ 用户手动点过的那一轮以 `manual` 为准；
 *   ⑤ 没点过时按收起时机：`deferTail`（「下次发送时收起」）下最新一轮保持展开。
 */
export function collapsedTurns(
  turns: Turn[],
  options: { manual?: Record<string, boolean>; deferTail?: boolean } = {},
): boolean[] {
  const { manual, deferTail = false } = options;
  return turns.map((turn, index) => {
    if (turnProcessItems(turn).length === 0) return false;
    if (!turnFinished(turn)) return false;
    if (turnOutcome(turn) !== "ok") return false;
    const touched = manual?.[turn.id];
    if (touched !== undefined) return !touched;
    return !(deferTail && index === turns.length - 1);
  });
}

/** 一条正文（agentMessage）是否「有内容」：空串与纯空白不算一段回复。 */
function replyText(item: Item): string {
  return str(item.raw.text).trim();
}

/**
 * 「仅最终回答」时该隐藏哪些正文（过渡正文）。
 *
 * 只对**被收起的轮次**生效：`collapsed` 是 `collapsedTurns` 的结果。被收起的轮只留
 * 最后一条有正文的回复，过渡正文随过程一起收起；用户点开收起行、过程重新铺开时，
 * 过渡正文也一起回来（过渡正文本来就是过程的一部分）。
 * 返回 Item id 集合，渲染层据此跳过整行。
 */
export function hiddenReplyIds(turn: Turn, collapsed: boolean): Set<string> {
  const hidden = new Set<string>();
  if (!collapsed) return hidden;
  const replies = turn.items.filter((it) => it.type === "agentMessage" && replyText(it) !== "");
  for (const reply of replies.slice(0, -1)) hidden.add(reply.id);
  return hidden;
}

/**
 * 一轮之内，**最终回答**前面要不要加一条分隔线。
 *
 * 只给最后一段可见正文画，而且只画一条：过程收起之后过渡正文会连在一起，逐段加线
 * 就是满屏横线。规则（只看轮内可见的正文段）：
 *   - 只有一段正文 → 不画；
 *   - 最后一段前面没有跨过过程 → 不画（上游把一条回复拆成多块很常见）；
 *   - 否则给最后一段画一条。
 * `settled` 是「这一轮有最终回答」：还在跑 / 被中断 / 出错都不画。
 */
export function replyDividerIds(turn: Turn, hidden?: Set<string>, settled = true): Set<string> {
  const out = new Set<string>();
  if (!settled) return out;
  const replies: string[] = [];
  const crossedBefore: boolean[] = [];
  let crossed = false;
  for (const item of turn.items) {
    if (isProcessItem(item)) {
      crossed = true;
      continue;
    }
    if (item.type !== "agentMessage" || replyText(item) === "") continue;
    if (hidden?.has(item.id)) continue;
    replies.push(item.id);
    crossedBefore.push(crossed);
    crossed = false;
  }
  const last = replies[replies.length - 1];
  if (replies.length >= 2 && last && crossedBefore[crossedBefore.length - 1]) out.add(last);
  return out;
}
