import { describe, expect, it } from "vitest";
import {
  formatArgs,
  formatPairs,
  parseArgs,
  parsePairs,
  summarize,
  validateDraft,
} from "./mcpForm";
import type { McpServer } from "../transport/types";

describe("mcpForm", () => {
  it("parseArgs 一行一个、忽略空行、保留顺序", () => {
    expect(parseArgs("-y\n\n  @modelcontextprotocol/server-github \n")).toEqual([
      "-y",
      "@modelcontextprotocol/server-github",
    ]);
    expect(formatArgs(["-y", "pkg"])).toBe("-y\npkg");
    expect(formatArgs(undefined)).toBe("");
  });

  it("parsePairs 环境变量：值里的等号保留，非法键名单独列出", () => {
    const { pairs, invalid } = parsePairs("GITHUB_TOKEN=a=b=c\n1BAD=x\nnoequals\n\nPLAIN=1");
    expect(pairs).toEqual({ GITHUB_TOKEN: "a=b=c", PLAIN: "1" });
    expect(invalid).toEqual(["1BAD=x", "noequals"]);
    expect(formatPairs({ B: "2", A: "1" })).toBe("A=1\nB=2");
  });

  it("parsePairs 请求头：按 HTTP field-name 规则（连字符头名合法）", () => {
    const { pairs, invalid } = parsePairs(
      "X-Tencent-Meeting-Token=abc\nAuthorization=Bearer x\nBad:Name=1",
      "header",
    );
    expect(pairs).toEqual({ "X-Tencent-Meeting-Token": "abc", Authorization: "Bearer x" });
    expect(invalid).toEqual(["Bad:Name=1"]);
  });

  it("summarize 按传输类型给一行摘要", () => {
    const stdio: McpServer = {
      name: "gh",
      type: "stdio",
      enabled: true,
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
    };
    expect(summarize(stdio)).toBe("npx -y @modelcontextprotocol/server-github");
    const http: McpServer = { name: "n", type: "http", enabled: true, url: "https://x/mcp" };
    expect(summarize(http)).toBe("https://x/mcp");
  });

  it("validateDraft 校验名字 / 命令 / URL", () => {
    expect(validateDraft({ name: "gh", type: "stdio", command: "npx", url: "" })).toBe("");
    expect(validateDraft({ name: "-bad", type: "stdio", command: "npx", url: "" })).toBe("name");
    expect(validateDraft({ name: "gh", type: "stdio", command: "", url: "" })).toBe("command");
    expect(validateDraft({ name: "n", type: "http", command: "", url: "ftp://x" })).toBe("url");
    expect(validateDraft({ name: "n", type: "http", command: "", url: "https://x/mcp" })).toBe("");
  });
});
