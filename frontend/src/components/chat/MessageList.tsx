import { useEffect, useMemo, useRef, useState } from "react";
import type { PendingApproval, Snapshot, Turn } from "../../transport/types";
import { ItemCard } from "./ItemCard";
import { ApprovalCard } from "./ApprovalCard";
import { fileChangeView } from "../../lib/items";

// MessageList 渲染一轮一轮的对话。
// 每轮的结构：userMessage 直接显示；中间过程（reasoning / commandExecution / ...）在轮次结束后
// 可折叠；最后一条 agentMessage 是最终回答，轮次结束后它前面画主题色分隔线。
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
  // 自动滚动到底部（只在用户本来就在底部时）。
  useEffect(() => {
    if (stickBottom) {
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [turns, pending.length, stickBottom]);

  // 把所有挂起审批中 item 的展示合并到列表末尾（审批不属于 item 流，按收到顺序排在最后）。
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
          <TurnView key={turn.id || idx} turn={turn} isLast={idx === turns.length - 1} />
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

function TurnView({ turn, isLast }: { turn: Turn; isLast: boolean }) {
  const finished = turn.status !== "inProgress";

  // 找到最后一条 agentMessage（最终回答）；它之前的都是过程项。
  const items = turn.items;
  let lastAgentIdx = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].type === "agentMessage") {
      lastAgentIdx = i;
      break;
    }
  }

  const users = items.filter((i) => i.type === "userMessage");
  // 过程项：非 userMessage，且不是最终 agentMessage。
  const processItems = items.filter((it, i) => it.type !== "userMessage" && i !== lastAgentIdx);
  const finalItem = lastAgentIdx >= 0 ? items[lastAgentIdx] : null;

  const [expanded, setExpanded] = useState(!finished);

  const changedFiles = useMemo(() => {
    const map = new Map<string, { adds: number; dels: number }>();
    for (const it of items) {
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
  }, [items]);

  // 过程折叠计数：reasoning / commandExecution / fileChange 等。
  const summaryText = `${processItems.length} 个过程步骤`;

  return (
    <div className="mb-5">
      {users.map((it) => (
        <ItemCard key={it.id} item={it} />
      ))}

      {processItems.length > 0 && (
        <div className="my-2">
          <button
            type="button"
            className="text-xs text-muted hover:text-ink flex items-center gap-1.5 py-0.5"
            onClick={() => setExpanded(!expanded)}
          >
            <span>{expanded ? "▾" : "▸"}</span>
            <span>
              {summaryText}
              {!finished && "（进行中…）"}
            </span>
            {turn.durationMs != null && finished && (
              <span className="text-faint">· {(turn.durationMs / 1000).toFixed(1)}s</span>
            )}
          </button>
          {expanded && (
            <div className="mt-1">
              {processItems.map((it) => (
                <ItemCard key={it.id} item={it} />
              ))}
            </div>
          )}
        </div>
      )}

      {finalItem && (
        <div>
          {processItems.length > 0 && finished && <hr className="border-0 border-t border-brand/40 my-3" />}
          <ItemCard item={finalItem} />
        </div>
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

      {turn.status === "interrupted" && (
        <div className="mt-2 text-xs text-muted">已中断</div>
      )}
      {isLast && !finished && !processItems.length && (
        <div className="text-xs text-muted mt-2">正在思考…</div>
      )}
    </div>
  );
}

function formatError(raw: string): string {
  try {
    const obj = JSON.parse(raw) as { message?: string };
    return obj.message || raw;
  } catch {
    return raw;
  }
}
