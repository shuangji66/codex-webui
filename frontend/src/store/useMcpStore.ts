// 「MCP 服务器」页的数据层：/api/mcp 的读写都收敛在这里。
//
// 与 useRuntimeRegistryStore 同一形态：页面不直接 fetch，组件从 store 读状态、
// 调动作。语义提醒（界面上也要说）：
//   - 配置真源是 codex 的 config.toml（[mcp_servers.*]），改完新会话立即生效；
//   - 凭据（env / http_headers / URL query）由后端掩码成 redacted，保存时原样回传
//     表示沿用旧值（后端负责还原真值）。
import { create } from "zustand";
import { api, apiFetch } from "../lib/api";
import type {
  McpAuthStatus,
  McpListResponse,
  McpProbe,
  McpRuntimeEntry,
  McpServer,
} from "../transport/types";

/** 探测结果按服务名记住：刷新列表不清空，用户能看到刚才那次结果。 */
export type ProbeMap = Record<string, McpProbe>;

interface McpState {
  data: McpListResponse | null;
  /** 当前查运行态用的 threadId（空 = 没有已加载的对话，运行态不可知）。 */
  runtimeThread: string;
  runtime: Record<string, McpRuntimeEntry>;
  probes: ProbeMap;
  error: string | null;
  busy: boolean;
  /** 正在探测的服务名，用来只转那一个按钮。 */
  probing: string | null;
  /** 正在授权 / 登出的服务名。 */
  authing: string | null;

  load: (cwd?: string) => Promise<void>;
  save: (server: McpServer) => Promise<boolean>;
  remove: (name: string) => Promise<boolean>;
  setEnabled: (name: string, enabled: boolean) => Promise<boolean>;
  probe: (name: string) => Promise<void>;
  loadRuntime: (threadId: string) => Promise<void>;
  startAuth: (name: string, callbackUrl: string) => Promise<string | null>;
  pollAuth: (loginId: string) => Promise<McpAuthStatus | null>;
  logout: (name: string) => Promise<boolean>;
  setError: (msg: string | null) => void;
  clearProbe: (name: string) => void;
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  return String(e);
}

function normalize(p: McpListResponse | null): McpListResponse {
  if (!p) return { servers: [], project: [] };
  return {
    servers: Array.isArray(p.servers) ? p.servers : [],
    project: Array.isArray(p.project) ? p.project : [],
    projectPath: p.projectPath,
    projectDisabledReason: p.projectDisabledReason,
    configPath: p.configPath,
    oauth: p.oauth,
  };
}

export const useMcpStore = create<McpState>((set, get) => ({
  data: null,
  runtimeThread: "",
  runtime: {},
  probes: {},
  error: null,
  busy: false,
  probing: null,
  authing: null,

  load: async (cwd) => {
    set({ busy: true, error: null });
    try {
      const q = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
      const data = normalize(await apiFetch<McpListResponse>(`/api/mcp${q}`));
      set({ data, busy: false });
    } catch (e) {
      set({ error: errText(e), busy: false });
    }
  },

  save: async (server) => {
    set({ busy: true, error: null });
    try {
      await apiFetch("/api/mcp", { method: "POST", body: JSON.stringify(server) });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errText(e), busy: false });
      return false;
    }
  },

  remove: async (name) => {
    set({ busy: true, error: null });
    try {
      await api(`/api/mcp?name=${encodeURIComponent(name)}`, { method: "DELETE" });
      set((s) => {
        const probes = { ...s.probes };
        delete probes[name];
        return { probes, busy: false };
      });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errText(e), busy: false });
      return false;
    }
  },

  setEnabled: async (name, enabled) => {
    set({ busy: true, error: null });
    try {
      await apiFetch("/api/mcp/enabled", {
        method: "POST",
        body: JSON.stringify({ name, enabled }),
      });
      // 启停会改变配置与连接状态：旧的探测结果不再可信。
      set((s) => {
        const probes = { ...s.probes };
        delete probes[name];
        return { probes, busy: false };
      });
      await get().load();
      return true;
    } catch (e) {
      set({ error: errText(e), busy: false });
      return false;
    }
  },

  probe: async (name) => {
    const tid = get().runtimeThread;
    set({ probing: name, error: null });
    try {
      const res = await apiFetch<McpProbe>("/api/mcp/probe", {
        method: "POST",
        body: JSON.stringify({ name, threadId: tid || undefined }),
      });
      set((s) => ({ probes: { ...s.probes, [name]: res }, probing: null }));
    } catch (e) {
      set((s) => ({
        probes: { ...s.probes, [name]: { ok: false, latency_ms: 0, error: errText(e) } },
        probing: null,
      }));
    }
  },

  loadRuntime: async (threadId) => {
    if (!threadId) {
      set({ runtimeThread: "", runtime: {} });
      return;
    }
    try {
      const res = await apiFetch<{ servers: Record<string, McpRuntimeEntry> }>(
        `/api/mcp/status?threadId=${encodeURIComponent(threadId)}`,
      );
      set({ runtimeThread: threadId, runtime: res.servers ?? {} });
    } catch {
      // 状态查不到不是错误：那条对话可能刚好被回收。界面按「不知道」显示。
      set({ runtimeThread: threadId, runtime: {} });
    }
  },

  startAuth: async (name, callbackUrl) => {
    set({ authing: name, error: null });
    try {
      const res = await apiFetch<{ authorizationUrl: string; loginId?: string }>(
        "/api/mcp/auth",
        {
          method: "POST",
          body: JSON.stringify({ name, callbackUrl }),
        },
      );
      set({ authing: null });
      return res.authorizationUrl || null;
    } catch (e) {
      set({ error: errText(e), authing: null });
      return null;
    }
  },

  pollAuth: async (loginId) => {
    try {
      return await apiFetch<McpAuthStatus>(
        `/api/mcp/auth/status?loginId=${encodeURIComponent(loginId)}`,
      );
    } catch {
      return null;
    }
  },

  logout: async (name) => {
    set({ authing: name, error: null });
    try {
      await apiFetch("/api/mcp/logout", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      set({ authing: null });
      await get().load();
      if (get().runtimeThread) await get().loadRuntime(get().runtimeThread);
      return true;
    } catch (e) {
      set({ error: errText(e), authing: null });
      return false;
    }
  },

  setError: (msg) => set({ error: msg }),

  clearProbe: (name) =>
    set((s) => {
      const probes = { ...s.probes };
      delete probes[name];
      return { probes };
    }),
}));
