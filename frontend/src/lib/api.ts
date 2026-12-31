import { apiUrl } from "./runtime";
import type {
  Conversation,
  ModelInfo,
  ProviderListResponse,
  Selection,
  Snapshot,
} from "../transport/types";

// token 存 localStorage：重启浏览器仍登录。
const TOKEN_KEY = "codexwebui-token";

export function getToken(): string {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function setToken(tok: string): void {
  try {
    if (tok) localStorage.setItem(TOKEN_KEY, tok);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // 隐私模式下忽略
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const tok = getToken();
  if (tok) headers.set("Authorization", `Bearer ${tok}`);

  const res = await fetch(apiUrl(path), { ...init, headers });
  if (res.status === 401) {
    window.dispatchEvent(new CustomEvent("codexwebui:unauthorized"));
  }
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`接口返回非 JSON（HTTP ${res.status}）`);
  }
  if (!res.ok) {
    const msg = (parsed as { error?: string })?.error || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return parsed as T;
}

export const apiGet = <T>(path: string) => api<T>(path);

export const apiPost = <T>(path: string, body?: unknown) =>
  api<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });

/** 登录失败的分类错误：401=密码错，409=端口访问未开启，其余看后端原因。 */
export class AccessError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AccessError";
    this.status = status;
  }
}

/**
 * 用访问密码换登录会话令牌。
 *
 * 密码只在这一次请求里发送；之后所有请求带的是随机会话令牌（服务端只存摘要与会话表）。
 * 网络异常会抛出（不是 AccessError），由调用方区分「密码错」和「连不上」。
 */
export async function loginAccess(password: string): Promise<string> {
  const res = await fetch(apiUrl("/api/auth/login"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password }),
  });
  const text = await res.text();
  let parsed: { token?: string; error?: string } = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    // 非 JSON：按状态码兜底
  }
  if (!res.ok) {
    throw new AccessError(res.status, parsed.error || `HTTP ${res.status}`);
  }
  if (!parsed.token) throw new AccessError(res.status, "登录响应缺少 token");
  return parsed.token;
}

/** 注销服务端登录会话（幂等；失败也不阻塞本地清理）。 */
export async function logoutAccess(): Promise<void> {
  const tok = getToken();
  try {
    await fetch(apiUrl("/api/auth/logout"), {
      method: "POST",
      headers: tok ? { Authorization: `Bearer ${tok}` } : undefined,
    });
  } catch {
    // 忽略：本地凭据照常清掉
  }
}

/** 上传一份原始字节（`POST /api/attachments/upload`），返回服务器上的绝对路径。 */
export async function apiUpload(
  path: string,
  file: File,
): Promise<{ path: string; name: string; size: number }> {
  const headers = new Headers({ "Content-Type": "application/octet-stream" });
  const tok = getToken();
  if (tok) headers.set("Authorization", `Bearer ${tok}`);
  const res = await fetch(apiUrl(path), { method: "POST", headers, body: file });
  const text = await res.text();
  let parsed: { error?: string; path?: string; name?: string; size?: number } = {};
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`上传失败（HTTP ${res.status}）`);
  }
  if (!res.ok || !parsed.path) {
    throw new Error(parsed.error || `上传失败（HTTP ${res.status}）`);
  }
  return { path: parsed.path, name: parsed.name || file.name, size: parsed.size ?? file.size };
}

export interface ConversationsResp {
  data: Conversation[];
}

export interface ConversationOpenResp {
  data: Conversation;
  snapshot?: Snapshot;
}

export interface SendResp {
  data: Conversation;
  threadId: string;
  turnId: string;
  snapshot?: Snapshot;
}

export interface ModelListResp {
  data: ModelInfo[];
  nextCursor?: string | null;
}

export interface FileEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modTime: number;
  hidden: boolean;
}

export interface GitStatusFile {
  status: string;
  path: string;
}

export interface GitStatusResp {
  isRepo: boolean;
  error?: string;
  status?: {
    branch: string;
    clean: boolean;
    files: GitStatusFile[];
  };
}

/**
 * 设置（GET /api/settings 的脱敏视图）：访问密码只回「是否已设置」，不回摘要/明文。
 * 写入走 SettingsPatch（局部更新：没带的字段不改）。
 */
