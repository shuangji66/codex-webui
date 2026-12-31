import { describe, expect, it } from "vitest";
import type { Item } from "../transport/types";
import { fileChangeStat, stepKind, stepRunning, stepStatus, stepSummary, stepTitle } from "./steps";

function item(id: string, type: Item["type"], raw: Record<string, unknown> = {}): Item {
  return { id, type, raw: { id, type, ...raw } };
}

describe("stepTitle", () => {
  it("每种 ThreadItem 给一句动宾短语（不露工具内部名）", () => {
    expect(stepTitle(item("c", "commandExecution", { command: "ls" }))).toBe("运行命令");
    expect(stepTitle(item("f", "fileChange", { changes: [] }))).toBe("修改文件");
    expect(stepTitle(item("r", "reasoning", { content: ["想"] }))).toBe("思考");
    expect(stepTitle(item("m", "mcpToolCall", { server: "fs", tool: "read" }))).toBe("调用 MCP 工具");
    expect(stepTitle(item("d", "dynamicToolCall", { namespace: "ns", tool: "t" }))).toBe("调用动态工具");
    expect(stepTitle(item("o", "functionCallOutput", { name: "t" }))).toBe("工具输出");
    expect(stepTitle(item("p", "plan", { text: "计划" }))).toBe("更新计划");
    expect(stepTitle(item("i", "imageView", { path: "/a.png" }))).toBe("查看图片");
    expect(stepTitle(item("s", "sleep", { durationMs: 1200 }))).toBe("等待");
    expect(stepTitle(item("h", "hookPrompt", { fragments: [] }))).toBe("注入提示");
    expect(stepTitle(item("g", "imageGeneration", { status: "completed" }))).toBe("生成图片");
    expect(stepTitle(item("er", "enteredReviewMode", { review: "看代码" }))).toBe("进入代码评审");
    expect(stepTitle(item("xr", "exitedReviewMode", { review: "看完了" }))).toBe("退出代码评审");
    expect(stepTitle(item("cc", "contextCompaction", {}))).toBe("压缩上下文");
  });

  it("内置 MCP 工具给具体动作名（标题补产物类型 / 张数），第三方仍写「调用 MCP 工具」", () => {
    expect(stepTitle(item("m", "mcpToolCall", { server: "codexwebui-web", tool: "web_search" }))).toBe("联网搜索");
    expect(stepTitle(item("m", "mcpToolCall", { server: "codexwebui-browser", tool: "browser_open" }))).toBe("打开网页");
    expect(
      stepTitle(item("m", "mcpToolCall", { server: "codexwebui-office", tool: "office_create", arguments: { kind: "xlsx" } })),
    ).toBe("生成 Office 文档 xlsx");
    expect(
      stepTitle(
        item("m", "mcpToolCall", {
          server: "codexwebui-office",
          tool: "office_render",
          result: { content: [{ type: "text", text: "已渲染 2 张图" }] },
        }),
      ),
    ).toBe("渲染文档预览 · 2 张");
    expect(stepTitle(item("m", "mcpToolCall", { server: "other", tool: "do_thing" }))).toBe("调用 MCP 工具");
  });

  it("webSearch 按 action.type 分（搜索 / 打开网页 / 页内查找 / 其他）", () => {
    const ws = (action: Record<string, unknown>) =>
      stepTitle(item("w", "webSearch", { query: "q", action }));
    expect(ws({ type: "search", query: "q" })).toBe("搜索网页");
    expect(ws({ type: "openPage", url: "https://a" })).toBe("打开网页");
    expect(ws({ type: "findInPage", url: "https://a", pattern: "x" })).toBe("页内查找");
    expect(ws({ type: "other" })).toBe("网页操作");
  });

  it("子代理两个 item：协作工具与活动类型各有说法", () => {
    expect(stepTitle(item("a", "collabAgentToolCall", { tool: "spawnAgent" }))).toBe("派生子代理");
    expect(stepTitle(item("a", "collabAgentToolCall", { tool: "wait" }))).toBe("等待子代理");
    // 没收录的工具名不编文案，回落到一类说法
    expect(stepTitle(item("a", "collabAgentToolCall", { tool: "futureTool" }))).toBe("子代理协作");
    expect(stepTitle(item("b", "subAgentActivity", { kind: "completed" }))).toBe("子代理已完成");
    expect(stepTitle(item("b", "subAgentActivity", { kind: "futureKind" }))).toBe("子代理活动");
  });

  it("认不出的类型回落到原始类型名（不返回空串）", () => {
    expect(stepTitle(item("z", "mystery" as Item["type"], {}))).toBe("mystery");
  });
});

