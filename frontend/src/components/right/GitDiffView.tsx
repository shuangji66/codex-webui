// 增删行数徽标 + diff 正文渲染（Git 面板各视图共用）。

import { lineCountParts, TONE_TEXT, type DiffLine, type GitLineCounts, type GitTone } from "../../lib/git";
import { FileIcon } from "../common/FileIcon";
import { IconChevronLeft } from "../common/Icons";
import { WrapToggle } from "../common/WrapToggle";

export const TONE_CLASS: Record<GitTone, string> = TONE_TEXT;

export function LineCounts({ counts }: { counts: GitLineCounts | undefined }) {
  const parts = lineCountParts(counts);
  return (
    <>
      {parts.map((part, i) => (
        <span key={part.text} className={part.tone}>
          {i > 0 ? " " : ""}
          {part.text}
        </span>
      ))}
    </>
  );
}

const MAX_DIFF_LINES = 4000;

export function DiffBody({
  lines,
  busy,
  wrap,
}: {
  lines: readonly DiffLine[];
  busy: boolean;
  wrap: boolean;
}) {
  const shown = lines.slice(0, MAX_DIFF_LINES);
  const codeWrap = wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre";
  if (shown.length === 0) {
    return (
      <p className="px-3 py-3 text-[11.5px] text-faint">
        没有文本差异（可能是二进制文件或改动已暂存）。
      </p>
    );
  }
  return (
    <>
      <div className={`py-1 font-mono text-[11px] leading-[1.55] ${wrap ? "" : "min-w-max"}`}>
        {shown.map((line, i) => {
          if (line.kind === "hunk") {
            return (
              <div key={i} className={`${codeWrap} bg-brand/[0.07] px-2 py-0.5 text-[10.5px] text-brand`}>
                {line.text}
              </div>
            );
          }
          if (line.kind === "meta") {
            return (
              <div key={i} className={`${codeWrap} px-2 py-0.5 text-[10px] text-faint`}>
                {line.text}
              </div>
            );
          }
          const add = line.kind === "add";
          const del = line.kind === "del";
          return (
            <div key={i} className={`flex ${add ? "bg-emerald-500/[0.09]" : del ? "bg-rose-500/[0.09]" : ""}`}>
              <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[9.5px] text-faint">
                {line.oldNo ?? ""}
              </span>
              <span className="w-9 shrink-0 select-none pr-1.5 text-right text-[9.5px] text-faint">
                {line.newNo ?? ""}
              </span>
              <span className={`w-3 shrink-0 select-none text-center ${add ? "text-ok" : del ? "text-danger" : "text-faint"}`}>
                {add ? "+" : del ? "−" : " "}
              </span>
              <span className={`${codeWrap} pr-3 text-ink-2 ${wrap ? "min-w-0 flex-1" : ""}`}>
                {line.text || " "}
              </span>
            </div>
          );
        })}
      </div>
      {lines.length > MAX_DIFF_LINES && (
        <p className="px-3 py-2 text-[10.5px] text-warn">差异过大，仅显示前 {MAX_DIFF_LINES} 行。</p>
      )}
      {busy && <p className="px-3 py-1 text-[10px] text-faint">正在更新…</p>}
    </>
  );
}

export function DiffView({
  title,
  subtitle,
  lines,
  busy,
  wrap,
  onToggleWrap,
  onBack,
}: {
  title: string;
  subtitle: string;
  lines: readonly DiffLine[];
  busy: boolean;
  wrap: boolean;
  onToggleWrap: () => void;
  onBack: () => void;
}) {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-start gap-1 border-b border-line px-2 py-1.5">
        <button
          type="button"
          onClick={onBack}
          className="mt-0.5 rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
          aria-label="返回"
          title="返回"
        >
          <IconChevronLeft size={15} />
        </button>
        <div className="min-w-0 flex-1">
          <p
            className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] font-medium text-ink"
            title={title}
          >
            <FileIcon name={title} size={13} className="shrink-0" />
            <span className="truncate">{title}</span>
          </p>
          <p className="mt-0.5 flex items-center gap-1.5 truncate text-[9.5px] text-faint">
            <span className="truncate">{subtitle}</span>
            {lines.length > 0 && (
              <span className="shrink-0 font-mono">
                <LineCounts counts={{ additions: added, deletions: removed }} />
              </span>
            )}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <WrapToggle wrap={wrap} onToggle={onToggleWrap} />
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto bg-canvas thin-scroll">
        <DiffBody lines={lines} busy={busy} wrap={wrap} />
      </div>
    </div>
  );
}
