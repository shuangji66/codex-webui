// 子代理 thread 的对话面板（右侧栏的 subagent 标签）。
//
// codex 的子代理就是一个 thread（`parentThreadId` 非空），历史与内容直接走
// `GET /api/thread/{id}/turns`（thread/turns/list 的网关封装，见 lib/subagentTurns）
// ——不需要 claude 那套旁路 jsonl 转录，也不用拼实时帧与磁盘快照
// （ccweb 的 mergeSubagentChat 那堆补丁）。
//
// 子代理 thread 没有订阅（前端只订阅顶层会话），所以这里没有实时流：打开时拉一次，
// 面板头部给一个「刷新」按钮；子代理从跑着变成跑完时补拉一次。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Item, Turn } from "../../transport/types";
import { fetchThreadTurns, humanizeTurnsError } from "../../lib/subagentTurns";
import { agentMessageText } from "../../lib/items";
import { replyCopyText, turnFinished } from "../../lib/process";
import { ItemCard } from "../chat/ItemCard";
import { StateDot } from "../common/StateDot";
import { IconRefresh } from "../common/Icons";

export function SubagentPanel({
  threadId,
  label,
  running,
}: {
  threadId: string;
  label?: string;
  /** 这个子代理此刻还在跑（父会话的 collab 状态说了算；缺省按已结束算）。 */
  running?: boolean;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [state, setState] = useState<"loading" | "ok" | "missing">("loading");
  const [err, setErr] = useState("");
  // 并发两次拉取只认最后发起的那次（切换子代理 / 快速连点刷新）。
  const ticket = useRef(0);

  const load = useCallback(async () => {
    const mine = ++ticket.current;
    setErr("");
    try {
      const next = await fetchThreadTurns(threadId);
      if (mine !== ticket.current) return;
      setTurns(next);
      setState("ok");
    } catch (e) {
      if (mine !== ticket.current) return;
      // 补拉失败不能把已经显示的内容换成「没有内容」：保留现有的一份，只报错。
      setErr(humanizeTurnsError((e as Error).message));
      setState((prev) => (prev === "ok" ? prev : "missing"));
    }
  }, [threadId]);

  useEffect(() => {
    setState("loading");
    setTurns([]);
    void load();
    return () => {
      ticket.current += 1;
    };
  }, [load]);

  // 子代理从「跑着」变成「跑完」：补拉一次（结束时的那几条 item 才刚落地）。
  const wasRunning = useRef(false);
  useEffect(() => {
    if (running) {
      wasRunning.current = true;
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    void load();
  }, [running, load]);

  const items = useMemo<Item[]>(() => turns.flatMap((t) => t.items), [turns]);
  /** 每条最终回答该复制的整轮正文（与 MessageList 同口径）；过渡正文与未结束的轮不给。 */
  const copies = useMemo(() => {
    const map = new Map<string, string>();
    for (const turn of turns) {
      if (!turnFinished(turn)) continue;
      for (let i = turn.items.length - 1; i >= 0; i -= 1) {
        const it = turn.items[i];
        if (it.type !== "agentMessage" || !agentMessageText(it).trim()) continue;
        const text = replyCopyText(turn, it, true);
        if (text !== undefined) map.set(it.id, text);
        break;
      }
    }
    return map;
  }, [turns]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-line px-3 py-2">
        <div className="flex items-center gap-2">
          <StateDot state={running ? "ongoing" : "done"} size={running ? 12 : 9} />
          <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">
            {label || "子代理"}
          </span>
          <button
            type="button"
            onClick={() => void load()}
            title="刷新子代理对话"
            aria-label="刷新子代理对话"
            className="rounded-md p-1 text-faint hover:bg-panel-strong hover:text-ink"
          >
            <IconRefresh size={13} />
          </button>
        </div>
        <p className="mt-0.5 truncate font-mono text-[10.5px] text-muted">{threadId}</p>
      </div>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {err && (
          <div className="mb-2 rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">
            {err}
          </div>
        )}
        {state === "loading" && (
          <div className="py-8 text-center text-[12px] text-muted">正在加载子代理对话…</div>
        )}
        {state === "missing" && !err && (
          <div className="py-8 text-center text-[12px] text-muted">这个子代理还没有可显示的对话</div>
        )}
        {state === "ok" && items.length === 0 && (
          <div className="py-8 text-center text-[12px] text-muted">子代理还没有输出</div>
        )}
        {items.map((it) => (
          <ItemCard
            key={it.id}
            item={it}
            dense={it.type !== "agentMessage" && it.type !== "userMessage"}
            copyText={copies.get(it.id)}
          />
        ))}
      </div>
    </div>
  );
}
