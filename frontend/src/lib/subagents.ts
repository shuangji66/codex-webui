// 从消息流里收集子代理（纯函数，供页头「子智能体 N」入口与单测用）。
//
// 数据**完全来自消息流**（collabAgentToolCall / subAgentActivity 两个 item 类型），
// 不需要额外接口：子代理在 codex 里就是一个 thread，item 里带着它的 thread id。
//
// 与 ccweb 的子代理列表相比少了一大堆兜底（`taskType` 启发式、liveTasks 回填 task_id、
// 转录合并），因为 codex 协议直接给了 thread id 与状态；这里只做「按出现顺序去重 +
// 取最新状态」。

import type { Item } from "../transport/types";
import { collabView, subAgentActivityView } from "./items";

export interface SubagentEntry {
  threadId: string;
  /** 一句话说明它在做什么（派发 prompt 首行 / agentPath / 状态消息）。 */
  label: string;
  /** 协议状态（CollabAgentStatus 或 subAgentActivity.kind 映射后的词）。 */
  status: string;
  model: string;
}

/** 子代理状态（CollabAgentStatus）→ 中文标签。 */
export const SUBAGENT_STATUS_TEXT: Record<string, string> = {
  pendingInit: "准备中",
  running: "运行中",
  completed: "已完成",
  interrupted: "已中断",
  errored: "出错",
  shutdown: "已关闭",
  notFound: "找不到",
};

/**
 * 从消息流里收集子代理（按出现顺序，同一个 thread 只留一条，状态取最新的）。
 *
 * 状态来源有两个：`collabAgentToolCall.agentsStates[threadId].status` 是权威状态机，
 * `subAgentActivity.kind` 只有 started/interacted/interrupted/completed 四档。
 * 后者用于「状态机还没回报」时的兜底——两条都不认识就留空串，不猜。
 */
export function subagentEntries(items: Item[]): SubagentEntry[] {
  const byId = new Map<string, SubagentEntry>();
  const order: string[] = [];

  const touch = (id: string, patch: Partial<SubagentEntry>) => {
    if (!id) return;
    const cur = byId.get(id);
    if (!cur) {
      byId.set(id, {
        threadId: id,
        label: patch.label ?? "",
        status: patch.status ?? "",
        model: patch.model ?? "",
      });
      order.push(id);
      return;
    }
    byId.set(id, {
      ...cur,
      ...(patch.label ? { label: patch.label } : {}),
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.model ? { model: patch.model } : {}),
    });
  };

  for (const it of items) {
    if (it.type === "collabAgentToolCall") {
      const v = collabView(it);
      const prompt = (v.prompt || "").split("\n").find((l) => l.trim())?.trim() ?? "";
      for (const id of v.receiverThreadIds) {
        touch(id, { label: prompt, model: v.model });
      }
      for (const a of v.agents) {
        // agentsStates 的 status 是权威状态机；message 是「此刻在做什么」。
        touch(a.threadId, {
          status: a.status,
          ...(a.message ? { label: a.message } : {}),
        });
      }
      continue;
    }
    if (it.type === "subAgentActivity") {
      const v = subAgentActivityView(it);
      if (!v.agentThreadId) continue;
      // kind → 状态机词：completed/interrupted 与状态机同名，started/interacted → running。
      const mapped =
        v.kind === "completed"
          ? "completed"
          : v.kind === "interrupted"
            ? "interrupted"
            : v.kind
              ? "running"
              : "";
      touch(v.agentThreadId, {
        status: mapped,
        ...(v.agentPath ? { label: v.agentPath } : {}),
        ...(v.model ? { model: v.model } : {}),
      });
    }
  }

  return order.map((id) => byId.get(id)!).filter(Boolean);
}
