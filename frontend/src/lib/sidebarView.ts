// 左侧栏的视图偏好：分组方式 / 排序方式 / 归档筛选（对齐 ccweb 的 lib/sidebarView 与 dsh 的「工作区」菜单）。
//
// 这里全是纯函数：三种分组 × 两种排序 × 三种筛选的组合都能单测，
// 组件只负责把结果画出来、把选择存进 localStorage。
import type { Conversation, Snapshot, WorkspaceEntry } from "../transport/types";
import { belongsTo, cleanPath, sortConversations } from "./workspaces";

/** 侧栏状态灯（见 LeftSidebar 的 SessionDot）：null = 不画。 */
export type SessionMark = "ongoing" | "attention" | "done" | null;

/**
 * 一条会话在侧栏里该画什么状态灯。
 *
 * 进行中（转圈）优先，其次是需处理（审批挂起 / thread 出错）与完成未看（绿点）。
 * 「未运行 / 空闲」一律不画——所有 thread 共享同一个 app-server 进程，没有独立进程可指示。
 *
 * 正在看的对话跑完不挂绿点：结果就在眼前，挂个绿点只会让人以为漏了什么。
 */
export function sessionMark(
  conv: Pick<Conversation, "id" | "threadId">,
  byThread: Record<string, { snapshot: Snapshot | null; pending: unknown[] } | undefined>,
  doneIds: Record<string, boolean>,
): SessionMark {
  const ts = conv.threadId ? byThread[conv.threadId] : undefined;
  const snap = ts?.snapshot;
  const flags = snap?.activeFlags ?? [];
  const ongoing =
    snap?.status === "active" ||
    (snap?.turns ?? []).some((t) => t.status === "inProgress");
  if (ongoing) return "ongoing";
  const needsAttention =
    (ts?.pending.length ?? 0) > 0 ||
    (snap?.pending?.length ?? 0) > 0 ||
    snap?.status === "systemError" ||
    flags.includes("waitingOnApproval") ||
    flags.includes("waitingOnUserInput");
  if (needsAttention) return "attention";
  if (doneIds[conv.id]) return "done";
  return null;
}

export type GroupMode = "workspace" | "tree" | "flat";
export type SortMode = "recent" | "manual";
export type ArchiveFilter = "hide" | "all" | "only";

export interface SidebarView {
  group: GroupMode;
  sort: SortMode;
  archive: ArchiveFilter;
}

export const DEFAULT_VIEW: SidebarView = { group: "workspace", sort: "recent", archive: "hide" };

/** 单列表模式在手动顺序表里的键。 */
export const FLAT_KEY = "__flat__";
/** 「其他对话」（不在任何授权目录里）在手动顺序表里的键。 */
export const OTHER_KEY = "__other__";

const GROUPS: GroupMode[] = ["workspace", "tree", "flat"];
const SORTS: SortMode[] = ["recent", "manual"];
const FILTERS: ArchiveFilter[] = ["hide", "all", "only"];

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** 从 localStorage 里读回来的东西不可信：非法值一律回落默认。 */
export function parseView(raw: unknown): SidebarView {
  const v = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    group: pick(v.group, GROUPS, DEFAULT_VIEW.group),
    sort: pick(v.sort, SORTS, DEFAULT_VIEW.sort),
    archive: pick(v.archive, FILTERS, DEFAULT_VIEW.archive),
  };
}

/** 归档筛选：hide 只要未归档，only 只要已归档，all 全要。 */
export function matchArchive(c: Conversation, filter: ArchiveFilter): boolean {
  if (filter === "hide") return !c.archived;
  if (filter === "only") return Boolean(c.archived);
  return true;
}

/**
 * 置顶的排在最前，组内保持传入顺序。
 *
 * 两种排序模式（最近更新 / 手动）都要先过它：置顶是「钉在上面」的显式意图，
 * 不该被最近更新或拖拽顺序盖掉。`sort` 是稳定排序，所以组内顺序不会被打乱。
 */
export function pinnedFirst<T extends Conversation>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
}

/** 组内排序：最近更新（置顶在前）或手动顺序（置顶在前）。 */
export function sortGroup<T extends Conversation>(
  list: readonly T[],
  sort: SortMode,
  order: readonly string[],
): T[] {
  return sort === "manual" ? pinnedFirst(applyOrder(list, order)) : sortConversations(list);
}

/**
 * 手动顺序：order 里出现过的按 order 排，没出现过的按最近更新排在后面。
 *
 * 这样新对话不会插到中间，用户拖过的位置也不会因为「最近更新」被冲掉。
 */
export function applyOrder<T extends Conversation>(list: readonly T[], order: readonly string[]): T[] {
  const index = new Map(order.map((id, i) => [id, i]));
  const known = list
    .filter((c) => index.has(c.id))
    .sort((a, b) => (index.get(a.id) ?? 0) - (index.get(b.id) ?? 0));
  const rest = sortConversations(list.filter((c) => !index.has(c.id)));
  return [...known, ...rest];
}

/** 当前列表的 id 顺序（按已生效的排序）。 */
function idsOf(order: readonly string[], list: readonly Conversation[]): string[] {
  return applyOrder(list, order).map((c) => c.id);
}

