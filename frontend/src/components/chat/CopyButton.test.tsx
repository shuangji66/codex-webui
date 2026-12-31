// 消息复制按钮的渲染约束：用 SSR 静态渲染断言按钮出现的位置与文案
// （本仓库前端单测没有 jsdom / testing-library，剪贴板交互走 lib/clipboard）。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Item } from "../../transport/types";
import { ItemCard } from "./ItemCard";

function item(id: string, type: Item["type"], raw: Record<string, unknown> = {}): Item {
  return { id, type, raw: { id, type, ...raw } };
}

describe("ItemCard 复制按钮", () => {
  it("用户消息常驻「复制消息」按钮", () => {
    const html = renderToStaticMarkup(
      <ItemCard item={item("u1", "userMessage", { content: [{ type: "text", text: "帮我改一下" }] })} />,
    );
    expect(html).toContain('aria-label="复制消息"');
  });

  it("纯图片的用户消息没有正文，不给复制按钮", () => {
    const html = renderToStaticMarkup(
      <ItemCard item={item("u1", "userMessage", { content: [{ type: "localImage", path: "/tmp/a.png" }] })} />,
    );
    expect(html).not.toContain("复制消息");
  });

  it("传了 copyText 的最终回答有「复制回复」按钮，过渡正文没有", () => {
    const msg = item("a2", "agentMessage", { text: "改好了" });
    expect(renderToStaticMarkup(<ItemCard item={msg} copyText="先看目录\n\n改好了" />)).toContain(
      'aria-label="复制回复"',
    );
    expect(renderToStaticMarkup(<ItemCard item={msg} />)).not.toContain("复制回复");
  });

  it("Plan 模式的最终回答也带复制按钮", () => {
    const msg = item("a1", "agentMessage", { text: "<proposed_plan>第一步</proposed_plan>" });
    expect(renderToStaticMarkup(<ItemCard item={msg} copyText="第一步" />)).toContain(
      'aria-label="复制回复"',
    );
  });
});
