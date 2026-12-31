import { describe, expect, it } from "vitest";
import {
  addLocalDays,
  earliestDayToLocalMs,
  formatScale,
  groupHoursByLocalDay,
  niceCeil,
  parseLocalInput,
  pickAxisTickIndices,
  rangeWindow,
  startOfLocalDay,
  toLocalInput,
  utcHourToMs,
} from "./usageRange";

describe("rangeWindow", () => {
  const now = new Date(2026, 0, 15, 12, 0, 0).getTime();

  it("今日：本地自然日 0 点 → 现在", () => {
    const w = rangeWindow("today", now);
    expect(w.from).toBe(startOfLocalDay(now));
    expect(w.to).toBe(now);
  });

  it("7 天：今天往前 6 天 0 点 → 现在", () => {
    const w = rangeWindow("7d", now);
    expect(w.from).toBe(addLocalDays(startOfLocalDay(now), -6));
    expect(w.to).toBe(now);
  });

  it("全部：用 earliest；缺失时退回 30 天；夹到 400 天上限内", () => {
    const withEarliest = rangeWindow("all", now, "20250101");
    expect(withEarliest.from).toBeLessThan(withEarliest.to);
    expect(withEarliest.from).toBeGreaterThanOrEqual(addLocalDays(startOfLocalDay(now), -399));
    // earliest 很早（1970 之前不合法，这里用 2020 年验证被夹到 400 天内）
    const clamped = rangeWindow("all", now, "20200101");
    expect(clamped.from).toBeGreaterThanOrEqual(addLocalDays(startOfLocalDay(now), -399));
    // 没有 earliest 时退回 30 天
    const fallback = rangeWindow("all", now);
    expect(fallback.from).toBe(addLocalDays(startOfLocalDay(now), -30));
  });
});

describe("时间换算", () => {
  it("earliestDayToLocalMs 解析 UTC 日", () => {
    expect(earliestDayToLocalMs("20260101")).toBe(Date.UTC(2026, 0, 1));
    expect(earliestDayToLocalMs("bad")).toBeUndefined();
    expect(earliestDayToLocalMs(undefined)).toBeUndefined();
  });

  it("parseLocalInput / toLocalInput 往返", () => {
    const ms = new Date(2026, 0, 1, 10, 30).getTime();
    const s = toLocalInput(ms);
    expect(s).toBe("2026-01-01T10:30");
    expect(parseLocalInput(s)).toBe(ms);
    expect(parseLocalInput("")).toBeUndefined();
  });

  it("utcHourToMs 解析小时键（含旧的无 T 写法）", () => {
    expect(utcHourToMs("20260101T10")).toBe(Date.UTC(2026, 0, 1, 10));
    expect(utcHourToMs("2026010110")).toBe(Date.UTC(2026, 0, 1, 10));
    expect(utcHourToMs("bad")).toBeUndefined();
  });
});

describe("groupHoursByLocalDay", () => {
  it("按本地自然日归并输入侧与输出", () => {
    const days = groupHoursByLocalDay([
      { hour: "20260101T10", usage: { in: 100, cr: 200, cw: 0, out: 10, req: 1 } },
      { hour: "20260101T11", usage: { in: 50, cr: 0, cw: 0, out: 5, req: 1 } },
    ]);
    expect(days).toHaveLength(1);
    expect(days[0]!.input).toBe(350);
    expect(days[0]!.output).toBe(15);
    expect(days[0]!.total).toBe(365);
  });
});

describe("图表刻度", () => {
  it("niceCeil 抬到好看刻度且不低于原值", () => {
    expect(niceCeil(0)).toBe(0);
    expect(niceCeil(803_600_000)).toBe(1_000_000_000);
    expect(niceCeil(620_000)).toBe(800_000);
    expect(niceCeil(120_000)).toBe(120_000);
  });

  it("formatScale 非整数倍保留一位小数", () => {
    expect(formatScale(0)).toBe("0");
    expect(formatScale(2000)).toBe("2K");
    expect(formatScale(4_370_000)).toBe("4.4M");
  });

  it("pickAxisTickIndices 均匀铺满且含首尾", () => {
    expect(pickAxisTickIndices(0, 320)).toEqual([]);
    expect(pickAxisTickIndices(1, 320)).toEqual([0]);
    expect(pickAxisTickIndices(2, 320)).toEqual([0, 1]);
    const ticks = pickAxisTickIndices(30, 600);
    expect(ticks[0]).toBe(0);
    expect(ticks[ticks.length - 1]).toBe(29);
    // 不重复且递增
    for (let i = 1; i < ticks.length; i++) expect(ticks[i]).toBeGreaterThan(ticks[i - 1]!);
  });
});
