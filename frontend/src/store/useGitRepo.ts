// 一个 Git 面板实例自己的状态与动作。
//
// 右侧栏分栏后可以同时开两个 Git 面板，它们要能各看一个仓库：仓库选择、状态、
// 分支、历史都必须按实例隔离。共享的只剩「工作区里扫到哪些仓库」这份只读列表。

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiFetch, errText } from "../lib/api";
import { pickRepo, type RepoRef } from "../lib/git";
import type {
  GitBranches,
  GitCommit,
  GitLogEntry,
  GitLogPage,
  GitStatus,
} from "../lib/fsTypes";
import { useSidebarStore } from "./useSidebarStore";

const LOG_PAGE = 60;

export interface GitIssue {
  kind: string;
  path?: string;
  detail?: string;
}

function errorIssue(reason: unknown): GitIssue | null {
  if (!(reason instanceof ApiError)) return null;
  const body = reason.body;
  if (!body || typeof body !== "object") return null;
  const raw = (body as Record<string, unknown>).issue;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kind !== "string" || !obj.kind) return null;
  return {
    kind: obj.kind,
    path: typeof obj.path === "string" ? obj.path : undefined,
    detail: typeof obj.detail === "string" ? obj.detail : undefined,
  };
}

/** 把后端分类过的 git 故障翻成人话；认不出时返回 null（落到原文）。 */
export function gitIssueText(issue: GitIssue): string | null {
  switch (issue.kind) {
    case "dubious":
      return "这个仓库属于另一个系统用户，Git 出于安全拒绝操作。在终端里执行 git config --global --add safe.directory <路径> 把它加入可信目录。";
    case "not_repo":
      return "这个目录不在 Git 仓库里。";
    case "index_lock":
      return "仓库里有一份上次中断留下的锁文件（index.lock），先删掉它再试。";
    default:
      return null;
  }
}

async function postGit(path: string, body: Record<string, unknown>): Promise<void> {
  await apiFetch(path, { method: "POST", body: JSON.stringify(body) });
}

export interface GitRepoState {
  repos: RepoRef[];
  repo: string;
  git: GitStatus | null;
  gitLoading: boolean;
  gitError: string;
  gitIssue: GitIssue | null;
  branches: GitBranches | null;
  log: GitLogEntry[];
  logBranch: string;
  logHasMore: boolean;
  logLoading: boolean;
  logError: string;
  logLoaded: boolean;
  actionError: string;
  actionIssue: GitIssue | null;

  selectRepo: (root: string) => void;
  refreshGit: (force?: boolean) => Promise<GitStatus | null>;
  fetchAndRefresh: () => Promise<boolean>;
  loadBranches: () => Promise<void>;
  loadLog: () => Promise<void>;
  loadMoreLog: () => Promise<void>;
  setLogBranch: (ref: string) => void;
  loadDiff: (path: string, staged: boolean) => Promise<string>;
  showCommit: (hash: string) => Promise<GitCommit>;
  stage: (path?: string) => Promise<boolean>;
  unstage: (path?: string) => Promise<boolean>;
  discard: (path: string) => Promise<boolean>;
  commit: (message: string) => Promise<boolean>;
  checkout: (branch: string) => Promise<boolean>;
  pull: () => Promise<boolean>;
  push: (opts?: { branch?: string; remote?: string; setUpstream?: boolean; forceWithLease?: boolean }) => Promise<string | null>;
  sync: () => Promise<boolean>;
  clearActionError: () => void;
}

/**
 * 绑一个 Git 面板实例到它自己的仓库状态。
 *
 * `active` 只在面板真的可见时为真：不可见时不轮询，但数据保留着。
 */
