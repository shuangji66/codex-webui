// 提交历史列表：提交图泳道 + ref 胶囊 + 翻页。

import { useEffect, useMemo, useRef } from "react";
import { edgePath, graphWidth, laneX, layoutGraph, LANE_COLORS, type GraphLayoutRow } from "../../lib/gitGraph";
import { refPills, type RefPill } from "../../lib/git";
import type { GitLogEntry } from "../../lib/fsTypes";
import { IconGitCommit } from "../common/Icons";

const HISTORY_ROW_HEIGHT = 36;
const HISTORY_MAX_LANES = 10;
const LANE_STROKE = ["stroke-brand", "stroke-ok", "stroke-warn", "stroke-danger", "stroke-muted"] as const;
const LANE_FILL = ["fill-brand", "fill-ok", "fill-warn", "fill-danger", "fill-muted"] as const;
const laneTone = (colorIndex: number) => ((colorIndex % LANE_COLORS) + LANE_COLORS) % LANE_COLORS;

function RefBadge({ pill }: { pill: RefPill }) {
  return (
    <span className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full bg-brand/10 px-1.5 text-[9.5px] leading-[14px] text-brand">
      <span className="min-w-0 max-w-full truncate">{pill.name}</span>
    </span>
  );
}

interface HistoryRowProps {
  entry: GitLogEntry;
  row: GraphLayoutRow | undefined;
  tone: number;
  graphWidth: number;
  pills: RefPill[];
  onOpen: (entry: GitLogEntry) => void;
}

function HistoryRow({ entry, row, tone, graphWidth: width, pills, onOpen }: HistoryRowProps) {
  return (
    <button
      type="button"
      onClick={() => onOpen(entry)}
      title={entry.hash_full || entry.hash}
      className="relative flex w-full items-center gap-1.5 py-1 pr-2.5 text-left hover:bg-panel-strong"
      style={{ minHeight: HISTORY_ROW_HEIGHT, paddingLeft: width + 4 }}
    >
      <svg
        width={width}
        height={HISTORY_ROW_HEIGHT}
        viewBox={`0 0 ${width} ${HISTORY_ROW_HEIGHT}`}
        className="pointer-events-none absolute left-0 top-0"
        aria-hidden="true"
      >
        {row?.segments.map((segment, i) => (
          <path
            key={i}
            d={edgePath(segment, laneX, HISTORY_ROW_HEIGHT)}
            fill="none"
            strokeWidth={1.5}
            className={LANE_STROKE[laneTone(segment.colorIndex)]}
          />
        ))}
        <circle cx={laneX(row?.lane ?? 0)} cy={HISTORY_ROW_HEIGHT / 2} r={3} className={LANE_FILL[tone]} />
      </svg>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1">
          {pills.map((pill) => (
            <RefBadge key={`${pill.kind}:${pill.name}`} pill={pill} />
          ))}
          <span className="min-w-0 flex-1 truncate text-[11.5px] leading-[15px] text-ink">
            {entry.subject || "（无提交信息）"}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1 text-[9.5px] leading-[13px] text-faint">
          <span className="shrink-0 font-mono">{entry.hash}</span>
          <span className="shrink-0">·</span>
          <span className="truncate">{entry.author}</span>
          <span className="shrink-0">·</span>
          <span className="shrink-0">{entry.date.slice(0, 16)}</span>
        </span>
      </span>
    </button>
  );
}

interface HistoryListProps {
  entries: GitLogEntry[];
  loading: boolean;
  hasMore: boolean;
  error: string;
  remotes: ReadonlySet<string>;
  onLoadMore: () => void;
  onOpen: (entry: GitLogEntry) => void;
}

export function HistoryList({
  entries,
  loading,
  hasMore,
  error,
  remotes,
  onLoadMore,
  onOpen,
}: HistoryListProps) {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const rows = useMemo(
    () =>
      layoutGraph(
        entries.map((entry) => ({ hashFull: entry.hash_full || entry.hash, parents: entry.parents ?? [] })),
      ),
    [entries],
  );
  const lanes = Math.min(HISTORY_MAX_LANES, Math.max(1, ...rows.map((row) => row.laneCount)));
  const width = graphWidth(lanes);

  useEffect(() => {
    if (!hasMore || loading) return;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (list) => {
        if (list.some((item) => item.isIntersecting)) onLoadMore();
      },
      { rootMargin: "160px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loading, entries.length, onLoadMore]);

  if (loading && entries.length === 0) {
    return <p className="px-3 py-3 text-[11.5px] text-faint">读取提交历史…</p>;
  }
  if (error && entries.length === 0) {
    return <p className="px-3 py-3 text-[11px] leading-relaxed text-danger">{error}</p>;
  }
  if (entries.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
        <IconGitCommit size={22} className="text-faint" />
        <p className="text-[11.5px] text-muted">还没有提交。</p>
      </div>
    );
  }
  return (
    <div className="py-1">
      {entries.map((entry, index) => {
        const row = rows[index];
        const tone = laneTone(row?.colorIndex ?? 0);
        const pills = entry.refs ? refPills(entry.refs, remotes) : [];
        return (
          <HistoryRow
            key={entry.hash_full || entry.hash}
            entry={entry}
            row={row}
            tone={tone}
            graphWidth={width}
            pills={pills}
            onOpen={onOpen}
          />
        );
      })}
      {error && <p className="px-3 py-2 text-[10.5px] leading-relaxed text-danger">{error}</p>}
      {hasMore && (
        <div ref={sentinelRef} className="flex justify-center px-3 py-2">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loading}
            className="rounded-md border border-line-strong px-2.5 py-1 text-[11px] text-ink hover:bg-panel-strong disabled:opacity-40"
          >
            {loading ? "加载中…" : "加载更多"}
          </button>
        </div>
      )}
    </div>
  );
}
