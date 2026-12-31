import { useSyncExternalStore } from "react";

// 侧栏展开 / 收起状态（本机偏好，落 localStorage，对齐 ccweb 的 ccweb-sidebar-collapsed）。
// 放在模块级而不是 App 的 useState 里：移动端抽屉和桌面常驻实例要共用同一份，
// 而且刷新页面后还得记得上次是不是收起了。

const COLLAPSED_KEY = "codexwebui-sidebar-collapsed";

let cached: boolean | null = null;
const listeners = new Set<() => void>();

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function sidebarCollapsedSnapshot(): boolean {
  if (cached === null) cached = readCollapsed();
  return cached;
}

export function setSidebarCollapsed(v: boolean): void {
  cached = v;
  try {
    if (v) localStorage.setItem(COLLAPSED_KEY, "1");
    else localStorage.removeItem(COLLAPSED_KEY);
  } catch {
    // 隐私模式：本次会话里照常生效
  }
  for (const l of listeners) l();
}

export function useSidebarCollapsed(): boolean {
  return useSyncExternalStore(subscribe, sidebarCollapsedSnapshot);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 丢掉模块级缓存（只给测试用）。 */
export function resetSidebarCollapsedCache(): void {
  cached = null;
}
