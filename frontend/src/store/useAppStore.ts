import { create } from "zustand";
import type {
  Conversation,
  ModelInfo,
  ProviderListResponse,
  Snapshot,
  Turn,
  TurnInputItem,
  WorkspaceEntry,
} from "../transport/types";
import { approvalKey } from "../transport/types";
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
import { retireEchoes, upsertEcho, type PendingEcho, type QueueView, type SubmitMode } from "../lib/submission";
import { useRuntimeRegistryStore } from "./useRuntimeRegistryStore";
import { useMcpStore } from "./useMcpStore";
import { wsUrl } from "../lib/runtime";
import { setFnosAppName } from "../lib/fnos";
import { clearAskProgress } from "../lib/askDrafts";
import { pickUsableCwd } from "../lib/fsBrowse";
import { cleanPath, workspaceFor } from "../lib/workspaces";
import { adoptDraftRightTabsScope, dropRightTabsScope } from "../lib/rightTabs";
import { DEFAULT_PRESET_KEY, presetByKey, resolveKnobs } from "../lib/permissionPresets";

export type FeatureView =
  | "chat"
  | "models"
  | "mcp"
  | "skills"
  | "hooks"
  | "usage"
  | "history"
  | "settings"
  | "dirs";

export interface AppState {
  info: InfoResp | null;
  needsLogin: boolean;
  // 会话
  conversations: Conversation[];
  activeConversationId: string | null;
  // 「完成未看」标记（对齐 ccweb 的 doneIds）：一轮在**不是当前打开**的对话里跑完时置位，
  // 打开那条对话即清除。侧栏据此画绿点；正在看的对话结果就在眼前，不挂绿点。
  doneIds: Record<string, boolean>;
  // 每个 threadId 一份实时状态（切会话不丢，重连可复用）
  byThread: Record<string, ThreadState>;
  // 工作区白名单（侧栏分组 + 新对话页的工作区选择器）
  workspaces: WorkspaceEntry[];
  currentWorkspace: string;
  // 「新对话」草稿态：没有 activeConversationId 且没有预建后端记录时，侧栏仍要在
  // 当前工作区那组的最前摆一行「新对话」（对齐 ccweb 的 newChatDraft）。
  newChatDraft: boolean;
  // 草稿页的发送参数（未开聊时显示）；工作目录统一取 currentWorkspace。
  //
  // model / modelProvider / effort 是「新对话用哪一档」，真源是服务端 settings.selected
  // （对齐 ccweb / dsh）：在输入框里选一次就写回它，已有对话读各自记录不受影响。
  // 权限档位在草稿页只改本地（发送时随草稿记录落盘），planMode 逐轮不持久化。
  draftSettings: {
    model: string;
    modelProvider: string;
    effort: string;
    /** 权限档位（4 档预设之一）；下面三个是它的展开镜像，供发送时透传。 */
    permissionPreset: string;
    sandbox: string;
    approvalPolicy: string;
    approvalsReviewer: string;
    planMode: boolean;
  };
  // 模型 / 提供商
  models: ModelInfo[];
  providers: ProviderListResponse | null;
  // 视图
  view: FeatureView;
  rightOpen: boolean;
  /**
   * 「在右侧栏打开这个子代理的对话」的请求（对齐 ccweb 的 subagentView）。
   *
   * 不直接调 `openSubagentTab` 发事件：右侧栏收起 / 在功能页时整棵 RightSidebar
   * 是不挂载的，事件发出去就丢了。这里落一份带 nonce 的请求，RightSidebar 挂载后
   * 读它执行一次并清掉。
   */
  subagentView: { threadId: string; label?: string; nonce: number } | null;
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
  loadWorkspaces: () => Promise<void>;
  /** 进入草稿态新对话页（不预建后端会话，首条消息才落一条）。 */
  openNewChatDraft: () => void;
  openConversation: (id: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  /**
   * 批量删除（历史记录页的多选）。
   *
   * **逐条串行删**：每条都要走「删右栏标签 / 清 doneIds / 当前会话落点重选」那一整套，
   * 另开并发路径必然漂移；后端每条也要等 app-server 回 thread/delete。
   *
   * 返回成功删除的条数；失败的留在列表里（error 由单条路径设过）。
   */
  deleteConversations: (ids: string[]) => Promise<number>;
  renameConversation: (id: string, title: string) => Promise<void>;
  /** 置顶 / 取消置顶（纯列表偏好）。 */
  pinConversation: (id: string, pinned: boolean) => Promise<void>;
  /** 归档 / 取消归档（只影响侧栏筛选，不动 thread）。 */
  archiveConversation: (id: string, archived: boolean) => Promise<void>;
  /** 重排工作区白名单（侧栏拖拽 / 菜单上移下移）。 */
  reorderWorkspaces: (paths: string[]) => Promise<void>;
  /** 发送一条消息（mode="queue" 排队 / "steer" 插话，默认可由 busyEnter 偏好决定）。 */
  sendMessage: (text: string, input?: TurnInputItem[], mode?: SubmitMode) => Promise<void>;
  /** 对待发送队列的操作（edit / remove / clear / steer / steerAll / resume）。 */
  queueAction: (
    action: "update" | "remove" | "clear" | "steer" | "steerAll" | "resume",
    opts?: { itemId?: string; text?: string },
  ) => Promise<void>;
  /** 从后端拉一次队列视图（打开会话时同步多设备队列）。 */
  loadQueue: (convId: string) => Promise<void>;
  /** 运行中普通 Enter / 主按钮的默认投递模式（服务端 settings.busyEnterBehavior）。 */
  busyEnterPref: SubmitMode;
  setBusyEnterPref: (pref: SubmitMode) => Promise<void>;
  interrupt: () => Promise<void>;
  resolveApproval: (requestId: string, result: unknown, error?: string) => Promise<void>;
  updateConversationSettings: (patch: Partial<Conversation>) => Promise<void>;
  setDraftSetting: <K extends keyof AppState["draftSettings"]>(k: K, v: AppState["draftSettings"][K]) => void;
  /**
   * 选模型 / 推理等级（对齐 ccweb 的 selectModel、dsh 的 session.selectModel）。
   *
   * **模型是逐对话的**：已有对话只改它自己的记录（conversations.json）；草稿页（还没建
   * thread 的新对话）改的就是「新对话用哪一档」，写回全局 settings.selected。两条路
   * 都顺手把全局那份更新成这次选择——在 A 里选的那一档就是下一张新对话页的默认，
   * 而 A/B 各自读自己的记录，不会被一次切换带走（ccweb 踩过的那个 bug）。
   */
  selectModel: (providerId: string, modelId: string, effort?: string) => Promise<void>;
  /** 切换当前工作区（新对话页的工作区选择器 / 侧栏工作区行）。 */
  setCurrentWorkspace: (path: string) => Promise<void>;
  /** 添加工作区并设为当前（弹窗选完目录之后调用）。 */
  addWorkspace: (path: string) => Promise<boolean>;
  /** 从白名单移除工作区。 */
  removeWorkspace: (path: string) => Promise<void>;
  /** 重命名工作区显示名（不动真实目录）。 */
  renameWorkspace: (path: string, name: string) => Promise<void>;
  setView: (v: FeatureView) => void;
  toggleRight: (open?: boolean) => void;
  /** 请求在右侧栏打开一个子代理对话（右侧栏收着会自动展开）。 */
  showSubagent: (threadId: string, label?: string) => void;
  /** RightSidebar 处理完 subagentView 后调（清掉请求）。 */
  clearSubagentView: () => void;
  loadModels: (provider?: string) => Promise<void>;
  loadProviders: () => Promise<void>;
  clearError: () => void;

  // WS 内部
  ensureWS: () => void;
  subscribeThread: (threadId: string) => void;
}

const ACTIVE_KEY = "codexwebui-active-conv";
const PREF_KEY = "codexwebui-draft-settings";

/** 本设备存的草稿偏好：只有权限档位（模型/推理等级的真源是服务端 settings.selected）。 */
interface DraftPrefs {
  permissionPreset?: string;
  sandbox?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
}

function readDraftPrefs(): DraftPrefs | null {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (raw) return JSON.parse(raw) as DraftPrefs;
  } catch {
    // 忽略
  }
  return null;
}

