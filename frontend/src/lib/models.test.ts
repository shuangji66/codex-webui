import { describe, expect, it } from "vitest";
import {
  formatCapacity,
  isCatalogProvider,
  modelsForProvider,
  normalizeModel,
  parseCapacity,
  resolveProviderId,
} from "./models";
import type { ModelInfo, ProviderInfo } from "../transport/types";

const catalog: ModelInfo[] = [
  { id: "gpt-a", model: "gpt-a", displayName: "GPT A", description: "", hidden: false },
  { id: "gpt-b", model: "gpt-b", displayName: "", description: "", hidden: true },
  { id: "gpt-c", model: "gpt-c", displayName: "GPT C", description: "", hidden: false },
];

const providers: ProviderInfo[] = [
  { id: "openai", name: "OpenAI", canEdit: false },
  { id: "gw", name: "GW", canEdit: true, models: [{ id: "deepseek-chat" }, { id: "qwen-max" }] },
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

describe("parseCapacity / formatCapacity", () => {
  it("支持 128K / 1M 与纯数字；空白表示不声明，非法返回 null", () => {
    expect(parseCapacity("128K")).toBe(128000);
    expect(parseCapacity("1M")).toBe(1000000);
    expect(parseCapacity("262144")).toBe(262144);
    expect(parseCapacity("")).toBeUndefined();
    expect(parseCapacity("abc")).toBeNull();
  });

  it("只在能精确还原时缩写", () => {
    expect(formatCapacity(128000)).toBe("128K");
    expect(formatCapacity(1000000)).toBe("1M");
    expect(formatCapacity(262144)).toBe("262144");
    expect(formatCapacity(undefined)).toBe("");
  });
});

describe("normalizeModel", () => {
  it("去空白、默认档位不在档位列表里时补进去", () => {
    const m = normalizeModel({ id: " m1 ", reasoningEfforts: ["low", " low "], defaultEffort: "high" });
    expect(m?.id).toBe("m1");
    expect(m?.reasoningEfforts).toEqual(["low", "high"]);
    expect(normalizeModel({ id: "  " })).toBeNull();
  });
});
