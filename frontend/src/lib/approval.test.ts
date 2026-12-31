import { describe, expect, it } from "vitest";
import { approvalOptions, approvalView, isAskRequest } from "./approval";
import type { PendingApproval } from "../transport/types";

function pa(method: string, params: Record<string, unknown> = {}): PendingApproval {
  return { requestId: "r-1", method, params, receivedAtMs: 0 };
}

describe("approvalOptions", () => {
  it("按 codex 的 availableDecisions 裁剪按钮（实测命令审批只给 accept / 带规则 / cancel）", () => {
    const opts = approvalOptions(
      pa("item/commandExecution/requestApproval", {
        command: "touch /etc/zz",
        proposedExecpolicyAmendment: ["touch", "/etc/zz"],
        availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/etc/zz"] } }, "cancel"],
      }),
    );
    // 没有 acceptForSession 时不该出现那个按钮；「永久允许规则」一律不给（见下一条）
    expect(opts.map((o) => o.label)).toEqual(["允许一次", "拒绝"]);
  });

  it("没有 availableDecisions（老版本）时退回给全部按钮（仍不给「拒绝并中断」）", () => {
    const opts = approvalOptions(pa("item/commandExecution/requestApproval", { command: "ls" }));
    expect(opts.map((o) => o.label)).toEqual(["允许一次", "本会话都允许", "拒绝"]);
  });

  it("拒绝一律回 decline（不中断本轮），不提供「拒绝并中断」", () => {
    for (const method of ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"]) {
      const opts = approvalOptions(
        pa(method, { availableDecisions: ["decline", "cancel"] }),
      );
      expect(opts.map((o) => o.label)).toEqual(["拒绝"]);
      expect(opts[0].result).toEqual({ decision: "decline" });
    }
  });

  it("命令审批：允许组在前、拒绝靠右（deny 标记），本会话一档标 soft", () => {
    const opts = approvalOptions(pa("item/commandExecution/requestApproval"));
    expect(opts.map((o) => o.label)).toEqual(["允许一次", "本会话都允许", "拒绝"]);
    expect(opts.filter((o) => o.deny).map((o) => o.label)).toEqual(["拒绝"]);
    expect(opts.find((o) => o.label === "本会话都允许")?.soft).toBe(true);
    expect(opts[0]).toMatchObject({ style: "primary", result: { decision: "accept" } });
  });

  // 「永久允许规则」（acceptWithExecpolicyAmendment）会往 CODEX_HOME/rules/default.rules 写
  // prefix_rule，之后命令永久免审；且复合命令只看第一段（`git pull && npm test` 批准后
  // `git pull origin main` 直接放行）。和「审批每次由人看一眼」自相矛盾，界面不提供。
  it("即使 codex 提议了 execpolicy 规则，也不给「永久允许规则」按钮", () => {
    const opts = approvalOptions(
      pa("item/commandExecution/requestApproval", {
        command: "npm test",
        proposedExecpolicyAmendment: ["npm", "test"],
        availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["npm", "test"] } }],
      }),
    );
    expect(opts.map((o) => o.label)).toEqual(["允许一次", "拒绝"]);
    expect(opts.some((o) => JSON.stringify(o.result).includes("acceptWithExecpolicyAmendment"))).toBe(false);
  });

  it("权限升档：本轮 / 本会话 / 拒绝，拒绝回空权限", () => {
    const opts = approvalOptions(pa("item/permissions/requestApproval", { permissions: { network: { enabled: true } } }));
    expect(opts.map((o) => o.label)).toEqual(["本轮允许", "本会话允许", "拒绝"]);
    expect(opts[2].result).toEqual({ permissions: {}, scope: "turn" });
  });

  it("提问载荷解析失败时给一条收尾的路（空 answers）", () => {
    const opts = approvalOptions(pa("item/tool/requestUserInput", { questions: [] }));
    expect(opts).toHaveLength(1);
    expect(opts[0].result).toEqual({ answers: {} });
  });

  it("MCP elicitation 空表单（MCP 工具确认）给「允许 / 拒绝 / 取消」，带字段表单只给拒绝/取消", () => {
    const emptyForm = approvalOptions(pa("mcpServer/elicitation/request", {
      serverName: "fs", mode: "form", message: "Allow?", requestedSchema: { type: "object", properties: {} },
    }));
    expect(emptyForm.map((o) => o.label)).toEqual(["允许", "拒绝", "取消"]);
    expect(emptyForm[0].result).toEqual({ action: "accept", content: {} });

    const withFields = approvalOptions(pa("mcpServer/elicitation/request", {
      serverName: "fs", mode: "form", requestedSchema: { type: "object", properties: { name: { type: "string" } } },
    }));
    expect(withFields.map((o) => o.label)).toEqual(["拒绝", "取消"]);
  });
});