describe("stepSummary", () => {
  it("取入参里最有信息量的字段（命令 / 路径 / 查询词），只留首行", () => {
    expect(stepSummary(item("c", "commandExecution", { command: "npm test\n--watch" }))).toBe("npm test");
    expect(
      stepSummary(
        item("f", "fileChange", { changes: [{ path: "a.ts", kind: "update", diff: "" }] }),
      ),
    ).toBe("a.ts");
    expect(stepSummary(item("w", "webSearch", { query: "codex app-server" }))).toBe("codex app-server");
    expect(stepSummary(item("w", "webSearch", { query: "", action: { type: "openPage", url: "https://a" } }))).toBe(
      "https://a",
    );
    expect(stepSummary(item("i", "imageView", { path: "/tmp/a.png" }))).toBe("/tmp/a.png");
    expect(stepSummary(item("s", "sleep", { durationMs: 1200 }))).toBe("1.2s");
    expect(stepSummary(item("r", "reasoning", { content: ["第一行\n第二行"] }))).toBe("第一行");
    expect(stepSummary(item("r", "reasoning", { summary: ["摘要"], content: ["正文"] }))).toBe("摘要");
    expect(stepSummary(item("m", "mcpToolCall", { server: "fs", tool: "read" }))).toBe("fs / read");
  });

  it("内置 MCP：摘要取搜索词 / 地址 / ref / 文件名；无参调用给空串", () => {
    expect(
      stepSummary(item("m", "mcpToolCall", { server: "codexwebui-web", tool: "web_search", arguments: { query: "今日新闻" } })),
    ).toBe("今日新闻");
    expect(
      stepSummary(item("m", "mcpToolCall", { server: "codexwebui-web", tool: "web_fetch", arguments: { url: "https://a.com/x" } })),
    ).toBe("https://a.com/x");
    expect(
      stepSummary(item("m", "mcpToolCall", { server: "codexwebui-browser", tool: "browser_click", arguments: { ref: "e3" } })),
    ).toBe("ref e3");
    // 不展示文件系统路径：只留文件名
    expect(
      stepSummary(
        item("m", "mcpToolCall", { server: "codexwebui-office", tool: "office_render", arguments: { path: "/vol1/w/a.pptx" } }),
      ),
    ).toBe("a.pptx");
    expect(stepSummary(item("m", "mcpToolCall", { server: "codexwebui-browser", tool: "browser_close" }))).toBe("");
  });

  it("子代理：prompt 首行 / agentPath，空字段回落到下一个", () => {
    expect(stepSummary(item("a", "collabAgentToolCall", { tool: "spawnAgent", prompt: "审查后端\n细节" }))).toBe(
      "审查后端",
    );
    expect(stepSummary(item("a", "collabAgentToolCall", { tool: "spawnAgent", prompt: "", model: "gpt" }))).toBe(
      "gpt",
    );
    expect(stepSummary(item("b", "subAgentActivity", { kind: "started", agentPath: "a/b" }))).toBe("a/b");
    expect(stepSummary(item("b", "subAgentActivity", { kind: "started", agentPath: "", agentThreadId: "t1" }))).toBe(
      "t1",
    );
  });

  it("hookPrompt 拼 fragments；评审取 review", () => {
    expect(stepSummary(item("h", "hookPrompt", { fragments: [{ text: "规则" }, { text: "提示" }] }))).toBe("规则提示");
    expect(stepSummary(item("er", "enteredReviewMode", { review: "看这一段" }))).toBe("看这一段");
  });
});

