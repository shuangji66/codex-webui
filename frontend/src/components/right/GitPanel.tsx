// 右侧栏 Git 面板：变更分组 + diff 预览 + 提交框 + 最近提交 + 分支底栏。

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  asAddedDiff,
  groupChanges,
  parseUnifiedDiff,
  repoLabels,
  type ChangeRow,
} from "../../lib/git";
import { useGitRepo, gitIssueText, type GitIssue } from "../../store/useGitRepo";
import { useSidebarStore } from "../../store/useSidebarStore";
import { askConfirm } from "../common/SystemDialogs";
import {
  IconGitBranch,
  IconGitCommit,
  IconGitPull,
  IconGitPush,
  IconRefresh,
} from "../common/Icons";
import { ChangeGroup } from "./GitChangeGroup";
import { CommitView } from "./GitCommitView";
import { DiffView } from "./GitDiffView";
import { HistoryList } from "./GitHistoryList";
import type { FsFile } from "../../lib/fsTypes";

interface Props {
  cwd: string;
  active: boolean;
}

type Mode = "changes" | "history";

type DiffViewState =
  | { kind: "change"; title: string; subtitle: string; text: string }
  | { kind: "commit"; commit: import("../../lib/fsTypes").GitCommit };

function GitErrorBar({
  message,
  issue,
  onDismiss,
}: {
  message: string;
  issue: GitIssue | null;
  onDismiss?: (() => void) | undefined;
}) {
  const hint = issue ? gitIssueText(issue) : null;
  return (
    <div className="border-b border-line bg-danger/[0.05] px-2 py-1.5 text-[10.5px] leading-relaxed text-danger">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 break-words">{hint ?? message}</span>
        {onDismiss && (
          <button type="button" onClick={onDismiss} className="shrink-0 font-medium hover:underline">
            知道了
          </button>
        )}
      </div>
    </div>
  );
}

