// 一次提交：元数据与补丁分两页（提交详情 / 差异）。

import { useEffect, useMemo, useState } from "react";
import { copyText } from "../../lib/clipboard";
import { parseDiffFiles, refsLabel, type DiffFile } from "../../lib/git";
import type { GitCommit } from "../../lib/fsTypes";
import { FileIcon } from "../common/FileIcon";
import { IconCheck, IconChevronLeft, IconChevronRight, IconCopy } from "../common/Icons";
import { WrapToggle } from "../common/WrapToggle";
import { DiffBody, LineCounts } from "./GitDiffView";

type CommitTab = "details" | "diff";

export function CommitView({
  commit,
  busy,
  wrap,
  onToggleWrap,
  onBack,
}: {
  commit: GitCommit;
  busy: boolean;
  wrap: boolean;
  onToggleWrap: () => void;
  onBack: () => void;
}) {
  const [tab, setTab] = useState<CommitTab>("details");
  const files = useMemo(() => parseDiffFiles(commit.diff), [commit.diff]);
  const totals = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const file of files) {
      added += file.added;
      removed += file.removed;
    }
    return { added, removed };
  }, [files]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2">
        <button
          type="button"
          onClick={onBack}
          className="rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink"
          aria-label="返回"
          title="返回"
        >
          <IconChevronLeft size={15} />
        </button>
        {(["details", "diff"] as const).map((id) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            aria-pressed={tab === id}
            className={`rounded-md px-2 py-1 text-[11.5px] ${
              tab === id ? "bg-panel-strong font-medium text-ink" : "text-muted hover:text-ink"
            }`}
          >
            {id === "details" ? "提交详情" : "差异"}
            {id === "diff" && totals.added + totals.removed > 0 && (
              <span className="ml-1 font-mono text-[10px]">
                <LineCounts counts={{ additions: totals.added, deletions: totals.removed }} />
              </span>
            )}
          </button>
        ))}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {tab === "diff" && <WrapToggle wrap={wrap} onToggle={onToggleWrap} />}
        </div>
      </div>
      {tab === "details" ? (
        <CommitDetails commit={commit} fileCount={files.length} totals={totals} />
      ) : (
        <div className="min-h-0 flex-1 overflow-auto bg-canvas thin-scroll">
          <CommitDiff files={files} busy={busy} wrap={wrap} />
        </div>
      )}
    </div>
  );
}

function CommitDetails({
  commit,
  fileCount,
  totals,
}: {
  commit: GitCommit;
  fileCount: number;
  totals: { added: number; removed: number };
}) {
  const [copied, setCopied] = useState("");
  const copy = async (value: string, what: string) => {
    const ok = await copyText(value);
    if (!ok) return;
    setCopied(what);
    window.setTimeout(() => setCopied(""), 1500);
  };
  const body = commitBody(commit.message, commit.subject);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 thin-scroll">
      <p className="text-[13px] font-semibold leading-relaxed text-ink">
        {commit.subject || "（无提交信息）"}
      </p>
      <dl className="mt-3 space-y-1.5 text-[11.5px]">
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">作者</dt>
          <dd className="min-w-0 flex-1 break-words text-ink-2">
            {commit.author}
            {commit.author_email && <span className="text-faint"> &lt;{commit.author_email}&gt;</span>}
          </dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">时间</dt>
          <dd className="min-w-0 flex-1 break-words font-mono text-[11px] text-ink-2">{commit.date}</dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">提交</dt>
          <dd className="flex min-w-0 flex-1 items-start gap-1">
            <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-ink-2">
              {commit.hash_full || commit.hash}
            </code>
            <button
              type="button"
              onClick={() => void copy(commit.hash_full || commit.hash, "hash")}
              className="shrink-0 rounded p-0.5 text-muted hover:bg-panel-strong hover:text-ink"
              aria-label="复制完整 ID"
              title={copied === "hash" ? "已复制" : "复制完整 ID"}
            >
              {copied === "hash" ? <IconCheck size={12} className="text-ok" /> : <IconCopy size={12} />}
            </button>
          </dd>
        </div>
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">父提交</dt>
          <dd className="flex min-w-0 flex-1 flex-wrap gap-1">
            {commit.parents.length === 0 ? (
              <span className="text-faint">—</span>
            ) : (
              commit.parents.map((parent) => (
                <code
                  key={parent}
                  className="rounded bg-panel-strong px-1 py-0.5 font-mono text-[10.5px] text-ink-2"
                  title={parent}
                >
                  {parent.slice(0, 7)}
                </code>
              ))
            )}
          </dd>
        </div>
        {commit.refs && (
          <div className="flex items-start gap-2">
            <dt className="w-14 shrink-0 text-faint">引用</dt>
            <dd className="min-w-0 flex-1 break-words text-brand">{refsLabel(commit.refs)}</dd>
          </div>
        )}
        <div className="flex items-start gap-2">
          <dt className="w-14 shrink-0 text-faint">改动</dt>
          <dd className="min-w-0 flex-1 text-ink-2">
            <span className="font-mono text-[10.5px]">
              <LineCounts counts={{ additions: totals.added, deletions: totals.removed }} />
            </span>
            <span className="ml-2 text-faint">{fileCount} 个文件</span>
          </dd>
        </div>
      </dl>
      {body && (
        <div className="mt-3 border-t border-line/70 pt-3 text-[12px] leading-relaxed text-ink-2 whitespace-pre-wrap break-words">
          {body}
        </div>
      )}
    </div>
  );
}

