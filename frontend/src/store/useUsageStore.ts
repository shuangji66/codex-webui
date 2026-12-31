// 「用量」页的数据层：/api/usage 的读写都收敛在这里（对齐 ccweb 的 useUsageStore）。
//
// 与 ccweb 同一形态：组件不直接 fetch，页面的 loading / error 都由这个 store 管。
// **不做轮询**——用量是离线统计（后端每 15 分钟扫一次 rollout），页面打开时拉一次，
// 用户点「刷新」再扫一次就够。

import { create } from "zustand";
import { apiFetch, errText } from "../lib/api";

/** 一组 token 用量（字段名与后端 `usagestat.Usage` 的 JSON 一致）。 */
export interface UsageTotals {
  /** 未命中缓存的输入侧（input_tokens - cached - cache_write）。 */
  in: number;
  /** 缓存读取（cached_input_tokens）。 */
  cr: number;
  /** 缓存写入（cache_write_input_tokens）。 */
  cw: number;
  out: number;
  /** 思考 token（是 out 的子集，不是额外消耗）。 */
  think?: number;
  /** 计入的请求数（按 response_id 去重之后）。 */
  req: number;
}

export interface UsageModelRow {
  model: string;
  usage: UsageTotals;
}

export interface UsageHourRow {
  /** UTC 整点键 `20260101T02`。 */
  hour: string;
  model?: string;
  usage: UsageTotals;
}

export interface UsageScanStatus {
  at?: string;
  files?: number;
  messages?: number;
  running?: boolean;
  error?: string;
}

export interface UsagePayload {
  from: string;
  to: string;
  enabled: boolean;
  total: UsageTotals;
  models: UsageModelRow[] | null;
  hours?: UsageHourRow[] | null;
  earliest?: string;
  scan: UsageScanStatus;
}

export interface UsageSettings {
  enabled: boolean;
  tracking_since?: string;
  scan: UsageScanStatus;
}

/** 输入侧合计（含缓存读写）——「消耗」的口径。 */
export function inputOf(u: UsageTotals | undefined): number {
  if (!u) return 0;
  return (u.in ?? 0) + (u.cr ?? 0) + (u.cw ?? 0);
}

/** 输入侧 + 输出。 */
export function totalOf(u: UsageTotals | undefined): number {
  return inputOf(u) + (u?.out ?? 0);
}

/** 缓存命中率（cached / 输入侧）。 */
export function usageCacheHit(u: UsageTotals | undefined): number | undefined {
  if (!u) return undefined;
  const total = inputOf(u);
  if (total <= 0) return undefined;
  return (u.cr ?? 0) / total;
}

interface UsageState {
  data: UsagePayload | null;
  settings: UsageSettings | null;
  loading: boolean;
  error: string | null;

  load: (query: { from: number; to: number; groupHour?: boolean }) => Promise<void>;
  loadSettings: () => Promise<void>;
  setEnabled: (on: boolean) => Promise<boolean>;
  rescan: () => Promise<void>;
  /** 等后台扫描跑完（轮询 scan.running）。 */
  waitForScan: (timeoutMs?: number) => Promise<void>;
  setError: (msg: string | null) => void;
}

export const useUsageStore = create<UsageState>((set) => ({
  data: null,
  settings: null,
  loading: false,
  error: null,

  load: async ({ from, to, groupHour }) => {
    set({ loading: true });
    try {
      const q = new URLSearchParams({
        from: String(Math.floor(from)),
        to: String(Math.floor(to)),
      });
      if (groupHour) q.set("group", "hour");
      const data = await apiFetch<UsagePayload>(`/api/usage?${q.toString()}`);
      set({ data: { ...data, models: Array.isArray(data.models) ? data.models : [] }, error: null });
    } catch (e) {
      set({ error: errText(e) });
    } finally {
      set({ loading: false });
    }
  },

  loadSettings: async () => {
    try {
      const settings = await apiFetch<UsageSettings>("/api/usage/settings");
      set({ settings });
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  setEnabled: async (on) => {
    try {
      const settings = await apiFetch<UsageSettings>("/api/usage/settings", {
        method: "POST",
        body: JSON.stringify({ enabled: on }),
      });
      set({ settings, error: null });
      return true;
    } catch (e) {
      set({ error: errText(e) });
      return false;
    }
  },

  rescan: async () => {
    try {
      const scan = await apiFetch<UsageScanStatus>("/api/usage/rescan", { method: "POST" });
      set((s) => (s.settings ? { settings: { ...s.settings, scan }, error: null } : { error: null }));
    } catch (e) {
      set({ error: errText(e) });
    }
  },

  /**
   * 等后台扫描跑完（轮询 `/api/usage/settings` 的 `scan.running`）。
   *
   * 必须等：`/api/usage/rescan` 只是把任务丢进 goroutine 就返回（running: true），
   * 不等的话前端立刻重查读到的是扫描前的账本。超时兜底 60 秒。
   */
  waitForScan: async (timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    await new Promise((r) => setTimeout(r, 150));
    while (Date.now() < deadline) {
      const settings = await apiFetch<UsageSettings>("/api/usage/settings").catch(() => null);
      if (!settings) return;
      set({ settings });
      if (!settings.scan.running) return;
      await new Promise((r) => setTimeout(r, 400));
    }
  },

  setError: (msg) => set({ error: msg }),
}));
