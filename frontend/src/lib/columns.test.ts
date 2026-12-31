import { describe, expect, it } from "vitest";
import {
  CENTER_MIN,
  CHAT_CONTENT_MIN,
  DOCK_MIN,
  RIGHTBAR_MIN,
  SIDEBAR_COLLAPSED,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  chatContentWidth,
  clampWidth,
  computeColumns,
} from "./columns";

describe("clampWidth", () => {
  it("夹进区间", () => {
    expect(clampWidth(200, 300, 680)).toBe(300);
    expect(clampWidth(900, 300, 680)).toBe(680);
    expect(clampWidth(420.4, 300, 680)).toBe(420);
  });

  it("min > max 时以 min 为准", () => {
    expect(clampWidth(500, 600, 400)).toBe(600);
  });
});

describe("computeColumns", () => {
  it("常规三栏按偏好宽度排开", () => {
    expect(computeColumns(1600, 280, 380)).toEqual({ sidebar: 280, center: 940, rightbar: 380 });
  });

  it("左栏偏好被夹进 264–420", () => {
    expect(computeColumns(1600, 100, 380).sidebar).toBe(SIDEBAR_MIN);
    expect(computeColumns(1600, 900, 380).sidebar).toBe(SIDEBAR_MAX);
  });

  it("左栏收起成 64px 图标栏（sidebar=0）", () => {
    expect(computeColumns(1600, 0, 380)).toEqual({
      sidebar: SIDEBAR_COLLAPSED,
      center: 1600 - SIDEBAR_COLLAPSED - 380,
      rightbar: 380,
    });
  });

  it("右栏右限受 70% 视口约束", () => {
    // 视口 1200：70% = 840 > 680，取 680 上限；可用空间 = 1200-280-420 = 500 → 取 500。
    expect(computeColumns(1200, 280, 680).rightbar).toBe(500);
    // 视口 900：可用 900-280-420 = 200 < 300 → 右栏整个让位。
    expect(computeColumns(900, 280, 380).rightbar).toBe(0);
    // 视口 1100：可用 400，右栏收窄到 400，对话区保住 420。
    const c = computeColumns(1100, 280, 680);
    expect(c.rightbar).toBe(400);
    expect(c.center).toBe(CENTER_MIN);
  });

  it("右栏 0 = 关闭，对话区吃掉全部剩余", () => {
    expect(computeColumns(1600, 280, 0)).toEqual({ sidebar: 280, center: 1320, rightbar: 0 });
  });

  it("视口小于停靠阈值时右栏让位（DOCK_MIN 同一口径）", () => {
    expect(computeColumns(DOCK_MIN - 1, 280, 380).rightbar).toBe(0);
    expect(computeColumns(DOCK_MIN, 280, 380).rightbar).toBe(RIGHTBAR_MIN);
  });

  it("三栏宽度之和恒等于视口", () => {
    for (const v of [800, 1024, 1280, 1440, 1920, 2560]) {
      for (const s of [0, 264, 300, 420]) {
        for (const r of [0, 300, 500, 680]) {
          const c = computeColumns(v, s, r);
          expect(c.sidebar + c.center + c.rightbar).toBe(v);
          expect(c.center).toBeGreaterThanOrEqual(c.rightbar > 0 ? CENTER_MIN : 0);
        }
      }
    }
  });
});

describe("chatContentWidth", () => {
  it("跟着对话区宽度按比例走，夹在 680–880", () => {
    expect(chatContentWidth(800)).toBe(CHAT_CONTENT_MIN);
    expect(chatContentWidth(1600)).toBe(880);
    expect(chatContentWidth(1200)).toBe(Math.round(1200 * 0.64));
    expect(chatContentWidth(1000)).toBe(CHAT_CONTENT_MIN);
  });

  it("还没量到宽度时回落最小值", () => {
    expect(chatContentWidth(0)).toBe(CHAT_CONTENT_MIN);
  });
});
