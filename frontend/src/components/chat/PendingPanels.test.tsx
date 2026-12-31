// 审批卡 / 提问卡的渲染约束（用 SSR 静态渲染断言结构与关键文案；本仓库前端单测
// 没有 jsdom / testing-library，交互路径的纯逻辑放在 lib/approval 与 lib/askQuestion 里测）。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalPanel } from "./ApprovalPanel";
import { AskPanel } from "./AskPanel";
import { PendingDock } from "./PendingDock";
import type { PendingApproval } from "../../transport/types";

function pa(method: string, params: Record<string, unknown> = {}, requestId = "r-1"): PendingApproval {
  return { requestId, method, params, receivedAtMs: 0 };
}

const ASK = pa("item/tool/requestUserInput", {
  questions: [
    {
      id: "db",
      header: "数据库",
      question: "用哪个数据库？",
      options: [
        { label: "Postgres (Recommended)", description: "事务与扩展都成熟" },
        { label: "SQLite", description: "零运维" },
      ],
    },
    { id: "note", header: "备注", question: "还有别的要说明吗？", options: null },
  ],
});

describe("ApprovalPanel", () => {
  it("子代理发来的审批显示归属徽章（可点开子代理对话）", () => {
    const html = renderToStaticMarkup(
      <ApprovalPanel
        approval={{
          ...pa("item/commandExecution/requestApproval", { command: "ls" }),
          fromSubagent: true,
          agentThreadId: "sub-1234567890",
        }}
        onResolve={() => {}}
        onOpenSubagent={() => {}}
      />,
    );
    expect(html).toContain("来自子代理");
    expect(html).toContain("sub-1234");
    expect(html).toContain("打开子代理对话");
  });

  it("命令审批：终端配色展示命令、允许在左拒绝靠右", () => {
    const html = renderToStaticMarkup(
      <ApprovalPanel
        approval={pa("item/commandExecution/requestApproval", {
          command: "rm -rf build",
          cwd: "/work",
          reason: "清理产物",
        })}
        onResolve={() => {}}
      />,
    );
    expect(html).toContain("需要授权：");
    expect(html).toContain("命令执行审批");
    expect(html).toContain("待确认");
    expect(html).toContain("bg-cmd");
    expect(html).toContain("text-cmd-ink");
    expect(html).toContain("rm -rf build");
    expect(html).toContain("清理产物");
    expect(html).toContain("允许一次");
    expect(html).toContain("本会话都允许");
    expect(html).toContain("拒绝");
    // 拒绝不提供「拒绝并中断」：只想拒掉这条命令，不该把整轮打断
    expect(html).not.toContain("拒绝并中断");
    // 浮层卡片不用大外扩阴影（圆角外会露方角），用 shadow-sm
    expect(html).toContain("shadow-sm");
    expect(html).not.toContain("shadow-soft");
    // 只读展示，不在卡片里做二次确认弹窗
    expect(html).not.toContain("role=\"dialog\" aria-label=\"模型提问\"");
  });

  it("MCP elicitation 空表单给「允许 / 拒绝 / 取消」", () => {
    const html = renderToStaticMarkup(
      <ApprovalPanel
        approval={pa("mcpServer/elicitation/request", { serverName: "fs", message: "允许读目录？" })}
        onResolve={() => {}}
      />,
    );
    expect(html).toContain("MCP 征询");
    expect(html).toContain("允许读目录？");
    expect(html).toContain("拒绝");
    expect(html).toContain("取消");
    expect(html).not.toContain("允许一次");
    expect(html).toContain("允许");
  });
});

describe("AskPanel", () => {
  it("渲染题面、选项与说明；推荐项只加徽章、不预选", () => {
    const html = renderToStaticMarkup(<AskPanel approval={ASK} onResolve={() => {}} />);
    expect(html).toContain("模型提问");
    expect(html).toContain("数据库");
    expect(html).toContain("用哪个数据库？");
    expect(html).toContain("事务与扩展都成熟");
    expect(html).toContain("推荐");
    // 「(Recommended)」是给 codex 的原始 label，界面上只显示去掉后缀的那份
    expect(html).not.toContain("Recommended)");
    expect(html).toContain("1 / 2");
    expect(html).toContain("0/2 已答");
    expect(html).toContain("下一题");
    expect(html).toContain("这题不答");
    // 不预选：所有单选项 aria-checked=false
    expect(html.match(/aria-checked="true"/g)).toBeNull();
    // 浮层卡片不用 shadow-soft
    expect(html).toContain("shadow-sm");
    expect(html).not.toContain("shadow-soft");
  });

  it("收起态只留一行标题（不渲染题面与底栏）", () => {
    const html = renderToStaticMarkup(<AskPanel approval={ASK} onResolve={() => {}} collapsed />);
    expect(html).toContain("模型提问");
    expect(html).toContain("展开提问");
    expect(html).not.toContain("用哪个数据库？");
    expect(html).not.toContain("这题不答");
  });

  it("题目解析不出来时返回 null（调用方回落审批卡）", () => {
    const html = renderToStaticMarkup(
      <AskPanel approval={pa("item/tool/requestUserInput", { questions: [] })} onResolve={() => {}} />,
    );
    expect(html).toBe("");
  });
});

describe("PendingDock", () => {
  it("审批走浮层；解析不出的提问回落成审批卡", () => {
    const html = renderToStaticMarkup(
      <PendingDock
        pending={[ASK, pa("item/fileChange/requestApproval", { reason: "写文件" }, "r-2")]}
        onResolve={() => {}}
      />,
    );
    expect(html).toContain("bottom-full");
    expect(html).toContain("模型提问");
    expect(html).toContain("文件修改审批");
    expect(html).toContain("写文件");
  });

  it("没有待处理项时不渲染任何浮层", () => {
    expect(renderToStaticMarkup(<PendingDock pending={[]} onResolve={() => {}} />)).toBe("");
  });
});
