import { describe, expect, it } from "vitest";
import type { Item, Turn } from "../transport/types";
import {
  buildProcessRows,
  collapsedTurns,
  groupTitle,
  hiddenReplyIds,
  isProcessItem,
  replyCopyText,
  replyDividerIds,
  turnFinished,
  turnOutcome,
} from "./process";

function item(id: string, type: Item["type"], raw: Record<string, unknown> = {}): Item {
  return { id, type, raw: { id, type, ...raw } };
}

function turn(id: string, items: Item[], status = "completed"): Turn {
  return { id, status, items };
}

const reasoning = (id: string, text: string) => item(id, "reasoning", { content: [text] });
const agent = (id: string, text: string) => item(id, "agentMessage", { text });
const user = (id: string, text: string) =>
  item(id, "userMessage", { content: [{ type: "text", text }] });
const cmd = (id: string, command: string) => item(id, "commandExecution", { command, status: "completed" });
const change = (id: string, path: string) =>
  item(id, "fileChange", { changes: [{ path, kind: "update", diff: "+a\n-b" }] });

describe("isProcessItem", () => {
  it("reasoning 与工具算过程，正文与用户消息不算", () => {
    expect(isProcessItem(reasoning("r", "想"))).toBe(true);
    expect(isProcessItem(cmd("c", "ls"))).toBe(true);
    expect(isProcessItem(agent("a", "答"))).toBe(false);
    expect(isProcessItem(user("u", "问"))).toBe(false);
  });
});

describe("buildProcessRows", () => {
  it("标准档（group=false）不分组：连续过程逐条摊开，连续 reasoning 合成一行", () => {
    const rows = buildProcessRows([reasoning("r1", "一"), reasoning("r2", "二"), cmd("c1", "ls")], false);
    expect(rows.map((r) => r.type)).toEqual(["thinking", "item"]);
    expect(rows[0].type === "thinking" && rows[0].items.map((i) => i.id)).toEqual(["r1", "r2"]);
    expect(rows[1].type === "item" && rows[1].item.id).toBe("c1");
  });

  it("简洁档（group=true）把含工具的连续过程折成一组", () => {
    const rows = buildProcessRows([reasoning("r1", "想"), cmd("c1", "ls"), change("f1", "a.ts")], true);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe("process");
    expect(rows[0].type === "process" && rows[0].items.map((i) => i.id)).toEqual(["r1", "c1", "f1"]);
  });

  it("纯思考在简洁档也不成组（组头没有信息量）", () => {
    const rows = buildProcessRows([reasoning("r1", "一"), reasoning("r2", "二")], true);
    expect(rows.map((r) => r.type)).toEqual(["thinking"]);
  });

  it("单步过程不成组，正文打断过程", () => {
    const rows = buildProcessRows([cmd("c1", "ls"), agent("a1", "答"), cmd("c2", "pwd")], true);
    expect(rows.map((r) => r.type)).toEqual(["item", "item", "item"]);
    expect(rows.map((r) => (r.type === "item" ? r.item.id : ""))).toEqual(["c1", "a1", "c2"]);
  });
});

describe("groupTitle", () => {
  it("已结束按类别次数拼人话（两类用「并」连接）", () => {
    expect(groupTitle([cmd("c1", "ls"), change("f1", "a.ts")], "done", "zh")).toBe("执行了命令并修改了文件");
  });

  it("进行中取正在跑的那一步 + 摘要", () => {
    const running = item("c1", "commandExecution", { command: "npm test", status: "inProgress" });
    expect(groupTitle([running], "running", "zh")).toBe("正在运行命令 · npm test");
  });

  it("没有工具时退回「完成了思考」", () => {
    expect(groupTitle([reasoning("r1", "想")], "done", "zh")).toBe("完成了思考");
  });
});

describe("collapsedTurns", () => {
  const turnWithProcess = turn("t1", [user("u1", "问"), reasoning("r1", "想"), agent("a1", "答")]);

  it("已结束且正常的轮默认收起", () => {
    expect(collapsedTurns([turnWithProcess])).toEqual([true]);
  });

  it("没有过程的轮不算收起（纯问答没有那一行可点）", () => {
    expect(collapsedTurns([turn("t1", [user("u1", "问"), agent("a1", "答")])])).toEqual([false]);
  });

  it("还在跑的轮不算收起", () => {
    expect(collapsedTurns([turn("t1", turnWithProcess.items, "inProgress")])).toEqual([false]);
  });

  it("被中断 / 失败的轮不算收起", () => {
    expect(collapsedTurns([turn("t1", turnWithProcess.items, "interrupted")])).toEqual([false]);
    expect(collapsedTurns([turn("t1", turnWithProcess.items, "failed")])).toEqual([false]);
  });

  it("用户手动点过的那一轮以 manual 为准（含没做完的轮）", () => {
    expect(collapsedTurns([turnWithProcess], { manual: { t1: true } })).toEqual([false]);
    expect(collapsedTurns([turnWithProcess], { manual: { t1: false } })).toEqual([true]);
    expect(
      collapsedTurns([turn("t1", turnWithProcess.items, "interrupted")], { manual: { t1: false } }),
    ).toEqual([false]);
  });

  it("deferTail（下次发送时收起）下最新一轮保持展开，前面的轮照收", () => {
    const older = turn("t0", [user("u0", "问"), reasoning("r0", "想"), agent("a0", "答")]);
    expect(collapsedTurns([older, turnWithProcess], { deferTail: true })).toEqual([true, false]);
  });
});

