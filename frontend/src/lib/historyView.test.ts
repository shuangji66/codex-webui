// 历史记录页纯逻辑：搜索、排序、统计、选择集裁剪。
//
// 前端单测没有 jsdom / testing-library，交互路径都压在纯函数上，组件只做渲染。
import { describe, expect, it } from "vitest";
import type { Conversation, WorkspaceEntry } from "../transport/types";
import {
  filterHistory,
  historyStats,
  historyTitle,
  parseHistorySort,
  pruneSelection,
  relativeTime,
  sortHistory,
  workspaceLabel,
} from "./historyView";

const conv = (id: string, patch: Partial<Conversation> = {}): Conversation => ({
  id,
  createdAt: 0,
  updatedAt: 0,
  ...patch,
});

const ws = (path: string, name = ""): WorkspaceEntry => ({
  path,
  name,
  last_used: "",
  exists: true,
});

describe("历史页标题", () => {
  it("有标题用标题", () => {
    expect(historyTitle(conv("a", { title: " 修一个 bug ", threadId: "t-1" }))).toBe("修一个 bug");
  });

  it("没标题按有没有 thread 区分「未命名 / 新对话」", () => {
    expect(historyTitle(conv("a", { threadId: "t-1" }))).toBe("未命名");
    expect(historyTitle(conv("b"))).toBe("新对话");
    // 只有空白的标题也算没标题。
    expect(historyTitle(conv("c", { title: "   ", threadId: "t-2" }))).toBe("未命名");
  });
});

describe("工作区显示名", () => {
  it("取工作区自定义名，没有就用目录末级名", () => {
    const list = [ws("/w/demo", "演示"), ws("/w/plain")];
    expect(workspaceLabel("/w/demo/sub", list)).toBe("演示");
    expect(workspaceLabel("/w/plain", list)).toBe("plain");
  });

  it("不属于任何工作区返回「其他对话」", () => {
    expect(workspaceLabel("/elsewhere", [ws("/w/demo")])).toBe("其他对话");
    expect(workspaceLabel("", [ws("/w/demo")])).toBe("其他对话");
  });

  it("嵌套工作区取最长前缀", () => {
    const list = [ws("/w"), ws("/w/demo", "内层")];
    expect(workspaceLabel("/w/demo/x", list)).toBe("内层");
  });
});

describe("搜索过滤", () => {
  const list = [
    conv("a", { title: "修登录页", cwd: "/w/demo", threadId: "t-a" }),
    conv("b", { title: "", cwd: "/w/demo", threadId: "t-b" }),
    conv("c", { title: "别的", cwd: "/w/other" }),
  ];
  const workspaces = [ws("/w/demo", "演示"), ws("/w/other", "别的区")];

  it("空查询返回全部（副本）", () => {
    const out = filterHistory(list, "  ", workspaces);
    expect(out.map((c) => c.id)).toEqual(["a", "b", "c"]);
    expect(out).not.toBe(list);
  });

  it("按标题匹配（大小写不敏感）", () => {
    expect(filterHistory(list, "登录", workspaces).map((c) => c.id)).toEqual(["a"]);
  });

  it("能按「未命名」占位词搜到没标题的会话", () => {
    expect(filterHistory(list, "未命名", workspaces).map((c) => c.id)).toEqual(["b"]);
  });

  it("能按工作区显示名搜", () => {
    expect(filterHistory(list, "演示", workspaces).map((c) => c.id)).toEqual(["a", "b"]);
    expect(filterHistory(list, "别的区", workspaces).map((c) => c.id)).toEqual(["c"]);
  });

  it("不按路径搜（路径不展示在界面上）", () => {
    expect(filterHistory(list, "/w/", workspaces)).toHaveLength(0);
  });
});

