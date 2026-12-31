import { describe, expect, it } from "vitest";
import { applyEvent, applySnapshot, initialThreadState } from "./threadState";
import type { Snapshot } from "../transport/types";

function baseSnap(): Snapshot {
  return { meta: { id: "t1" }, status: "idle", turns: [], pending: [] };
}

// thread/tokenUsage/updated 的载荷形状（后端归一后的 TokenUsage 投影）。
const usageEvent = {
  threadId: "t1",
  turnId: "turn1",
  total: { inputTokens: 3000, cachedInputTokens: 2300, cacheWriteInputTokens: 0, outputTokens: 150, reasoningOutputTokens: 30, totalTokens: 3150 },
  last: { inputTokens: 2000, cachedInputTokens: 1500, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20, totalTokens: 2100 },
  modelContextWindow: 258400,
  contextTokens: 2000,
  cacheHitRate: 0.75,
};

describe("thread/tokenUsage/updated 归约", () => {
  it("接受后端的 TokenUsage 投影并写进 snapshot", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "thread/tokenUsage/updated", usageEvent);
    expect(s.snapshot!.tokenUsage?.contextTokens).toBe(2000);
    expect(s.snapshot!.tokenUsage?.modelContextWindow).toBe(258400);
    expect(s.snapshot!.tokenUsage?.cacheHitRate).toBe(0.75);
  });

  it("兼容老形状（tokenUsage 嵌套一层）", () => {
    let s = applySnapshot(baseSnap());
    s = applyEvent(s, "thread/tokenUsage/updated", {
      threadId: "t1",
      turnId: "turn1",
      tokenUsage: {
        total: { totalTokens: 1050, inputTokens: 1000, outputTokens: 50 },
        last: { totalTokens: 1050, inputTokens: 1000, outputTokens: 50 },
        modelContextWindow: 128000,
      },
    });
    const tu = s.snapshot!.tokenUsage;
    expect(tu).toBeTruthy();
    expect(tu?.total?.totalTokens).toBe(1050);
    expect(tu?.modelContextWindow).toBe(128000);
  });

  it("没有 snapshot 时忽略（与其它事件一致）", () => {
    const s = initialThreadState();
    expect(applyEvent(s, "thread/tokenUsage/updated", usageEvent)).toBe(s);
  });
});
