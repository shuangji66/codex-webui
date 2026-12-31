// 右侧栏的数据层：文件树（按目录懒加载）、Git 仓库列表与文件预览。
//
// 组件不直接 fetch；所有请求都收敛在这里。切工作区时用一个 epoch 丢弃
// 旧请求的迟到响应，避免 A 目录的树覆盖 B 目录。

import { create } from "zustand";
import { apiFetch, errText } from "../lib/api";
import type { FsEntry, FsFile, FsListing, GitRepo } from "../lib/fsTypes";

interface SidebarState {
  cwd: string;
  /** 相对目录路径 → 直接子项；"" 是根。 */
  levels: Record<string, FsEntry[]>;
  loading: Record<string, boolean>;
  truncated: Record<string, boolean>;
  errors: Record<string, string>;
  hidden: boolean;

  /** 工作区里扫到的 Git 仓库（含工作区根本身）。 */
  repos: GitRepo[];
  /** `/api/git/repos` 算出的「cwd 所在仓库」。 */
  cwdRepo: string;

  setCwd: (cwd: string) => Promise<void>;
  setHidden: (hidden: boolean) => Promise<void>;
  loadDir: (path: string, force?: boolean) => Promise<void>;
  reloadTree: () => Promise<void>;
  readFile: (path: string, opts?: { cwd?: string }) => Promise<FsFile>;
  searchFiles: (
    query: string,
    opts?: { signal?: AbortSignal; cwd?: string; hidden?: boolean; limit?: number },
  ) => Promise<FsListing>;
  loadRepos: () => Promise<void>;
}

/** 切 cwd 时递增；迟到的响应发现 epoch 变了就直接丢弃。 */
let epoch = 0;
/** 刷新/隐藏开关时递增；只用于丢弃过期的目录树响应。 */
let treeEpoch = 0;

export const useSidebarStore = create<SidebarState>((set, get) => ({
  cwd: "",
  levels: {},
  loading: {},
  truncated: {},
  errors: {},
  hidden: false,

  repos: [],
  cwdRepo: "",

  setCwd: async (cwd) => {
    if (!cwd) {
      epoch += 1;
      treeEpoch += 1;
      set({ cwd: "", levels: {}, loading: {}, truncated: {}, errors: {}, repos: [], cwdRepo: "" });
      return;
    }
    if (cwd === get().cwd) {
      await get().reloadTree();
      await get().loadRepos();
      return;
    }
    epoch += 1;
    treeEpoch += 1;
    set({ cwd, levels: {}, loading: {}, truncated: {}, errors: {}, repos: [], cwdRepo: "" });
    await get().loadDir("");
    await get().loadRepos();
  },

  loadRepos: async () => {
    const cwd = get().cwd;
    if (!cwd) return;
    const at = epoch;
    try {
      const query = new URLSearchParams({ cwd });
      const payload = await apiFetch<{ repos: GitRepo[]; cwd_repo?: string }>(
        `/api/git/repos?${query.toString()}`,
      );
      if (at !== epoch || get().cwd !== cwd) return;
      set({ repos: payload.repos ?? [], cwdRepo: payload.cwd_repo ?? "" });
    } catch {
      if (at !== epoch || get().cwd !== cwd) return;
      set({ repos: [], cwdRepo: "" });
    }
  },

  setHidden: async (hidden) => {
    treeEpoch += 1;
    set({ hidden, levels: {}, loading: {}, truncated: {}, errors: {} });
    if (get().cwd) await get().loadDir("");
  },

  loadDir: async (path, force = false) => {
    const { cwd, levels, loading } = get();
    if (!cwd) return;
    if (!force && levels[path] !== undefined) return;
    if (loading[path]) return;
    const at = epoch;
    const treeAt = treeEpoch;
    set((s) => ({ loading: { ...s.loading, [path]: true } }));
    try {
      const query = new URLSearchParams({ cwd, path, hidden: get().hidden ? "1" : "0" });
      const listing = await apiFetch<FsListing>(`/api/fs/tree?${query.toString()}`);
      if (at !== epoch || treeAt !== treeEpoch || get().cwd !== cwd) return;
      set((s) => {
        const errors = { ...s.errors };
        delete errors[path];
        return {
          levels: { ...s.levels, [path]: listing.entries ?? [] },
          truncated: { ...s.truncated, [path]: Boolean(listing.truncated) },
          loading: { ...s.loading, [path]: false },
          errors,
        };
      });
    } catch (reason) {
      if (at !== epoch || treeAt !== treeEpoch || get().cwd !== cwd) return;
      set((s) => ({
        loading: { ...s.loading, [path]: false },
        errors: { ...s.errors, [path]: errText(reason) },
      }));
    }
  },

  reloadTree: async () => {
    treeEpoch += 1;
    const paths = [...new Set([...Object.keys(get().levels), ""])];
    set({ loading: {}, errors: {} });
    await Promise.all(paths.map((path) => get().loadDir(path, true)));
  },

  readFile: async (path, opts) => {
    const cwd = opts?.cwd ?? get().cwd;
    if (!cwd) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd, path });
    return apiFetch<FsFile>(`/api/fs/file?${query.toString()}`);
  },

  searchFiles: async (query, opts) => {
    const cwd = opts?.cwd ?? get().cwd;
    if (!cwd) throw new Error("未选择工作区");
    const params = new URLSearchParams({ cwd, q: query, hidden: (opts?.hidden ?? get().hidden) ? "1" : "0" });
    if (opts?.limit) params.set("limit", String(opts.limit));
    return apiFetch<FsListing>(`/api/fs/search?${params.toString()}`, { signal: opts?.signal });
  },
}));
