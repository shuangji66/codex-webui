// 飞牛目录授权前端封装（宿主桥接 + 独立 Web 路由授权两条通路）。
//
// 为什么授权在前端做：飞牛后端 API（trim.file.getUserAccessibleFolders / delUserAccessibleFolder）
// 只能查/删授权，**不能授予**。授予必须用户亲自在确认页点确认：
//   - 宿主内（桌面 iframe postMessage 桥 / App WebView flutter_inappwebview 桥）：
//     SDK `authorizeUserFile(path)` / `pickUserFile({directory:true})`；
//   - 宿主外独立浏览器（挂在飞牛网关前缀下）：
//     `buildAppAuthUrl` 打开飞牛授权页 → 跳回 `<base>/callback` → 回调页 postMessage 回来。
//
// 其它约定：
//   - `primeFnosSdk()` 在入口 main.tsx 里趁早调用：宿主只在 iframe 挂载后 60 秒内应答握手，
//     等用户点按钮才握手会超时退化成永不 settle 的连接；
//   - 直连 TCP 端口（channel === "tcp" 且 base 为空）没有 `/app-auth` 前缀也没有宿主，
//     返回 skipped（调用方照常登记目录，真实 ACL 报错会在 codex 执行时暴露）；
//   - 能写就不申请：添加工作区前先 `POST /api/fs/access` 探测可写，只有写不进去才弹授权。

import type { TrimApp } from "@trimjs/web-app";
import {
  authCallbackPath,
  authStatusOutcome,
  authSucceeded,
  newAuthState,
  type AuthResult,
} from "./fnosAuth";
import { awaitRouteAuth } from "./fnosRouteAuth";
import { apiUrl, runtimeBase } from "./runtime";

type TrimAppModule = typeof import("@trimjs/web-app");

export const DEFAULT_FNOS_APP_NAME = "CodexWebUI";

// 宿主握手超时：SDK 内部会先探 1.5s + 5s 扩展宿主，给 10s 上限防止永久挂起。
const READY_TIMEOUT_MS = 10_000;

let instance: TrimApp | null = null;
let modulePromise: Promise<TrimAppModule> | null = null;

/** 当前 appName（bootstrap 时由 /api/info.trimApp 写入，默认取环境默认）。 */
let runtimeAppName = DEFAULT_FNOS_APP_NAME;
export function setFnosAppName(name: string | undefined): void {
  if (name && name.trim()) runtimeAppName = name.trim();
}

function inHostFrame(): boolean {
  return typeof window !== "undefined" && window.parent !== window;
}

export function isFnosApp(ua: string = typeof navigator === "undefined" ? "" : navigator.userAgent): boolean {
  return /FNOS\/\d|FNAppType\/|FNAppVer\//.test(ua);
}

function hasFlutterBridge(): boolean {
  return typeof window !== "undefined" && Boolean((window as unknown as { flutter_inappwebview?: unknown }).flutter_inappwebview);
}

/** 是否在飞牛宿主内：桌面 iframe、flutter_inappwebview 已注入、或 UA 带 FNOS/FNApp 标识。 */
export function fnosInHost(): boolean {
  return inHostFrame() || hasFlutterBridge() || isFnosApp();
}

function loadSdk(): Promise<TrimAppModule> {
  modulePromise ??= import("@trimjs/web-app").catch((e) => {
    modulePromise = null;
    throw e;
  });
  return modulePromise;
}

/** 入口 main.tsx 调用：尽早开始宿主握手。 */
export function primeFnosSdk(): void {
  if (!fnosInHost()) return;
  void loadSdk()
    .then((mod) => {
      instance ??= new mod.TrimApp();
    })
    .catch((e) => console.warn("[fnos] SDK 加载失败", e));
}

