// 消息时间展示的渲染约束：用 SSR 静态渲染断言时间出现的位置（用户消息与最终回答），
// 与复制入口同一口径；过渡正文与过程项不挂时间。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Item } from "../../transport/types";
import { clockTime } from "../../lib/time";
import { ItemCard } from "./ItemCard";

// 固定一个"当天"的本地时刻，避免断言随跑测日期漂。
const at = new Date(2026, 11, 31, 14, 23).getTime();
const label = clockTime(at, at);
const item = (id: string, type: Item["type"], raw: Record<string, unknown> = {}, startedAtMs?: number, completedAtMs?: number): Item => ({
  id,
  type,
  raw: { id, type, ...raw },
  ...(startedAtMs !== undefined ? { startedAtMs } : {}),
  ...(completedAtMs !== undefined ? { completedAtMs } : {}),
});

describe("ItemCard 消息时间", () => {
  it("用户消息显示时间", () => {
    const html = renderToStaticMarkup(
      <ItemCard
        item={item("u1", "userMessage", { content: [{ type: "text", text: "帮我改一下" }] }, at, at)}
      />,
    );
    expect(html).toContain(label);
  });

  it("没有时间戳的用户消息不渲染假时刻（1970）", () => {
    const html = renderToStaticMarkup(
      <ItemCard item={item("u1", "userMessage", { content: [{ type: "text", text: "帮我改一下" }] })} />,
    );
    expect(html).not.toContain("1970");
    expect(html).not.toContain("08:00");
  });

  it("最终回答（传了 copyText）显示时间，过渡正文不显示", () => {
    const msg = item("a1", "agentMessage", { text: "改好了" }, at, at);
    expect(renderToStaticMarkup(<ItemCard item={msg} copyText="改好了" />)).toContain(label);
    expect(renderToStaticMarkup(<ItemCard item={msg} />)).not.toContain(label);
  });

  it("只有 startedAtMs 时退回用它（历史里个别 item 没有 completedAtMs）", () => {
    const msg = item("a1", "agentMessage", { text: "改好了" }, at);
    expect(renderToStaticMarkup(<ItemCard item={msg} copyText="改好了" />)).toContain(label);
  });

  it("过程项（工具 / 思考）不挂时间", () => {
    const html = renderToStaticMarkup(
      <ItemCard dense item={item("c1", "commandExecution", { command: "ls", status: "completed" }, at, at)} />,
    );
    expect(html).not.toContain(label);
  });
});
