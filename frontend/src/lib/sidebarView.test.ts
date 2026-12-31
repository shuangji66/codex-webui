import { describe, expect, it } from "vitest";
import type { Conversation, Snapshot, WorkspaceEntry } from "../transport/types";
import {
  FLAT_KEY,
  OTHER_KEY,
  applyOrder,
  canDrop,
  dropHalf,
  flattenWorkspaceTree,
  matchArchive,
  movePath,
  moveStep,
  moveTo,
  parseView,
  pinnedFirst,
  sessionMark,
  sortGroup,
} from "./sidebarView";

const conv = (id: string, updatedAt: number, extra: Partial<Conversation> = {}): Conversation => ({
  id,
  createdAt: 0,
  updatedAt,
  ...extra,
});

const ws = (path: string): WorkspaceEntry => ({ path, name: path, last_used: "", exists: true });

describe("视图偏好解析", () => {
  it("非法值回落默认", () => {
    expect(parseView(null)).toEqual({ group: "workspace", sort: "recent", archive: "hide" });
    expect(parseView({ group: "x", sort: 1, archive: true })).toEqual({
      group: "workspace",
      sort: "recent",
      archive: "hide",
    });
  });

  it("合法值原样读回", () => {
    expect(parseView({ group: "tree", sort: "manual", archive: "only" })).toEqual({
      group: "tree",
      sort: "manual",
      archive: "only",
    });
  });
});

describe("归档筛选", () => {
  it("hide 只要未归档、only 只要已归档、all 全要", () => {
    const a = conv("a", 1);
    const b = conv("b", 2, { archived: true });
    expect(matchArchive(a, "hide")).toBe(true);
    expect(matchArchive(b, "hide")).toBe(false);
    expect(matchArchive(a, "only")).toBe(false);
    expect(matchArchive(b, "only")).toBe(true);
    expect(matchArchive(a, "all") && matchArchive(b, "all")).toBe(true);
  });
});

