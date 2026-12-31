import { create } from "zustand";
import type {
  Conversation,
  ModelInfo,
  ProviderListResponse,
  Snapshot,
  Turn,
} from "../transport/types";
import {
  api,
  apiGet,
  apiPost,
  loginAccess,
  logoutAccess,
  setToken,
  getToken,
  type ConversationOpenResp,
  type ConversationsResp,
  type InfoResp,
  type ModelListResp,
  type SendResp,
  type Settings,
  type SettingsPatch,
} from "../lib/api";
import { applyEvent, applySnapshot, type ThreadState } from "./threadState";
import { wsUrl } from "../lib/runtime";
import { setFnosAppName } from "../lib/fnos";
import { pickUsableCwd } from "../lib/fsBrowse";

export type FeatureView = "chat" | "models" | "providers" | "mcp" | "skills" | "hooks" | "settings" | "dirs";
export type RightTab = "files" | "git" | "terminal" | "changes";

export interface AppState {
  info: InfoResp | null;
  needsLogin: boolean;
  // 会话
  conversations: Conversation[];
  activeConversationId: string | null;
  // 每个 threadId 一份实时状态（切会话不丢，重连可复用）
  byThread: Record<string, ThreadState>;
  // 草稿页的发送参数（未开聊时显示）
  draftSettings: {
    cwd: string;
    model: string;
    sandbox: string;
    approvalPolicy: string;
    planMode: boolean;
  };
  // 模型 / 提供商
  models: ModelInfo[];
  defaultModelId: string | null;
  providers: ProviderListResponse | null;
  // 视图
  view: FeatureView;
  rightOpen: boolean;
  rightTab: RightTab;
  // 连接与运行状态
  wsConnected: boolean;
  busy: boolean; // 发送请求在途（HTTP 未回）
  errorBanner: string | null;

  // 动作
  bootstrap: () => Promise<void>;
  loadInfo: () => Promise<void>;
  login: (password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** 局部更新设置（POST /api/settings），成功后回最新的脱敏设置。 */
  saveSettings: (patch: SettingsPatch) => Promise<Settings>;
  loadConversations: () => Promise<void>;
  createConversation: (opts?: Partial<Conversation>) => Promise<Conversation>;
  openConversation: (id: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
  sendMessage: (text: string) => Promise<void>;
  interrupt: () => Promise<void>;
  resolveApproval: (requestId: string, result: unknown, error?: string) => Promise<void>;
  updateConversationSettings: (patch: Partial<Conversation>) => Promise<void>;
  setDraftSetting: <K extends keyof AppState["draftSettings"]>(k: K, v: AppState["draftSettings"][K]) => void;
  setView: (v: FeatureView) => void;
  setRightTab: (t: RightTab) => void;
  toggleRight: (open?: boolean) => void;
  loadModels: (provider?: string) => Promise<void>;
  loadProviders: () => Promise<void>;
  clearError: () => void;

  // WS 内部
  ensureWS: () => void;
  subscribeThread: (threadId: string) => void;
}

const ACTIVE_KEY = "codexwebui-active-conv";
const PREF_KEY = "codexwebui-draft-settings";

function readDraftPrefs() {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw) return JSON.parse(raw) as AppState["draftSettings"];
  } catch {
    // 忽略
  }
  return null;
}

// WS 单例：只连一条 `/ws`，按 threadId 订阅；重连后把当前活跃 thread 重新 subscribe。
let ws: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let currentTopic: string | null = null;

function applyPatchToThread(byThread: Record<string, ThreadState>, threadId: string, kind: string, data: unknown) {
  const cur = byThread[threadId] ?? { snapshot: null, pending: [] };
  const next = applyEvent(cur, kind, data);
  return { ...byThread, [threadId]: next };
}

// 把服务端推来的 snapshot 里 pending 与 turns 做合并：保留前端已经加载但 snapshot 没带的 turns。
function mergeFullSnapshot(byThread: Record<string, ThreadState>, threadId: string, snap: Snapshot) {
  const prev = byThread[threadId];
  const next = applySnapshot(snap);
  // 若已有实时 turns 且 snapshot 的 turns 为空（订阅瞬间还没拉历史），保留现有的。
  if (prev?.snapshot && prev.snapshot.turns.length > 0 && snap.turns.length === 0) {
    next.snapshot!.turns = prev.snapshot.turns as Turn[];
  }
  return { ...byThread, [threadId]: next };
}