export interface Settings {
  codexBinary?: string;
  codexHome?: string;
  defaultCwd?: string;
  /** 新对话用哪一档模型（对齐 ccweb / dsh 的 selected）；零值 = 还没选过。 */
  selected?: Selection;
  /** 默认权限档位（4 档预设之一，见 lib/permissionPresets）。 */
  defaultPermissionPreset?: string;
  /** 旧版两维默认权限（后端由 defaultPermissionPreset 镜像出来，UI 不再直接写）。 */
  defaultSandbox?: string;
  defaultApprovalPolicy?: string;
  allowedRoots?: string[];

  /** 「设置 → 加速」：代理地址（只收 http/https，空 = 直连）。 */
  proxyUrl?: string;
  /** 「设置 → 加速」：npm 镜像源（空串 = 不注入，跟随 npm 自己的配置）。 */
  npmMirror?: string;

  /** 「设置 → CLI」内置搜索配置（密钥明文只写不读）。 */
  searchBaseUrl?: string;
  searchApiKeySet?: boolean;
  searchCount?: number;
  searchBingMarket?: string;

  tcpEnabled?: boolean;
  tcpPort?: number;
  tcpPasswordSet?: boolean;
  loginTtlHours?: number;
}

/** 设置写入的局部更新入参（与后端 settings.Patch 对齐）。 */
export interface SettingsPatch {
  codexBinary?: string;
  codexHome?: string;
  defaultCwd?: string;
  /** 整份替换（与后端 settings.Patch 对齐）：provider + model + effort 一起给。 */
  selected?: Selection;
  defaultPermissionPreset?: string;
  defaultSandbox?: string;
  defaultApprovalPolicy?: string;
  allowedRoots?: string[];

  proxyUrl?: string;
  npmMirror?: string;

  searchBaseUrl?: string;
  searchApiKey?: string;
  searchClearKey?: boolean;
  searchCount?: number;
  searchBingMarket?: string;

  tcpEnabled?: boolean;
  tcpPort?: number;
  /** 明文访问密码：留空/不带表示沿用已保存的密码。 */
  tcpPassword?: string;
  loginTtlHours?: number;
}

export interface InfoResp {
  version: string;
  authRequired: boolean;
  authorized: boolean;
  authMode?: "password" | "none" | string;
  appServer: boolean;
  channel?: "unix" | "tcp" | "debug" | string;
  baseUrl?: string;
  trimApp?: string;
  tcpPort?: number;
  tcpListening?: boolean;
  tcpError?: string;
  debugAddr?: string;
  debugListening?: boolean;
}

export type { ModelInfo, ProviderListResponse };

/** 带状态码与响应体的请求错误（对齐 ccweb 的 ApiError）。 */
export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** 带鉴权头的 fetch 封装（返回 JSON）。 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const tok = getToken();
  if (tok) headers.set("Authorization", `Bearer ${tok}`);
  const res = await fetch(apiUrl(path), { ...init, headers, cache: "no-store" });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg =
      body && typeof body === "object" && "error" in body
        ? String((body as Record<string, unknown>).error)
        : `HTTP ${res.status}`;
    if (res.status === 401) window.dispatchEvent(new CustomEvent("codexwebui:unauthorized"));
    throw new ApiError(res.status, msg, body);
  }
  return body as T;
}

/** 错误文本（非 Error 也给一句可读的话）。 */
export function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** 内置终端的 WebSocket 地址：按终端 id 附着到服务端持有的会话（token 走 query）。 */
export function terminalWsUrl(id: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const tok = getToken();
  const base = `${proto}//${location.host}${apiUrl("/ws/terminal")}?id=${encodeURIComponent(id)}`;
  return tok ? `${base}&token=${encodeURIComponent(tok)}` : base;
}

/** 旧入口：按 cwd 一次建连内创建并附着（不传 id）。 */
export function terminalWsUrlForCwd(cwd: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const tok = getToken();
  const base = `${proto}//${location.host}${apiUrl("/ws/terminal")}?cwd=${encodeURIComponent(cwd)}`;
  return tok ? `${base}&token=${encodeURIComponent(tok)}` : base;
}

/** 工作区文件的下载地址（文件原样、目录打包 zip；token 只能走 query）。 */
export function fsDownloadUrl(cwd: string, path: string): string {
  const tok = getToken();
  const base = `${apiUrl("/api/fs/download")}?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`;
  return tok ? `${base}&token=${encodeURIComponent(tok)}` : base;
}

/** 图片 / PDF 的 inline 预览地址（token 走 query）。 */
export function rawFileUrl(cwd: string, path: string): string {
  const tok = getToken();
  const base = `${apiUrl("/api/fs/raw")}?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`;
  return tok ? `${base}&token=${encodeURIComponent(tok)}` : base;
}
