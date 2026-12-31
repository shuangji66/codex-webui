import { describe, expect, it } from "vitest";
import { clockTime } from "./time";

// 用本地时间构造时刻：clockTime 按浏览器本地时区渲染，硬编码 UTC 毫秒会在
// 不同时区的 CI 上漂。
const at = (h: number, m: number, day = 31, month = 11, year = 2026) =>
  new Date(year, month, day, h, m).getTime();

describe("clockTime", () => {
  it("当天只写时分，24 小时制", () => {
    const now = at(23, 0);
    expect(clockTime(at(14, 23), now)).toBe("14:23");
  });

  it("午夜是 00:05 不是 24:05", () => {
    const now = at(23, 0);
    expect(clockTime(at(0, 5), now)).toBe("00:05");
  });

  it("不是当天补月日", () => {
    const now = at(10, 0, 31, 11, 2026);
    expect(clockTime(at(14, 23, 2, 0, 2026), now)).toBe("1月2日 14:23");
  });

  it("不是当年再补年份", () => {
    const now = at(10, 0, 31, 11, 2026);
    expect(clockTime(at(14, 23, 2, 0, 2025), now)).toBe("2025年1月2日 14:23");
  });

  it("未知时刻（0 / NaN）返回空串，不渲染 1970", () => {
    expect(clockTime(0)).toBe("");
    expect(clockTime(Number.NaN)).toBe("");
  });
});