/** 提交正文：去掉与标题重复的首行。 */
export function commitBody(message: string, subject: string): string {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const head = (lines[0] ?? "").trim();
  const rest = head === subject.trim() ? lines.slice(1) : lines;
  return rest.join("\n").trim();
}

function CommitDiff({ files, busy, wrap }: { files: DiffFile[]; busy: boolean; wrap: boolean }) {
  const [expanded, setExpanded] = useState<Set<number>>(() => defaultExpandedFiles(files));
  useEffect(() => {
    setExpanded(defaultExpandedFiles(files));
  }, [files]);

  if (files.length === 0) {
    return (
      <p className="px-3 py-3 text-[11.5px] text-faint">
        这次提交没有文本差异（可能是空提交或只有二进制文件）。
      </p>
    );
  }

  return (
    <div className="py-1">
      {files.map((file, index) => {
        const open = expanded.has(index);
        return (
          <section key={`${file.path}:${index}`} className="border-b border-line/60 last:border-b-0">
            <button
              type="button"
              aria-expanded={open}
              onClick={() =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (next.has(index)) next.delete(index);
                  else next.add(index);
                  return next;
                })
              }
              className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left hover:bg-panel-strong"
            >
              <IconChevronRight size={13} className={`shrink-0 text-muted transition-transform ${open ? "rotate-90" : ""}`} />
              <FileIcon name={file.path || "file"} size={13} className="shrink-0" />
              <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-2" title={file.path}>
                {file.path || "（未知文件）"}
                {file.oldPath && <span className="text-faint"> ← {file.oldPath}</span>}
              </span>
              {file.tag && (
                <span className="shrink-0 rounded-full bg-panel-strong px-1.5 text-[9.5px] text-muted">
                  {file.tag === "added"
                    ? "新增"
                    : file.tag === "deleted"
                      ? "删除"
                      : file.tag === "renamed"
                        ? "改名"
                        : "二进制"}
                </span>
              )}
              <span className="shrink-0 font-mono text-[10px]">
                <LineCounts counts={{ additions: file.added, deletions: file.removed }} />
              </span>
            </button>
            {open && <DiffBody lines={file.lines} busy={busy} wrap={wrap} />}
          </section>
        );
      })}
    </div>
  );
}

const SOURCE_PATH = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|rb|php|java|kt|kts|scala|go|rs|swift|c|h|cc|cpp|cxx|hpp|cs|dart|lua|r|sh|bash|zsh|fish|sql|vue|svelte|astro|html|htm|css|scss|sass|less|json|yaml|yml|toml)$/i;
const TEST_PATH = /(^|\/)(?:__tests__|tests?|specs?|fixtures?|mocks?|snapshots?)(?:\/|$)|\.(?:test|spec)\.[^/]+$/i;
const DOC_PATH = /(^|\/)(?:docs?|documentation)(?:\/|$)|(^|\/)(?:readme|changelog|contributing|license|authors|notice)(\.[^/]*)?$/i;
const GENERATED_PATH = /(^|\/)(?:dist|build|coverage|generated|vendor|node_modules)(?:\/|$)|(^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|composer\.lock|cargo\.lock|poetry\.lock)$/i;
const DEFAULT_EXPANDED_LINE_BUDGET = 2000;

function defaultExpandedFiles(files: readonly DiffFile[]): Set<number> {
  const expanded = new Set<number>();
  let budget = 0;
  files.forEach((file, index) => {
    if (file.lines.length === 0) return;
    const path = file.path;
    const isSource = !file.tag || file.tag === "renamed";
    if (!isSource || TEST_PATH.test(path) || DOC_PATH.test(path) || GENERATED_PATH.test(path) || !SOURCE_PATH.test(path)) return;
    if (expanded.size > 0 && budget + file.lines.length > DEFAULT_EXPANDED_LINE_BUDGET) return;
    expanded.add(index);
    budget += file.lines.length;
  });
  return expanded;
}