export function useGitRepo(cwd: string, active: boolean, pinnedRepo = ""): GitRepoState {
  const repos = useSidebarStore((s) => s.repos);
  const cwdRepo = useSidebarStore((s) => s.cwdRepo);

  const [repo, setRepo] = useState(() => (cwd ? pickRepo(repos, "", cwd, cwdRepo) : ""));
  const [git, setGit] = useState<GitStatus | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState("");
  const [gitIssue, setGitIssue] = useState<GitIssue | null>(null);
  const [branches, setBranches] = useState<GitBranches | null>(null);
  const [log, setLog] = useState<GitLogEntry[]>([]);
  const [logBranch, setLogBranchState] = useState("");
  const [logHasMore, setLogHasMore] = useState(false);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState("");
  const [logLoaded, setLogLoaded] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionIssue, setActionIssue] = useState<GitIssue | null>(null);

  const repoRef = useRef(repo);
  repoRef.current = repo;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const epochRef = useRef(0);
  const statusSeq = useRef(0);
  const statusInFlight = useRef<{ key: string; promise: Promise<GitStatus | null> } | null>(null);
  const logInFlight = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const logSeq = useRef(0);
  const logAppending = useRef(false);
  const logRef = useRef(log);
  logRef.current = log;
  const logBranchRef = useRef(logBranch);
  logBranchRef.current = logBranch;
  const logHasMoreRef = useRef(logHasMore);
  logHasMoreRef.current = logHasMore;

  const target = useCallback(() => repoRef.current || cwdRef.current, []);

  useEffect(() => {
    if (pinnedRepo) {
      setRepo(pinnedRepo);
      return;
    }
    if (!cwd) {
      setRepo("");
      return;
    }
    setRepo((current) => {
      const next = pickRepo(repos, current, cwd, cwdRepo);
      return next === current ? current : next;
    });
  }, [cwd, repos, cwdRepo, pinnedRepo]);

  const refreshGit = useCallback(async (force = false): Promise<GitStatus | null> => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return null;
    const key = `${at}:${dir}`;
    if (!force && statusInFlight.current?.key === key) return statusInFlight.current.promise;
    const seq = ++statusSeq.current;
    setGitLoading(true);
    setGitError("");
    setGitIssue(null);
    const slot: { key: string; promise: Promise<GitStatus | null> } = {
      key,
      promise: Promise.resolve(null),
    };
    const promise = (async (): Promise<GitStatus | null> => {
      try {
        const query = new URLSearchParams({ cwd: dir });
        const status = await apiFetch<GitStatus>(`/api/git/status?${query.toString()}`);
        if (seq !== statusSeq.current || epochRef.current !== at || target() !== dir) return null;
        setGit(status);
        setGitLoading(false);
        return status;
      } catch (reason) {
        if (seq !== statusSeq.current || epochRef.current !== at || target() !== dir) return null;
        setGitLoading(false);
        setGitError(errText(reason));
        setGitIssue(errorIssue(reason));
        return null;
      } finally {
        if (statusInFlight.current === slot) statusInFlight.current = null;
      }
    })();
    slot.promise = promise;
    statusInFlight.current = slot;
    return promise;
  }, [target]);

  const fetchAndRefresh = useCallback(async (): Promise<boolean> => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return false;
    let ok = true;
    try {
      await postGit("/api/git/fetch", { cwd: dir });
      if (epochRef.current !== at || target() !== dir) return false;
      setActionError("");
      setActionIssue(null);
    } catch (reason) {
      ok = false;
      if (epochRef.current !== at || target() !== dir) return false;
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
    }
    await refreshGit(true);
    return ok;
  }, [refreshGit, target]);

  const loadBranches = useCallback(async () => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return;
    try {
      const query = new URLSearchParams({ cwd: dir });
      const next = await apiFetch<GitBranches>(`/api/git/branches?${query.toString()}`);
      if (epochRef.current !== at || target() !== dir) return;
      setBranches(next);
    } catch {
      // 分支下拉是辅助信息；失败时不覆盖面板的主错误。
    }
  }, [target]);

  const fetchLogPage = useCallback(async (skip: number, seq: number): Promise<GitLogPage | null> => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) return null;
    const query = new URLSearchParams({ cwd: dir, count: String(LOG_PAGE), skip: String(skip) });
    const branch = logBranchRef.current;
    if (branch) query.set("branch", branch);
    const payload = await apiFetch<GitLogPage>(`/api/git/log?${query.toString()}`);
    if (seq !== logSeq.current || epochRef.current !== at || target() !== dir) return null;
    return payload;
  }, [target]);

  const loadLog = useCallback(async () => {
    const dir = target();
    if (!dir) return;
    const key = `${epochRef.current}:${dir}:${logBranchRef.current}`;
    if (logInFlight.current?.key === key) return logInFlight.current.promise;
    const seq = ++logSeq.current;
    setLogLoading(true);
    setLogError("");
    const slot: { key: string; promise: Promise<void> } = { key, promise: Promise.resolve() };
    const promise = (async () => {
      try {
        const payload = await fetchLogPage(0, seq);
        if (payload === null) return;
        setLog(payload.entries ?? []);
        setLogHasMore(Boolean(payload.has_more));
        setLogLoading(false);
        setLogError("");
        setLogLoaded(true);
      } catch (reason) {
        if (seq !== logSeq.current) return;
        const message = errText(reason);
        setLogLoading(false);
        setLogError(message);
        setLogLoaded(true);
        const issue = errorIssue(reason);
        if (issue?.kind !== "not_repo") {
          setActionError(message);
          setActionIssue(issue);
        }
      } finally {
        if (logInFlight.current === slot) logInFlight.current = null;
      }
    })();
    slot.promise = promise;
    logInFlight.current = slot;
    return promise;
  }, [fetchLogPage, target]);

  const loadMoreLog = useCallback(async () => {
    const dir = target();
    if (!dir || logAppending.current || !logHasMoreRef.current || logRef.current.length === 0) return;
    logAppending.current = true;
    const seq = logSeq.current;
    setLogLoading(true);
    setLogError("");
    try {
      const payload = await fetchLogPage(logRef.current.length, seq);
      if (payload === null) return;
      const seen = new Set(logRef.current.map((entry) => entry.hash_full || entry.hash));
      const extra = (payload.entries ?? []).filter((entry) => !seen.has(entry.hash_full || entry.hash));
      if (extra.length > 0) setLog((prev) => [...prev, ...extra]);
      setLogHasMore(Boolean(payload.has_more));
    } catch (reason) {
      if (seq !== logSeq.current) return;
      setLogError(errText(reason));
    } finally {
      logAppending.current = false;
      if (seq === logSeq.current) setLogLoading(false);
    }
  }, [fetchLogPage, target]);

  const setLogBranch = useCallback((ref: string) => {
    if (ref === logBranchRef.current) return;
    logSeq.current += 1;
    logAppending.current = false;
    logBranchRef.current = ref;
    logInFlight.current = null;
    setLogBranchState(ref);
    setLog([]);
    setLogHasMore(false);
    setLogLoading(false);
    setLogError("");
    setLogLoaded(false);
  }, []);

  // 换仓库 / 换工作区：清掉上一份数据，再按新目标拉一次状态与分支。
  useEffect(() => {
    epochRef.current += 1;
    logSeq.current += 1;
    logAppending.current = false;
    logBranchRef.current = "";
    logHasMoreRef.current = false;
    logInFlight.current = null;
    setGit(null);
    setGitLoading(false);
    setGitError("");
    setBranches(null);
    setLog([]);
    setLogBranchState("");
    setLogHasMore(false);
    setLogLoading(false);
    setLogError("");
    setLogLoaded(false);
    setActionError("");
    setActionIssue(null);
    if (!cwd) return;
    void refreshGit();
    void loadBranches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd, repo]);

  // 可见时定时刷新（没有 git.watch 推送，用 5 秒轮询兜底）。
  useEffect(() => {
    if (!active || !cwd) return;
    const timer = window.setInterval(() => {
      void refreshGit();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [active, cwd, refreshGit]);

  const selectRepo = useCallback((root: string) => {
    if (root === repoRef.current) return;
    setRepo(root);
  }, []);

  const loadDiff = useCallback(async (path: string, staged: boolean) => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd: dir, path, staged: staged ? "1" : "0" });
    const payload = await apiFetch<{ diff: string }>(`/api/git/diff?${query.toString()}`);
    if (epochRef.current !== at || target() !== dir) throw new Error("工作区已切换");
    return payload.diff ?? "";
  }, [target]);

  const showCommit = useCallback(async (hash: string) => {
    const at = epochRef.current;
    const dir = target();
    if (!dir) throw new Error("未选择工作区");
    const query = new URLSearchParams({ cwd: dir, hash });
    const payload = await apiFetch<GitCommit>(`/api/git/show?${query.toString()}`);
    if (epochRef.current !== at || target() !== dir) throw new Error("工作区已切换");
    return { ...payload, diff: payload.diff ?? "", parents: payload.parents ?? [] };
  }, [target]);

  const stage = useCallback(async (path?: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/stage", { cwd: dir, ...(path !== undefined ? { path } : {}) });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [refreshGit, target]);

  const unstage = useCallback(async (path?: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/unstage", { cwd: dir, ...(path !== undefined ? { path } : {}) });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [refreshGit, target]);

  const discard = useCallback(async (path: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/discard", { cwd: dir, path });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [refreshGit, target]);

  const commit = useCallback(async (message: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/commit", { cwd: dir, message });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      await loadLog();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [loadLog, refreshGit, target]);

  const checkout = useCallback(async (branch: string) => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/checkout", { cwd: dir, branch });
      setActionError("");
      setActionIssue(null);
      await refreshGit();
      await loadBranches();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      return false;
    }
  }, [loadBranches, refreshGit, target]);

  const refreshAfterRemote = useCallback(async () => {
    await refreshGit(true);
    await loadBranches();
    await loadLog();
  }, [loadBranches, loadLog, refreshGit]);

  const push = useCallback(async (opts?: { branch?: string; remote?: string; setUpstream?: boolean; forceWithLease?: boolean }): Promise<string | null> => {
    const dir = target();
    if (!dir) return "无仓库目录";
    try {
      await postGit("/api/git/push", {
        cwd: dir,
        branch: opts?.branch ?? "",
        remote: opts?.remote ?? "",
        set_upstream: opts?.setUpstream ?? false,
        force_with_lease: opts?.forceWithLease ?? false,
      });
      setActionError("");
      setActionIssue(null);
      await refreshAfterRemote();
      return null;
    } catch (reason) {
      const msg = errText(reason);
      setActionError(msg);
      setActionIssue(errorIssue(reason));
      await refreshGit(true);
      return msg;
    }
  }, [refreshAfterRemote, refreshGit, target]);

  const sync = useCallback(async () => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/sync", { cwd: dir });
      setActionError("");
      setActionIssue(null);
      await refreshAfterRemote();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      await refreshGit(true);
      return false;
    }
  }, [refreshAfterRemote, refreshGit, target]);

  const pull = useCallback(async () => {
    const dir = target();
    if (!dir) return false;
    try {
      await postGit("/api/git/pull", { cwd: dir });
      setActionError("");
      setActionIssue(null);
      await refreshGit(true);
      await loadBranches();
      await loadLog();
      return true;
    } catch (reason) {
      setActionError(errText(reason));
      setActionIssue(errorIssue(reason));
      await refreshGit(true);
      return false;
    }
  }, [loadBranches, loadLog, refreshGit, target]);

  const clearActionError = useCallback(() => {
    setActionError("");
    setActionIssue(null);
  }, []);

  return {
    repos,
    repo,
    git,
    gitLoading,
    gitError,
    gitIssue,
    branches,
    log,
    logBranch,
    logHasMore,
    logLoading,
    logError,
    logLoaded,
    actionError,
    actionIssue,
    selectRepo,
    refreshGit,
    fetchAndRefresh,
    loadBranches,
    loadLog,
    loadMoreLog,
    setLogBranch,
    loadDiff,
    showCommit,
    stage,
    unstage,
    discard,
    commit,
    checkout,
    pull,
    push,
    sync,
    clearActionError,
  };
}
