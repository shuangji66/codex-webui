// 底栏用量块与弹层的渲染约束（SSR 静态渲染断言；本仓库前端单测没有 jsdom）。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { UsageStats } from "./UsageStats";
import type { TokenUsage } from "../../transport/types";

const usage: TokenUsage = {
  total: {
    inputTokens: 3000,
    cachedInputTokens: 2300,
    cacheWriteInputTokens: 0,
    outputTokens: 150,
    reasoningOutputTokens: 30,
    totalTokens: 3150,
  },
  last: {
    inputTokens: 2000,
    cachedInputTokens: 1500,
    cacheWriteInputTokens: 0,
    outputTokens: 100,
    reasoningOutputTokens: 20,
    totalTokens: 2100,
  },
  modelContextWindow: 258400,
  contextTokens: 2000,
  cacheHitRate: 0.75,
};

describe("UsageStats", () => {
  it("有 sessionStats 时底栏显示 tok/s", () => {
    const html = renderToStaticMarkup(
      <UsageStats usage={usage} sessionStats={{ decodeMs: 2000, decodeTokens: 400 }} turns={1} tools={0} events={0} />,
    );
    expect(html).toContain("200 tok/s");
  });

  it("没有 sessionStats 时不显示 tok/s", () => {
    const html = renderToStaticMarkup(<UsageStats usage={usage} turns={1} tools={0} events={0} />);
    expect(html).not.toContain("tok/s");
  });

  it("没有用量时不渲染", () => {
    expect(renderToStaticMarkup(<UsageStats usage={undefined} turns={0} tools={0} events={0} />)).toBe("");
  });

  it("底栏按钮显示轮数 / 累计 / 占用百分比", () => {
    const html = renderToStaticMarkup(<UsageStats usage={usage} turns={3} tools={10} events={20} />);
    expect(html).toContain("3 轮");
    expect(html).toContain("3.1K"); // 3150 → 3.1K（1000 进位）
    expect(html).toContain("1%"); // 2000 / 258400
    expect(html).toContain("aria-haspopup=\"dialog\"");
  });

  it("只有占用没有轮数时也出按钮（会话累计与缓存明细是独立的数）", () => {
    const html = renderToStaticMarkup(<UsageStats usage={usage} turns={0} tools={0} events={0} />);
    expect(html).toContain("1%");
  });

  it("上下文占用超过 85% 时圆环转红", () => {
    const high = { ...usage, contextTokens: 250000 };
    const html = renderToStaticMarkup(<UsageStats usage={high} turns={1} tools={0} events={0} />);
    expect(html).toContain("text-danger");
    expect(html).toContain("97%");
  });
});
