// 内置 MCP 专属卡片的渲染约束（SSR 静态渲染断言结构与关键文案；交互路径的
// 纯逻辑在 lib/mcpTools.test 里测）。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Item } from "../../transport/types";
import { ItemCard } from "./ItemCard";

function mcp(server: string, tool: string, raw: Record<string, unknown> = {}): Item {
  return {
    id: "m1",
    type: "mcpToolCall",
    raw: { id: "m1", type: "mcpToolCall", server, tool, status: "completed", ...raw },
  };
}

const SEARCH_RESULT = {
  content: [
    {
      type: "text",
      text: [
        "查询：今日新闻，共 2 条结果（来源：Bing）",
        "说明：DeepSeek 调用失败（search: HTTP 503）",
        "",
        "1. 今日头条",
        "   https://www.toutiao.com/",
        "   站点：toutiao.com",
        "   摘要：警方爆出…",
        "",
        "2. 时事新闻",
        "   https://www.thepaper.cn/",
        "   站点：thepaper.cn",
        "   摘要：澎湃新闻…",
      ].join("\n"),
    },
  ],
};

describe("McpCard 联网搜索", () => {
  it("搜索卡：步骤名「联网搜索」+ 查询摘要，结果按条渲染（引擎、降级说明、可点链接）", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-web", "web_search", {
          arguments: { query: "今日新闻" },
          result: SEARCH_RESULT,
        })}
      />,
    );
    expect(html).toContain("联网搜索");
    expect(html).toContain("今日新闻");
    expect(html).toContain("Bing");
    expect(html).toContain("DeepSeek 调用失败");
    expect(html).toContain("今日头条");
    expect(html).toContain('href="https://www.toutiao.com/"');
    expect(html).toContain("澎湃新闻…");
    // 不再是整段 JSON 的 <pre> 输出
    expect(html).not.toContain("&quot;query&quot;");
  });

  it("搜索还没结果时写「等待结果」", () => {
    const html = renderToStaticMarkup(
      <ItemCard dense={false} item={mcp("codexwebui-web", "web_search", { arguments: { query: "q" } })} />,
    );
    expect(html).toContain("等待结果");
  });
});

describe("McpCard 网页抓取", () => {
  it("抓取卡：标题 + 正文（直连抓取纯文本）", () => {
    const text = [
      "来源：直连抓取（静态 HTML，未执行 JavaScript）",
      "标题：示例页",
      "地址：https://example.com/a",
      "",
      "正文第一行",
    ].join("\n");
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-web", "web_fetch", {
          arguments: { url: "https://example.com/a" },
          result: { content: [{ type: "text", text }] },
        })}
      />,
    );
    expect(html).toContain("网页抓取");
    expect(html).toContain("示例页");
    expect(html).toContain("正文第一行");
  });
});

describe("McpCard 浏览器", () => {
  it("browser_open：地址进摘要，ref 清单成表", () => {
    const text = [
      "已打开：https://example.com/",
      "标题：示例",
      "",
      "可交互元素 1 个（ref 只能用于当前页面）：",
      "  e1  link  首页",
    ].join("\n");
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-browser", "browser_open", {
          arguments: { url: "https://example.com/" },
          result: { content: [{ type: "text", text }] },
        })}
      />,
    );
    expect(html).toContain("打开网页");
    expect(html).toContain("https://example.com/");
    expect(html).toContain("e1");
    expect(html).toContain("首页");
  });

  it("browser_screenshot：不展示文件系统路径，只给文件名", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-browser", "browser_screenshot", {
          arguments: { path: "/vol1/work/.codexwebui-browser/shot-1.png" },
          result: {
            content: [
              {
                type: "text",
                text: "截图已保存：/vol1/work/.codexwebui-browser/shot-1.png（240 KB）。用 view_image 工具打开这个路径即可查看。",
              },
            ],
          },
        })}
      />,
    );
    expect(html).toContain("网页截图");
    expect(html).toContain("shot-1.png");
    expect(html).not.toContain("/vol1");
  });

  it("browser_eval：脚本单独成块", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-browser", "browser_eval", {
          arguments: { script: "document.title" },
          result: { content: [{ type: "text", text: "示例页" }] },
        })}
      />,
    );
    expect(html).toContain("执行页面脚本");
    expect(html).toContain("document.title");
    expect(html).toContain("示例页");
  });
});

describe("McpCard Office", () => {
  it("office_create：标题补产物类型，路径只留文件名，不展示路径", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-office", "office_create", {
          arguments: { kind: "docx", path: "/vol1/work/周报.docx", blocks: [{ heading: "标题" }] },
          result: {
            content: [
              {
                type: "text",
                text: "已生成 docx：/vol1/work/周报.docx\n1 段、0 张表。\n**调 office_render 看一眼版式**：生成器只管内容与结构。",
              },
            ],
          },
        })}
      />,
    );
    expect(html).toContain("生成 Office 文档 docx");
    expect(html).toContain("周报.docx");
    expect(html).not.toContain("/vol1");
    // 给模型看的下一步提示不进卡片正文
    expect(html).not.toContain("调 office_render");
  });

  it("office_render：渲染图直接画出来，标题带张数", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-office", "office_render", {
          arguments: { path: "a.pptx" },
          result: {
            content: [
              { type: "text", text: "已渲染 1 张图（文档共 8 页）：第 1 页（800x600）" },
              { type: "image", data: "QUJD", mimeType: "image/png" },
            ],
          },
        })}
      />,
    );
    expect(html).toContain("渲染文档预览 · 1 张");
    expect(html).toContain('src="data:image/png;base64,QUJD"');
  });

  it("office_env：结论进正文，状态胶囊写判定", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("codexwebui-office", "office_env", {
          arguments: {},
          result: {
            content: [
              {
                type: "text",
                text: "Office 工具链状态\n\n引擎：已安装（后端 wasm）\n\nPython 库：已安装（CPython 3.14.11）\n\n结论：生成 + 查看 + 转格式都能做。",
              },
            ],
          },
        })}
      />,
    );
    expect(html).toContain("检查 Office 环境");
    expect(html).toContain("全部可用");
    expect(html).toContain("都能做");
  });
});

describe("ItemCard 分派", () => {
  it("第三方 MCP 仍走兜底卡片（保留 server / tool 与 JSON 输入输出）", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense={false}
        item={mcp("fs", "read", { arguments: { path: "/a" }, result: { content: [{ type: "text", text: "ok" }] } })}
      />,
    );
    expect(html).toContain("调用 MCP 工具");
    expect(html).toContain("fs / read");
    expect(html).toContain("MCP 工具");
    expect(html).toContain("ok");
  });

  it("紧凑行（dense）对内置工具也写动作名 + 摘要", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        dense
        item={mcp("codexwebui-web", "web_search", {
          arguments: { query: "今日新闻" },
          result: SEARCH_RESULT,
        })}
      />,
    );
    expect(html).toContain("联网搜索");
    expect(html).toContain("今日新闻");
    // 紧凑行默认收起：结果列表不在 DOM 里
    expect(html).not.toContain("今日头条");
  });
});
