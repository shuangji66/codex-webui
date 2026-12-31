// 三栏宽度偏好（本机，落 localStorage，与 `lib/sidebarCollapsed` 同一套写法）。
//
// 放模块级而不是 App 的 useState 里：桌面左侧栏、右侧栏、以及对话正文列都要读同一份
// 宽度（正文列跟着对话区宽度走），刷新页面还得记得上次拖到哪儿。
//
// 存的是**用户偏好**，实际渲染宽度每次都由 `computeColumns` 按当前视口收敛
// （窗口缩小 → 右栏先收窄、再让位），所以这里不做夹取，夹取只有一份口径。

import { useSyncExternalStore } from "react";
import {
  RIGHTBAR_DEFAULT,
  RIGHTBAR_MAX,
  RIGHTBAR_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from "./columns";

const LEFT_KEY = "codexwebui-left-width";
const RIGHT_KEY = "codexwebui-right-width";

function readNumber(key: string, min: number, max: number, fallback: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return Math.round(raw);
  } catch {
    // 隐私模式 / node 测试环境
  }
  return fallback;
}

let left = readNumber(LEFT_KEY, SIDEBAR_MIN, SIDEBAR_MAX, SIDEBAR_DEFAULT);
let right = readNumber(RIGHT_KEY, RIGHTBAR_MIN, RIGHTBAR_MAX, RIGHTBAR_DEFAULT);
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function persist(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // 隐私模式：本次会话里照常生效
  }
}

/** 左栏偏好宽度（收起时另由 `useSidebarCollapsed` 管，这里不记 0）。 */
export function setLeftWidth(px: number): void {
  const next = Math.round(Math.min(Math.max(px, SIDEBAR_MIN), SIDEBAR_MAX));
  if (next === left) return;
  left = next;
  persist(LEFT_KEY, next);
  emit();
}

/** 右栏偏好宽度。 */
export function setRightWidth(px: number): void {
  const next = Math.round(Math.min(Math.max(px, RIGHTBAR_MIN), RIGHTBAR_MAX));
  if (next === right) return;
  right = next;
  persist(RIGHT_KEY, next);
  emit();
}

export function leftWidthSnapshot(): number {
  return left;
}

export function rightWidthSnapshot(): number {
  return right;
}

export function useLeftWidth(): number {
  return useSyncExternalStore(subscribe, leftWidthSnapshot);
}

export function useRightWidth(): number {
  return useSyncExternalStore(subscribe, rightWidthSnapshot);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 丢掉模块级缓存（只给测试用）。 */
export function resetPanelWidths(): void {
  left = readNumber(LEFT_KEY, SIDEBAR_MIN, SIDEBAR_MAX, SIDEBAR_DEFAULT);
  right = readNumber(RIGHT_KEY, RIGHTBAR_MIN, RIGHTBAR_MAX, RIGHTBAR_DEFAULT);
}
