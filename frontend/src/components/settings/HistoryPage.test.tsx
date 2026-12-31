// 历史记录页的渲染约束（SSR 静态渲染断言结构与关键文案）。
//
// 本仓库前端单测没有 jsdom / testing-library，SSR 也读不到 zustand 的 store 快照，
// 所以测的是纯 props 的 `HistoryView`（store 薄壳 `HistoryPage` 只负责取数据与绑动作）。
// 交互路径的纯逻辑在 lib/historyView 里测。
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { HistoryView, type HistoryViewProps } from "./HistoryPage";
import type { Conversation, WorkspaceEntry } from "../../transport/types";

const cwd = "/vol1/@appshare/Codex";

const conv = (id: string, patch: Partial<Conversation> = {}): Conversation => ({
  id,
  threadId: `t-${id}`,
  title: `会话 ${id}`,
  cwd,
  createdAt: 1000,
  updatedAt: 2000,
  ...patch,
});

const workspaces: WorkspaceEntry[] = [{ path: cwd, name: "Codex", last_used: "", exists: true }];

function props(patch: Partial<HistoryViewProps> = {}): HistoryViewProps {
  return {
    conversations: [],
    workspaces,
    onOpen: vi.fn(),
    onArchive: vi.fn(),
    onDelete: vi.fn(),
    onDeleteMany: vi.fn(async (ids: string[]) => ids.length),
    ...patch,
  };
}

const render = (patch: Partial<HistoryViewProps> = {}) => renderToStaticMarkup(<HistoryView {...props(patch)} />);

describe("HistoryView 渲染", () => {
  it("空列表给出提示", () => {
    expect(render()).toContain("还没有会话");
  });

  it("列出会话标题与工作区显示名，但不展示文件系统路径", () => {
    const html = render({ conversations: [conv("a", { title: "修登录页" }), conv("b", { title: "写文档" })] });
    expect(html).toContain("修登录页");
    expect(html).toContain("写文档");
    // 界面禁止出现文件系统路径（AGENTS.md 的 UI 硬规矩），只展示工作区名字。
    expect(html).not.toContain(cwd);
    expect(html).toContain("Codex");
  });

  it("没标题的会话按有没有 thread 显示「未命名 / 新对话」", () => {
    const html = render({
      conversations: [conv("a", { title: "" }), conv("b", { title: "", threadId: undefined })],
    });
    expect(html).toContain("未命名");
    expect(html).toContain("新对话");
  });

  it("页头统计总数与已归档数", () => {
    const html = render({
      conversations: [conv("a"), conv("b", { archived: true }), conv("c", { archived: true })],
    });
    expect(html).toContain("3 条对话");
    expect(html).toContain("2 条已归档");
  });

  it("没有已归档会话时不显示归档统计", () => {
    const html = render({ conversations: [conv("a")] });
    expect(html).toContain("1 条对话");
    expect(html).not.toContain("条已归档");
  });

  it("默认是普通态：有多选入口，没有删除按钮与「全选」", () => {
    const html = render({ conversations: [conv("a")] });
    expect(html).toContain("多选");
    // 「全选」不存在——这是刻意的（每条都是不可恢复的 rollout），别加回来。
    expect(html).not.toContain("全选");
    expect(html).not.toContain("删除 0 条");
  });

  it("行内有归档 / 删除两颗按钮，已归档行是「取消归档」，没有置顶", () => {
    const html = render({
      conversations: [
        conv("a", { title: "甲", pinned: true }),
        conv("b", { title: "乙", archived: true }),
      ],
    });
    // 置顶只影响侧栏排序，这一页有自己的排序方式，不给置顶按钮 / 图钉。
    expect(html).not.toContain("置顶");
    expect(html).toContain('aria-label="归档 甲"');
    expect(html).toContain('aria-label="删除 甲"');
    expect(html).toContain('aria-label="取消归档 乙"');
  });

  it("已归档的会话照常列出（codex 的归档只是列表状态，不是墓碑）", () => {
    const html = render({ conversations: [conv("b", { title: "已归档那条", archived: true })] });
    expect(html).toContain("已归档那条");
    expect(html).toContain("已归档");
  });

  it("没有 ccweb 才有的保留期倒计时与续期按钮", () => {
    const html = render({ conversations: [conv("a")] });
    expect(html).not.toContain("过期");
    expect(html).not.toContain("续期");
  });

  it("排序触发器显示当前排序方式（默认「最近更新」）", () => {
    const html = render({ conversations: [conv("a")] });
    expect(html).toContain('aria-label="排序方式"');
    expect(html).toContain("最近更新");
  });

  it("草稿会话标出「草稿」", () => {
    const html = render({ conversations: [conv("a", { threadId: undefined, title: "新对话" })] });
    expect(html).toContain("草稿");
  });

  it("行上的时间按「最近更新」算（不显示 1970）", () => {
    const html = render({ conversations: [conv("a", { updatedAt: 0 })] });
    expect(html).not.toContain("1970");
  });
});
