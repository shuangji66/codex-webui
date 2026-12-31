import { describe, expect, it } from "vitest";
import {
  binaryTokenText,
  contextPercent,
  formatCacheHit,
  formatCounts,
  formatSpeed,
  formatTokens,
  sessionTotal,
  throughput,
  uncachedInput,
} from "./usage";
import type { TokenUsage } from "../transport/types";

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
    cacheWriteInputTokens: 100,
    outputTokens: 100,
    reasoningOutputTokens: 20,
    totalTokens: 2100,
  },
  modelContextWindow: 258400,
  contextTokens: 2000,
  cacheHitRate: 0.75,
};

describe("formatTokens", () => {
  it("1000 进位与 1024 整齐值特判（与 ccweb 同口径）", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1000)).toBe("1K");
    expect(formatTokens(12400)).toBe("12.4K");
    expect(formatTokens(1000000)).toBe("1M");
    expect(formatTokens(1048576)).toBe("1M");
    expect(formatTokens(262144)).toBe("256K");
    // 256000 是十进制整齐值，不能按 1024 认成 250K。
    expect(formatTokens(256000)).toBe("256K");
    expect(formatTokens(1_200_000_000)).toBe("1.2B");
  });
});

describe("formatCacheHit", () => {
  it("≥99% 保留一位小数，否则取整；正好 100% 不写 100.0%", () => {
    expect(formatCacheHit(0.75)).toBe("75%");
    expect(formatCacheHit(0.984)).toBe("98%");
    expect(formatCacheHit(0.992)).toBe("99.2%");
    expect(formatCacheHit(0.9999)).toBe("100%");
    expect(formatCacheHit(1)).toBe("100%");
  });
});

describe("contextPercent", () => {
  it("上下文占窗口百分比；窗口缺 / 为 0 / 占用为 0 时 undefined", () => {
    expect(contextPercent(2000, 258400)).toBe(1);
    expect(contextPercent(200000, 258400)).toBe(77);
    expect(contextPercent(2000, 0)).toBeUndefined();
    expect(contextPercent(2000, undefined)).toBeUndefined();
    expect(contextPercent(0, 258400)).toBeUndefined();
    expect(contextPercent(300000, 258400)).toBe(100);
  });
});

describe("uncachedInput", () => {
  it("未命中 = input - cached - cacheWrite，夹到 0", () => {
    expect(uncachedInput(usage.last)).toBe(400);
    expect(uncachedInput({ ...usage.last, cachedInputTokens: 9999 })).toBe(0);
    expect(uncachedInput(undefined)).toBe(0);
  });
});

describe("sessionTotal", () => {
  it("取 total.totalTokens", () => {
    expect(sessionTotal(usage)).toBe(3150);
    expect(sessionTotal(undefined)).toBe(0);
  });
});

describe("formatCounts", () => {
  it("轮数 / 工具数 / 事件数按非零拼接", () => {
    expect(formatCounts(3, 131, 207)).toBe("3 轮 · 131 次工具 · 207 条事件");
    expect(formatCounts(0, 0, 0)).toBe("");
    expect(formatCounts(2, 0, 5)).toBe("2 轮 · 5 条事件");
  });
});

describe("throughput / formatSpeed", () => {
  it("tok/s = decodeTokens ÷ (decodeMs/1000)；缺数据时 undefined", () => {
    expect(throughput({ decodeMs: 2000, decodeTokens: 400 })).toBe(200);
    expect(throughput({ decodeMs: 0, decodeTokens: 400 })).toBeUndefined();
    expect(throughput({ decodeMs: 2000, decodeTokens: 0 })).toBeUndefined();
    expect(throughput(undefined)).toBeUndefined();
  });

  it("≥10 取整，<10 留一位小数", () => {
    expect(formatSpeed(200)).toBe("200");
    expect(formatSpeed(12.4)).toBe("12");
    expect(formatSpeed(3.45)).toBe("3.5");
    expect(formatSpeed(0.8)).toBe("0.8");
  });
});

describe("binaryTokenText", () => {
  it("只认 1000 制除不整、1024 制除得整的值", () => {
    expect(binaryTokenText(1048576)).toBe("1M");
    expect(binaryTokenText(256000)).toBeUndefined();
    expect(binaryTokenText(12345)).toBeUndefined();
  });
});
