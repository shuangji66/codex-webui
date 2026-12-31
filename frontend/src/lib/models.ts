import type { ModelInfo, ProviderInfo, ProviderModel } from "../transport/types";

// 每个提供商有哪些可选模型——「模型」页与输入框下拉共用这一份规则。
//
// codex 的 model/list 只认内置模型目录（第三方模型靠本应用写 model_catalog_json 声明
// 元数据，且用 visibility:"hide" 不混进 OpenAI 的可见目录）。所以：
//   内置 openai（或未指定）→ model/list 的模型目录；
//   自定义提供商 → settings.json 里的模型配置（ProviderModels）。
export const OPENAI_PROVIDER_ID = "openai";

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
}

// isCatalogProvider 报告该提供商是否用 codex 的模型目录（只有内置 openai 是）。
export function isCatalogProvider(providerId: string): boolean {
  return providerId === "" || providerId === OPENAI_PROVIDER_ID;
}

// resolveProviderId 把空串解析成内置提供商 id。
//
// **没有「默认提供商」这回事**（对齐 ccweb / dsh）：空串只表示这条对话还没选定过
// 提供商（老记录、刚建的草稿），界面上按 codex 的内置 openai 展示候选；
// 真正发出去的 provider 由用户在模型菜单里选一次（那一下写进 settings.selected）。
export function resolveProviderId(providerId: string): string {
  return providerId || OPENAI_PROVIDER_ID;
}

// modelsForProvider 返回某个提供商的可选模型。
// 自定义提供商没配模型时返回空数组（调用方要提示「先去配模型」）。
export function modelsForProvider(
  providerId: string,
  providers: ProviderInfo[] | undefined,
  catalog: ModelInfo[],
): ModelOption[] {
  if (!isCatalogProvider(providerId)) {
    const p = providers?.find((x) => x.id === providerId);
    return (p?.models ?? []).map((m) => ({ id: m.id, label: m.displayName || m.id }));
  }
  return catalog
    .filter((m) => !m.hidden)
    .map((m) => ({ id: m.id, label: m.displayName || m.id, description: m.description }));
}

// 模型选择器的「提供商 + 模型」融合候选（输入框的模型菜单用）。
//
// 模型菜单是**一个**入口：一级页里按提供商分组列出模型，选中即同时定下提供商与模型
// （provider 在草稿页可换；已建 thread 的会话 provider 锁定，只列当前提供商的模型）。
// 这样模型多、提供商多时仍然好找，工具条上也不必并排放两个下拉。
export interface ModelGroup {
  id: string;
  name: string;
  models: ModelOption[];
}

export function modelGroups(
  providers: ProviderInfo[] | undefined,
  catalog: ModelInfo[],
  opts: { currentProviderId: string; lockProvider: boolean },
): ModelGroup[] {
  const list = providers ?? [];
  const out: ModelGroup[] = [];
  for (const p of list) {
    if (opts.lockProvider && p.id !== opts.currentProviderId) continue;
    const models = modelsForProvider(p.id, list, catalog);
    if (models.length === 0) continue;
    out.push({ id: p.id, name: p.name || p.id, models });
  }
  // providers 里没有 openai 条目（尚未加载 / 后端未返回）时也要给内置目录。
  if (!opts.lockProvider || opts.currentProviderId === OPENAI_PROVIDER_ID) {
    if (!out.some((g) => g.id === OPENAI_PROVIDER_ID)) {
      const models = modelsForProvider(OPENAI_PROVIDER_ID, list, catalog);
      if (models.length > 0) out.unshift({ id: OPENAI_PROVIDER_ID, name: "OpenAI", models });
    }
  }
  return out;
}

// 推理档位候选项（与 codex 内置目录里的档位同口径，外加 custom 兜底）。
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

// modelEfforts 返回某个模型声明的推理档位（**不含**界面自己的「默认」）。
//
// 口径对齐 ccweb 的 effortChoices：模型没声明档位就返回空数组——那时菜单里连
// 「默认」都不该出现，推理等级对它是没有意义的选项。内置模型读 model/list 的
// supportedReasoningEfforts，自定义模型读 settings.json 里的 ProviderModel。
export function modelEfforts(
  providerId: string,
  modelId: string,
  providers: ProviderInfo[] | undefined,
  catalog: ModelInfo[],
): string[] {
  if (!modelId) return [];
  if (isCatalogProvider(providerId)) {
    const m = catalog.find((x) => x.id === modelId || x.model === modelId);
    return (m?.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter(Boolean);
  }
  const p = providers?.find((x) => x.id === providerId);
  return p?.models?.find((m) => m.id === modelId)?.reasoningEfforts ?? [];
}

// normalizeEffort 把选中的档位收敛到模型声明的档位：不支持就回落「默认」（空串 =
// 不向 API 声明推理等级，与 ccweb 的 effortFor 同一口径）。
export function normalizeEffort(efforts: string[], effort: string): string {
  return effort && efforts.includes(effort) ? effort : "";
}

// parseCapacity 解析上下文窗口输入：支持 128K / 1M（按 1000 进位）与纯数字。
// 空白返回 undefined（不声明），非法返回 null。
export function parseCapacity(text: string): number | undefined | null {
  const t = text.trim();
  if (!t) return undefined;
  const m = /^(\d+(?:\.\d+)?)([km])?$/i.exec(t);
  if (!m) return null;
  const scale = m[2]?.toLowerCase() === "m" ? 1_000_000 : m[2]?.toLowerCase() === "k" ? 1_000 : 1;
  return Math.round(Number(m[1]) * scale);
}

// formatCapacity 把 token 数写成最短的 K/M 形式（只在能精确还原时缩写）。
export function formatCapacity(value: number | undefined): string {
  if (!value || value <= 0) return "";
  if (value % 1_000_000 === 0) return `${value / 1_000_000}M`;
  if (value % 1_000 === 0) return `${value / 1_000}K`;
  return String(value);
}

// normalizeModel 把模型配置补齐成稳定形状（去掉空 id，默认档位不在档位列表里时补进去）。
export function normalizeModel(m: ProviderModel): ProviderModel | null {
  const id = m.id.trim();
  if (!id) return null;
  const efforts = Array.from(new Set((m.reasoningEfforts ?? []).map((e) => e.trim()).filter(Boolean)));
  const def = (m.defaultEffort ?? "").trim();
  if (def && !efforts.includes(def)) efforts.push(def);
  return {
    id,
    displayName: (m.displayName ?? "").trim() || undefined,
    contextWindow: m.contextWindow && m.contextWindow > 0 ? Math.round(m.contextWindow) : undefined,
    supportsImage: Boolean(m.supportsImage),
    reasoningEfforts: efforts,
    defaultEffort: def || undefined,
  };
}
