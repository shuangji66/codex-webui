import { describe, expect, it } from "vitest";
import { reasoningText } from "./items";
import type { Item } from "../transport/types";

function reasoning(raw: Record<string, unknown>): Item {
  return { id: "r1", type: "reasoning", raw: { type: "reasoning", id: "r1", ...raw } };
}

describe("reasoningText", () => {
  it("summary / content 是字符串数组（0.180.0 实际推送形态）", () => {
    const it = reasoning({ summary: ["第一段", "第二段"], content: ["正文"] });
    expect(reasoningText(it)).toEqual({ summary: "第一段\n第二段", content: "正文" });
  });

  it("兼容 {type, text} 对象数组", () => {
    const it = reasoning({
      summary: [{ type: "summary_text", text: "摘要" }],
      content: [{ type: "reasoning_text", text: "正文" }],
    });
    expect(reasoningText(it)).toEqual({ summary: "摘要", content: "正文" });
  });

  it("空数组 / 缺字段返回空串", () => {
    expect(reasoningText(reasoning({ summary: [], content: [] }))).toEqual({ summary: "", content: "" });
    expect(reasoningText(reasoning({}))).toEqual({ summary: "", content: "" });
  });

  it("混合形态与空元素不产生多余换行", () => {
    const it = reasoning({ summary: ["", "文本", { text: "" }], content: [] });
    expect(reasoningText(it).summary).toBe("文本");
  });
});
