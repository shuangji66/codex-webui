// 飞牛「路由授权」回调解析与 state 校验（纯函数，便于单测）。
//
// 背景：独立浏览器里拿不到宿主桥接（sdk.isStandaloneWeb），授权由飞牛系统授权页完成：
//   打开 <appAuthUrl>/app-auth/pick-user-file?...&redirectUri=<base>/callback&state=<rand>
// 用户确认后跳回 redirectUri，query 形如：
//   ?status=success&method=pickUserFile&path=["/vol1/x"]&state=<rand>

export const AUTH_CALLBACK_PATH = "/callback";
export const AUTH_MESSAGE = "codexwebui:dir-auth";

export type AuthStatus = "success" | "cancel" | "error";

export interface AuthResult {
  status?: AuthStatus;
  error?: string;
  method?: string;
  appName?: string;
  state?: string;
  paths: string[];
}

export function authCallbackPath(base: string): string {
  const prefix = base.replace(/\/+$/, "");
  return `${prefix}${AUTH_CALLBACK_PATH}`;
}

export function isAuthCallbackPath(pathname: string, base: string): boolean {
  const want = authCallbackPath(base);
  const got = pathname.replace(/\/+$/, "");
  return got === want;
}

export function newAuthState(): string {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function pickStatus(v: string | null): AuthStatus | undefined {
  return v === "success" || v === "cancel" || v === "error" ? v : undefined;
}

function parsePaths(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string" && v.trim() !== "");
  } catch {
    return [];
  }
}

export function readAuthResult(input: string | URLSearchParams): AuthResult {
  let params: URLSearchParams;
  if (input instanceof URLSearchParams) {
    params = input;
  } else if (input.startsWith("?") || input.startsWith("&")) {
    params = new URLSearchParams(input);
  } else if (input.includes("?") || input.includes("://")) {
    try {
      params = new URL(input, "http://localhost").searchParams;
    } catch {
      params = new URLSearchParams(input);
    }
  } else {
    params = new URLSearchParams(input);
  }
  return {
    status: pickStatus(params.get("status")),
    error: params.get("error") ?? undefined,
    method: params.get("method") ?? undefined,
    appName: params.get("appName") ?? undefined,
    state: params.get("state") ?? undefined,
    paths: parsePaths(params.get("path")),
  };
}

/** 回调页自己的粗略结论（用于显示文案；state 比对在发起方做）。 */
export function authStatusOutcome(result: AuthResult): "ok" | "cancel" | "error" {
  if (result.status === "success") return "ok";
  if (result.status === "cancel" || result.error === "access_denied") return "cancel";
  return "error";
}

/** 发起方判定：state 必须严格一致且 status === "success"。 */
export function authSucceeded(result: AuthResult, expectedState: string): boolean {
  if (!expectedState || result.state !== expectedState) return false;
  return result.status === "success";
}