describe("stepStatus", () => {
  it("命令：进行中 / 完成 / 非零退出码 / 失败 / 拒绝 / 中断", () => {
    const cmd = (status: string, exitCode?: number) =>
      stepStatus(item("c", "commandExecution", { command: "ls", status, exitCode }));
    expect(cmd("inProgress")).toEqual({ tone: "run", label: "执行中…" });
    expect(cmd("completed", 0)).toEqual({ tone: "ok", label: "完成" });
    expect(cmd("completed", 2)).toEqual({ tone: "fail", label: "退出码 2" });
    expect(cmd("failed", 1)).toEqual({ tone: "fail", label: "失败 (1)" });
    expect(cmd("declined")).toEqual({ tone: "fail", label: "已拒绝" });
    expect(cmd("interrupted")).toEqual({ tone: "warn", label: "已中断" });
  });

  it("MCP 有 error 时即使 status=completed 也报失败", () => {
    expect(
      stepStatus(item("m", "mcpToolCall", { server: "fs", tool: "read", status: "completed", error: { message: "boom" } })),
    ).toEqual({ tone: "fail", label: "失败" });
  });

  it("dynamicToolCall 的 success=false 报失败", () => {
    expect(stepStatus(item("d", "dynamicToolCall", { tool: "t", status: "completed", success: false }))).toEqual({
      tone: "fail",
      label: "失败",
    });
    expect(stepStatus(item("d", "dynamicToolCall", { tool: "t", status: "completed", success: true }))).toEqual({
      tone: "ok",
      label: "完成",
    });
  });

  it("没有 status 的类型按完成时间判断（有 startedAt 无 completedAt = 还在跑）", () => {
    const running: Item = { id: "w", type: "webSearch", raw: { query: "q" }, startedAtMs: 100 };
    expect(stepStatus(running)).toEqual({ tone: "run", label: "进行中…" });
    const done: Item = { ...running, completedAtMs: 200 };
    expect(stepStatus(done)).toEqual({ tone: "ok", label: "完成" });
    // 两者都没有：历史回放里没带时间，不能凭空说「进行中」
    expect(stepStatus(item("w", "webSearch", { query: "q" }))).toEqual({ tone: "ok", label: "完成" });
  });

  it("子代理状态机与 unknown 状态", () => {
    expect(stepStatus(item("a", "collabAgentToolCall", { tool: "wait", status: "running" }))).toEqual({
      tone: "run",
      label: "执行中…",
    });
    expect(stepStatus(item("a", "collabAgentToolCall", { tool: "wait", status: "errored" }))).toEqual({
      tone: "fail",
      label: "失败",
    });
    expect(stepStatus(item("a", "collabAgentToolCall", { tool: "wait", status: "shutdown" }))).toEqual({
      tone: "warn",
      label: "已中断",
    });
  });
});

describe("stepRunning", () => {
  it("只有 run 档算还在跑", () => {
    expect(stepRunning(item("c", "commandExecution", { command: "ls", status: "inProgress" }))).toBe(true);
    expect(stepRunning(item("c", "commandExecution", { command: "ls", status: "completed" }))).toBe(false);
    expect(stepRunning(item("a", "collabAgentToolCall", { tool: "wait", status: "pendingInit" }))).toBe(true);
  });
});

describe("stepKind", () => {
  it("按类型归到图标种类", () => {
    expect(stepKind(item("c", "commandExecution"))).toBe("command");
    expect(stepKind(item("f", "fileChange"))).toBe("edit");
    expect(stepKind(item("w", "webSearch"))).toBe("web");
    expect(stepKind(item("m", "mcpToolCall"))).toBe("tool");
    expect(stepKind(item("r", "reasoning"))).toBe("thinking");
    expect(stepKind(item("a", "collabAgentToolCall"))).toBe("subagents");
  });
});

describe("fileChangeStat", () => {
  it("合计多个 change 的增删行（跳过 +++ / --- 文件头）", () => {
    const it = item("f", "fileChange", {
      changes: [
        { path: "a.ts", kind: "update", diff: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n+more" },
        { path: "b.ts", kind: "add", diff: "+x\n+y" },
      ],
    });
    expect(fileChangeStat(it)).toEqual({ added: 4, removed: 1 });
  });

  it("没有 changes 时是 0 / 0", () => {
    expect(fileChangeStat(item("f", "fileChange", { changes: [] }))).toEqual({ added: 0, removed: 0 });
  });
});
