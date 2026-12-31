import { describe, expect, it } from "vitest";
import { firstLine, latestParagraphFirstLine, plainText, thinkingPreview } from "./thinking";

describe("latestParagraphFirstLine", () => {
  it("取最后一个已完成段落的首行", () => {
    const text = "第一段首行\n第一段续行\n\n第二段首行\n第二段续行";
    expect(latestParagraphFirstLine(text)).toBe("第二段首行");
  });

  it("只有一段时退回该段首行", () => {
    expect(latestParagraphFirstLine("只有一段\n续行")).toBe("只有一段");
  });

  it("空行是段落分隔，多行空白也认", () => {
    expect(latestParagraphFirstLine("甲\n\n  \n乙\n续")).toBe("乙");
  });

  it("空白文本返回空串", () => {
    expect(latestParagraphFirstLine("")).toBe("");
    expect(latestParagraphFirstLine("   \n  ")).toBe("");
  });
});

describe("firstLine", () => {
  it("取第一个非空行", () => {
    expect(firstLine("\n  \n第一行\n第二行")).toBe("第一行");
  });
});

describe("plainText", () => {
  it("剥掉行内代码、粗体、标题与列表符号", () => {
    expect(plainText("## 看 `src/a.ts` 的 **重点**")).toBe("看 src/a.ts 的 重点");
    expect(plainText("- 第一项")).toBe("第一项");
  });

  it("剥掉链接与图片语法，只留文字", () => {
    expect(plainText("[文档](https://x.com) 和 ![图](a.png)")).toBe("文档 和 图");
  });

  it("围栏代码块整块丢掉，半截围栏也剥", () => {
    expect(plainText("先看代码\n```ts\nconst a = 1;\n```")).toBe("先看代码");
    expect(plainText("```ts")).toBe("");
  });
});

describe("thinkingPreview", () => {
  it("结束态取首行并剥 Markdown 标记", () => {
    expect(thinkingPreview("**看文件**\n然后改代码", false)).toBe("看文件");
  });

  it("流式态取最后段落首行", () => {
    expect(thinkingPreview("第一段\n\n第二段\n还在写", true)).toBe("第二段");
  });

  it("剥完为空时退回字数", () => {
    expect(thinkingPreview("```", false)).toBe("3 字");
  });

  it("纯空白返回空串（调用方据此不画这一行）", () => {
    expect(thinkingPreview("  \n ", false)).toBe("");
  });
});