describe("approvalView", () => {
  it("命令审批：kindLabel 按 kind 区分，command 单独给（按终端配色渲染）", () => {
    const v = approvalView(
      pa("item/commandExecution/requestApproval", {
        command: "rm -rf build",
        cwd: "/work",
        reason: "清理产物",
        kind: "command",
      }),
    );
    expect(v.kindLabel).toBe("命令执行审批");
    expect(v.command).toBe("rm -rf build");
    expect(v.detail.map((d) => d.label)).toEqual(["目录", "原因"]);
    expect(approvalView(pa("item/commandExecution/requestApproval", { kind: "writeStdin" })).kindLabel).toBe(
      "终端输入审批",
    );
    expect(approvalView(pa("item/commandExecution/requestApproval", { kind: "humanCommand" })).kindLabel).toBe(
      "人工确认",
    );
  });

  it("命令审批带上网络上下文与网络规则；不再展示 execpolicy 建议规则", () => {
    const v = approvalView(
      pa("item/commandExecution/requestApproval", {
        command: "curl https://example.com",
        networkApprovalContext: { host: "example.com", protocol: "https" },
        proposedNetworkPolicyAmendments: [{ action: "allow", host: "example.com" }],
        proposedExecpolicyAmendment: ["curl"],
      }),
    );
    expect(v.detail.find((d) => d.label === "网络")?.value).toBe("https://example.com");
    expect(v.detail.find((d) => d.label === "网络规则")?.value).toBe("allow example.com");
    // 「永久允许规则」按钮已移除，对应的「建议规则」详情行也一并去掉
    expect(v.detail.find((d) => d.label === "建议规则")).toBeUndefined();
  });

  it("权限升档：文件系统条目按 access 列成详情行", () => {
    const v = approvalView(
      pa("item/permissions/requestApproval", {
        cwd: "/work",
        permissions: {
          fileSystem: { entries: [{ access: "write", path: { type: "path", path: "/tmp/out" } }] },
          network: { enabled: true },
        },
      }),
    );
    expect(v.detail).toEqual([
      { label: "目录", value: "/work", mono: true },
      { label: "write", value: "/tmp/out", mono: true },
      { label: "网络", value: "请求开启网络访问" },
    ]);
    expect(v.body).toContain("/tmp/out");
  });

  it("MCP elicitation 显示服务名、说明与链接", () => {
    const v = approvalView(
      pa("mcpServer/elicitation/request", {
        serverName: "my-mcp",
        mode: "url",
        message: "请在浏览器完成授权",
        url: "https://example.com/auth",
      }),
    );
    expect(v.kindLabel).toBe("MCP 征询");
    expect(v.title).toBe("my-mcp 请求输入");
    expect(v.detail.find((d) => d.label === "链接")?.value).toBe("https://example.com/auth");
  });
});

describe("isAskRequest", () => {
  it("只认 requestUserInput", () => {
    expect(isAskRequest(pa("item/tool/requestUserInput"))).toBe(true);
    expect(isAskRequest(pa("item/commandExecution/requestApproval"))).toBe(false);
  });
});
