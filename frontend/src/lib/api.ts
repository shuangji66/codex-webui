import { apiUrl } from "./runtime";
import type {
  Conversation,
  ModelInfo,
  ProviderListResponse,
  Snapshot,
} from "../transport/types";

// token 存 sessionStorage/localStorage：重启浏览器仍登录。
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

export interface Settings {
  codexBinary?: string;
  codexHome?: string;
  defaultCwd?: string;
  defaultModel?: string;
  defaultProvider?: string;
  defaultEffort?: string;
  defaultSandbox?: string;
  defaultApprovalPolicy?: string;
  allowedRoots?: string[];
}

export interface InfoResp {
  version: string;
  authRequired: boolean;
  authorized: boolean;
  appServer: boolean;
  channel?: "unix" | "tcp" | string;
  baseUrl?: string;
  trimApp?: string;
}

export type { ModelInfo, ProviderListResponse };
