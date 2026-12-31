import { describe, expect, it } from "vitest";
import type { Item } from "../transport/types";
import { mcpCallView } from "./items";
import {
  mcpKind,
  mcpOptions,
  mcpToolLabel,
  mcpToolSummary,
  mcpToolTitle,
  officeEnvLabel,
  officeEnvVerdict,
  officeSpec,
  parseBrowserResult,
  parseOfficeResult,
  parseWebFetch,
  parseWebSearch,
  stripAbsPaths,
  unknownArgs,
} from "./mcpTools";

function mcp(server: string, tool: string, raw: Record<string, unknown> = {}): Item {
  return { id: "m1", type: "mcpToolCall", raw: { id: "m1", type: "mcpToolCall", server, tool, ...raw } };
}

const SEARCH_TEXT = [
  "查询：今日新闻，共 2 条结果（来源：Bing）",
  "说明：DeepSeek 调用失败（search: HTTP 503）",
  "",
  "1. 今日头条",
  "   https://www.toutiao.com/",
  "   站点：toutiao.com",
  "   日期：1 天前",
  "   摘要：警方爆出…",
  "",
  "2. 时事新闻",
  "   https://www.thepaper.cn/",
  "   站点：thepaper.cn",
  "   摘要：澎湃新闻…",
].join("\n");

describe("mcpCallView", () => {
  it("拼 text 内容块、拆 image 内容块成 data 地址", () => {
    const v = mcpCallView(
      mcp("codexwebui-office", "office_render", {
        arguments: { path: "a.pptx" },
        result: {
          content: [
            { type: "text", text: "已渲染 1 张图" },
            { type: "image", data: "QUJD", mimeType: "image/png" },
          ],
        },
        status: "completed",
      }),
    );
    expect(v.resultText).toBe("已渲染 1 张图");
    expect(v.images).toEqual(["data:image/png;base64,QUJD"]);
    expect(v.args).toEqual({ path: "a.pptx" });
  });

  it("error 是对象时取 message；认不出的 result 退回 JSON 文本", () => {
    const v = mcpCallView(
      mcp("fs", "read", { status: "failed", result: { weird: 1 }, error: { message: "boom" } }),
    );
    expect(v.error).toBe("boom");
    expect(v.resultText).toContain('"weird": 1');
  });

  it("没有 result 时 resultText 为空串", () => {
    expect(mcpCallView(mcp("codexwebui-web", "web_search", { status: "inProgress" })).resultText).toBe("");
  });
});

describe("mcpKind / mcpToolLabel", () => {
  it("三条内置服务认出种类；第三方服务返回空", () => {
    expect(mcpKind("codexwebui-web", "web_search")).toBe("web");
    expect(mcpKind("codexwebui-web", "web_fetch")).toBe("web");
    expect(mcpKind("codexwebui-browser", "browser_open")).toBe("browser");
    expect(mcpKind("codexwebui-office", "office_render")).toBe("office");
    expect(mcpKind("fs", "read")).toBe("");
    expect(mcpKind("codexwebui-web", "unknown_tool")).toBe("");
    expect(mcpToolLabel("codexwebui-web", "web_search")).toBe("联网搜索");
    expect(mcpToolLabel("codexwebui-browser", "browser_screenshot")).toBe("网页截图");
    expect(mcpToolLabel("codexwebui-office", "office_env")).toBe("检查 Office 环境");
    expect(mcpToolLabel("fs", "read")).toBe("");
  });
});

describe("mcpToolSummary", () => {
  it("搜索给查询词、抓取给地址", () => {
    expect(mcpToolSummary("codexwebui-web", "web_search", { query: " 今日新闻 " })).toBe("今日新闻");
    expect(mcpToolSummary("codexwebui-web", "web_fetch", { url: "https://a.com/x" })).toBe("https://a.com/x");
  });

  it("浏览器给 ref / selector / 文本；截图路径只留文件名", () => {
    expect(mcpToolSummary("codexwebui-browser", "browser_open", { url: "https://a.com" })).toBe("https://a.com");
    expect(mcpToolSummary("codexwebui-browser", "browser_click", { ref: "e3" })).toBe("ref e3");
    expect(mcpToolSummary("codexwebui-browser", "browser_type", { ref: "e1", text: "hello" })).toBe(
      "ref e1 · text hello",
    );
    expect(mcpToolSummary("codexwebui-browser", "browser_press", { key: "Enter" })).toBe("Enter");
    expect(
      mcpToolSummary("codexwebui-browser", "browser_screenshot", { path: "/vol1/work/.shot/a.png" }),
    ).toBe("a.png");
    expect(mcpToolSummary("codexwebui-browser", "browser_close", {})).toBe("");
  });

  it("Office 给文件名（不展示路径）", () => {
    expect(mcpToolSummary("codexwebui-office", "office_render", { path: "/vol1/work/报告.pptx" })).toBe("报告.pptx");
    expect(mcpToolSummary("codexwebui-office", "office_env", {})).toBe("");
  });
});

