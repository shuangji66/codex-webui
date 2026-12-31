import { describe, expect, it } from "vitest";
import { baseName, parentDir, pickUsableCwd } from "./fsBrowse";

describe("fsBrowse 纯函数", () => {
  it("baseName 取最后一段，根目录回 /", () => {
    expect(baseName("/vol1/@appshare/Codex")).toBe("Codex");
    expect(baseName("/vol1/@appshare/Codex/")).toBe("Codex");
    expect(baseName("/")).toBe("/");
    expect(baseName("")).toBe("/");
  });

  it("parentDir 已在根时回空串（界面据此不显示「上一级」）", () => {
    expect(parentDir("/vol1/@appshare/Codex")).toBe("/vol1/@appshare");
    expect(parentDir("/vol1")).toBe("");
    expect(parentDir("/")).toBe("");
    expect(parentDir("")).toBe("");
  });

  it("pickUsableCwd 跳过空串与根目录，保留第一个可用候选", () => {
    expect(pickUsableCwd("", "/", "///", "/vol1/@appshare/Codex")).toBe("/vol1/@appshare/Codex");
    expect(pickUsableCwd(null, undefined, "/vol1/a", "/vol1/b")).toBe("/vol1/a");
    // 全部不可用 → 空串（绝不回落到 `/`）
    expect(pickUsableCwd("/", "", null)).toBe("");
    expect(pickUsableCwd("/vol1/a ")).toBe("/vol1/a");
  });
});
