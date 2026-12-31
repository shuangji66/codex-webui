import { describe, expect, it } from "vitest";
import { applyEvent, applySnapshot, initialThreadState } from "./threadState";
import { agentMessageText, userMessageText } from "../lib/items";
import type { Snapshot } from "../transport/types";

function baseSnap(): Snapshot {
  return {
    meta: { id: "t1" },
    status: "idle",
    turns: [],
    pending: [],
  };
}

describe("threadState", () => {
  it("空状态先 applySnapshot 再接收 item", () => {
    let s = initialThreadState();
    s = applyEvent(s, "item/started", {
      turnId: "turn1",
      startedAtMs: 10,
      item: { id: "i1", type: "agentMessage", raw: { id: "i1", type: "agentMessage", text: "" } },
    });
    expect(s.snapshot).toBeNull();
  });

  it("agentMessage delta 累积，completed 用权威文本覆盖", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "item/started", {
      turnId: "turn1",
      startedAtMs: 10,
      item: { id: "i1", type: "agentMessage", raw: { id: "i1", type: "agentMessage", text: "" } },
    });
    s = applyEvent(s, "item/delta", { itemId: "i1", kind: "agentMessage", delta: "你好" });
    s = applyEvent(s, "item/delta", { itemId: "i1", kind: "agentMessage", delta: "，世界" });

    expect(s.snapshot!.turns[0].items[0].raw.text).toBe("你好，世界");

    s = applyEvent(s, "item/completed", {
      turnId: "turn1",
      completedAtMs: 50,
      item: { id: "i1", type: "agentMessage", raw: { id: "i1", type: "agentMessage", text: "你好，世界！" } },
    });
    expect(s.snapshot!.turns[0].items).toHaveLength(1);
    expect(s.snapshot!.turns[0].items[0].raw.text).toBe("你好，世界！");
    expect(s.snapshot!.turns[0].items[0].completedAtMs).toBe(50);
    expect(s.snapshot!.turns[0].items[0].startedAtMs).toBe(10);
  });

  it("delta 早于 item/started 到达时不丢字", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "item/delta", { itemId: "i9", kind: "agentMessage", delta: "第一段" });
    expect(s.snapshot!.turns.length).toBe(1);
    expect(s.snapshot!.turns[0].items[0].raw.text).toBe("第一段");
  });

  it("commandOutput delta 追加到 aggregatedOutput", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "item/started", {
      turnId: "t",
      item: { id: "c1", type: "commandExecution", raw: { id: "c1", type: "commandExecution", status: "inProgress" } },
    });
    s = applyEvent(s, "item/delta", { itemId: "c1", kind: "commandOutput", delta: "out\n" });
    expect(s.snapshot!.turns[0].items[0].raw.aggregatedOutput).toBe("out\n");
  });

  it("数字 requestId（codex 实测 id 从 0 起）的审批要接住，不能被当假值丢掉", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "approval/request", {
      requestId: 0,
      method: "item/commandExecution/requestApproval",
      params: {},
      receivedAtMs: 1,
    });
    expect(s.pending).toHaveLength(1);
    // 同一条重复推送去重（数字与字符串两种形态都算同一条）
    s = applyEvent(s, "approval/request", {
      requestId: "0",
      method: "item/commandExecution/requestApproval",
      params: {},
      receivedAtMs: 2,
    });
    expect(s.pending).toHaveLength(1);
    s = applyEvent(s, "approval/resolved", { requestId: 0 });
    expect(s.pending).toHaveLength(0);
  });

  it("审批挂起去重，resolved 移除", () => {
    let s = applySnapshot(baseSnap());
    const pa = { requestId: "7", method: "item/commandExecution/requestApproval", params: {}, receivedAtMs: 1 };
    s = applyEvent(s, "approval/request", pa);
    s = applyEvent(s, "approval/request", pa);
    expect(s.pending).toHaveLength(1);
    s = applyEvent(s, "approval/resolved", { requestId: 7 });
    expect(s.pending).toHaveLength(0);
  });

  it("turn/completed 清理该轮的挂起审批", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "approval/request", {
      requestId: "8",
      method: "item/fileChange/requestApproval",
      params: {},
      turnId: "turn1",
      receivedAtMs: 1,
    });
    s = applyEvent(s, "turn/completed", { turn: { id: "turn1", status: "completed", items: [] } });
    expect(s.pending).toHaveLength(0);
    expect(s.snapshot!.turns[0].status).toBe("completed");
  });

  it("thread/status/changed 更新状态与 activeFlags", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "thread/status/changed", { status: "active", activeFlags: ["waitingOnApproval"] });
    expect(s.snapshot!.status).toBe("active");
    expect(s.snapshot!.activeFlags).toContain("waitingOnApproval");
  });

  it("reasoningSummary delta 按 summaryIndex 累积进字符串数组", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "item/started", {
      turnId: "t1",
      item: { id: "r1", type: "reasoning", raw: { id: "r1", type: "reasoning", summary: [], content: [] } },
    });
    s = applyEvent(s, "item/delta", { itemId: "r1", kind: "reasoningSummary", summaryIndex: 0, delta: "先" });
    s = applyEvent(s, "item/delta", { itemId: "r1", kind: "reasoningSummary", summaryIndex: 0, delta: "想" });
    expect(s.snapshot!.turns[0].items[0].raw.summary).toEqual(["先想"]);

    // 第二段（summaryPartAdded 之后 summaryIndex=1）
    s = applyEvent(s, "item/delta", { itemId: "r1", kind: "reasoningSummary", summaryIndex: 1, delta: "再想" });
    expect(s.snapshot!.turns[0].items[0].raw.summary).toEqual(["先想", "再想"]);
  });

  it("reasoning 正文 delta 按 contentIndex 累积，不带 index 时追加到末段", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "item/started", {
      turnId: "t1",
      item: { id: "r1", type: "reasoning", raw: { id: "r1", type: "reasoning", summary: [], content: [] } },
    });
    s = applyEvent(s, "item/delta", { itemId: "r1", kind: "reasoning", contentIndex: 0, delta: "正文" });
    s = applyEvent(s, "item/delta", { itemId: "r1", kind: "reasoning", delta: "续写" });
    expect(s.snapshot!.turns[0].items[0].raw.content).toEqual(["正文续写"]);
  });

  it("reasoning delta 早于 item/started 到达时不丢字", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "item/delta", { itemId: "r9", kind: "reasoningSummary", summaryIndex: 0, delta: "摘要" });
    const it = s.snapshot!.turns[0].items[0];
    expect(it.type).toBe("reasoning");
    expect(it.raw.summary).toEqual(["摘要"]);
  });

  it("快照里 items 为 null（Go nil 切片）时归一成空数组，不炸 TurnView", () => {
    const raw = '{"meta":{"id":"t1"},"status":"active","turns":[{"id":"turn1","status":"inProgress","items":null}]}';
    const s = applySnapshot(JSON.parse(raw));
    expect(s.snapshot!.turns[0].items).toEqual([]);
    // TurnView 的第一句就是对 items 调 filter
    expect(() => s.snapshot!.turns[0].items.filter((i) => i.type === "userMessage")).not.toThrow();
  });

  // WS 增量事件（item/started、item/completed、turn/started）带的是 codex 的原始扁平 item，
  // 没有 {id,type,raw} 的 raw 包裹；渲染层统一读 it.raw，不归一就会
  // `Cannot read properties of undefined` 白屏（发送消息必现）。
  it("item/started 的扁平 item 包成 {id,type,raw}，渲染不炸", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "turn/started", { turn: { id: "turn1", status: "inProgress", items: [] } });
    s = applyEvent(s, "item/started", {
      turnId: "turn1",
      startedAtMs: 1,
      item: { id: "i1", type: "userMessage", content: [{ type: "text", text: "你好" }] },
    });
    const it = s.snapshot!.turns[0].items[0];
    expect(it.raw).toBeTruthy();
    expect(userMessageText(it)).toBe("你好");
    expect(it.startedAtMs).toBe(1);
  });

  it("turn/started 里带的 items 同样归一化", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "turn/started", {
      turn: {
        id: "turn1",
        status: "inProgress",
        items: [{ id: "i1", type: "agentMessage", text: "hi" }],
      },
    });
    expect(agentMessageText(s.snapshot!.turns[0].items[0])).toBe("hi");
  });

  it("快照里已包装的 item 不被二次包装", () => {
    const s = applySnapshot({
      meta: { id: "t1" },
      status: "idle",
      turns: [
        {
          id: "turn1",
          status: "completed",
          items: [{ id: "i1", type: "agentMessage", raw: { id: "i1", type: "agentMessage", text: "ok" } }],
        },
      ],
    });
    const it = s.snapshot!.turns[0].items[0];
    expect(agentMessageText(it)).toBe("ok");
    expect((it.raw as Record<string, unknown>).raw).toBeUndefined();
  });

  it("thread/settings/updated 更新审批策略与审查者（与后端 events.go 对齐）", () => {
    let s = applySnapshot({
      meta: { id: "t1", sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" },
      status: "idle",
      turns: [],
      pending: [],
    });
    s = applyEvent(s, "thread/settings/updated", {
      sandboxPolicy: { type: "readOnly", networkAccess: false },
      approvalPolicy: "never",
      approvalsReviewer: "auto_review",
      model: "gpt-x",
    });
    expect(s.snapshot!.meta.sandbox).toBe("read-only");
    expect(s.snapshot!.meta.approvalPolicy).toBe("never");
    expect(s.snapshot!.meta.approvalsReviewer).toBe("auto_review");
    expect(s.snapshot!.meta.model).toBe("gpt-x");
  });

  it("thread/settings/updated 的 granular 审批策略记成 granular", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "thread/settings/updated", {
      approvalPolicy: { granular: { sandbox_approval: true, rules: true, mcp_elicitations: false } },
    });
    expect(s.snapshot!.meta.approvalPolicy).toBe("granular");
  });
});