describe("mcpToolTitle", () => {
  it("补产物类型 / 目标格式 / 渲染张数", () => {
    expect(mcpToolTitle("codexwebui-office", "office_create", { kind: "docx" }, "")).toBe("生成 Office 文档 docx");
    expect(mcpToolTitle("codexwebui-office", "office_convert", { format: "pdf" }, "")).toBe("转换文档格式 → pdf");
    expect(mcpToolTitle("codexwebui-office", "office_render", { path: "a.pptx" }, "已渲染 3 张图（文档共 8 页）")).toBe(
      "渲染文档预览 · 3 张",
    );
    expect(mcpToolTitle("codexwebui-web", "web_search", {}, "")).toBe("联网搜索");
  });
});

describe("parseWebSearch", () => {
  it("解析查询头、引擎、降级说明与每条结果", () => {
    const r = parseWebSearch(SEARCH_TEXT);
    expect(r.parsed).toBe(true);
    expect(r.query).toBe("今日新闻");
    expect(r.total).toBe(2);
    expect(r.engine).toBe("Bing");
    expect(r.note).toBe("DeepSeek 调用失败（search: HTTP 503）");
    expect(r.hits).toHaveLength(2);
    expect(r.hits[0]).toEqual({
      title: "今日头条",
      url: "https://www.toutiao.com/",
      site: "toutiao.com",
      date: "1 天前",
      snippet: "警方爆出…",
    });
    expect(r.hits[1]?.title).toBe("时事新闻");
    expect(r.hits[1]?.url).toBe("https://www.thepaper.cn/");
    expect(r.truncated).toBe(false);
  });

  it("没有找到结果也认（parsed=true，empty 有原文）", () => {
    const r = parseWebSearch("没有找到结果（查询：xyz）。可以换个关键词。");
    expect(r.parsed).toBe(true);
    expect(r.query).toBe("xyz");
    expect(r.empty).not.toBe("");
  });

  it("认不出的文本判为未解析（卡片退回原文）", () => {
    expect(parseWebSearch("随便一段话").parsed).toBe(false);
    expect(parseWebSearch("").parsed).toBe(false);
  });

  it("hits 少于 total 时标 truncated", () => {
    const r = parseWebSearch("查询：q，共 10 条结果（来源：Bing）\n\n1. a\n   https://a\n");
    expect(r.total).toBe(10);
    expect(r.hits).toHaveLength(1);
    expect(r.truncated).toBe(true);
  });
});

describe("parseWebFetch", () => {
  it("解析直连抓取的四行头 + 正文", () => {
    const text = [
      "来源：直连抓取（静态 HTML，未执行 JavaScript；动态页 / PDF 请用内置浏览器 codexwebui-browser）",
      "说明：DeepSeek 抓取失败，已改用直连抓取",
      "标题：示例页",
      "地址：https://example.com/a",
      "",
      "正文第一行",
      "正文第二行",
    ].join("\n");
    const r = parseWebFetch(text);
    expect(r.parsed).toBe(true);
    expect(r.source).toContain("直连抓取");
    expect(r.note).toContain("DeepSeek 抓取失败");
    expect(r.title).toBe("示例页");
    expect(r.url).toBe("https://example.com/a");
    expect(r.text).toBe("正文第一行\n正文第二行");
    expect(r.markdown).toBe(false);
  });

  it("纯 Markdown（DeepSeek 已解开信封）整段当正文", () => {
    const r = parseWebFetch("**标题**: 某个页面\n\n正文内容");
    expect(r.parsed).toBe(true);
    expect(r.markdown).toBe(true);
    expect(r.title).toBe("某个页面");
  });

  it("老转录的 JSON 信封也能解", () => {
    const r = parseWebFetch(JSON.stringify({ content: "正文", title: "T", url: "https://a", truncated: true }));
    expect(r.parsed).toBe(true);
    expect(r.source).toBe("DeepSeek");
    expect(r.text).toBe("正文");
    expect(r.note).not.toBe("");
  });

  it("空结果判未解析", () => {
    expect(parseWebFetch("").parsed).toBe(false);
  });
});

