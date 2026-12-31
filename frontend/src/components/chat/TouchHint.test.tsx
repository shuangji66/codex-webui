// Enter 键盘提示只在有物理键盘的桌面布局显示（触屏手机 / 平板不显示）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer } from "./Composer";
import { AskPanel } from "./AskPanel";
import type { PendingApproval } from "../../transport/types";

const ASK: PendingApproval = {
  requestId: 1,
  method: "item/tool/requestUserInput",
  params: {
    questions: [
      { id: "q", header: "问题", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] },
    ],
  },
  receivedAtMs: 0,
};

function stubMatchMedia(matches: boolean) {
  vi.stubGlobal("window", { matchMedia: () => ({ matches }) });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("触屏隐藏 Enter 提示", () => {
  it("桌面显示 Composer 与提问卡的 Enter 提示", () => {
    stubMatchMedia(false);
    expect(renderToStaticMarkup(<Composer />)).toContain("Enter 发送 · Shift+Enter 换行");
    expect(renderToStaticMarkup(<AskPanel approval={ASK} onResolve={() => {}} />)).toContain(
      "Enter 下一题 / 提交，Shift+Enter 换行",
    );
  });

  it("触屏不显示 Composer 与提问卡的 Enter 提示", () => {
    stubMatchMedia(true);
    expect(renderToStaticMarkup(<Composer />)).not.toContain("Enter 发送 · Shift+Enter 换行");
    expect(renderToStaticMarkup(<AskPanel approval={ASK} onResolve={() => {}} />)).not.toContain(
      "Enter 下一题 / 提交，Shift+Enter 换行",
    );
  });
});
