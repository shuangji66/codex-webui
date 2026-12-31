import type { ModelInfo, ProviderInfo } from "../transport/types";

// 每个提供商有哪些可选模型——「模型」页与输入框下拉共用这一份规则。
//
// codex 的 model/list 对任何 provider 都只返回内置 GPT 目录（0.180.0 实测），
// 第三方提供商的模型 id 由用户手填，存在本应用 settings.json（ProviderModels）。
// 所以：内置 openai（或未指定）→ 模型目录；自定义提供商 → 手填的 id 列表。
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

// resolveProviderId 把空串解析成当前默认提供商 id（providers 尚未加载时返回空串）。
export function resolveProviderId(providerId: string, defaultProviderId?: string): string {
  if (providerId) return providerId;
  return defaultProviderId || OPENAI_PROVIDER_ID;
}

// modelsForProvider 返回某个提供商的可选模型。
// 自定义提供商没填模型时返回空数组（调用方要提示「先去填模型 id」）。
export function modelsForProvider(
  providerId: string,
  providers: ProviderInfo[] | undefined,
  catalog: ModelInfo[],
): ModelOption[] {
  if (!isCatalogProvider(providerId)) {
    const p = providers?.find((x) => x.id === providerId);
    return (p?.models ?? []).map((id) => ({ id, label: id }));
  }
  return catalog
    .filter((m) => !m.hidden)
    .map((m) => ({ id: m.id, label: m.displayName || m.id, description: m.description }));
}