/** 拖拽落点：落在目标行的上半 = 插到它前面，下半 = 插到它后面。 */
export type DropHalf = "before" | "after";

/**
 * 指针落在目标行的哪一半（对齐 ccweb / dsh 的 rowHalf）。
 *
 * 只认中线：没有这一层，往「下一行」拖永远只能落到它前面，
 * 想放到列表末尾就得先拖到再下一行，最后一格永远够不着。
 */
export function dropHalf(clientY: number, rect: { top: number; height: number }): DropHalf {
  return clientY < rect.top + rect.height / 2 ? "before" : "after";
}

/**
 * 能不能把 dragged 落到 target 上。
 *
 * 三条都必须满足：同一组（跨工作区的拖拽没有落点）、不是自己、置顶状态一致——
 * 置顶永远是最后一道排序，把一条未置顶的拖到置顶项中间会被拉回去，
 * 与其落位后位置「跳」一下，不如干脆不给提示线。
 */
export function canDrop(
  dragged: { id: string; groupKey: string; pinned: boolean },
  target: { id: string; pinned?: boolean },
  groupKey: string,
): boolean {
  return dragged.groupKey === groupKey && dragged.id !== target.id && dragged.pinned === Boolean(target.pinned);
}

/**
 * 把 fromId 挪到 toId 的前面或后面。
 *
 * 找不到 id（跨组拖拽、并发删除）时返回当前完整顺序而不是原数组：
 * 调用方拿到的永远是一份可以直接落盘的完整顺序。
 */
export function moveTo(
  order: readonly string[],
  list: readonly Conversation[],
  fromId: string,
  toId: string,
  half: DropHalf,
): string[] {
  const ids = idsOf(order, list);
  const from = ids.indexOf(fromId);
  if (from < 0 || ids.indexOf(toId) < 0 || fromId === toId) return ids;
  // 先摘掉自己再找落点：否则往下拖时要多减一格，往上拖时又会少一格。
  const next = [...ids];
  next.splice(from, 1);
  const to = next.indexOf(toId);
  next.splice(to + (half === "after" ? 1 : 0), 0, fromId);
  return next;
}

/** 上移 / 下移一格（触屏没有拖拽，用菜单里的这两项）。 */
export function moveStep(
  order: readonly string[],
  list: readonly Conversation[],
  id: string,
  delta: number,
): string[] {
  const ids = idsOf(order, list);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const next = [...ids];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/**
 * 工作区按路径包含关系排成「父 → 子」的扁平顺序，depth 用来缩进。
 *
 * 只有严格包含（子目录）才挂到父节点下：`/w` 与 `/w2` 互不相干。
 */
export function flattenWorkspaceTree(
  workspaces: readonly WorkspaceEntry[],
): { workspace: WorkspaceEntry; depth: number }[] {
  const sorted = [...workspaces].sort((a, b) => a.path.localeCompare(b.path));
  const children = new Map<string, WorkspaceEntry[]>();
  const roots: WorkspaceEntry[] = [];
  for (const w of sorted) {
    const parent = sorted
      .filter((p) => p.path !== w.path && belongsTo(w.path, p.path))
      .sort((a, b) => cleanPath(b.path).length - cleanPath(a.path).length)[0];
    if (parent) children.set(parent.path, [...(children.get(parent.path) ?? []), w]);
    else roots.push(w);
  }
  const out: { workspace: WorkspaceEntry; depth: number }[] = [];
  const walk = (w: WorkspaceEntry, depth: number) => {
    out.push({ workspace: w, depth });
    for (const child of children.get(w.path) ?? []) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return out;
}

/**
 * 把 `from` 挪到 `to` 的上/下半，返回一份完整的 path 顺序（可直接落盘）。
 *
 * `current` 必须是**当前显示顺序**：先摘掉自己再找落点，否则往下拖时要多减一格、
 * 往上拖时又会少一格（与 `moveTo` 同一条规则）。
 */
export function movePath(
  current: readonly string[],
  from: string,
  to: string,
  half: DropHalf,
): string[] {
  const next = [...current];
  const i = next.indexOf(from);
  if (i < 0 || from === to) return next;
  next.splice(i, 1);
  const j = next.indexOf(to);
  if (j < 0) return [...current];
  next.splice(j + (half === "after" ? 1 : 0), 0, from);
  return next;
}

const VIEW_KEY = "codexwebui-sidebar-view";
const ORDER_KEY = "codexwebui-session-order";

/** 读视图偏好（localStorage 不可用时回落默认）。 */
export function loadView(): SidebarView {
  try {
    const raw = localStorage.getItem(VIEW_KEY);
    return raw ? parseView(JSON.parse(raw)) : DEFAULT_VIEW;
  } catch {
    return DEFAULT_VIEW;
  }
}

export function saveView(view: SidebarView): void {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    /* 隐私模式 */
  }
}

/** 读手动顺序表：{ 工作区路径（或 __flat__）: [会话 id…] }。 */
export function loadOrder(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(ORDER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(value)) out[key] = value.filter((v): v is string => typeof v === "string");
    }
    return out;
  } catch {
    return {};
  }
}

export function saveOrder(order: Record<string, string[]>): void {
  try {
    localStorage.setItem(ORDER_KEY, JSON.stringify(order));
  } catch {
    /* 隐私模式 */
  }
}
