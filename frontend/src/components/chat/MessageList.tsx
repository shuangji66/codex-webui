import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PendingApproval, Snapshot, Turn } from "../../transport/types";
import { ItemCard } from "./ItemCard";
import { ApprovalCard } from "./ApprovalCard";
import { ProcessGroup, TurnCollapse } from "./ProcessGroup";
import { fileChangeView } from "../../lib/items";
import {
  buildProcessRows,
  collapsedTurns,
  hiddenReplyIds,
  isProcessItem,
  replyDividerIds,
  runningItem,
  turnFinished,
  turnOutcome,
  type ProcessEntry,
} from "../../lib/process";
import { useCollapseTiming, useFoldedReplies, useProcessView } from "../../lib/viewMode";

// MessageList 渲染一轮一轮的对话。
//
// 三条轴（口径对齐 ccweb，见 lib/viewMode 与 lib/process）：
//   - **过程展示档位**（简洁 / 标准 / 详细）决定「展开之后每一步怎么画」：
//     简洁把连续过程折成一行组头，标准一步一行，详细铺开完整卡片；
//   - **收起**是轮级的：一轮结束就把整轮过程收进轮首一行，只留正文输出；
//     点那一行才按档位把思考与工具调用还原回原位；
//   - **收起后的回复**：`all` 保留阶段回复（过渡正文），`final` 只留最后一条回答，
//     过渡正文随过程一起隐藏（只对收起的轮次生效，点开即回来）。
export function MessageList({
  snapshot,
  pending,
  onResolve,
}: {
  snapshot: Snapshot;
  pending: PendingApproval[];
  onResolve: (requestId: string, result: unknown) => Promise<void>;
}) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const [stickBottom, setStickBottom] = useState(true);

  const turns = snapshot.turns;
  const view = useProcessView();
  const timing = useCollapseTiming();
  const folded = useFoldedReplies();
  const dense = view !== "detailed";
  const grouping = view === "concise";

  /** 用户手动开合过的轮：键是 turn id，值是「要不要展开」。自动逻辑不再改它。 */
  const [manual, setManual] = useState<Record<string, boolean>>({});
  // 换会话（快照换了）时清掉手动记录，免得旧的 turn id 命中新会话。
  const threadId = snapshot.meta.id;
  useEffect(() => {
    setManual({});
  }, [threadId]);

  const collapsed = useMemo(
    () => collapsedTurns(turns, { manual, deferTail: timing === "onNextSend" }),
    [turns, manual, timing],
  );
  const toggleTurn = useCallback((key: string, collapsedNow: boolean) => {
    // `manual` 记的是「用户要它展开吗」：点一下就是取反当前的收起态。
    setManual((prev) => ({ ...prev, [key]: collapsedNow }));
  }, []);

  // 自动滚动到底部（只在用户本来就在底部时）。
  useEffect(() => {
    if (stickBottom) {
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [turns, pending.length, stickBottom]);

  return (
    <div
      className="flex-1 overflow-y-auto px-4 py-4"
      onScroll={(e) => {
        const el = e.currentTarget;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        if (atBottom !== stickBottom) setStickBottom(atBottom);
      }}
    >
      <div className="max-w-3xl mx-auto pb-8">
        {turns.length === 0 && (
          <div className="text-center text-sm text-muted py-16">
            {snapshot.meta.preview || "还没有消息，发一条消息开始。"}
          </div>
        )}
        {turns.map((turn, idx) => (
          <TurnView
            key={turn.id || idx}
            turn={turn}
            collapsed={collapsed[idx]}
            folded={folded}
            dense={dense}
            grouping={grouping}
            isTail={idx === turns.length - 1}
            onToggle={toggleTurn}
          />
        ))}

        {snapshot.plan && snapshot.plan.plan && snapshot.plan.plan.length > 0 && (
          <PlanChecklist plan={snapshot.plan.plan} explanation={snapshot.plan.explanation} />
        )}

        {pending.map((pa) => (
          <ApprovalCard key={pa.requestId} approval={pa} onResolve={onResolve} />
        ))}

        {snapshot.diff && (
          <details className="mt-4 rounded-xl border border-line bg-panel">
            <summary className="px-3 py-2 text-xs text-muted cursor-pointer">本轮累计 diff</summary>
            <pre className="mono text-xs text-ink-2 overflow-x-auto px-3 pb-3 max-h-80">
              {snapshot.diff}
            </pre>
          </details>
        )}

        <div className="h-4" ref={bottomRef} />
      </div>
    </div>
  );
}

function PlanChecklist({
  plan,
  explanation,
}: {
  plan: Array<{ step: string; status: string }>;
  explanation?: string | null;
}) {
  return (
    <div className="my-2 rounded-xl border border-line bg-panel px-3 py-2.5">
      <div className="text-xs font-medium text-ink mb-1.5">执行清单（update_plan）</div>
      {explanation && <div className="text-xs text-muted mb-1.5">{explanation}</div>}
      <ul className="space-y-1">
        {plan.map((s, i) => (
          <li key={i} className="text-xs flex items-center gap-2">
            <span className="w-4 text-center">
              {s.status === "completed" ? "✓" : s.status === "inProgress" ? "▶" : "○"}
            </span>
            <span className={s.status === "completed" ? "text-muted line-through" : "text-ink"}>
              {s.step}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TurnView({
  turn,
  collapsed,
  folded,
  dense,
  grouping,
  isTail,
  onToggle,
}: {
  turn: Turn;
  collapsed: boolean;
  folded: "all" | "final";
  dense: boolean;
  grouping: boolean;
  /** 是不是最后（正在跑）的那一轮：只有尾轮的 reasoning 才可能还在流式增长。 */
  isTail: boolean;
  onToggle: (key: string, collapsedNow: boolean) => void;
}) {
  const finished = turnFinished(turn);
  const outcome = turnOutcome(turn);
  const processItems = useMemo(() => turn.items.filter(isProcessItem), [turn.items]);
  // 「仅最终回答」：被收起的轮次只留最后一条回答，过渡正文随过程一起隐藏。
  const hiddenReplies = useMemo(
    () => (folded === "final" ? hiddenReplyIds(turn, collapsed) : null),
    [folded, turn, collapsed],
  );
  // 过渡正文 → 最终回答之间的分隔线（只在正常收尾、有最终回答时画）。
  const dividers = useMemo(
    () => replyDividerIds(turn, hiddenReplies ?? undefined, finished && outcome === "ok"),
    [turn, hiddenReplies, finished, outcome],
  );
  // 轮内按档位排行：简洁档把连续过程折成一行组头，标准 / 详细不分组。
  const rows = useMemo(
    () => buildProcessRows(turn.items, grouping),
    [turn.items, grouping],
  );

  const changedFiles = useMemo(() => {
    const map = new Map<string, { adds: number; dels: number }>();
    for (const it of turn.items) {
      if (it.type !== "fileChange") continue;
      for (const c of fileChangeView(it)) {
        let adds = 0;
        let dels = 0;
        for (const line of c.diff.split("\n")) {
          if (line.startsWith("+") && !line.startsWith("+++")) adds++;
          if (line.startsWith("-") && !line.startsWith("---")) dels++;
        }
        const prev = map.get(c.path) ?? { adds: 0, dels: 0 };
        map.set(c.path, { adds: prev.adds + adds, dels: prev.dels + dels });
      }
    }
    return Array.from(map.entries());
  }, [turn.items]);

  const collapseRow = processItems.length > 0 && finished && (
    <TurnCollapse
      durationMs={turn.durationMs}
      outcome={outcome}
      // 没做完的轮收不起来（`collapsedTurns` 的第③条）：只剩「已停止 / 本轮失败」这句结论。
      collapsible={outcome === "ok"}
      open={!collapsed}
      onToggle={() => onToggle(turn.id, collapsed)}
    />
  );

  // 收起/展开那一行排在**用户消息下方**：放到轮首会跑到用户气泡上方，一进来只看见
  // 一行「已完成」还以为自己刚发的话被折没了。
  const head = rows[0];
  const headIsUser = head?.type === "item" && head.item.type === "userMessage";

  const renderRow = (entry: ProcessEntry) => {
    // 过程收起来了：整批跳过，只留正文（用户消息与 agentMessage）。
    if (collapsed && (entry.type === "process" || entry.type === "thinking" || isProcessItem(entry.item))) {
      return null;
    }
    // 「仅最终回答」：过渡正文与过程一起收起，展开时一起回来。
    if (entry.type === "item" && hiddenReplies?.has(entry.item.id)) return null;

    if (entry.type === "process") {
      return (
        <div key={entry.key} className="my-1">
          <ProcessGroup
            items={entry.items}
            // 组头写「正在…」还是「已…」：这一轮还没结束，且组里确有未完成的步骤。
            running={!finished && runningItem(entry.items) !== undefined}
          >
            {entry.items.map((it) => (
              <ItemCard
                key={it.id}
                item={it}
                dense={dense}
                streaming={isTail && !finished && it.type === "reasoning"}
              />
            ))}
          </ProcessGroup>
        </div>
      );
    }
    if (entry.type === "thinking") {
      return (
        <div key={entry.key} className="my-1">
          <ItemCard
            item={{ ...entry.items[0], raw: mergedReasoningRaw(entry.items) }}
            dense={dense}
            streaming={isTail && !finished}
          />
        </div>
      );
    }
    const item = entry.item;
    if (item.type === "userMessage") {
      return (
        <div key={entry.key} data-item-id={item.id}>
          <ItemCard item={item} dense={dense} />
        </div>
      );
    }
    const isReply = item.type === "agentMessage";
    const divider = isReply && dividers.has(item.id);
    return (
      <div
        key={entry.key}
        data-item-id={item.id}
        className={
          divider ? "border-t border-brand/50 pt-3 mt-3" : isReply ? "" : dense ? "mt-1" : "mt-2"
        }
      >
        <ItemCard item={item} dense={dense} streaming={isTail && !finished && item.type === "reasoning"} />
      </div>
    );
  };

  const body = rows.map(renderRow);

  return (
    <div className="mb-5">
      {/* 收起/展开那一行排在用户消息之后：放到轮首会跑到用户气泡上方。 */}
      {headIsUser ? (
        <>
          {body[0]}
          {collapseRow}
          {body.slice(1)}
        </>
      ) : (
        <>
          {collapseRow}
          {body}
        </>
      )}

      {changedFiles.length > 0 && (
        <div className="mt-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs">
          <span className="text-muted">本轮修改 {changedFiles.length} 个文件：</span>
          {changedFiles.map(([p, c]) => (
            <div key={p} className="mt-1 flex items-center justify-between">
              <span className="mono text-ink-2 truncate">{p}</span>
              <span className="ml-2 shrink-0">
                <span className="text-ok">+{c.adds}</span>{" "}
                <span className="text-danger">-{c.dels}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      {turn.error && (
        <div className="mt-2 text-xs text-danger bg-danger/5 border border-danger/30 rounded-lg px-3 py-2 break-all">
          {formatError(turn.error)}
        </div>
      )}

      {/* 有过程的轮已经由 `TurnCollapse` 那一行写着「已停止」，这里只在没有过程
          （纯问答被中断）时补一句，免得同一件事说两遍。 */}
      {turn.status === "interrupted" && processItems.length === 0 && (
        <div className="mt-2 text-xs text-muted">已中断</div>
      )}
      {!finished && processItems.length === 0 && (
        <div className="text-xs text-muted mt-2">正在思考…</div>
      )}
    </div>
  );
}

/** 连续 reasoning 合成一行时，把各块的 summary / content 拼成一份 raw。 */
function mergedReasoningRaw(items: Turn["items"]): Record<string, unknown> {
  const summary: string[] = [];
  const content: string[] = [];
  for (const it of items) {
    if (Array.isArray(it.raw.summary)) summary.push(...(it.raw.summary as string[]));
    if (Array.isArray(it.raw.content)) content.push(...(it.raw.content as string[]));
  }
  return { ...items[0].raw, summary, content };
}

function formatError(raw: string): string {
  try {
    const obj = JSON.parse(raw) as { message?: string };
    return obj.message || raw;
  } catch {
    return raw;
  }
}