describe("队列与插话状态", () => {
  it("snapshot 保留客户端已有的 queue 与 echoes；queue/changed 与 items/pruned 生效", () => {
    const snap = { meta: { id: "t1" }, status: "idle", turns: [] };
    let st = applySnapshot(snap as never);
    st = applyEvent(st, "queue/changed", { threadId: "t1", paused: false, items: [{ id: "q1", clientUserMessageId: "qc1", text: "排队的", createdAt: 1 }] });
    st = { ...st, echoes: [{ localId: "echo-x", clientUserMessageId: "cx", text: "x", placement: "steering" as const, createdAt: 1 }] };
    st = applyEvent(st, "snapshot", { ...snap, turns: [{ id: "turn1", status: "inProgress", items: [{ id: "a_old", type: "agentMessage", startedAtMs: 100, text: "半截" }] }] });
    expect(st.queue?.items).toHaveLength(1);
    expect(st.echoes).toHaveLength(1);
    st = applyEvent(st, "items/pruned", { threadId: "t1", itemIds: ["a_old"] });
    expect(st.snapshot?.turns[0]?.items).toHaveLength(0);
  });
});

describe("回归：增量事件不能丢 queue 与 echoes", () => {
  it("item/started、item/delta、turn/completed 都不抹掉本地队列与乐观回显", () => {
    let st = applySnapshot({ meta: { id: "t1" }, status: "active", turns: [{ id: "turn1", status: "inProgress", items: [] }] } as never);
    st = applyEvent(st, "queue/changed", { threadId: "t1", paused: false, items: [{ id: "q1", clientUserMessageId: "qc1", text: "排队", createdAt: 1 }] });
    st = { ...st, echoes: [{ localId: "echo-1", clientUserMessageId: "c1", text: "插话", placement: "steering" as const, createdAt: Date.now() }] };
    st = applyEvent(st, "item/started", { turnId: "turn1", item: { id: "a1", type: "agentMessage", text: "" } });
    expect(st.queue?.items).toHaveLength(1);
    expect(st.echoes).toHaveLength(1);
    st = applyEvent(st, "item/delta", { turnId: "turn1", itemId: "a1", kind: "agentMessage", delta: "hi" });
    expect(st.queue?.items).toHaveLength(1);
    expect(st.echoes).toHaveLength(1);
    st = applyEvent(st, "turn/completed", { turn: { id: "turn1", status: "completed", items: [{ id: "a1", type: "agentMessage", text: "hi" }] } });
    expect(st.queue?.items).toHaveLength(1);
    // 注意：echo placement=steering 在 turn/completed 不在这里清（store 的 retireEchoes 统一清），applyEvent 只保证不丢字段。
    expect(st.echoes).toHaveLength(1);
  });
});
