// 路由授权发起方（opener）侧等待回调：登记 state → 打开窗口 → 等 postMessage / 窗口关闭 / 超时。
//
// 顺序必须是「先登记再开窗」：授权页若在本地网关一跳返回，先开窗可能丢 postMessage。

import { AUTH_MESSAGE, type AuthResult } from "./fnosAuth";

export const ROUTE_AUTH_TIMEOUT_MS = 5 * 60_000;
const CLOSE_POLL_MS = 400;
const CLOSE_GRACE_MS = 800;

export type RouteAuthWaitResult =
  | { status: "result"; result: AuthResult }
  | { status: "closed" }
  | { status: "timeout" }
  | { status: "cancelled" };

interface Waiter {
  resolve: (r: RouteAuthWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
  poll: ReturnType<typeof setInterval> | null;
  grace: ReturnType<typeof setTimeout> | null;
}

const waiters = new Map<string, Waiter>();
let listening = false;

export function readAuthMessage(data: unknown, origin: string, expectedOrigin: string): AuthResult | null {
  if (origin !== expectedOrigin) return null;
  if (!data || typeof data !== "object") return null;
  const msg = data as { type?: unknown; result?: AuthResult };
  if (msg.type !== AUTH_MESSAGE || !msg.result) return null;
  return msg.result;
}

function installListener(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("message", (event) => {
    const result = readAuthMessage(event.data, event.origin, window.location.origin);
    if (!result) return;
    settleRouteAuth(result.state ?? "", result);
  });
}

function finish(state: string, w: Waiter, r: RouteAuthWaitResult): void {
  waiters.delete(state);
  clearTimeout(w.timer);
  if (w.poll !== null) clearInterval(w.poll);
  if (w.grace !== null) clearTimeout(w.grace);
  w.resolve(r);
}

export function settleRouteAuth(state: string, result: AuthResult): boolean {
  const w = waiters.get(state);
  if (!w) return false;
  finish(state, w, { status: "result", result });
  return true;
}

export interface RouteAuthWait {
  result: Promise<RouteAuthWaitResult>;
  cancel: () => void;
  watch: (win: Window | null) => void;
}

export function awaitRouteAuth(state: string, opts: { timeoutMs?: number } = {}): RouteAuthWait {
  installListener();
  let resolve!: (r: RouteAuthWaitResult) => void;
  const result = new Promise<RouteAuthWaitResult>((res) => {
    resolve = res;
  });
  const timer = setTimeout(() => {
    const w = waiters.get(state);
    if (w) finish(state, w, { status: "timeout" });
  }, opts.timeoutMs ?? ROUTE_AUTH_TIMEOUT_MS);
  const waiter: Waiter = { resolve, timer, poll: null, grace: null };
  waiters.set(state, waiter);
  return {
    result,
    cancel: () => {
      const w = waiters.get(state);
      if (w) finish(state, w, { status: "cancelled" });
    },
    watch: (win) => {
      if (!win) return;
      waiter.poll = setInterval(() => {
        if (!win.closed || waiter.grace !== null) return;
        waiter.grace = setTimeout(() => {
          const w = waiters.get(state);
          if (w) finish(state, w, { status: "closed" });
        }, CLOSE_GRACE_MS);
      }, CLOSE_POLL_MS);
    },
  };
}

export function resetRouteAuthForTests(): void {
  for (const [state, w] of [...waiters]) finish(state, w, { status: "cancelled" });
}
