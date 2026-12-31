import { describe, expect, it } from "vitest";
import type { Conversation, WorkspaceEntry } from "../transport/types";
import {
  SESSION_GROUP_LIMIT,
  belongsTo,
  cleanPath,
  sortConversations,
  workspaceFor,
  workspaceIndexOf,
} from "./workspaces";

const ws = (path: string, name = path): WorkspaceEntry => ({
  path,
  name,
  last_used: "",
  exists: true,
});

describe("工作区归属（对齐 ccweb 的 belongs）", () => {
  it("cleanPath 去空白与尾部斜杠，根目录归一成空串", () => {
    expect(cleanPath("/vol1/a/")).toBe("/vol1/a");
    expect(cleanPath("  /vol1/a  ")).toBe("/vol1/a");
    expect(cleanPath("/")).toBe("");
    expect(cleanPath(undefined)).toBe("");
  });

  it("belongsTo 认目录本身与其子目录，空路径不算任何工作区", () => {
    expect(belongsTo("/w/demo", "/w/demo")).toBe(true);
    expect(belongsTo("/w/demo/sub", "/w/demo")).toBe(true);
    expect(belongsTo("/w/demo2", "/w/demo")).toBe(false);
    expect(belongsTo("", "/w/demo")).toBe(false);
    expect(belongsTo("/w/demo", "")).toBe(false);
  });

  it("嵌套工作区取最长前缀", () => {
    const list = [ws("/w"), ws("/w/demo")];
    expect(workspaceIndexOf("/w/demo/sub", list)).toBe(1);
    expect(workspaceFor("/w/demo/sub", list)).toBe("/w/demo");
    expect(workspaceFor("/w/other", list)).toBe("/w");
    expect(workspaceFor("/elsewhere", list)).toBe("");
  });

  it("没有归属回 -1 / 空串", () => {
    expect(workspaceIndexOf("/x", [ws("/w")])).toBe(-1);
    expect(workspaceFor("/x", [])).toBe("");
  });
});

describe("会话排序与分组上限", () => {
  const conv = (id: string, updatedAt: number, pinned = false): Conversation => ({
    id,
    createdAt: 0,
    updatedAt,
    pinned,
  });

  it("置顶优先，其余按最近更新倒序", () => {
    const list = [conv("a", 1), conv("b", 3), conv("c", 2, true)];
    expect(sortConversations(list).map((c) => c.id)).toEqual(["c", "b", "a"]);
  });

  it("排序不修改入参", () => {
    const list = [conv("a", 1), conv("b", 2)];
    sortConversations(list);
    expect(list.map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("每组默认只露 5 条（对齐 ccweb / dsh 的侧栏导航口径）", () => {
    expect(SESSION_GROUP_LIMIT).toBe(5);
  });
});
