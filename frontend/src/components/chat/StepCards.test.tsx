// 步骤卡片（ItemCard + StepShell）的渲染约束：用 SSR 静态渲染断言结构与关键文案
// （本仓库前端单测没有 jsdom / testing-library，交互路径的纯逻辑在 lib/steps 里测）。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Item } from "../../transport/types";
import { ItemCard } from "./ItemCard";

function item(id: string, type: Item["type"], raw: Record<string, unknown> = {}): Item {
  return { id, type, raw: { id, type, ...raw } };
}

describe("ItemCard 步骤名 / 摘要 / 状态", () => {
  it("命令：紧凑行写步骤名 + 命令摘要，完成态不挂状态词", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={item("c1", "commandExecution", { command: "npm test", cwd: "/work", status: "completed", exitCode: 0 })}
      />,
    );
    expect(html).toContain("运行命令");
    expect(html).toContain("npm test");
    // 一屏十几行每行都挂「完成」是噪音（对齐 ccweb 的 ToolShell）
    expect(html).not.toContain(">完成<");
    // 紧凑行默认收起：输出不在 DOM 里
    expect(html).not.toContain("(暂无输出)");
  });

  it("命令：失败与进行中在紧凑行上显示状态", () => {
    const failed = renderToStaticMarkup(
      <ItemCard dense item={item("c1", "commandExecution", { command: "false", status: "failed", exitCode: 1 })} />,
    );
    expect(failed).toContain("失败 (1)");
    const running = renderToStaticMarkup(
      <ItemCard dense item={item("c2", "commandExecution", { command: "sleep 9", status: "inProgress" })} />,
    );
    expect(running).toContain("执行中…");
  });

  it("命令：后台会话给「后台」徽章", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={item("c1", "commandExecution", {
          command: "npm run dev",
          status: "inProgress",
          processId: "p-1",
          source: "unifiedExecStartup",
        })}
      />,
    );
    expect(html).toContain("后台");
    expect(html).toContain("p-1");
  });

  it("详细档：卡片带状态胶囊，正文默认铺开", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={item("c1", "commandExecution", {
          command: "ls",
          cwd: "/work",
          status: "completed",
          exitCode: 0,
          aggregatedOutput: "a.txt\nb.txt",
        })}
      />,
    );
    expect(html).toContain("运行命令");
    expect(html).toContain("完成");
    expect(html).toContain("a.txt");
  });

  it("文件修改：步骤名带文件数，标题行给 +N −M", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={item("f1", "fileChange", {
          status: "completed",
          changes: [{ path: "a.ts", kind: "update", diff: "@@\n-old\n+new\n+more" }],
        })}
      />,
    );
    expect(html).toContain("修改文件（1）");
    expect(html).toContain("a.ts");
    expect(html).toContain("+2");
    expect(html).toContain("−1");
  });

  it("MCP 调用：步骤名「调用 MCP 工具」+ 摘要 server / tool", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={item("m1", "mcpToolCall", {
          server: "fs",
          tool: "read",
          status: "completed",
          arguments: { path: "/a" },
          result: { content: [] },
        })}
      />,
    );
    expect(html).toContain("调用 MCP 工具");
    expect(html).toContain("fs / read");
  });

  it("网页搜索：按 action.type 取步骤名", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={item("w1", "webSearch", { query: "codex app-server", action: { type: "search", query: "codex app-server" } })}
      />,
    );
    expect(html).toContain("搜索网页");
    expect(html).toContain("codex app-server");
  });

  it("等待 / 上下文压缩也有步骤名（不再是只有一行的裸文字）", () => {
    const sleep = renderToStaticMarkup(
      <ItemCard dense item={item("s1", "sleep", { durationMs: 1200 })} />,
    );
    expect(sleep).toContain("等待");
    expect(sleep).toContain("1.2s");
    const compact = renderToStaticMarkup(<ItemCard dense item={item("k1", "contextCompaction", {})} />);
    expect(compact).toContain("压缩上下文");
  });

  it("子代理协作：步骤名按 tool 给，状态按子代理状态机", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={item("a1", "collabAgentToolCall", {
          tool: "spawnAgent",
          status: "inProgress",
          prompt: "审查后端\n细节",
          model: "gpt-6",
          receiverThreadIds: ["sub-1234567890"],
        })}
      />,
    );
    expect(html).toContain("派生子代理");
    expect(html).toContain("审查后端");
    expect(html).toContain("执行中…");
  });
});