describe("parseBrowserResult", () => {
  it("open：头部 + ref 清单（含禁用项）", () => {
    const text = [
      "已打开：https://example.com/",
      "标题：示例",
      "HTTP 状态：200",
      "",
      "可交互元素 2 个（ref 只能用于当前页面）：",
      "  e1  link  首页",
      "  e2  button  提交  （禁用）",
    ].join("\n");
    const r = parseBrowserResult("browser_open", text);
    expect(r.head).toEqual(["已打开：https://example.com/", "标题：示例", "HTTP 状态：200"]);
    expect(r.refsTitle).toContain("可交互元素 2 个");
    expect(r.refs).toEqual([
      { ref: "e1", role: "link", name: "首页", disabled: false },
      { ref: "e2", role: "button", name: "提交", disabled: true },
    ]);
  });

  it("text：头部一行 + 正文", () => {
    const r = parseBrowserResult("browser_text", "页面：https://a.com（标题）\n\n第一段\n第二段");
    expect(r.head).toEqual(["页面：https://a.com（标题）"]);
    expect(r.body).toBe("第一段\n第二段");
    expect(r.refs).toEqual([]);
  });

  it("screenshot：只留文件名与体积（不展示路径）", () => {
    const r = parseBrowserResult(
      "browser_screenshot",
      "截图已保存：/vol1/work/.codexwebui-browser/shot-1.png（240 KB）。用 view_image 工具打开这个路径即可查看。",
    );
    expect(r.head).toEqual(["已保存截图 shot-1.png（240 KB）"]);
    expect(r.head.join("")).not.toContain("/vol1");
  });

  it("eval：整段当正文", () => {
    expect(parseBrowserResult("browser_eval", "42").body).toBe("42");
  });

  it("空结果给空结构", () => {
    expect(parseBrowserResult("browser_status", "").head).toEqual([]);
  });
});

describe("parseOfficeResult", () => {
  it("结果里的绝对路径换成文件名，提示模型的话不进卡片", () => {
    const text = [
      "已生成 docx：/vol1/work/周报.docx",
      "3 段、1 张表。",
      "**调 office_render 看一眼版式**：生成器只管内容与结构。",
    ].join("\n");
    const r = parseOfficeResult("office_create", text);
    expect(r.lines[0]).toBe("已生成 docx：周报.docx");
    expect(r.lines.join("\n")).not.toContain("/vol1");
    expect(r.lines.join("\n")).not.toContain("office_render");
  });

  it("office_env 拆出引擎 / Python / 结论三段", () => {
    const text = [
      "Office 工具链状态",
      "",
      "引擎：已安装（libreoffice-kit 1.2，engine 7.6，后端 wasm）",
      "  可用工具：office_render…",
      "",
      "Python 库：已安装（CPython 3.14.11）",
      "  解释器：/vol1/runtime/python/office-venv/bin/python",
      "",
      "结论：生成 + 查看 + 转格式都能做。",
    ].join("\n");
    const r = parseOfficeResult("office_env", text);
    expect(r.env?.engine).toContain("已安装");
    expect(r.env?.python).toContain("已安装");
    expect(r.env?.conclusion).toContain("都能做");
    expect(officeEnvVerdict(r.env?.conclusion ?? "")).toBe("ready");
    expect(officeEnvLabel("ready")).toBe("全部可用");
  });

  it("office_recalculate 的输出临时文件只留文件名", () => {
    const text = '已重算：a.xlsx 的公式结果已刷新，输出为临时文件 "/tmp/scratch/a.xlsx"。\n用 shell 复制到目标位置。';
    const r = parseOfficeResult("office_recalculate", text);
    expect(r.lines[0]).toContain("a.xlsx");
    expect(r.lines.join("")).not.toContain("/tmp/scratch");
  });
});

describe("stripAbsPaths", () => {
  it("只替换独立出现的绝对路径，URL 原样保留", () => {
    expect(stripAbsPaths("见 https://example.com/a/b 与 /vol1/work/x.txt")).toBe(
      "见 https://example.com/a/b 与 x.txt",
    );
  });
});

describe("mcpOptions / unknownArgs / officeSpec", () => {
  it("空值 / false / 0 不进调参行", () => {
    expect(mcpOptions({ max_results: 10, full_page: false, dpi: 0, x: "" }, ["max_results", "full_page", "dpi", "x"])).toEqual([
      { key: "max_results", value: "10" },
    ]);
  });

  it("schema 之外的字段折成 JSON；正常路径为空", () => {
    expect(unknownArgs("web_search", { query: "a", max_results: 5 })).toBe("");
    expect(unknownArgs("web_search", { query: "a", extra: 1 })).toContain('"extra": 1');
  });

  it("office_create 的 spec 去掉 path，摘要给块数", () => {
    const args = { kind: "pptx", path: "/w/a.pptx", slides: [{ title: "T" }] };
    expect(officeSpec(args)).toContain('"slides"');
    expect(officeSpec(args)).not.toContain("path");
  });
});