describe("排序", () => {
  const list = [
    conv("old", { title: "乙", createdAt: 10, updatedAt: 300 }),
    conv("new", { title: "甲", createdAt: 30, updatedAt: 100 }),
    conv("mid", { title: "会话 10", createdAt: 20, updatedAt: 200 }),
    conv("num2", { title: "会话 2", createdAt: 5, updatedAt: 50 }),
  ];

  it("最近更新：updatedAt 倒序", () => {
    expect(sortHistory(list, "recent").map((c) => c.id)).toEqual(["old", "mid", "new", "num2"]);
  });

  it("创建时间：createdAt 倒序", () => {
    expect(sortHistory(list, "created").map((c) => c.id)).toEqual(["new", "mid", "old", "num2"]);
  });

  it("名称排列：中文按拼音序，数字按数值（会话 2 在会话 10 前）", () => {
    const out = sortHistory(list, "title").map((c) => historyTitle(c));
    expect(out.indexOf("会话 2")).toBeLessThan(out.indexOf("会话 10"));
    // 中文拼音：甲 (jia) < 乙 (yi)
    expect(out.indexOf("甲")).toBeLessThan(out.indexOf("乙"));
  });

  it("不修改入参", () => {
    const before = list.map((c) => c.id);
    sortHistory(list, "recent");
    expect(list.map((c) => c.id)).toEqual(before);
  });
});

describe("页头统计", () => {
  it("总数与已归档数", () => {
    const list = [conv("a"), conv("b", { archived: true }), conv("c", { archived: true })];
    expect(historyStats(list)).toEqual({ total: 3, archived: 2 });
    expect(historyStats([])).toEqual({ total: 0, archived: 0 });
  });
});

describe("选择集裁剪", () => {
  it("筛掉不可见的选中项", () => {
    const selected = new Set(["a", "b", "c"]);
    const next = pruneSelection(selected, ["a", "c"]);
    expect([...next].sort()).toEqual(["a", "c"]);
  });

  it("没有变化时返回原集合（避免多余渲染）", () => {
    const selected = new Set(["a"]);
    expect(pruneSelection(selected, ["a", "b"])).toBe(selected);
  });

  it("空集合原样返回", () => {
    const selected = new Set<string>();
    expect(pruneSelection(selected, ["a"])).toBe(selected);
  });
});

describe("排序方式解析", () => {
  it("非法值回落最近更新", () => {
    expect(parseHistorySort(null)).toBe("recent");
    expect(parseHistorySort("nope")).toBe("recent");
    expect(parseHistorySort(1)).toBe("recent");
  });

  it("合法值原样读回", () => {
    expect(parseHistorySort("created")).toBe("created");
    expect(parseHistorySort("title")).toBe("title");
    expect(parseHistorySort("recent")).toBe("recent");
  });
});

describe("相对时间", () => {
  const now = new Date(2026, 11, 31, 12, 0).getTime();
  /** 入参是 Unix 秒（后端 Record 的 createdAt/updatedAt 就是秒）。 */
  const ago = (min: number) => Math.floor((now - min * 60_000) / 1000);

  it("刚刚 / 分钟 / 小时 / 天", () => {
    expect(relativeTime(ago(0), now)).toBe("刚刚");
    expect(relativeTime(ago(5), now)).toBe("5 分钟前");
    expect(relativeTime(ago(90), now)).toBe("1 小时前");
    expect(relativeTime(ago(60 * 25), now)).toBe("1 天前");
    expect(relativeTime(ago(60 * 24 * 3), now)).toBe("3 天前");
  });

  it("入参按秒解析，不当毫秒用（否则渲染成 1970 年）", () => {
    const out = relativeTime(ago(60 * 24 * 30), now);
    expect(out).not.toContain("1970");
    expect(out).toContain("12月");
  });

  it("一周以上只写月日；跨年补年份", () => {
    const sameYear = Math.floor(new Date(2026, 9, 5).getTime() / 1000);
    expect(relativeTime(sameYear, now)).not.toContain("年");
    const lastYear = Math.floor(new Date(2025, 9, 5).getTime() / 1000);
    expect(relativeTime(lastYear, now)).toContain("2025");
  });

  it("未知时刻（0 / NaN）返回空串", () => {
    expect(relativeTime(0, now)).toBe("");
    expect(relativeTime(Number.NaN, now)).toBe("");
  });
});
