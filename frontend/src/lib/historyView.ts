// 历史记录页的纯逻辑：搜索过滤、排序、统计与选择集裁剪（对齐 ccweb 的 HistoryPage）。
//
// 与 ccweb 的差别（按 codex 的实际情况）：
//   - 没有转录保留期：codex 不按天数清理 rollout，所以没有「还剩 N 天过期 / 续期」；
//   - 没有「被 /clear 取代的旧历史」这一层（codex 没有 /clear）；
//   - 归档只是本地列表状态（conversations.json 的 archived），不是墓碑——
//     已归档的会话照样能点开（ccweb 里归档后点开会被拦）。
//
// 这里全是纯函数，页面只负责把结果画出来、把选择存进组件 state。
import type { Conversation, WorkspaceEntry } from "../transport/types";
import { baseName } from "./fsBrowse";
import { cleanPath, workspaceFor } from "./workspaces";

/** 历史记录页的排序方式（对齐 ccweb 的三档，去掉 codex 没有的「保留时间」）。 */
export type HistorySort = "recent" | "created" | "title";

export const HISTORY_SORTS: readonly HistorySort[] = ["recent", "created", "title"];

const SORT_KEY = "codexwebui-history-sort";

/** localStorage 里的东西不可信：不认识的值一律回落「最近更新」。 */
export function parseHistorySort(raw: unknown): HistorySort {
  return typeof raw === "string" && (HISTORY_SORTS as readonly string[]).includes(raw)
    ? (raw as HistorySort)
    : "recent";
}

export function loadHistorySort(): HistorySort {
  try {
    return parseHistorySort(localStorage.getItem(SORT_KEY));
  } catch {
    return "recent";
  }
}

export function saveHistorySort(sort: HistorySort): void {
  try {
    localStorage.setItem(SORT_KEY, sort);
  } catch {
    /* 隐私模式 */
  }
}

/**
 * 历史页上的会话标题。
 *
 * 有标题用标题；没有标题时按 ccweb 同一口径区分两种占位：
 *   - 已建 thread 但还没有可命名内容（外部 CLI 建的、只发了图片）→「未命名」；
 *   - 还没建 thread 的草稿 →「新对话」。
 * 两种占位词都能被搜索框搜到。
 */
export function historyTitle(c: Pick<Conversation, "title" | "threadId">): string {
  const title = (c.title ?? "").trim();
  if (title) return title;
  return c.threadId ? "未命名" : "新对话";
}

/**
 * 会话归属的工作区显示名（与左侧栏 `wsNameOf` 同一口径）：取工作区白名单里的
 * 自定义名，没有就用目录末级名；不属于任何工作区返回「其他对话」。
 *
 * **只给名字不给路径**：界面不展示文件系统路径（AGENTS.md 的 UI 硬规矩）。
 */
export function workspaceLabel(
  cwd: string | undefined,
  workspaces: readonly WorkspaceEntry[],
): string {
  const p = workspaceFor(cwd, workspaces);
  if (!p) return "其他对话";
  const w = workspaces.find((x) => cleanPath(x.path) === p);
  return w?.name || baseName(p);
}

/** 搜索过滤：按标题（含「未命名 / 新对话」占位词）与工作区显示名匹配。 */
export function filterHistory(
  list: readonly Conversation[],
  query: string,
  workspaces: readonly WorkspaceEntry[],
): Conversation[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...list];
  return list.filter(
    (c) =>
      historyTitle(c).toLowerCase().includes(q) ||
      workspaceLabel(c.cwd, workspaces).toLowerCase().includes(q),
  );
}

/**
 * 排序：三种模式都只看看得见的行（搜索滤过的那份）。
 *
 * 名称排列用 `localeCompare('zh-CN', { numeric: true })`：标题大多是中文，
 * 按码位比大小会把同一批会话排得毫无规律；`numeric` 让「会话 2」排在「会话 10」前面。
 */
export function sortHistory(list: readonly Conversation[], sort: HistorySort): Conversation[] {
  if (sort === "title") {
    return [...list].sort((a, b) =>
      historyTitle(a).localeCompare(historyTitle(b), "zh-CN", { numeric: true, sensitivity: "base" }),
    );
  }
  const field = sort === "created" ? "createdAt" : "updatedAt";
  return [...list].sort((a, b) => (b[field] ?? 0) - (a[field] ?? 0));
}

/**
 * 相对时间（对齐 ccweb 的 `labels.relativeTime` 口径）：刚刚 / N 分钟前 /
 * N 小时前 / N 天前 / 月日（一周以上只写月日，跨年补年份）。
 *
 * **入参是 Unix 秒**：后端 `conversation.Record` 的 createdAt / updatedAt 是
 * `time.Now().Unix()`（秒），codex `thread/list` 的 createdAt / updatedAt 也是秒
 * （schema: "Unix timestamp (in seconds)"）。直接当毫秒用会渲染成 1970 年。
 *
 * `now` 只为测试可注入，正常调用不要传（毫秒，`Date.now()`）。
 */
export function relativeTime(seconds: number, now = Date.now()): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  const ms = seconds * 1000;
  const diff = Math.max(0, now - ms);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  const at = new Date(ms);
  const sameYear = Number.isFinite(now) && at.getFullYear() === new Date(now).getFullYear();
  return at.toLocaleDateString("zh-CN", {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
  });
}

export interface HistoryStats {
  total: number;
  archived: number;
}

/** 页头统计用**完整**列表（不跟搜索框变）：与「此刻搜了什么」无关。 */
export function historyStats(list: readonly Conversation[]): HistoryStats {
  let archived = 0;
  for (const c of list) if (c.archived) archived += 1;
  return { total: list.length, archived };
}

/**
 * 搜索把某几条筛掉时，把它们从选择里摘掉：删除只处理「看得见且打了勾」的那些。
 *
 * 留着不可见的选中项，按钮上的数字就与屏幕上勾着的对不上——用户会删掉自己
 * 根本没看到的那几条。没有变化时返回原集合（调用方据此避免多余渲染）。
 */
export function pruneSelection(
  selected: ReadonlySet<string>,
  visibleIds: readonly string[],
): Set<string> {
  if (selected.size === 0) return selected as Set<string>;
  const visible = new Set(visibleIds);
  const next = new Set([...selected].filter((id) => visible.has(id)));
  return next.size === selected.size ? (selected as Set<string>) : next;
}
