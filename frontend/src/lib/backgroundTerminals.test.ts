import { describe, expect, it } from "vitest";
import { formatElapsed, formatKB, terminalSummary } from "./backgroundTerminals";
import { subagentEntries } from "./subagents";
import type { Item } from "../transport/types";

function item(id: string, type: Item["type"], raw: Record<string, unknown> = {}): Item {
  return { id, type, raw: { id, type, ...raw } };
}

describe("formatElapsed", () => {
  it("秒 / 分 / 小时", () => {
    expect(formatElapsed(8_400)).toBe("8 秒");
    expect(formatElapsed(80_000)).toBe("1 分 20 秒");
    expect(formatElapsed(120_000)).toBe("2 分");
    expect(formatElapsed(3_900_000)).toBe("1 小时 5 分");
  });

  it("非法值回空串", () => {
    expect(formatElapsed(-1)).toBe("");
    expect(formatElapsed(Number.NaN)).toBe("");
  });
});

describe("formatKB", () => {
  it("KB / MB", () => {
    expect(formatKB(512)).toBe("512 KB");
    expect(formatKB(2048)).toBe("2.0 MB");
  });
});

describe("terminalSummary", () => {
  it("取命令首行，空命令回落 processId", () => {
    expect(terminalSummary({ processId: "1", itemId: "", command: "npm run dev\n--watch", cwd: "" })).toBe(
      "npm run dev",
    );
    expect(terminalSummary({ processId: "77", itemId: "", command: "  ", cwd: "" })).toBe("77");
  });
});

describe("subagentEntries", () => {
  it("从 collabAgentToolCall 收集子代理（去重 + 取最新状态）", () => {
    const items: Item[] = [
      item("i1", "collabAgentToolCall", {
        tool: "spawnAgent",
        status: "inProgress",
        prompt: "调研一下渲染\n第二行",
        model: "gpt-5",
        senderThreadId: "p",
        receiverThreadIds: ["c1", "c2"],
        agentsStates: { c1: { status: "running", message: "正在读文件" } },
      }),
      item("i2", "collabAgentToolCall", {
        tool: "wait",
        status: "completed",
        senderThreadId: "p",
        receiverThreadIds: [],
        agentsStates: { c1: { status: "completed", message: "做完了" }, c2: { status: "errored" } },
      }),
    ];
    const entries = subagentEntries(items);
    expect(entries.map((e) => e.threadId)).toEqual(["c1", "c2"]);
    expect(entries[0]).toMatchObject({ status: "completed", label: "做完了", model: "gpt-5" });
    expect(entries[1]).toMatchObject({ status: "errored", label: "调研一下渲染" });
  });

  it("subAgentActivity 兜底：started/interacted 映射成 running，completed/interrupted 同名", () => {
    const items: Item[] = [
      item("a1", "subAgentActivity", { kind: "started", agentThreadId: "c9", agentPath: "/root/c9" }),
      item("a2", "subAgentActivity", { kind: "completed", agentThreadId: "c9" }),
    ];
    const entries = subagentEntries(items);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ threadId: "c9", status: "completed", label: "/root/c9" });

    const onlyStarted = subagentEntries([
      item("a3", "subAgentActivity", { kind: "interacted", agentThreadId: "c8" }),
    ]);
    expect(onlyStarted[0].status).toBe("running");
  });

  it("没有子代理时返回空数组（页头入口据此不渲染）", () => {
    expect(subagentEntries([item("x", "agentMessage", { text: "hi" })])).toEqual([]);
  });
});

import { humanizeTurnsError, toTurns } from "./subagentTurns";

describe("toTurns", () => {
  it("归一 item 并保留 turn 元数据", () => {
    const turns = toTurns([
      {
        id: "t1",
        status: "completed",
        startedAt: 10,
        completedAt: 20,
        durationMs: 10000,
        items: [
          { id: "i1", type: "agentMessage", text: "hi" },
          // 没有 id 的 item 直接丢掉（normalizeItem 回 null）。
          { type: "agentMessage", text: "bad" },
        ],
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ id: "t1", status: "completed", durationMs: 10000 });
    expect(turns[0].items).toHaveLength(1);
    expect(turns[0].items[0].raw.text).toBe("hi");
  });

  it("缺 status 时按 completed 兜底", () => {
    expect(toTurns([{ id: "t2" }])[0].status).toBe("completed");
  });
});

describe("humanizeTurnsError", () => {
  it("未物化的 thread 折成人话，其余原样返回", () => {
    expect(humanizeTurnsError("thread x is not materialized yet; ...")).toContain("还没有产生任何对话");
    expect(humanizeTurnsError("boom")).toBe("boom");
  });
});