/**
 * 把当前活跃会话清掉（回到草稿态），但**不改 `view`**。
 *
 * 历史记录页 / 模型页等整页功能页上删掉当前会话时：对话区此刻根本没显示出来，
 * 用 `openNewChatDraft()`（强制 `view: "chat"`）会把用户从浏览的页面里拽走。
 * 只清掉 `activeConversationId` 并记下草稿意图即可——下次切回对话时落在草稿页。
 */
function resetActiveToDraftKeepView(set: StoreSet): void {
  set({ activeConversationId: null, newChatDraft: true });
  writeActiveKey(null);
}

function writeActiveKey(id: string | null) {
  try {
    if (id) localStorage.setItem(ACTIVE_KEY, id);
    else localStorage.removeItem(ACTIVE_KEY);
  } catch {
    // ignore
  }
}

/** store 的 set / get 签名（抽出来给单条删除辅助函数用，避免在闭包里重复写）。 */
type StoreSet = (partial: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => void;
type StoreGet = () => AppState;

/**
 * 删一条会话（`deleteConversation` 与 `deleteConversations` 共用的唯一实现）。
 *
 * 返回是否删成功。`opts.skipFallback` 给批量路径用：批量时落点由调用方统一选，
 * 这里不再回草稿页（否则删到当前那条时会把用户拽走）。
 */
async function deleteOneConversation(
  set: StoreSet,
  get: StoreGet,
  id: string,
  opts: { skipFallback?: boolean } = {},
): Promise<boolean> {
  try {
    await api(`/api/conversation/${encodeURIComponent(id)}`, { method: "DELETE" });
    // 对话没了，右栏那份标签（连同里面挂着的终端）也按会话 id 记：留着只会让
    // 一个 shell 在后台跑到页面关闭。
    dropRightTabsScope(id);
    set((s) => {
      const { [id]: _gone, ...doneIds } = s.doneIds;
      void _gone;
      return {
        conversations: s.conversations.filter((c) => c.id !== id),
        activeConversationId: s.activeConversationId === id ? null : s.activeConversationId,
        doneIds,
      };
    });
    if (!opts.skipFallback && get().activeConversationId === null) {
      // 正在对话页看着它 → 回新对话页（原行为）；在功能页删掉 → 留在当前功能页。
      if (get().view === "chat") get().openNewChatDraft();
      else resetActiveToDraftKeepView(set);
    }
    return true;
  } catch (e) {
    set({ errorBanner: (e as Error).message });
    return false;
  }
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
  next.queue = prev?.queue;
  next.echoes = prev?.echoes;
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
  doneIds: {},
  byThread: {},
  busyEnterPref: "queue",
  workspaces: [],
  currentWorkspace: "",
  newChatDraft: false,

  draftSettings: {
    model: "",
    modelProvider: "",
    effort: "",
    permissionPreset: "workspace-write",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    planMode: false,
  },

  models: [],
  providers: null,
  view: "chat",
  rightOpen: false,
  subagentView: null,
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

    // 载入工作区列表与默认偏好（设置页的默认 cwd/model/沙箱/审批）。
    await get().loadWorkspaces();
    try {
      const st = await apiGet<Settings>("/api/settings");
      const saved = readDraftPrefs();
      // 白名单还没有当前工作区时，用设置里的 defaultCwd 兜底（根目录 `/` 跳过）。
      if (!get().currentWorkspace) {
        const fallback = pickUsableCwd(st.defaultCwd);
        if (fallback) await get().setCurrentWorkspace(fallback);
      }
      set(() => {
        // 权限档位：上次选的（localStorage）> 设置页的默认档位 > 内置默认。
        // 三维始终由档位展开，不各自独立回落（避免「档位是 A、三维是 B」的错位）。
        const preset = presetByKey(saved?.permissionPreset || st.defaultPermissionPreset);
        const knobs = resolveKnobs({ key: preset?.key || saved?.permissionPreset || st.defaultPermissionPreset });
        // 模型 / 推理等级只认服务端 settings.selected（对齐 ccweb / dsh）：
        // 本地不存一份，免得两处各说各话（刷新后旧值会把新选的盖掉）。
        const sel = st.selected;
        const busyPref: SubmitMode = st.busyEnterBehavior === "steer" ? "steer" : "queue";
        set({ busyEnterPref: busyPref });
        return {
          draftSettings: {
            model: sel?.model || "",
            modelProvider: sel?.provider || "",
            effort: sel?.effort || "",
            permissionPreset: preset?.key || DEFAULT_PRESET_KEY,
            sandbox: knobs.sandbox,
            approvalPolicy: knobs.approvalPolicy,
            approvalsReviewer: knobs.approvalsReviewer,
            // Plan 是**逐轮**开关，不跨刷新保留：恢复上次的「开」会让用户下次开聊时
            // 莫名其妙停在 Plan 模式里（每轮默认关，要规划时手动点一下）。
            planMode: false,
          },
        };
      });
    } catch {
      // 设置读不到不阻塞
    }

    get().ensureWS();
    await Promise.allSettled([
      get().loadConversations(),
      get().loadModels(),
      get().loadProviders(),
    ]);

    // 恢复上次打开的会话；没有就落在「新对话」草稿页。
    try {
      const last = localStorage.getItem(ACTIVE_KEY);
      if (last && get().conversations.some((c) => c.id === last)) {
        await get().openConversation(last);
        return;
      }
    } catch {
      // 忽略
    }
    get().openNewChatDraft();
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

  loadWorkspaces: async () => {
    try {
      const res = await apiGet<{ data?: WorkspaceEntry[]; current?: string }>("/api/workspaces");
      set({ workspaces: res.data ?? [], currentWorkspace: res.current ?? "" });
    } catch {
      // 未启用工作区白名单时静默（侧栏退化成单列表）
    }
  },

  openNewChatDraft: () => {
    // 站到草稿页上：清掉当前会话 + 记住这个意图（刷新后还停在这儿）。
    // 不预建后端记录——首条消息发送时才建（对齐 ccweb 的草稿态新对话）。
    set({ activeConversationId: null, newChatDraft: true, view: "chat" });
    writeActiveKey(null);
  },

  openConversation: async (id: string) => {
    set((s) => {
      if (!s.doneIds[id]) {
        return { activeConversationId: id, newChatDraft: false, view: "chat" };
      }
      const { [id]: _gone, ...rest } = s.doneIds;
      void _gone;
      return { activeConversationId: id, newChatDraft: false, view: "chat", doneIds: rest };
    });
    writeActiveKey(id);

    // 对话属于另一个工作区：先把「当前工作区」切过去（对齐 ccweb 的 openConversation）。
    const convLocal = get().conversations.find((c) => c.id === id);
    const wsPath = workspaceFor(convLocal?.cwd, get().workspaces);
    if (wsPath && wsPath !== get().currentWorkspace) {
      void get().setCurrentWorkspace(wsPath);
    }

    // 先从本地会话记录里拿 threadId（草稿可能没有）。
    let local = convLocal;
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
        void get().loadQueue(id);
      }
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  deleteConversation: async (id: string) => {
    await deleteOneConversation(set, get, id);
  },

  deleteConversations: async (ids: string[]) => {
    const targets = [...new Set(ids.filter(Boolean))];
    if (targets.length === 0) return 0;
    // 当前会话在删除名单里：先回草稿页（落点只选一次），否则每删到它都会再触发
    // 一次「回草稿」判断。
    const active = get().activeConversationId;
    if (active && targets.includes(active)) {
      if (get().view === "chat") get().openNewChatDraft();
      else resetActiveToDraftKeepView(set);
    }
    let done = 0;
    for (const id of targets) {
      if (await deleteOneConversation(set, get, id, { skipFallback: true })) done += 1;
    }
    // 整批只刷一次列表（逐条刷没有额外收益，还会让后端每条都重写一遍 conversations.json）。
    await get().loadConversations();
    return done;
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

  pinConversation: async (id, pinned) => {
    try {
      const res = await apiPost<{ data: Conversation }>(
        `/api/conversation/${encodeURIComponent(id)}/pin`,
        { pinned },
      );
      // 后端 Record 的 pinned/archived 带 `omitempty`：取消时字段被省略，
      // 光靠 `{...c, ...res.data}` 会把旧的 true 留下来——显式写回请求里的值。
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === id ? { ...c, ...res.data, pinned } : c,
        ),
      }));
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  archiveConversation: async (id, archived) => {
    try {
      const res = await apiPost<{ data: Conversation }>(
        `/api/conversation/${encodeURIComponent(id)}/archive`,
        { archived },
      );
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === id ? { ...c, ...res.data, archived } : c,
        ),
      }));
      // 归档的是当前打开的对话：在对话页上 → 回「新对话」页（不替用户猜下一条该打开哪条）；
      // 在历史记录页等功能页上 → 留在当前页，别把用户从浏览的清单里拽走。
      if (archived && get().activeConversationId === id) {
        if (get().view === "chat") get().openNewChatDraft();
        else resetActiveToDraftKeepView(set);
      }
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  sendMessage: async (text: string, input?: TurnInputItem[], mode?: SubmitMode) => {
    const s = get();
    let convId = s.activeConversationId;
    const deliverMode: SubmitMode = mode || (get().busyEnterPref || "queue");

    set({ busy: true, errorBanner: null });
    try {
      if (!convId) {
        // 草稿页直接发送：此刻才建一条本地会话记录（不预建，避免侧栏堆空「新对话」）。
        const d = s.draftSettings;
        const res = await apiPost<{ data: Conversation }>("/api/conversations", {
          cwd: s.currentWorkspace,
          model: d.model,
          modelProvider: d.modelProvider,
          effort: d.effort,
          permissionPreset: d.permissionPreset,
          sandbox: d.sandbox,
          approvalPolicy: d.approvalPolicy,
          approvalsReviewer: d.approvalsReviewer,
          // Plan 模式逐轮生效，不写进会话记录。
        });
        convId = res.data.id;
        adoptDraftRightTabsScope(s.currentWorkspace, convId);
        set((st) => ({
          conversations: [res.data, ...st.conversations],
          activeConversationId: convId,
          newChatDraft: false,
          view: "chat",
        }));
        writeActiveKey(convId);
      }

      // Plan 模式逐轮生效：每轮都显式发 plan 布尔（true/false），后端据此组
      // collaborationMode。只有「起新轮」时后端才用它；steer 插话不改当前轮 Plan。
      const body: Record<string, unknown> = { text, plan: get().draftSettings.planMode, mode: deliverMode };
      if (input && input.length > 0) body.input = input;

      const res = await apiPost<SendResp>(`/api/conversation/${encodeURIComponent(convId)}/send`, body);
      set((st) => {
        let byThread = st.byThread;
        const tid = res.threadId;
        if (tid && res.snapshot) {
          byThread = mergeFullSnapshot(byThread, tid, res.snapshot);
        }
        const conversations = st.conversations.map((c) =>
          c.id === convId ? { ...c, ...res.data } : c,
        );
        if (tid) {
          const cur = byThread[tid] || { snapshot: null, pending: [] };
          const nextThread: ThreadState = { ...cur };
          if (res.queue) nextThread.queue = res.queue;
          // 乐观回显：起新轮 / 插话成功后立刻挂气泡，按 clientId 与 codex userMessage item 对账退休。
          // 进 QueueDock 的排队项不回显到对话流。若 steer/echo 广播先到，保留它更早的创建时间。
          const cid = res.clientUserMessageId || "";
          if (cid && !res.queueItem) {
            const prev = (nextThread.echoes || []).find((e) => e.clientUserMessageId === cid);
            const echo: PendingEcho = {
              localId: `echo-${cid}`,
              clientUserMessageId: cid,
              text,
              placement: res.steered ? "steering" : "transcript",
              createdAt: prev?.createdAt ?? Date.now(),
            };
            nextThread.echoes = upsertEcho(nextThread.echoes, echo);
          }
          byThread = { ...byThread, [tid]: nextThread };
        }
        return { byThread, conversations };
      });
      get().subscribeThread(res.threadId);
      void get().loadConversations();
    } catch (e) {
      set({ errorBanner: (e as Error).message });
      throw e;
    } finally {
      set({ busy: false });
    }
  },

  loadQueue: async (convId: string) => {
    try {
      const q = await apiGet<QueueView>(`/api/conversation/${encodeURIComponent(convId)}/queue`);
      const tid = q.threadId || get().conversations.find((c) => c.id === convId)?.threadId;
      if (!tid) return;
      set((st) => {
        const cur = st.byThread[tid] || { snapshot: null, pending: [] };
        return { byThread: { ...st.byThread, [tid]: { ...cur, queue: q } } };
      });
    } catch {
      // 队列拉取失败不阻塞对话
    }
  },

  queueAction: async (action, opts) => {
    const st = get();
    const conv = st.conversations.find((c) => c.id === st.activeConversationId);
    if (!conv) return;
    try {
      const res = await apiPost<{ queue?: QueueView } & QueueView>(
        `/api/conversation/${encodeURIComponent(conv.id)}/queue`,
        { action, itemId: opts?.itemId, text: opts?.text },
      );
      const q: QueueView | undefined = res.queue || (res.items ? (res as QueueView) : undefined);
      if (q && conv.threadId) {
        set((s) => {
          const cur = s.byThread[conv.threadId!] || { snapshot: null, pending: [] };
          return { byThread: { ...s.byThread, [conv.threadId!]: { ...cur, queue: q } } };
        });
      }
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  setBusyEnterPref: async (pref: SubmitMode) => {
    set({ busyEnterPref: pref });
    await apiPost("/api/settings", { busyEnterBehavior: pref });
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
      void get().loadQueue(conv.id);
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  resolveApproval: async (requestId: string, result: unknown, error?: string) => {
    const conv = get().conversations.find((c) => c.id === get().activeConversationId);
    if (!conv?.threadId) return;
    const key = approvalKey(requestId);
    // 乐观移除本地 pending（服务端随后会广播 approval/resolved）。
    set((s) => {
      const cur = s.byThread[conv.threadId!];
      if (!cur) return s;
      return {
        byThread: {
          ...s.byThread,
          [conv.threadId!]: {
            ...cur,
            pending: cur.pending.filter((p) => approvalKey(p.requestId) !== key),
          },
        },
      };
    });
    try {
      await apiPost(`/api/thread/${encodeURIComponent(conv.threadId)}/resolve`, {
        requestId: key,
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
      // 只有权限档位存本地（本设备的显示偏好）；model / modelProvider / effort 的
      // 真源是服务端 settings.selected，planMode 是逐轮开关——都不进 localStorage。
      const { permissionPreset, sandbox, approvalPolicy, approvalsReviewer } = draftSettings;
      try {
        localStorage.setItem(
          PREF_KEY,
          JSON.stringify({ permissionPreset, sandbox, approvalPolicy, approvalsReviewer }),
        );
      } catch {
        // ignore
      }
      return { draftSettings };
    });
  },

  selectModel: async (providerId, modelId, effort) => {
    const s = get();
    const conv = s.conversations.find((c) => c.id === s.activeConversationId) ?? null;
    // effort 未传 = 沿用当前档位（换模型时调用方已按新模型声明的档位算过）。
    const nextEffort = effort ?? (conv ? conv.effort || "" : s.draftSettings.effort);
    const selected = { provider: providerId, model: modelId, effort: nextEffort };

    // 输入框立刻显示新值，不等往返。
    set((st) => ({
      draftSettings: {
        ...st.draftSettings,
        model: modelId,
        modelProvider: providerId,
        effort: nextEffort,
      },
    }));

    // 全局那份 = 「新对话用哪一档」：在已有对话里选也会写回它（与 ccweb 的
    // selectModel 一致——在 A 里选的就是下一张新对话页的默认），而 A/B 各自读
    // 自己的记录，不受这次写入影响。
    try {
      await get().saveSettings({ selected });
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }

    if (!conv) return;
    if (!conv.threadId) {
      // 还没建 thread 的草稿记录：provider 也能换。
      await get().updateConversationSettings({ model: modelId, modelProvider: providerId, effort: nextEffort });
      return;
    }
    // 已建 thread：provider 是 thread 级且不可变，只改模型与推理等级。
    await get().updateConversationSettings({ model: modelId, effort: nextEffort });
  },

  setCurrentWorkspace: async (path) => {
    const target = cleanPath(path);
    if (!target) return;
    try {
      await apiPost("/api/workspaces/current", { path: target });
    } catch (e) {
      set({ errorBanner: (e as Error).message });
      return;
    }
    // 新对话页上换工作区 = 在该目录起一条新对话（草稿的 cwd 取 currentWorkspace）。
    set({ currentWorkspace: target });
  },

  addWorkspace: async (path) => {
    const target = cleanPath(path);
    if (!target) return false;
    try {
      const res = await apiPost<{ data: WorkspaceEntry; current?: string }>("/api/workspaces", { path: target });
      await get().loadWorkspaces();
      set({ currentWorkspace: res.current || target });
      return true;
    } catch (e) {
      set({ errorBanner: (e as Error).message });
      return false;
    }
  },

  removeWorkspace: async (path) => {
    const target = cleanPath(path);
    if (!target) return;
    try {
      await api(`/api/workspaces?path=${encodeURIComponent(target)}`, { method: "DELETE" });
      await get().loadWorkspaces();
      // 移除的正好是当前工作区：后端已自动切到剩下的第一个；没有剩下的就回草稿页。
      if (!get().currentWorkspace && !get().activeConversationId) {
        get().openNewChatDraft();
      }
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  renameWorkspace: async (path, name) => {
    const target = cleanPath(path);
    const trimmed = name.trim();
    if (!target || !trimmed) return;
    try {
      await apiPost("/api/workspaces/rename", { path: target, name: trimmed });
      await get().loadWorkspaces();
    } catch (e) {
      set({ errorBanner: (e as Error).message });
    }
  },

  reorderWorkspaces: async (paths) => {
    try {
      const res = await apiPost<{ data?: WorkspaceEntry[]; current?: string }>("/api/workspaces/order", { paths });
      // 用后端回的新列表：它按 paths 排过，还兜住了客户端不知道的条目。
      if (res.data) set({ workspaces: res.data });
      else await get().loadWorkspaces();
    } catch (e) {
      set({ errorBanner: (e as Error).message });
      await get().loadWorkspaces();
    }
  },

  setView: (v) => set({ view: v }),

  showSubagent: (threadId, label) => {
    if (!threadId) return;
    // 每次请求都换一个 nonce：同一个子代理被点两次也要能触发右侧栏切过去。
    set((s) => ({
      subagentView: { threadId, label, nonce: (s.subagentView?.nonce ?? 0) + 1 },
      // 右栏收着 / 停在功能页时，用户点了「查看对话」就该直接看到它。
      rightOpen: true,
      view: "chat",
    }));
  },

  clearSubagentView: () => set({ subagentView: null }),
  toggleRight: (open) => set((s) => ({ rightOpen: open ?? !s.rightOpen })),

  loadModels: async (provider?: string) => {
    try {
      const q = provider ? `?provider=${encodeURIComponent(provider)}` : "";
      const res = await apiGet<ModelListResp>(`/api/models${q}`);
      const models = (res.data ?? []).filter((m) => !m.hidden);
      // 不替用户挑一个「默认模型」：没选过就是没选过（输入框显示「请选择模型」），
      // 要选就去菜单里点一次——那一下会写进 settings.selected（对齐 ccweb / dsh）。
      set({ models });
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
      // 运行时清单变了（另一台设备在「设置 → 运行时」装/删了某项）：重拉一次快照。
      // 这条是系统级广播（不带 threadId），走 hub.BroadcastAll。
      if (msg.kind === "runtimes.changed") {
        void useRuntimeRegistryStore.getState().load();
        return;
      }
      // MCP 配置变了（另一台设备在「MCP 服务器」页增删改/启停）：重拉一次列表。
      if (msg.kind === "mcp.changed") {
        void useMcpStore.getState().load();
        return;
      }
      if (msg.kind === "queue/error") {
        const m = (msg.data as { message?: string } | undefined)?.message;
        if (m) set({ errorBanner: m });
        return;
      }
      if (msg.kind === "steer/echo") {
        const tid = msg.threadId;
        const d = (msg.data ?? {}) as { clientUserMessageId?: string; text?: string };
        if (tid && d.clientUserMessageId && typeof d.text === "string") {
          set((s) => {
            const prev = s.byThread[tid] || { snapshot: null, pending: [] };
            const cid = d.clientUserMessageId!;
            const echo: PendingEcho = {
              localId: `echo-${cid}`,
              clientUserMessageId: cid,
              text: d.text!,
              placement: "steering",
              createdAt: Date.now(),
            };
            return { byThread: { ...s.byThread, [tid]: { ...prev, echoes: upsertEcho(prev.echoes, echo) } } };
          });
        }
        return;
      }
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
        set((s) => {
          const patched = applyPatchToThread(s.byThread, tid, kind, data);
          if (kind === "item/completed" || kind === "item/started" || kind === "turn/completed") {
            const ts = patched[tid];
            if (ts?.echoes?.length) {
              const alive = retireEchoes(ts.echoes, ts.snapshot?.turns || [], kind === "turn/completed");
              if (alive.length !== ts.echoes.length) {
                patched[tid] = { ...ts, echoes: alive };
              }
            }
          }
          const next: Partial<AppState> = { byThread: patched };
          // 提问被答掉（本端提交 / 另一台设备答掉 / codex 自己收尾）：清掉本地草稿。
          if (kind === "approval/resolved") {
            const rid = ((data ?? {}) as { requestId?: unknown }).requestId;
            if (typeof rid === "string" || typeof rid === "number") clearAskProgress(String(rid));
          }
          // 「完成未看」绿点：一轮在**不是当前打开**的对话里跑完时置位；新一轮开始即清。
          // 正在看的对话结果就在眼前，挂绿点只会让人以为漏了什么。
          if (kind === "turn/completed" || kind === "turn/started") {
            const conv = s.conversations.find((c) => c.threadId === tid);
            if (kind === "turn/completed") {
              // 轮次结束：会话记录里的 decode 统计（sessionStats）由后端在
              // tokenUsage 之前写入，这里拉一次就能拿到新的 tok/s。
              void get().loadConversations();
            }
            if (conv) {
              const finished = kind === "turn/completed" && conv.id !== s.activeConversationId;
              if (finished && !s.doneIds[conv.id]) {
                next.doneIds = { ...s.doneIds, [conv.id]: true };
              } else if (!finished && s.doneIds[conv.id]) {
                const { [conv.id]: _gone, ...rest } = s.doneIds;
                void _gone;
                next.doneIds = rest;
              }
            }
          }
          return next;
        });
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

// 未登录事件（401）切到登录页。SSR / node 单测环境没有 window：那里不挂监听，
// 否则任何 import 到本 store 的组件单测都会在加载期就 ReferenceError。
if (typeof window !== "undefined") {
  window.addEventListener("codexwebui:unauthorized", () => {
    if (useAppStore.getState().needsLogin) return;
    useAppStore.setState({ needsLogin: true });
  });
}

// 调试辅助（挂 window 方便浏览器控制台排障，不影响生产逻辑）。
if (typeof window !== "undefined") {
  (window as unknown as { __codexwebui?: unknown }).__codexwebui = useAppStore;
}
