// 子代理对话的取数与归一（纯函数，便于单测）。
//
// 数据来源是 `GET /api/thread/{id}/turns`（thread/turns/list 的网关封装）：
// codex 的子代理就是一个 thread，历史直出，不需要 claude 那套旁路 jsonl 转录。

import type { Item, Turn } from "../transport/types";
import { normalizeItem } from "../store/threadState";
import { apiGet } from "./api";

/** thread/turns/list 的一条 turn（后端 history.Turn 的 JSON）。 */
export interface RawTurn {
  id: string;
  status?: string;
  startedAt?: number | null;
  completedAt?: number | null;
  durationMs?: number | null;
  items?: unknown[];
  error?: unknown;
}

export interface TurnsResp {
  data?: RawTurn[];
  nextCursor?: string | null;
}

/** 把后端原始错误折成人话（未物化的 thread 是最常见的一种）。 */
export function humanizeTurnsError(msg: string): string {
  if (/not materialized yet/i.test(msg)) {
    return "这个子代理还没有产生任何对话（codex 还没为它物化历史）";
  }
  return msg;
}

/** 把网关回的 turns 归一成前端 Turn（item 走 threadState 的 normalizeItem）。 */
export function toTurns(raw: RawTurn[]): Turn[] {
  return raw.map((t) => ({
    id: t.id,
    status: t.status || "completed",
    startedAt: t.startedAt ?? undefined,
    completedAt: t.completedAt ?? undefined,
    durationMs: t.durationMs ?? undefined,
    items: (t.items ?? [])
      .map((it) => normalizeItem(it))
      .filter((x): x is Item => x != null),
  }));
}

/** 拉一个 thread 的全量 turns（正序，最多 200 轮——与后端 LoadHistory 的 limit 一致）。 */
export async function fetchThreadTurns(threadId: string): Promise<Turn[]> {
  const res = await apiGet<TurnsResp>(
    `/api/thread/${encodeURIComponent(threadId)}/turns?limit=200&itemsView=full&sortDirection=asc`,
  );
  return toTurns(res.data ?? []);
}