export const useAppStore = create<AppState>((set, get) => ({
  info: null,
  needsLogin: false,
  conversations: [],
  activeConversationId: null,
  byThread: {},

  draftSettings: {
    cwd: "",
    model: "",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    planMode: false,
  },

  models: [],
  defaultModelId: null,
  providers: null,
  view: "chat",
  rightOpen: false,
  rightTab: "files",
  wsConnected: false,
  busy: false,
  errorBanner: null,

  bootstrap: async () => {
    try {
      const info = await apiGet<InfoResp>("/api/info");
      set({ info });
      setFnosAppName(info.trimApp);
      // /api/info 免鉴权、如实回 authorized：要密码但这次请求没带有效凭据 → 登录页。
      // （本地存的 token 可能已过期/改密码后失效，不能只看「有没有存 token」。）
      if (info.authRequired && !info.authorized) {
        set({ needsLogin: true });
        return;
      }
    } catch (e) {
      set({ errorBanner: (e as Error).message });
      return;
    }

    // 载入默认偏好（设置页的默认 cwd/model/沙箱/审批）。
    try {
      const st = await apiGet<Settings>("/api/settings");
      const saved = readDraftPrefs();
      let wsCurrent = "";
      try {
        const w = await apiGet<{ current?: string }>("/api/workspaces");
        wsCurrent = w.current || "";
      } catch {
        // 忽略
      }
      set((s) => ({
        draftSettings: {
          // 候选顺序：上次草稿 → 设置里的 defaultCwd → 当前工作区。
          // 根目录 `/` 一律跳过（旧版本可能把它存进过 localStorage，见 pickUsableCwd）。
          cwd: pickUsableCwd(saved?.cwd, st.defaultCwd, wsCurrent),
          model: saved?.model || st.defaultModel || "",
          sandbox: saved?.sandbox || st.defaultSandbox || s.draftSettings.sandbox,
          approvalPolicy:
            saved?.approvalPolicy || st.defaultApprovalPolicy || s.draftSettings.approvalPolicy,
          planMode: saved?.planMode ?? false,
        },
      }));
    } catch {
      // 设置读不到不阻塞
    }

    get().ensureWS();
    await Promise.allSettled([
      get().loadConversations(),
      get().loadModels(),
      get().loadProviders(),
    ]);

    // 恢复上次打开的会话。
    try {
      const last = localStorage.getItem(ACTIVE_KEY);
      if (last && get().conversations.some((c) => c.id === last)) {
        await get().openConversation(last);
      }
    } catch {
      // 忽略
    }
  },

  loadInfo: async () => {
    try {
      set({ info: await apiGet<InfoResp>("/api/info") });
    } catch {
      // 忽略：下次 bootstrap 会再拉
    }
  },

  login: async (password: string) => {
    const token = await loginAccess(password);
    setToken(token);
    set({ needsLogin: false });
    await get().bootstrap();
  },

  logout: async () => {
    await logoutAccess();
    setToken("");
    set({ needsLogin: true });
    window.location.reload();
  },

  saveSettings: async (patch: SettingsPatch) => {
    return apiPost<Settings>("/api/settings", patch);
  },

  loadConversations: async () => {
    try {
      const res = await apiGet<ConversationsResp>("/api/conversations");
      set({ conversations: res.data ?? [] });
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  createConversation: async (opts?: Partial<Conversation>) => {
    const d = get().draftSettings;
    const body = {
      title: opts?.title ?? "",
      cwd: opts?.cwd ?? d.cwd,
      model: opts?.model ?? d.model,
      sandbox: opts?.sandbox ?? d.sandbox,
      approvalPolicy: opts?.approvalPolicy ?? d.approvalPolicy,
    };
    const res = await apiPost<{ data: Conversation }>("/api/conversations", body);
    set((s) => ({
      conversations: [res.data, ...s.conversations],
      activeConversationId: res.data.id,
      view: "chat",
    }));
    try {
      localStorage.setItem(ACTIVE_KEY, res.data.id);
    } catch {
      // ignore
    }
    return res.data;
  },

  openConversation: async (id: string) => {
    set({ activeConversationId: id, view: "chat" });
    try {
      localStorage.setItem(ACTIVE_KEY, id);
    } catch {
      // ignore
    }

    // 先从本地会话记录里拿 threadId（草稿可能没有）。
    let local = get().conversations.find((c) => c.id === id);
    // 刷新快照：若未加载，后端 open 会 resume + 拉历史。
    try {
      const res = await apiPost<ConversationOpenResp>(`/api/conversation/${encodeURIComponent(id)}/open`);
      local = res.data;
      set((s) => {
        const idx = s.conversations.findIndex((c) => c.id === id);
        const conversations =
          idx >= 0
            ? s.conversations.map((c) => (c.id === id ? { ...c, ...res.data } : c))
            : [...s.conversations, res.data];
        let byThread = s.byThread;
        if (res.snapshot && res.data.threadId) {
          byThread = mergeFullSnapshot(s.byThread, res.data.threadId, res.snapshot);
        } else if (res.data.threadId && !byThread[res.data.threadId]) {
          byThread = { ...byThread, [res.data.threadId]: { snapshot: null, pending: [] } };
        }
        return { conversations, byThread };
      });
      if (local.threadId) {
        get().subscribeThread(local.threadId);
      }
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  deleteConversation: async (id: string) => {
    try {
      await api(`/api/conversation/${encodeURIComponent(id)}`, { method: "DELETE" });
      set((s) => ({
        conversations: s.conversations.filter((c) => c.id !== id),
        activeConversationId: s.activeConversationId === id ? null : s.activeConversationId,
      }));
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  renameConversation: async (id: string, title: string) => {
    try {
      const res = await apiPost<{ data: Conversation }>(
        `/api/conversation/${encodeURIComponent(id)}/rename`,
        { title },
      );
      set((s) => ({
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, ...res.data } : c)),
      }));
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  sendMessage: async (text: string) => {
    const s = get();
    let convId = s.activeConversationId;
    if (!convId) {
      // 未开对话直接发送：按当前草稿偏好新建一个。
      const d = s.draftSettings;
      await get().createConversation({ cwd: d.cwd, model: d.model, sandbox: d.sandbox, approvalPolicy: d.approvalPolicy });
      convId = get().activeConversationId;
      if (!convId) return;
    }

    set({ busy: true, errorBanner: null });
    try {
      const conv = get().conversations.find((c) => c.id === convId);
      // 若草稿设了 Plan 模式，发送时走 collaborationMode。
      const planMode = get().draftSettings.planMode;
      const body: Record<string, unknown> = { text };
      if (planMode || conv?.collaborationMode === "plan") {
        body.collaborationMode = { mode: "plan", settings: { model: conv?.model || "" } };
      }

      const res = await apiPost<SendResp>(`/api/conversation/${encodeURIComponent(convId!)}/send`, body);
      set((st) => {
        let byThread = st.byThread;
        if (res.snapshot) {
          // 发送成功后以后端快照为基准，但保留客户端已有的实时 turns（避免闪空）。
          byThread = mergeFullSnapshot(st.byThread, res.threadId, res.snapshot);
        }
        const conversations = st.conversations.map((c) =>
          c.id === convId ? { ...c, ...res.data } : c,
        );
        return { byThread, conversations };
      });
      get().subscribeThread(res.threadId);
      // 刷新标题等元数据
      void get().loadConversations();
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    } finally {
      set({ busy: false });
    }
  },

  interrupt: async () => {
    const s = get();
    const conv = s.conversations.find((c) => c.id === s.activeConversationId);
    if (!conv?.threadId) return;
    const ts = s.byThread[conv.threadId];
    const turns = ts?.snapshot?.turns ?? [];
    const active = [...turns].reverse().find((t) => t.status === "inProgress");
    if (!active) return;
    try {
      await apiPost(`/api/thread/${encodeURIComponent(conv.threadId)}/interrupt`, { turnId: active.id });
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  resolveApproval: async (requestId: string, result: unknown, error?: string) => {
    const conv = get().conversations.find((c) => c.id === get().activeConversationId);
    if (!conv?.threadId) return;
    // 乐观移除本地 pending（服务端随后会广播 approval/resolved）。
    set((s) => {
      const cur = s.byThread[conv.threadId!];
      if (!cur) return s;
      return {
        byThread: {
          ...s.byThread,
          [conv.threadId!]: {
            ...cur,
            pending: cur.pending.filter((p) => p.requestId !== requestId),
          },
        },
      };
    });
    try {
      await apiPost(`/api/thread/${encodeURIComponent(conv.threadId)}/resolve`, {
        requestId,
        result,
        ...(error ? { error } : {}),
      });
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  updateConversationSettings: async (patch: Partial<Conversation>) => {
    const id = get().activeConversationId;
    if (!id) return;
    try {
      const body = { ...patch } as Record<string, unknown>;
      if (patch.cwd !== undefined) body.cwd = patch.cwd;
      const res = await apiPost<{ data: Conversation }>(
        `/api/conversation/${encodeURIComponent(id)}/settings`,
        body,
      );
      set((s) => ({
        conversations: s.conversations.map((c) => (c.id === id ? { ...c, ...res.data } : c)),
      }));
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  setDraftSetting: (k, v) => {
    set((s) => {
      const draftSettings = { ...s.draftSettings, [k]: v };
      try {
        localStorage.setItem(PREF_KEY, JSON.stringify(draftSettings));
      } catch {
        // ignore
      }
      return { draftSettings };
    });
  },

  setView: (v) => set({ view: v }),
  setRightTab: (t) => set({ rightTab: t, rightOpen: true }),
  toggleRight: (open) => set((s) => ({ rightOpen: open ?? !s.rightOpen })),

  loadModels: async (provider?: string) => {
    try {
      const q = provider ? `?provider=${encodeURIComponent(provider)}` : "";
      const res = await apiGet<ModelListResp>(`/api/models${q}`);
      const models = (res.data ?? []).filter((m) => !m.hidden);
      const def = models.find((m) => m.isDefault)?.id ?? models[0]?.id ?? null;
      set({ models, defaultModelId: def });
      if (def && !get().draftSettings.model) {
        get().setDraftSetting("model", def);
      }
    } catch {
      // 未登录或 provider 不可用时静默
    }
  },

  loadProviders: async () => {
    try {
      const res = await apiGet<ProviderListResponse>("/api/providers");
      set({ providers: res });
    } catch {
      // 忽略
    }
  },

  clearError: () => set({ errorBanner: null }),

  ensureWS: () => {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const tok = getToken();
    const url = wsUrl("/ws", tok ? { token: tok } : {});
    try {
      ws = new WebSocket(url);
    } catch {
      return;
    }

    ws.onopen = () => {
      set({ wsConnected: true });
      // 重连后重新订阅当前 topic（网关一条 WS 只维护一个 topic）。
      if (currentTopic) {
        try {
          ws?.send(JSON.stringify({ kind: "subscribe", data: { threadId: currentTopic } }));
        } catch {
          // 忽略
        }
      }
    };

    ws.onmessage = (ev) => {
      let msg: { kind?: string; threadId?: string; data?: unknown };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (!msg.kind) return;
      if (msg.kind === "pong") return;
      if (msg.kind === "snapshot") {
        const tid = msg.threadId;
        if (tid) {
          set((s) => ({ byThread: mergeFullSnapshot(s.byThread, tid, msg.data as Snapshot) }));
        }
        return;
      }
      if (msg.threadId) {
        const tid = msg.threadId;
        const kind = msg.kind;
        const data = msg.data;
        set((s) => ({ byThread: applyPatchToThread(s.byThread, tid, kind, data) }));
      }
      // 标题变更时顺手更新侧栏列表。
      if (msg.kind === "thread/name/updated") {
        const tid = msg.threadId;
        const name = ((msg.data ?? {}) as { threadName?: string | null }).threadName;
        if (tid && name) {
          set((s) => ({
            conversations: s.conversations.map((c) =>
              c.threadId === tid ? { ...c, title: name } : c,
            ),
          }));
        }
      }
    };

    ws.onclose = () => {
      set({ wsConnected: false });
      if (!wsReconnectTimer) {
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          get().ensureWS();
        }, 2000);
      }
    };
    ws.onerror = () => {
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  },

  subscribeThread: (threadId: string) => {
    get().ensureWS();
    // 已经在订阅同一个 topic 就不重复发（网关重复订阅会重发 snapshot）。
    if (currentTopic === threadId && ws && ws.readyState === WebSocket.OPEN) return;
    currentTopic = threadId;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ kind: "subscribe", data: { threadId } }));
      } catch {
        // 发送失败由 onclose 重连补订
      }
    }
  },
}));

// 未登录事件（401）切到登录页。
window.addEventListener("codexwebui:unauthorized", () => {
  if (useAppStore.getState().needsLogin) return;
  useAppStore.setState({ needsLogin: true });
});

// 调试辅助（挂 window 方便浏览器控制台排障，不影响生产逻辑）。
if (typeof window !== "undefined") {
  (window as unknown as { __codexwebui?: unknown }).__codexwebui = useAppStore;
}
