import { describe, expect, it } from "vitest";
import { isCatalogProvider, modelsForProvider, resolveProviderId } from "./models";
import type { ModelInfo, ProviderInfo } from "../transport/types";

const catalog: ModelInfo[] = [
  { id: "gpt-a", model: "gpt-a", displayName: "GPT A", description: "", hidden: false },
  { id: "gpt-b", model: "gpt-b", displayName: "", description: "", hidden: true },
  { id: "gpt-c", model: "gpt-c", displayName: "GPT C", description: "", hidden: false },
];

const providers: ProviderInfo[] = [
  { id: "openai", name: "OpenAI", canEdit: false },
  { id: "gw", name: "GW", canEdit: true, models: ["deepseek-chat", "qwen-max"] },
  { id: "empty", name: "Empty", canEdit: true },
];

describe("isCatalogProvider", () => {
  it("只有内置 openai（与空串）走模型目录", () => {
    expect(isCatalogProvider("")).toBe(true);
    expect(isCatalogProvider("openai")).toBe(true);
    expect(isCatalogProvider("gw")).toBe(false);
  });
});

describe("resolveProviderId", () => {
  it("显式 provider 优先，其次默认提供商，最后回落 openai", () => {
    expect(resolveProviderId("gw", "openai")).toBe("gw");
    expect(resolveProviderId("", "gw")).toBe("gw");
    expect(resolveProviderId("", undefined)).toBe("openai");
  });
});

describe("modelsForProvider", () => {
  it("内置提供商返回模型目录（过滤 hidden）", () => {
    const out = modelsForProvider("openai", providers, catalog);
    expect(out.map((m) => m.id)).toEqual(["gpt-a", "gpt-c"]);
    expect(out[0].label).toBe("GPT A");
  });

  it("自定义提供商返回手填的模型 id", () => {
    const out = modelsForProvider("gw", providers, catalog);
    expect(out.map((m) => m.id)).toEqual(["deepseek-chat", "qwen-max"]);
    expect(out[0].label).toBe("deepseek-chat");
  });

  it("自定义提供商没填模型时返回空数组（不回退到 GPT 目录）", () => {
    expect(modelsForProvider("empty", providers, catalog)).toEqual([]);
  });

  it("未知 provider 返回空数组", () => {
    expect(modelsForProvider("nope", providers, catalog)).toEqual([]);
  });
});
