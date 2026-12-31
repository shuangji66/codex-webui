// 工作区的展开 / 收起状态：本机偏好，**两个侧栏实例共用一份**，并且落 localStorage
// （对齐 ccweb 的 lib/workspaceExpand）。
//
// 为什么不能留在组件的 useState 里：
//   - 移动端抽屉是 `{mobileSidebar && <LeftSidebar/>}`，关一次就卸载，展开状态跟着归零；
//   - 桌面常驻实例与抽屉实例同时挂载，各持一份就会互相打架。
import { useSyncExternalStore } from "react";

const EXPANDED_KEY = "codexwebui-workspace-expanded";

/** 存的是**展开**的工作区路径数组（空数组 = 全部收起）。 */
export function loadExpandedWorkspaces(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.filter((v): v is string => typeof v === "string" && v !== ""));
  } catch {
    return new Set();
  }
}

/** 磁盘上有没有这份偏好（`false` = 从没存过，可以按默认值播种）。 */
export function hasStoredExpanded(): boolean {
  try {
    return localStorage.getItem(EXPANDED_KEY) !== null;
  } catch {
    // 隐私模式读不到也写不进：当「已有」处理，别每次挂载都播种一遍。
    return true;
  }
}

let cached: Set<string> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function expandedSnapshot(): Set<string> {
  if (!cached) cached = loadExpandedWorkspaces();
  return cached;
}

export function setExpandedWorkspaces(paths: Iterable<string>): void {
  cached = new Set(paths);
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...cached].sort()));
  } catch {
    /* 隐私模式：偏好存不下，当前会话里照常生效 */
  }
  emit();
}

export function toggleWorkspaceExpanded(path: string): void {
  const next = new Set(expandedSnapshot());
  if (next.has(path)) next.delete(path);
  else next.add(path);
  setExpandedWorkspaces(next);
}

export function ensureWorkspaceExpanded(path: string): void {
  if (!path) return;
  const current = expandedSnapshot();
  if (current.has(path)) return;
  setExpandedWorkspaces(new Set(current).add(path));
}

let seenWorkspace: string | null = null;

/**
 * 侧栏挂载 / 当前工作区变化时调一次：
 *   - 第一次打开（盘上还没有偏好）→ 播种成「只展开当前那一组」；
 *   - 盘上已有偏好（哪怕是被收空的 `[]`）→ 不再自动撑开；
 *   - 会话中换了工作区 → 展开新那一组。
 */
export function syncCurrentWorkspace(path: string): void {
  if (!path) return;
  const changed = seenWorkspace !== null && seenWorkspace !== path;
  seenWorkspace = path;
  if (changed || !hasStoredExpanded()) ensureWorkspaceExpanded(path);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== "undefined" && listeners.size === 1) {
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== EXPANDED_KEY) return;
  cached = loadExpandedWorkspaces();
  emit();
}

/** 组件里读展开状态（跨实例、跨标签页一致）。 */
export function useExpandedWorkspaces(): Set<string> {
  return useSyncExternalStore(subscribe, expandedSnapshot);
}

/** 丢掉模块级缓存（只给测试用）。 */
export function resetExpandedCache(): void {
  cached = null;
  seenWorkspace = null;
  emit();
}