describe("组内排序", () => {
  it("置顶永远在最前", () => {
    const list = [conv("a", 1), conv("b", 3), conv("c", 2, { pinned: true })];
    expect(pinnedFirst(list).map((c) => c.id)).toEqual(["c", "a", "b"]);
  });

  it("最近更新模式：置顶优先，其余按 updatedAt 倒序", () => {
    const list = [conv("a", 1), conv("b", 3), conv("c", 2, { pinned: true })];
    expect(sortGroup(list, "recent", []).map((c) => c.id)).toEqual(["c", "b", "a"]);
  });

  it("手动模式：order 里出现的按 order，没出现过的按最近更新排在后面", () => {
    const list = [conv("a", 1), conv("b", 3), conv("c", 2)];
    expect(sortGroup(list, "manual", ["a", "c"]).map((c) => c.id)).toEqual(["a", "c", "b"]);
  });

  it("手动模式仍把置顶排在最前", () => {
    const list = [conv("a", 1, { pinned: true }), conv("b", 3), conv("c", 2)];
    expect(sortGroup(list, "manual", ["b", "c"]).map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("applyOrder 不修改入参", () => {
    const list = [conv("a", 1), conv("b", 2)];
    applyOrder(list, ["b"]);
    expect(list.map((c) => c.id)).toEqual(["a", "b"]);
  });
});

describe("拖拽落点", () => {
  it("中线以上 = before，以下 = after", () => {
    const rect = { top: 100, height: 30 };
    expect(dropHalf(110, rect)).toBe("before");
    expect(dropHalf(116, rect)).toBe("after");
  });

  it("canDrop：同组、非自己、置顶状态一致才允许", () => {
    const dragged = { id: "a", groupKey: "/w", pinned: false };
    expect(canDrop(dragged, { id: "b", pinned: false }, "/w")).toBe(true);
    expect(canDrop(dragged, { id: "a" }, "/w")).toBe(false);
    expect(canDrop(dragged, { id: "b", pinned: false }, "/other")).toBe(false);
    expect(canDrop(dragged, { id: "b", pinned: true }, "/w")).toBe(false);
  });

  it("moveTo：往上拖插到目标之前，往下拖插到目标之后", () => {
    const list = [conv("a", 3), conv("b", 2), conv("c", 1)];
    expect(moveTo([], list, "a", "b", "before")).toEqual(["a", "b", "c"]);
    expect(moveTo([], list, "c", "a", "before")).toEqual(["c", "a", "b"]);
    expect(moveTo([], list, "a", "c", "after")).toEqual(["b", "c", "a"]);
  });

  it("moveStep 上移/下移一格，越界不动", () => {
    const list = [conv("a", 3), conv("b", 2), conv("c", 1)];
    expect(moveStep([], list, "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveStep([], list, "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveStep([], list, "a", -1)).toEqual(["a", "b", "c"]);
  });
});

describe("工作区树与工作区排序", () => {
  it("嵌套目录挂到父节点下并带 depth", () => {
    const out = flattenWorkspaceTree([ws("/w/a"), ws("/w"), ws("/w2"), ws("/w/a/b")]);
    expect(out.map((x) => [x.workspace.path, x.depth])).toEqual([
      ["/w", 0],
      ["/w/a", 1],
      ["/w/a/b", 2],
      ["/w2", 0],
    ]);
  });

  it("movePath：先摘自己再找落点", () => {
    const cur = ["/a", "/b", "/c"];
    expect(movePath(cur, "/a", "/c", "after")).toEqual(["/b", "/c", "/a"]);
    expect(movePath(cur, "/c", "/a", "before")).toEqual(["/c", "/a", "/b"]);
    expect(movePath(cur, "/a", "/a", "after")).toEqual(cur);
  });
});

describe("侧栏状态灯", () => {
  const snap = (extra: Partial<Snapshot> = {}): Snapshot => ({
    meta: { id: "t" },
    status: "idle",
    turns: [],
    pending: [],
    ...extra,
  });

  it("没有快照也没有完成标记：不画灯", () => {
    expect(sessionMark({ id: "c" }, {}, {})).toBeNull();
    expect(sessionMark({ id: "c", threadId: "t" }, { t: { snapshot: snap(), pending: [] } }, {})).toBeNull();
  });

  it("进行中（active / inProgress 轮次）→ 转圈，且优先于其他标记", () => {
    const pending = [{ requestId: "r", method: "m", params: {}, receivedAtMs: 0 }];
    expect(
      sessionMark({ id: "c", threadId: "t" }, { t: { snapshot: snap({ status: "active" }), pending: [] } }, {}),
    ).toBe("ongoing");
    expect(
      sessionMark(
        { id: "c", threadId: "t" },
        { t: { snapshot: snap({ turns: [{ id: "turn1", status: "inProgress", items: [] }] }), pending: [] } },
        { c: true },
      ),
    ).toBe("ongoing");
    expect(
      sessionMark(
        { id: "c", threadId: "t" },
        { t: { snapshot: snap({ status: "active" }), pending } },
        { c: true },
      ),
    ).toBe("ongoing");
  });

  it("审批挂起 / 出错 → 需处理", () => {
    const pending = [{ requestId: "r", method: "m", params: {}, receivedAtMs: 0 }];
    expect(sessionMark({ id: "c", threadId: "t" }, { t: { snapshot: snap(), pending } }, {})).toBe("attention");
    expect(
      sessionMark({ id: "c", threadId: "t" }, { t: { snapshot: snap({ status: "systemError" }), pending: [] } }, {}),
    ).toBe("attention");
    expect(
      sessionMark(
        { id: "c", threadId: "t" },
        { t: { snapshot: snap({ activeFlags: ["waitingOnApproval"] }), pending: [] } },
        {},
      ),
    ).toBe("attention");
  });

  it("完成未看 → 绿点；需处理优先于完成", () => {
    const pending = [{ requestId: "r", method: "m", params: {}, receivedAtMs: 0 }];
    expect(sessionMark({ id: "c", threadId: "t" }, {}, { c: true })).toBe("done");
    expect(sessionMark({ id: "c", threadId: "t" }, { t: { snapshot: snap(), pending } }, { c: true })).toBe(
      "attention",
    );
  });
});

describe("分组键常量", () => {
  it("单列表与「其他对话」的键互不相同", () => {
    expect(FLAT_KEY).not.toBe(OTHER_KEY);
  });
});
