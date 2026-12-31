// 输入框下方的用量（对齐 ccweb 的 UsageStats）：
//   - 一整块**一个按钮**：轮数 / 会话累计 token / 上下文占用圆环与百分比，
//     点哪儿都打开同一个弹层（占用、会话累计、缓存与生成速度都在里面）。
//   - 数字来自后端 `thread.TokenUsage` 投影（`thread/tokenusage.go`：上下文占用、
//     缓存命中率都是后端算好的），这里只做格式化与展示。
//
// 与 ccweb 的差别：codex 的 `thread/tokenUsage/updated` 没有 decode 耗时，
// 所以**没有 tok/s**（不编造）；轮数 / 工具数 / 事件数由调用方从 snapshot.turns 数。

import { useCallback, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { POPUP_PANEL, useAnchoredPanel, useDismiss } from "../common/Menu";
import {
  contextPercent,
  formatCacheHit,
  formatCounts,
  formatSpeed,
  formatTokens,
  sessionTotal,
  throughput,
  uncachedInput,
} from "../../lib/usage";
import type { SessionStats, TokenUsage } from "../../transport/types";

interface Props {
  usage: TokenUsage | undefined;
  /** 整会话 decode 统计（tok/s 用，来自会话记录的 sessionStats）。 */
  sessionStats?: SessionStats;
  turns: number;
  tools: number;
  events: number;
}

/**
 * 上下文占用的小圈。
 *
 * 用 stroke-dashoffset 画弧：周长做 dasharray，占用比例做 offset，从 12 点方向
 * 顺时针。颜色按水位分级——超过 70% 转琥珀、85% 转红。
 */
function UsageRing({ percent }: { percent: number }) {
  const r = 9;
  const circumference = 2 * Math.PI * r;
  const offset = circumference * (1 - Math.min(100, Math.max(0, percent)) / 100);
  const tone = percent >= 85 ? "text-danger" : percent >= 70 ? "text-warn" : "text-ink-2";
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      aria-hidden="true"
      className="h-4 w-4 shrink-0 sm:h-3.5 sm:w-3.5"
    >
      <circle cx="12" cy="12" r={r} fill="none" strokeWidth="3" className="stroke-line-strong" />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        transform="rotate(-90 12 12)"
        className={`stroke-current ${tone}`}
      />
    </svg>
  );
}

/** 详情里的一行：左边小字标签，右边数字。 */
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <span className="shrink-0 text-faint">{label}</span>
      <span className="min-w-0 truncate text-right tabular-nums text-ink">{children}</span>
    </div>
  );
}

/** 底栏那行文字：轮数 / 会话累计 token / 速度（对齐 ccweb 的 summaryText）。 */
function summaryText(
  usage: TokenUsage | undefined,
  sessionStats: SessionStats | undefined,
  turns: number,
  events: number,
): string {
  const total = sessionTotal(usage);
  const tps = throughput(sessionStats);
  const parts: string[] = [];
  if (turns > 0) parts.push(`${turns} 轮`);
  if (total > 0) parts.push(formatTokens(total));
  if (tps !== undefined) parts.push(`${formatSpeed(tps)} tok/s`);
  if (parts.length > 0) return parts.join(" · ");
  return events > 0 ? `共 ${events} 条事件` : "";
}

const PANEL_WIDTH = 264;
const PANEL_HEIGHT = 320;

/** 底栏右侧的用量块：整块一个按钮（文字 + 圆环 + 百分比），点开是用量明细。 */
export function UsageStats({ usage, sessionStats, turns, tools, events }: Props) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setAnchor(null), []);
  const pos = useAnchoredPanel(anchor, anchor !== null, PANEL_WIDTH, PANEL_HEIGHT, "end");
  useDismiss(anchor !== null, panelRef, anchor, close);

  const text = summaryText(usage, sessionStats, turns, events);
  const tps = throughput(sessionStats);
  const pct = usage ? contextPercent(usage.contextTokens, usage.modelContextWindow) : undefined;
  const last = usage?.last;
  const total = sessionTotal(usage);
  const cacheRead = last?.cachedInputTokens ?? 0;
  const cacheWrite = last?.cacheWriteInputTokens ?? 0;
  const cacheHit = usage?.cacheHitRate ?? undefined;
  const counts = formatCounts(turns, tools, events);

  if (!usage) {
    return text ? <span className="shrink-0 whitespace-nowrap tabular-nums text-faint">{text}</span> : null;
  }
  if (!text && pct === undefined) return null;

  const barTone = pct === undefined ? "" : pct >= 85 ? "bg-danger" : pct >= 70 ? "bg-warn" : "bg-brand";
  const label = [text, pct !== undefined ? `上下文占用 ${pct}%` : ""].filter(Boolean).join(" · ");

  return (
    <span className="flex shrink-0 items-center tabular-nums">
      <button
        type="button"
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((prev) => (prev === el ? null : el));
        }}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        aria-label={label || "用量"}
        className="-mx-1 flex items-center gap-2 rounded-full px-1 text-faint hover:bg-panel-strong hover:text-ink"
      >
        {text && <span className="shrink-0 whitespace-nowrap">{text}</span>}
        {pct !== undefined && (
          <span className="flex items-center gap-1">
            <UsageRing percent={pct} />
            <span>{pct}%</span>
          </span>
        )}
      </button>

      {anchor &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label="用量"
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: PANEL_WIDTH, maxHeight: pos.maxHeight }}
            className={`${POPUP_PANEL} thin-scroll overflow-y-auto p-2.5`}
          >
            {pct !== undefined && (
              <>
                <div className="mb-1.5 flex items-baseline justify-between text-[11.5px] font-medium text-ink">
                  <span>上下文占用</span>
                  <span className="tabular-nums">{pct}%</span>
                </div>
                <div className="mb-2 h-1.5 w-full overflow-hidden rounded-full bg-panel-strong">
                  <div className={`h-full rounded-full ${barTone}`} style={{ width: `${pct}%` }} />
                </div>
                <div className="space-y-1 text-[11px]">
                  <Row label="已用">
                    {formatTokens(usage.contextTokens)}
                    {usage.modelContextWindow ? ` / ${formatTokens(usage.modelContextWindow)}` : ""}
                  </Row>
                </div>
              </>
            )}

            <div className={`${pct !== undefined ? "mt-1.5 border-t border-line pt-1.5" : ""} space-y-1 text-[11px]`}>
              {total > 0 && (
                <>
                  <Row label="合计">{formatTokens(total)} tok</Row>
                  <Row label="输入">{formatTokens(usage.total.inputTokens)}</Row>
                  <Row label="输出">{formatTokens(usage.total.outputTokens)}</Row>
                </>
              )}
              {last?.inputTokens !== undefined && (
                <Row label="未命中缓存">{formatTokens(uncachedInput(last))}</Row>
              )}
              {cacheRead > 0 && <Row label="缓存读取">{formatTokens(cacheRead)}</Row>}
              {cacheWrite > 0 && <Row label="缓存写入">{formatTokens(cacheWrite)}</Row>}
              {cacheHit !== undefined && cacheHit !== null && (
                <Row label="缓存命中">{formatCacheHit(cacheHit)}</Row>
              )}
            </div>

            {(tps !== undefined || counts) && (
              <>
                <div className="my-1.5 h-px bg-line" />
                <div className="space-y-1 text-[11px]">
                  {tps !== undefined && <Row label="生成速度">{formatSpeed(tps)} tok/s</Row>}
                  {counts && <Row label="累计">{counts}</Row>}
                </div>
              </>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