/** 右侧栏 Git 面板。 */
export function GitPanel({ cwd, active }: Props) {
  const {
    repos,
    repo: repoRoot,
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
  } = useGitRepo(cwd, active);

  const repoLabel = useMemo(() => repoLabels(repos), [repos]);
  const readFile = useSidebarStore((s) => s.readFile);

  const [mode, setMode] = useState<Mode>("changes");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [selected, setSelected] = useState<{ path: string; staged: boolean } | null>(null);
  const [diff, setDiff] = useState<DiffViewState | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [wrap, setWrap] = useState(true);
  const diffSeq = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const savedScroll = useRef(0);
  const pendingScroll = useRef<number | null>(null);

  useEffect(() => {
    diffSeq.current += 1;
    setMode("changes");
    setMessage("");
    setSelected(null);
    setDiff(null);
    setDiffError("");
    setDiffLoading(false);
    savedScroll.current = 0;
    pendingScroll.current = null;
  }, [cwd]);

  useEffect(() => {
    if (active && mode === "history" && !logLoaded && !logLoading && !logError) void loadLog();
  }, [active, mode, logLoaded, logLoading, logError, loadLog]);

  useEffect(() => {
    if (!active) return;
    void refreshGit();
    if (mode === "history") void loadLog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const groups = useMemo(() => groupChanges(git?.entries ?? []), [git?.entries]);
  const stagedCount = groups.staged.length;
  const totalCount = useMemo(() => {
    const paths = new Set<string>();
    for (const row of [...groups.conflicts, ...groups.staged, ...groups.unstaged]) paths.add(row.entry.path);
    return paths.size;
  }, [groups]);

  const historyBranches = useMemo<{ ref: string; name: string; remote?: boolean }[]>(
    () =>
      branches?.refs?.length
        ? branches.refs
        : (branches?.names ?? []).map((name) => ({ ref: `refs/heads/${name}`, name })),
    [branches],
  );
  const remoteNames = useMemo(
    () => new Set(historyBranches.filter((item) => item.remote).map((item) => item.name)),
    [historyBranches],
  );

  const rememberListScroll = () => {
    savedScroll.current = listRef.current?.scrollTop ?? 0;
    pendingScroll.current = savedScroll.current;
  };

  const resetListScroll = () => {
    savedScroll.current = 0;
    pendingScroll.current = 0;
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const openChange = async (row: ChangeRow, staged: boolean) => {
    const seq = diffSeq.current + 1;
    diffSeq.current = seq;
    rememberListScroll();
    setSelected({ path: row.entry.path, staged });
    setDiff(null);
    setDiffError("");
    setDiffLoading(true);
    try {
      let text = await loadDiff(row.entry.path, staged);
      if (!text && !staged && row.entry.xy === "??") {
        const file: FsFile = await readFile(row.entry.path, { cwd: repoRoot || cwd });
        text = asAddedDiff(file.content);
      }
      if (diffSeq.current !== seq) return;
      setDiff({
        kind: "change",
        title: row.entry.path,
        subtitle: staged ? "已暂存" : "工作区",
        text,
      });
    } catch (reason) {
      if (diffSeq.current !== seq) return;
      setDiffError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (diffSeq.current === seq) setDiffLoading(false);
    }
  };

  const openCommit = async (entry: { hash: string }) => {
    const seq = diffSeq.current + 1;
    diffSeq.current = seq;
    rememberListScroll();
    setDiff(null);
    setDiffError("");
    setDiffLoading(true);
    try {
      const commitDetail = await showCommit(entry.hash);
      if (diffSeq.current !== seq) return;
      setDiff({ kind: "commit", commit: commitDetail });
    } catch (reason) {
      if (diffSeq.current !== seq) return;
      setDiffError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (diffSeq.current === seq) setDiffLoading(false);
    }
  };

  const run = async (fn: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    const ok = await fn();
    setBusy(false);
    if (ok) {
      setDiff(null);
      setSelected(null);
    }
  };

  const askDiscard = async (row: ChangeRow) => {
    if (row.entry.xy === "??") return;
    const ok = await askConfirm({
      title: "丢弃工作区改动",
      message: `「${row.entry.path}」的未暂存改动会被丢弃，此操作不可撤销。`,
      danger: true,
      confirmText: "丢弃",
    });
    if (ok) void run(() => discard(row.entry.path));
  };

  const askCheckout = async (branch: string) => {
    if (!branch || branch === git?.branch) return;
    const ok = await askConfirm({
      title: "切换分支",
      message: `切换到「${branch}」？工作区未提交的改动会跟着带过去。`,
      confirmText: "切换",
    });
    if (ok) void run(() => checkout(branch));
  };

  const pullRemote = async () => {
    if (!git?.upstream || git.detached || busy) return;
    const ok = await askConfirm({
      title: "拉取远端更新？",
      message: `从「${git.upstream}」拉取并快进合并到当前分支。`,
      confirmText: "拉取",
    });
    if (ok) void run(() => pull());
  };

  const pushRemote = async (forceWithLease = false) => {
    if (!git?.branch || git.detached || busy) return;
    const branch = git.branch!;
    const target = git.upstream ?? `origin/${branch}`;
    const setUpstream = !git.upstream && !forceWithLease;
    setBusy(true);
    if (!forceWithLease) {
      const ok = await askConfirm({
        title: `推送到 ${target}？`,
        message: `将「${branch}」的本地提交推送到远端${setUpstream ? "，并建立上游跟踪" : ""}。`,
        confirmText: "推送",
      });
      if (!ok) {
        setBusy(false);
        return;
      }
    }
    const errMsg = await push(
      setUpstream ? { setUpstream: true, branch } : forceWithLease ? { branch, forceWithLease: true } : {},
    );
    setBusy(false);
    if (errMsg && !forceWithLease && /non-fast-forward|fetch first|rejected/i.test(errMsg)) {
      const okForce = await askConfirm({
        title: "强推覆盖远端？",
        message: "远端有新提交导致推送被拒。可用 --force-with-lease 强推（不覆盖他人刚推的提交）。",
        danger: true,
        confirmText: "安全强推",
      });
      if (okForce) await pushRemote(true);
    }
  };

  const syncRemote = async () => {
    if (!git?.branch || git.detached || busy) return;
    const ok = await askConfirm({
      title: "同步远端仓库？",
      message: "先拉取远端更新（仅快进），再推送本地提交。",
      confirmText: "同步",
    });
    if (ok) void run(() => sync());
  };

  const refreshAll = async () => {
    if (fetching || busy) return;
    const canFetch = Boolean(git?.upstream) && !git?.detached && repoRoot;
    if (!canFetch) {
      await refreshGit();
      if (mode === "history") void loadLog();
      return;
    }
    setFetching(true);
    try {
      await fetchAndRefresh();
    } finally {
      setFetching(false);
    }
    if (mode === "history") void loadLog();
  };

  const submit = async () => {
    const text = message.trim();
    if (!text || stagedCount === 0 || groups.conflicts.length > 0 || busy) return;
    setBusy(true);
    setCommitting(true);
    try {
      const ok = await commit(text);
      if (ok) setMessage("");
    } finally {
      setCommitting(false);
      setBusy(false);
    }
  };

  const backFromDiff = () => {
    diffSeq.current += 1;
    setDiff(null);
    setDiffError("");
    setSelected(null);
  };

  const listVisible = !diff && !diffLoading && !diffError;
  useLayoutEffect(() => {
    if (!listVisible || pendingScroll.current === null) return;
    const el = listRef.current;
    if (el) el.scrollTop = pendingScroll.current;
    pendingScroll.current = null;
  }, [listVisible]);

  const repo = git?.is_repo === true;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {repos.length > 1 && (
        <div className="thin-scroll flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-2 py-1.5">
          {repos.map((r) => (
            <button
              key={r.root}
              type="button"
              aria-pressed={r.root === repoRoot}
              onClick={() => {
                diffSeq.current += 1;
                resetListScroll();
                setDiff(null);
                setSelected(null);
                setMode("changes");
                void selectRepo(r.root);
              }}
              title={r.path ? `${r.path}${r.nested ? "（嵌套仓库）" : ""}` : "工作区根"}
              className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] ${
                r.root === repoRoot ? "bg-panel-strong font-medium text-ink" : "text-muted hover:bg-panel-strong hover:text-ink"
              }`}
            >
              {r.nested ? <span className="mr-0.5 text-faint">└</span> : null}
              {repoLabel.get(r.root) ?? r.name}
            </button>
          ))}
        </div>
      )}

      <div className="flex h-[42px] shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-2">
        <button
          type="button"
          onClick={() => {
            diffSeq.current += 1;
            resetListScroll();
            setMode("changes");
            setDiff(null);
          }}
          aria-pressed={mode === "changes" && diff?.kind !== "commit"}
          className={`shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[11.5px] ${
            mode === "changes" && diff?.kind !== "commit"
              ? "bg-panel-strong font-medium text-ink"
              : "text-muted hover:text-ink"
          }`}
        >
          变更
          {totalCount > 0 && (
            <span className="ml-1 rounded-full bg-brand/10 px-1.5 text-[10px] text-brand">{totalCount}</span>
          )}
        </button>
        <button
          type="button"
          onClick={() => {
            diffSeq.current += 1;
            resetListScroll();
            setMode("history");
            setDiff(null);
          }}
          aria-pressed={mode === "history"}
          className={`shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-[11.5px] ${
            mode === "history" ? "bg-panel-strong font-medium text-ink" : "text-muted hover:text-ink"
          }`}
        >
          历史
        </button>
        <button
          type="button"
          onClick={() => void pullRemote()}
          disabled={busy || !git?.upstream || git?.detached || groups.conflicts.length > 0}
          className="ml-auto shrink-0 rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-35"
          aria-label="拉取"
          title={!git?.upstream ? "没有上游分支，无法拉取" : "拉取"}
        >
          <IconGitPull size={14} />
        </button>
        <button
          type="button"
          onClick={() => void pushRemote(false)}
          disabled={busy || !git?.branch || git?.detached}
          className="shrink-0 rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-35"
          aria-label="推送到远端"
          title={git?.detached ? "分离 HEAD 不能推送" : git?.upstream ? `推送 ${git.branch} → ${git.upstream}` : "推送分支到 origin 并建立跟踪"}
        >
          <IconGitPush size={14} />
        </button>
        <button
          type="button"
          onClick={() => void refreshAll()}
          disabled={fetching || busy}
          className="shrink-0 rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-50"
          aria-label="刷新 Git 状态"
          title={fetching ? "正在从远端获取…" : "刷新"}
        >
          <IconRefresh size={14} className={gitLoading || fetching ? "opacity-50" : ""} />
        </button>
      </div>

      {(gitError || actionError) && (
        <GitErrorBar
          message={gitError || actionError}
          issue={gitError ? gitIssue : actionIssue}
          onDismiss={gitError ? undefined : clearActionError}
        />
      )}

      {diff || diffLoading || diffError ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {diffLoading && <p className="px-3 py-3 text-[11.5px] text-faint">读取差异…</p>}
          {diffError && (
            <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
              {diffError}
            </div>
          )}
          {diff && !diffLoading && (
            diff.kind === "commit" ? (
              <CommitView
                key={diff.commit.hash_full || diff.commit.hash}
                commit={diff.commit}
                busy={busy}
                wrap={wrap}
                onToggleWrap={() => setWrap((v) => !v)}
                onBack={backFromDiff}
              />
            ) : (
              <DiffView
                title={diff.title}
                subtitle={diff.subtitle}
                lines={parseUnifiedDiff(diff.text)}
                busy={busy}
                wrap={wrap}
                onToggleWrap={() => setWrap((v) => !v)}
                onBack={backFromDiff}
              />
            )
          )}
          {!diff && !diffLoading && diffError && (
            <button
              type="button"
              onClick={backFromDiff}
              className="mx-3 mt-2 self-start rounded-md border border-line-strong px-2 py-1 text-[11px] text-ink hover:bg-panel-strong"
            >
              返回
            </button>
          )}
        </div>
      ) : (
        <>
          {mode === "changes" && repo && (
            <div className="shrink-0 border-b border-line p-2">
              <textarea
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void submit();
                  }
                }}
                rows={3}
                placeholder="提交信息（Ctrl/⌘ + Enter 提交）"
                className="w-full resize-y rounded-lg border border-line-strong bg-canvas px-2 py-1.5 font-mono text-[11.5px] leading-relaxed text-ink outline-none placeholder:text-faint focus:border-brand/60"
              />
              <div className="mt-1.5 flex items-center gap-2">
                <span className="min-w-0 truncate text-[10px] text-faint">
                  {groups.conflicts.length > 0
                    ? "先解决合并冲突"
                    : stagedCount > 0
                      ? `${stagedCount} 个文件已暂存`
                      : "暂存文件后才能提交"}
                </span>
                <button
                  type="button"
                  onClick={() => void submit()}
                  disabled={busy || !message.trim() || stagedCount === 0 || groups.conflicts.length > 0}
                  className="ml-auto shrink-0 rounded-lg bg-ink px-3 py-1.5 text-[11.5px] font-medium text-canvas hover:opacity-90 disabled:opacity-35"
                >
                  {committing ? "提交中…" : "提交"}
                </button>
              </div>
            </div>
          )}

          {repo && mode === "history" && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-line px-2 py-1.5">
              <IconGitBranch size={12} className="shrink-0 text-muted" />
              <select
                value={logBranch}
                onChange={(e) => setLogBranch(e.target.value)}
                aria-label="查看分支历史"
                className="min-w-0 flex-1 bg-transparent text-[11.5px] text-ink outline-none"
              >
                <option value="">所有分支</option>
                {historyBranches.map((item) => (
                  <option key={item.ref} value={item.ref}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto thin-scroll">
            {!git && gitLoading && <p className="px-3 py-3 text-[11.5px] text-faint">读取 Git 状态…</p>}
            {git && !repo && (
              <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-panel-strong text-muted">
                  <IconGitBranch size={20} />
                </span>
                <p className="text-[12.5px] font-medium text-ink">不是 Git 仓库</p>
                <p className="text-[11px] leading-relaxed text-muted">在终端里执行 git init 后，点右上角刷新。</p>
              </div>
            )}
            {repo && mode === "changes" && (
              <>
                {totalCount === 0 && (
                  <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                    <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-panel-strong text-ok">
                      <IconGitCommit size={20} />
                    </span>
                    <p className="text-[11px] text-muted">没有未提交的改动。</p>
                  </div>
                )}
                {groups.conflicts.length > 0 && (
                  <ChangeGroup
                    title="合并冲突"
                    rows={groups.conflicts}
                    side="conflict"
                    busy={busy}
                    active={selected}
                    onOpen={(row) => void openChange(row, false)}
                  />
                )}
                {groups.staged.length > 0 && (
                  <ChangeGroup
                    title="已暂存"
                    rows={groups.staged}
                    side="staged"
                    busy={busy}
                    active={selected}
                    onOpen={(row) => void openChange(row, true)}
                    onUnstageAll={() => void run(() => unstage())}
                  />
                )}
                {groups.unstaged.length > 0 && (
                  <ChangeGroup
                    title="更改"
                    rows={groups.unstaged}
                    side="unstaged"
                    busy={busy}
                    active={selected}
                    onOpen={(row) => void openChange(row, false)}
                    onStage={(path) => void run(() => stage(path))}
                    onDiscard={askDiscard}
                    onStageAll={groups.conflicts.length === 0 ? () => void run(() => stage()) : undefined}
                  />
                )}
                {git?.truncated && (
                  <p className="px-3 py-2 text-[10.5px] text-warn">改动过多，仅显示前 2000 条。</p>
                )}
              </>
            )}
            {repo && mode === "history" && (
              <HistoryList
                entries={log}
                loading={logLoading}
                hasMore={logHasMore}
                error={logError}
                remotes={remoteNames}
                onLoadMore={() => void loadMoreLog()}
                onOpen={(entry) => void openCommit(entry)}
              />
            )}
          </div>
        </>
      )}

      {repo && !diff && (
        <div className="shrink-0 border-t border-line px-2 py-1.5">
          <div className="flex items-center gap-1.5">
            <IconGitBranch size={13} className="shrink-0 text-muted" />
            <select
              value={git?.branch ?? ""}
              disabled={busy || !branches || branches.names.length === 0}
              onChange={(e) => void askCheckout(e.target.value)}
              aria-label="切换分支"
              className="min-w-0 max-w-[12rem] bg-transparent text-[11.5px] text-ink outline-none disabled:opacity-50"
            >
              {git?.detached && <option value="">分离 HEAD</option>}
              {(branches?.names ?? (git?.branch ? [git.branch] : [])).map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            {git?.upstream && !git?.detached && (
              <span
                className="ml-auto shrink-0 font-mono text-[10px] text-faint"
                title={`相对 ${git.upstream}`}
              >
                <span className={git.ahead ? "text-ink-2" : undefined}>↑{git.ahead ?? 0}</span>{" "}
                <span className={git.behind ? "text-warn" : undefined}>↓{git.behind ?? 0}</span>
              </span>
            )}
            <button
              type="button"
              onClick={() => void syncRemote()}
              disabled={busy || !git?.branch || git?.detached}
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40 ${
                git?.upstream && !git?.detached ? "" : "ml-auto"
              }`}
              title="同步：先 pull --ff-only 拉取，再 push 推送本地提交"
            >
              同步
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
