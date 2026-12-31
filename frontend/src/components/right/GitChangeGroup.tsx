// Git 变更分组（合并冲突 / 已暂存 / 更改），每组可折叠，行内带暂存 / 取消暂存 / 丢弃。

import { useState } from "react";
import type { ChangeRow } from "../../lib/git";
import { FileIcon } from "../common/FileIcon";
import { IconMinus, IconPlus, IconTrash } from "../common/Icons";
import { LineCounts, TONE_CLASS } from "./GitDiffView";

interface GroupProps {
  title: string;
  rows: ChangeRow[];
  side: "conflict" | "staged" | "unstaged";
  busy: boolean;
  active: { path: string; staged: boolean } | null;
  onOpen: (row: ChangeRow) => void;
  onStage?: (path: string) => void;
  onUnstage?: (path: string) => void;
  onDiscard?: (row: ChangeRow) => void;
  onStageAll?: () => void;
  onUnstageAll?: () => void;
}

export function ChangeGroup({
  title,
  rows,
  side,
  busy,
  active,
  onOpen,
  onStage,
  onUnstage,
  onDiscard,
  onStageAll,
  onUnstageAll,
}: GroupProps) {
  const [open, setOpen] = useState(true);
  const additions = rows.reduce(
    (n, row) => n + (side === "staged" ? row.entry.staged?.additions ?? 0 : row.entry.unstaged?.additions ?? 0),
    0,
  );
  const deletions = rows.reduce(
    (n, row) => n + (side === "staged" ? row.entry.staged?.deletions ?? 0 : row.entry.unstaged?.deletions ?? 0),
    0,
  );

  return (
    <section className="border-b border-line/70">
      <div className="sticky top-0 z-10 flex items-center gap-1 bg-canvas/95 px-2 py-1.5 backdrop-blur">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-expanded={open}
        >
          <span className="min-w-0 truncate text-[11px] font-semibold uppercase tracking-wide text-muted">
            {title}
          </span>
          <span className="shrink-0 rounded-full bg-panel-strong px-1.5 text-[10px] text-muted">
            {rows.length}
          </span>
          {side !== "conflict" && (additions > 0 || deletions > 0) && (
            <span className="shrink-0 font-mono text-[9.5px]">
              <LineCounts counts={{ additions, deletions }} />
            </span>
          )}
        </button>
        {side === "staged" && onUnstageAll && (
          <button
            type="button"
            disabled={busy}
            onClick={onUnstageAll}
            className="rounded p-1 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40"
            aria-label="全部取消暂存"
            title="全部取消暂存"
          >
            <IconMinus size={13} />
          </button>
        )}
        {side === "unstaged" && onStageAll && (
          <button
            type="button"
            disabled={busy}
            onClick={onStageAll}
            className="rounded p-1 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40"
            aria-label="全部暂存"
            title="全部暂存"
          >
            <IconPlus size={13} />
          </button>
        )}
      </div>
      {open && (
        <div className="pb-1">
          {rows.map((row) => {
            const counts = side === "staged" ? row.entry.staged : row.entry.unstaged;
            const isActive = active?.path === row.entry.path && active?.staged === (side === "staged");
            const dir = row.entry.path.includes("/")
              ? row.entry.path.slice(0, row.entry.path.lastIndexOf("/") + 1)
              : "";
            const name = dir ? row.entry.path.slice(dir.length) : row.entry.path;
            return (
              <div
                key={`${side}:${row.entry.path}`}
                className={`group flex items-center gap-1 px-1 ${isActive ? "bg-brand/[0.07]" : ""}`}
              >
                <button
                  type="button"
                  onClick={() => onOpen(row)}
                  title={row.entry.path}
                  className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-[3px] text-left hover:bg-panel-strong"
                >
                  <FileIcon name={name} size={13} className="shrink-0" />
                  <span
                    className={`inline-flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-[4px] border border-line-strong bg-panel font-mono text-[10px] font-semibold ${
                      TONE_CLASS[row.status.tone]
                    }`}
                    aria-hidden="true"
                  >
                    {row.status.letter}
                  </span>
                  <span className="min-w-0 truncate text-[11.5px] text-ink-2">
                    {dir && <span className="text-faint">{dir}</span>}
                    <span className="text-ink">{name}</span>
                  </span>
                  {counts && (
                    <span className="ml-auto shrink-0 font-mono text-[9.5px]">
                      <LineCounts counts={counts} />
                    </span>
                  )}
                </button>
                <div className="flex shrink-0 items-center">
                  {side === "staged" && onUnstage && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onUnstage(row.entry.path)}
                      className="rounded p-1 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40"
                      aria-label={`取消暂存 ${row.entry.path}`}
                      title="取消暂存"
                    >
                      <IconMinus size={12} />
                    </button>
                  )}
                  {side === "unstaged" && onStage && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onStage(row.entry.path)}
                      className="rounded p-1 text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40"
                      aria-label={`暂存 ${row.entry.path}`}
                      title="暂存"
                    >
                      <IconPlus size={12} />
                    </button>
                  )}
                  {side === "unstaged" && onDiscard && row.entry.xy !== "??" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onDiscard(row)}
                      className="rounded p-1 text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                      aria-label={`丢弃改动 ${row.entry.path}`}
                      title="丢弃改动"
                    >
                      <IconTrash size={12} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