describe("hiddenReplyIds", () => {
  it("收起态只留最后一条回答，过渡正文隐藏", () => {
    const t = turn("t1", [
      user("u1", "问"),
      agent("a1", "先看一下"),
      cmd("c1", "ls"),
      agent("a2", "最终回答"),
    ]);
    expect(Array.from(hiddenReplyIds(t, true))).toEqual(["a1"]);
  });

  it("展开态一条都不藏", () => {
    const t = turn("t1", [agent("a1", "过渡"), agent("a2", "最终")]);
    expect(hiddenReplyIds(t, false).size).toBe(0);
  });

  it("空白正文不算回复，不占「最后一条」的位置", () => {
    const t = turn("t1", [agent("a1", "过渡"), agent("a2", "   "), agent("a3", "最终")]);
    expect(Array.from(hiddenReplyIds(t, true))).toEqual(["a1"]);
  });
});

describe("replyDividerIds", () => {
  it("过渡正文跨过过程后的最后一段正文才加分隔线", () => {
    const t = turn("t1", [agent("a1", "先看一下"), cmd("c1", "ls"), agent("a2", "最终回答")]);
    expect(Array.from(replyDividerIds(t))).toEqual(["a2"]);
  });

  it("没有跨过过程时不画线（同一条回复被拆成多块）", () => {
    const t = turn("t1", [agent("a1", "第一块"), agent("a2", "第二块")]);
    expect(replyDividerIds(t).size).toBe(0);
  });

  it("只有一段正文时不画线", () => {
    const t = turn("t1", [cmd("c1", "ls"), agent("a1", "回答")]);
    expect(replyDividerIds(t).size).toBe(0);
  });

  it("没正常收尾（settled=false）时一条都不画", () => {
    const t = turn("t1", [agent("a1", "先看一下"), cmd("c1", "ls"), agent("a2", "半截")]);
    expect(replyDividerIds(t, undefined, false).size).toBe(0);
  });

  it("被「仅最终回答」藏掉的正文不参与分段", () => {
    const t = turn("t1", [agent("a1", "过渡"), cmd("c1", "ls"), agent("a2", "最终")]);
    // 过渡正文被藏掉后只剩一段可见正文 → 不画线。
    expect(replyDividerIds(t, new Set(["a1"])).size).toBe(0);
  });
});

describe("replyCopyText", () => {
  it("只给最后一条有正文的回答，且复制整轮正文输出", () => {
    const a1 = agent("a1", "先看目录");
    const a2 = agent("a2", "改好了");
    const t = turn("t1", [user("u1", "问"), reasoning("r1", "想"), a1, cmd("c1", "ls"), a2]);
    expect(replyCopyText(t, a1)).toBeUndefined();
    expect(replyCopyText(t, a2)).toBe("先看目录\n\n改好了");
  });

  it("一条回复被拆成多块时按空行拼起来", () => {
    const a1 = agent("a1", "第一段");
    const a2 = agent("a2", "第二段");
    const t = turn("t1", [a1, a2]);
    expect(replyCopyText(t, a2)).toBe("第一段\n\n第二段");
  });

  it("空白正文不算回复，不占「最后一条」的位置", () => {
    const a1 = agent("a1", "真正的答案");
    const t = turn("t1", [a1, agent("a2", "   ")]);
    expect(replyCopyText(t, a1)).toBe("真正的答案");
  });

  it("本轮没结束时不给复制", () => {
    const a1 = agent("a1", "正在改");
    const t = turn("t1", [a1], "inProgress");
    expect(replyCopyText(t, a1, false)).toBeUndefined();
    expect(replyCopyText(t, a1, true)).toBe("正在改");
  });

  it("过程项（reasoning / 工具）拿不到复制文本", () => {
    const a1 = agent("a1", "回答");
    const t = turn("t1", [reasoning("r1", "想"), cmd("c1", "ls"), a1]);
    expect(replyCopyText(t, t.items[0])).toBeUndefined();
    expect(replyCopyText(t, t.items[1])).toBeUndefined();
    expect(replyCopyText(t, a1)).toBe("回答");
  });
});

describe("turnFinished / turnOutcome", () => {
  it("inProgress 不算结束", () => {
    expect(turnFinished(turn("t", [], "inProgress"))).toBe(false);
    expect(turnFinished(turn("t", [], "completed"))).toBe(true);
  });

  it("结局按 status 归类", () => {
    expect(turnOutcome(turn("t", [], "completed"))).toBe("ok");
    expect(turnOutcome(turn("t", [], "interrupted"))).toBe("stopped");
    expect(turnOutcome(turn("t", [], "failed"))).toBe("failed");
  });
});
