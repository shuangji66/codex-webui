import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRESET_KEY,
  PERMISSION_PRESETS,
  isDangerousPreset,
  presetByKey,
  presetLabel,
  presetOfKnobs,
  resolveKnobs,
} from "./permissionPresets";

describe("权限预设表", () => {
  it("四档，顺序即菜单顺序，key 唯一", () => {
    expect(PERMISSION_PRESETS.map((p) => p.key)).toEqual([
      "read-only",
      "workspace-write",
      "auto",
      "danger-full-access",
    ]);
    expect(new Set(PERMISSION_PRESETS.map((p) => p.key)).size).toBe(4);
  });

  it("每档的三维组合互不重复（否则反推会歧义）", () => {
    const seen = new Set(PERMISSION_PRESETS.map((p) => `${p.sandbox}|${p.approvalPolicy}|${p.approvalsReviewer}`));
    expect(seen.size).toBe(4);
  });

  it("自动档 = 工作区可写 + 按需审批 + 自动审查（沙箱与工作区内修改相同）", () => {
    const auto = presetByKey("auto");
    const ws = presetByKey("workspace-write");
    expect(auto).not.toBeNull();
    expect(ws).not.toBeNull();
    expect(auto!.sandbox).toBe(ws!.sandbox);
    expect(auto!.approvalPolicy).toBe(ws!.approvalPolicy);
    expect(auto!.approvalsReviewer).toBe("auto_review");
    expect(ws!.approvalsReviewer).toBe("user");
  });

  it("完全权限档不弹审批（approvalPolicy=never）", () => {
    expect(presetByKey("danger-full-access")!.approvalPolicy).toBe("never");
    expect(isDangerousPreset("danger-full-access")).toBe(true);
    expect(isDangerousPreset("workspace-write")).toBe(false);
  });
});

describe("presetOfKnobs", () => {
  it("三维齐全时精确匹配", () => {
    expect(presetOfKnobs({ sandbox: "read-only", approvalPolicy: "on-request", approvalsReviewer: "user" })?.key).toBe(
      "read-only",
    );
    expect(
      presetOfKnobs({ sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "auto_review" })
        ?.key,
    ).toBe("auto");
  });

  it("缺 approvalsReviewer 按 user 算（旧会话记录没有这一维）", () => {
    expect(presetOfKnobs({ sandbox: "workspace-write", approvalPolicy: "on-request" })?.key).toBe("workspace-write");
  });

  it("三维对不上任何预设时回 null（派生态，不是可选档）", () => {
    expect(
      presetOfKnobs({ sandbox: "read-only", approvalPolicy: "never", approvalsReviewer: "user" }),
    ).toBeNull();
    expect(presetOfKnobs({ sandbox: "", approvalPolicy: "on-request" })).toBeNull();
  });

  it("untrusted 这种已退役的值不会被认成任何预设", () => {
    expect(
      presetOfKnobs({ sandbox: "workspace-write", approvalPolicy: "untrusted", approvalsReviewer: "user" }),
    ).toBeNull();
  });
});

describe("resolveKnobs", () => {
  it("有 key 时按 key 展开，返回字段永远非空", () => {
    expect(resolveKnobs({ key: "auto" })).toEqual({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });
  });

  it("key 认不出时回落到三维本身（空值补默认）", () => {
    expect(resolveKnobs({ key: "nope", sandbox: "read-only" })).toEqual({
      sandbox: "read-only",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });
    expect(resolveKnobs({})).toEqual({
      sandbox: "workspace-write",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    });
  });

  it("默认档就是工作区内修改", () => {
    expect(DEFAULT_PRESET_KEY).toBe("workspace-write");
  });
});

describe("presetLabel", () => {
  it("匹配到预设给中文标签，匹配不到给「自定义」", () => {
    expect(presetLabel({ sandbox: "workspace-write", approvalPolicy: "on-request", approvalsReviewer: "user" })).toBe(
      "工作区内修改",
    );
    expect(presetLabel({ sandbox: "workspace-write", approvalPolicy: "never" })).toBe("自定义");
  });
});