async function trimReady(timeoutMs = READY_TIMEOUT_MS): Promise<TrimApp | null> {
  let mod: TrimAppModule;
  try {
    mod = await loadSdk();
  } catch (e) {
    console.warn("[fnos] SDK 加载失败", e);
    return null;
  }
  instance ??= new mod.TrimApp();
  const sdk = instance;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const ready = sdk.ready().then(
    () => sdk,
    (e: unknown) => {
      console.warn("[fnos] 宿主握手失败", e);
      return null;
    },
  );
  try {
    return await Promise.race([ready, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---- 回包分类（纯函数） ----

export interface AuthorizeResponseLike {
  code?: number;
  msg?: string;
  data?: unknown;
}

export type FnosDenyReason =
  | { state: "denied"; reason: "cancel" }
  | { state: "denied"; reason: "message"; message: string };

const CANCEL_TEXTS = [
  "operation failed",
  "操作失败",
  "cancel",
  "canceled",
  "cancelled",
  "取消",
  "已取消",
  "用户取消",
];

export function classifyAuthorizeResult(res: AuthorizeResponseLike | null | undefined): AuthorizeVerdict {
  if (!res) return { state: "denied", reason: "cancel" };
  if (res.code === 0 && res.data !== false) return { state: "ok" };
  return classifyDenial(res);
}

export type AuthorizeVerdict = { state: "ok" } | FnosDenyReason;

function classifyDenial(res: AuthorizeResponseLike | null | undefined): FnosDenyReason {
  const msg = String(res?.msg ?? "").trim();
  if (!msg) return { state: "denied", reason: "cancel" };
  const lower = msg.toLowerCase();
  if (CANCEL_TEXTS.some((text) => lower === text || lower.includes(text))) {
    return { state: "denied", reason: "cancel" };
  }
  return { state: "denied", reason: "message", message: msg };
}

export type FnosPickOutcome =
  | { state: "ok"; path: string }
  | FnosDenyReason
  | { state: "skipped"; reason: FnosAuthSkipReason };

/** 多选文件的结果（`+ → 从飞牛选择` 用）。 */
export type FnosFilesOutcome =
  | { state: "ok"; paths: string[] }
  | FnosDenyReason
  | { state: "skipped"; reason: FnosAuthSkipReason };

function pickedPaths(res: AuthorizeResponseLike | null | undefined): string[] {
  const data = Array.isArray(res?.data) ? res.data : [];
  return data.filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

export function classifyPickResult(res: AuthorizeResponseLike | null | undefined): FnosPickOutcome {
  const paths = pickedPaths(res);
  if (paths.length > 0) return { state: "ok", path: paths[0] };
  return classifyDenial(res);
}

export type FnosAuthSkipReason = "standalone" | "bridge";
export type FnosAuthOutcome = AuthorizeVerdict | { state: "skipped"; reason: FnosAuthSkipReason };

/** 独立 Web 能否走路由授权：必须挂在非空网关前缀下（`/app-auth` 只在那里存在）。 */
export function canRouteAuth(base: string = runtimeBase()): boolean {
  return base.trim() !== "";
}

/** 「从飞牛选择目录」入口是否可用。 */
export function canPickFnos(opts: { channel?: string | null; inHost?: boolean; routeAuth?: boolean }): boolean {
  if (opts.channel === "tcp" && (opts.routeAuth ?? canRouteAuth()) === false) return false;
  if (opts.channel === "tcp") return false;
  return (opts.inHost ?? fnosInHost()) || (opts.routeAuth ?? canRouteAuth());
}

/** 在飞牛文件管理器里显示目录是否可用（仅宿主内支持，无路由授权版本）。 */
export function canRevealInFnos(opts: { path: string; channel?: string | null; inHost?: boolean }): boolean {
  return (opts.inHost ?? fnosInHost()) && opts.channel !== "tcp" && opts.path.trim() !== "";
}

export type FnosRouteAuthResult = { state: "ok"; paths: string[] } | FnosDenyReason;

export function classifyRouteAuthResult(result: AuthResult, expectedState: string): FnosRouteAuthResult {
  if (!authSucceeded(result, expectedState)) {
    if (result.state && result.state !== expectedState) {
      return { state: "denied", reason: "message", message: "授权结果与本次请求不匹配（state 不一致）" };
    }
    if (authStatusOutcome(result) === "cancel") return { state: "denied", reason: "cancel" };
    return { state: "denied", reason: "message", message: result.error || "授权未完成" };
  }
  return { state: "ok", paths: result.paths };
}

type RouteAuthOpen =
  | { state: "opened"; wait: () => Promise<FnosRouteAuthResult> }
  | FnosDenyReason
  | { state: "skipped"; reason: FnosAuthSkipReason };

async function sdkForUrl(): Promise<TrimApp | null> {
  try {
    const mod = await loadSdk();
    instance ??= new mod.TrimApp();
    return instance;
  } catch {
    return null;
  }
}

async function openRouteAuth(
  method: "pickUserFile" | "authorizeUserFile",
  params: {
    directory?: boolean;
    path?: string;
    accept?: string[];
    onNeedClick?: (url: string) => void;
  },
): Promise<RouteAuthOpen> {
  if (!canRouteAuth()) return { state: "skipped", reason: "standalone" };
  const sdk = await sdkForUrl();
  if (!sdk) return { state: "skipped", reason: "bridge" };

  const state = newAuthState();
  const wait = awaitRouteAuth(state);
  let url: string;
  try {
    if (method === "authorizeUserFile") {
      url = await sdk.buildAppAuthUrl("authorizeUserFile", {
        appName: runtimeAppName,
        path: params.path ?? "",
        redirectUri: authCallbackPath(runtimeBase()),
        state,
      });
    } else {
      url = await sdk.buildAppAuthUrl("pickUserFile", {
        appName: runtimeAppName,
        ...(params.directory ? { directory: true } : {}),
        ...(params.accept ? { accept: params.accept } : {}),
        redirectUri: authCallbackPath(runtimeBase()),
        state,
      });
    }
  } catch (e) {
    wait.cancel();
    return {
      state: "denied",
      reason: "message",
      message: e instanceof Error ? e.message : String(e),
    };
  }

  // 自己 window.open 拿句柄：盯 win.closed（用户关授权页不会产生任何回调）。
  let win: Window | null = null;
  try {
    win = window.open(url, "_blank", "width=750,height=630");
  } catch {
    win = null;
  }
  if (!win) {
    if (params.onNeedClick) {
      params.onNeedClick(url);
    } else {
      wait.cancel();
      return {
        state: "denied",
        reason: "message",
        message: "浏览器拦截了新窗口，无法打开飞牛授权页；请允许弹窗后重试。",
      };
    }
  } else {
    wait.watch(win);
  }

  return {
    state: "opened",
    wait: async () => {
      const r = await wait.result;
      if (r.status === "result") return classifyRouteAuthResult(r.result, state);
      if (r.status === "timeout") {
        return { state: "denied", reason: "message", message: "等待飞牛授权超时" };
      }
      return { state: "denied", reason: "cancel" };
    },
  };
}

/** 请求把指定 path 的 ACL 授权给本应用（用户确认后才生效）。 */
export async function authorizeFnosDir(
  path: string,
  opts: { onNeedClick?: (url: string) => void } = {},
): Promise<FnosAuthOutcome> {
  if (!fnosInHost()) {
    const route = await openRouteAuth("authorizeUserFile", {
      path,
      onNeedClick: opts.onNeedClick,
    });
    if (route.state !== "opened") return route;
    return route.wait();
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    return classifyAuthorizeResult(await sdk.authorizeUserFile(path));
  } catch (e) {
    return { state: "denied", reason: "message", message: e instanceof Error ? e.message : String(e) };
  }
}

/** 打开飞牛目录选择器，用户挑完目录即完成授权。 */
export async function pickFnosDir(
  params: { title?: string; okText?: string; onNeedClick?: (url: string) => void } = {},
): Promise<FnosPickOutcome> {
  if (!fnosInHost()) {
    const route = await openRouteAuth("pickUserFile", {
      directory: true,
      onNeedClick: params.onNeedClick,
    });
    if (route.state !== "opened") return route;
    const r = await route.wait();
    if (r.state !== "ok") return r;
    const path = r.paths.find((p) => p.trim() !== "");
    return path ? { state: "ok", path } : { state: "denied", reason: "cancel" };
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    const res = await sdk.pickUserFile({
      directory: true,
      title: params.title,
      okText: params.okText,
      sidebarGroup: ["myFiles", "external", "favorites", "team"],
    });
    return classifyPickResult(res);
  } catch (e) {
    return { state: "denied", reason: "message", message: e instanceof Error ? e.message : String(e) };
  }
}

/** 打开飞牛文件选择器（多选文件，非目录）。 */
export async function pickFnosFiles(
  params: { title?: string; okText?: string; accept?: string[]; onNeedClick?: (url: string) => void } = {},
): Promise<FnosFilesOutcome> {
  if (!fnosInHost()) {
    const route = await openRouteAuth("pickUserFile", {
      accept: params.accept,
      onNeedClick: params.onNeedClick,
    });
    if (route.state !== "opened") return route;
    const r = await route.wait();
    if (r.state !== "ok") return r;
    const paths = r.paths.filter((p) => p.trim() !== "");
    return paths.length > 0 ? { state: "ok", paths } : { state: "denied", reason: "cancel" };
  }
  const sdk = await trimReady();
  if (!sdk) return { state: "skipped", reason: "bridge" };
  try {
    const res = await sdk.pickUserFile({
      directory: false,
      multiple: true,
      title: params.title,
      okText: params.okText,
      ...(params.accept && params.accept.length > 0 ? { accept: params.accept } : {}),
      sidebarGroup: ["myFiles", "external", "favorites", "team"],
    });
    const paths = pickedPaths(res);
    if (paths.length > 0) return { state: "ok", paths };
    return classifyDenial(res);
  } catch (e) {
    return { state: "denied", reason: "message", message: e instanceof Error ? e.message : String(e) };
  }
}

/** 打开飞牛文件管理器定位目录（仅宿主内支持）。 */
export async function revealInFnos(path: string): Promise<boolean> {
  if (!fnosInHost()) return false;
  const sdk = await trimReady();
  if (!sdk) return false;
  try {
    await sdk.openFileManager(path);
    return true;
  } catch {
    return false;
  }
}

// ---- 添加工作区的高层流程：能写就不申请，写不进才走飞牛授权 ----

export interface AddWorkspaceFlowResult {
  state: "added" | "denied" | "cancelled";
  path?: string;
  message?: string;
}

/** 后端探测目录是否真实可写（落临时文件再删）。 */
export async function probeDirWritable(path: string): Promise<boolean> {
  try {
    const r = await fetch(apiUrl("/api/fs/access"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    const data = (await r.json()) as { writable?: boolean };
    return !!data.writable;
  } catch {
    return false;
  }
}

/**
 * 添加工作区的完整流程：
 *  1. 探测可写 → 可写直接 POST /api/workspaces；
 *  2. 不可写 → authorizeFnosDir（用户确认后重试探测或直接添加）；
 *  3. skipped（直连端口 / 非飞牛）→ 也尝试直接添加（普通 Linux 目录无需 trim_acl）。
 */
export async function addWorkspaceWithAuth(
  path: string,
  onNeedClick?: (url: string) => void,
): Promise<AddWorkspaceFlowResult> {
  const clean = path.trim();
  if (!clean) return { state: "denied", message: "目录路径不能为空" };

  const postAdd = async () => {
    const r = await fetch(apiUrl("/api/workspaces"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: clean }),
    });
    const data = (await r.json()) as { error?: string };
    return { ok: r.ok, error: data.error };
  };

  const writable = await probeDirWritable(clean);
  if (writable) {
    const res = await postAdd();
    return res.ok ? { state: "added", path: clean } : { state: "denied", message: res.error };
  }

  // 不可写：走飞牛授权。
  const auth = await authorizeFnosDir(clean, { onNeedClick });
  if (auth.state === "denied") {
    return {
      state: auth.reason === "cancel" ? "cancelled" : "denied",
      message: auth.reason === "message" ? auth.message : "已取消目录授权",
    };
  }
  // skipped 或 ok：再探一次（宿主桥授权写入 ACL 可能有极短延迟），能写或目录存在就添加。
  const retryWritable = await probeDirWritable(clean);
  if (retryWritable || auth.state === "skipped") {
    const res = await postAdd();
    return res.ok ? { state: "added", path: clean } : { state: "denied", message: res.error };
  }
  // 授权成功但仍写不进：给出明确提示。
  const res = await postAdd();
  if (res.ok) return { state: "added", path: clean };
  return { state: "denied", message: "已完成飞牛授权，但应用用户仍无法写入该目录（可能是只读挂载）。" };
}
