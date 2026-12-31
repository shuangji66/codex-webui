// 工作区归属与分组的纯函数：左侧栏按工作区分组、新对话页选工作区都走这一份。
//
// 归属规则对齐 ccweb 的 `belongs`：cwd 等于 root 或位于 root 之下（按 `/` 边界）。
// 多个工作区嵌套时取**最长前缀**（/a/b 的会话归 /a/b 而不是 /a）。
import type { Conversation, WorkspaceEntry } from "../transport/types";

/** 去掉首尾空白与尾部斜杠（`/` 本身归一成空串，便于比较）。 */
export function cleanPath(p: string | undefined): string {
  return (p ?? "").trim().replace(/\/+$/, "");
}

/** cwd 是否位于 root 之内（含 root 本身）。空路径不算任何工作区。 */
export function belongsTo(cwd: string | undefined, root: string | undefined): boolean {
  const c = cleanPath(cwd);
  const r = cleanPath(root);
  if (!c || !r) return false;
  return c === r || c.startsWith(`${r}/`);
}

/** cwd 归属的工作区下标（最长前缀优先）；没有归属回 -1。 */
export function workspaceIndexOf(cwd: string | undefined, workspaces: readonly WorkspaceEntry[]): number {
  let best = -1;
  let bestLen = -1;
  workspaces.forEach((w, i) => {
    if (!belongsTo(cwd, w.path)) return;
    const len = cleanPath(w.path).length;
    if (len > bestLen) {
      best = i;
      bestLen = len;
    }
  });
  return best;
}

/** cwd 归属的工作区路径；没有归属回空串。 */
export function workspaceFor(cwd: string | undefined, workspaces: readonly WorkspaceEntry[]): string {
  const i = workspaceIndexOf(cwd, workspaces);
  return i >= 0 ? cleanPath(workspaces[i].path) : "";
}

/** 会话排序：置顶优先，其余按最近更新倒序。 */
export function sortConversations<T extends Conversation>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => {
    const pa = Boolean(a.pinned);
    const pb = Boolean(b.pinned);
    if (pa !== pb) return pa ? -1 : 1;
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  });
}

/** 一组会话里露出几条（对齐 ccweb/dsh：侧栏是导航，不是清单）。 */
export const SESSION_GROUP_LIMIT = 5;
