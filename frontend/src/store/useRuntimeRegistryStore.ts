// 「设置 → 运行时」的数据层：只对接统一门面 `/api/runtimes/registry`。
//
// 页面本身不 fetch；安装/检查/更新/删除全部走 `POST /api/runtimes/builtin/{action}`
// 与 `DELETE /api/runtimes/builtin?id=…`。后端每步的状态都从同一份快照读，
// 所以这里只维护一份 snapshot + 每项的 busy 标记。
//
// 有任务在跑（任一项 job.running）时每 1.5 秒轮询一次快照，全部停下就自动停表——
// 进度条与阶段文案就是靠这个刷出来的。
import { create } from "zustand";
import { api, apiFetch } from "../lib/api";
import type {
  BuiltinRuntimeId,
  RuntimeRegistrySnapshot,
} from "../transport/types";

export type BuiltinAction = "install" | "cancel" | "check" | "update" | "prune";

interface RuntimeRegistryState {
  snapshot: RuntimeRegistrySnapshot | null;
  error: string | null;
  checking: boolean;
  /** 某一项在跑自己的 HTTP 请求（安装/删除确认后防连点）。 */
  busyIds: Record<string, boolean>;

  load: () => Promise<void>;
  runBuiltin: (id: BuiltinRuntimeId, action: BuiltinAction) => Promise<void>;
  removeBuiltin: (id: BuiltinRuntimeId) => Promise<void>;
  checkAll: () => Promise<void>;
  /** 清掉顶部错误横幅（用户点「关闭」或换页时用）。 */
  clearError: () => void;
}

let pollTimer: ReturnType<typeof setInterval> | null = null;

function syncPolling(hasRunning: boolean) {
  if (!hasRunning) {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    return;
  }
  if (pollTimer) return;
  pollTimer = setInterval(() => void useRuntimeRegistryStore.getState().load(), 1500);
}

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  return String(e);
}

export const useRuntimeRegistryStore = create<RuntimeRegistryState>((set, get) => {
  const apply = (snapshot: RuntimeRegistrySnapshot) => {
    set({ snapshot, error: null });
    syncPolling(snapshot.builtin.some((b) => b.job?.running));
  };

  const withBusy = async (key: string, fn: () => Promise<void>) => {
    set({ busyIds: { ...get().busyIds, [key]: true }, error: null });
    try {
      await fn();
    } catch (e) {
      set({ error: errText(e) });
    } finally {
      set({ busyIds: { ...get().busyIds, [key]: false } });
    }
  };

  return {
    snapshot: null,
    error: null,
    checking: false,
    busyIds: {},

    load: async () => {
      try {
        const snap = await apiFetch<RuntimeRegistrySnapshot>("/api/runtimes/registry");
        apply(snap);
      } catch (e) {
        set({ error: errText(e) });
      }
    },

    runBuiltin: (id, action) =>
      withBusy(`${id}:${action}`, async () => {
        await apiFetch(`/api/runtimes/builtin/${action}`, {
          method: "POST",
          body: JSON.stringify({ id }),
        });
        await get().load();
      }),

    removeBuiltin: (id) =>
      withBusy(`${id}:remove`, async () => {
        await api(`/api/runtimes/builtin?id=${encodeURIComponent(id)}`, { method: "DELETE" });
        await get().load();
      }),

    checkAll: async () => {
      set({ checking: true, error: null });
      try {
        await apiFetch("/api/runtimes/builtin/check", { method: "POST", body: JSON.stringify({}) });
        await get().load();
      } catch (e) {
        set({ error: errText(e) });
      } finally {
        set({ checking: false });
      }
    },

    clearError: () => set({ error: null }),
  };
});
