import { useEffect, useState } from "react";
import { api, apiPost } from "../../lib/api";
import { useAppStore } from "../../store/useAppStore";
import { normalizeModel, OPENAI_PROVIDER_ID } from "../../lib/models";
import type { FetchedModel, ProviderInfo, ProviderModel } from "../../transport/types";
import { SettingsPage } from "../common/Section";
import { IconPlus } from "../common/Icons";
import { useCodexLoginStatus } from "./CodexAccountPanel";
import { ModelPickerDialog } from "./ModelPickerDialog";
import { ProviderCard, type ProviderDraft } from "./ProviderCard";

// 「模型」页：提供商（config.toml 的 [model_providers.*]）与模型。
//
// 交互形态对齐 ccweb 的模型页：每个提供商一张可折叠卡片（头部名字 + 模型数 + 删除），
// 展开后是字段表单 + 「模型目录」（获取可用模型 / 手动添加 / 逐模型配置）。
// 卡片本体在 ProviderCard.tsx。
//
// 与 ccweb 的差别（按 codex 的实际情况）：
//   - 模型元数据写到 codex 的 model_catalog_json（本应用后端生成合并目录）；
//   - 没有「协议」「认证方式」选项：codex 只认 OpenAI Responses + Bearer 密钥；
//   - 内置 OpenAI 卡片只读，展开后是「Codex 账号 + 内置模型列表」：内置模型就挂在
//     OpenAI 提供商下面，账号是它的凭证——所以账号与内置模型都收在这张卡片里，
//     不另起一张卡片（登录成功后顺手把内置模型列表拉出来）。

export function ModelsPage() {
  const providers = useAppStore((s) => s.providers);
  const models = useAppStore((s) => s.models);
  const loadProviders = useAppStore((s) => s.loadProviders);
  const loadModels = useAppStore((s) => s.loadModels);

  const [drafts, setDrafts] = useState<ProviderDraft[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const codexAccount = useCodexLoginStatus();
  const loggedIn = codexAccount.status?.loggedIn ?? null;

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  // 登录态一变（登录 / 退出 / 换账号）就重新拉一次模型列表：内置模型由账号决定。
  useEffect(() => {
    if (loggedIn === null) return;
    void loadModels();
  }, [loggedIn, loadModels]);

  const list = providers?.data ?? [];
  const defaultId = providers?.defaultProviderId || OPENAI_PROVIDER_ID;

  // 服务端列表变化时重建草稿（保留正在编辑的新建卡片）。
  useEffect(() => {
    setDrafts((prev) => {
      const newCards = prev.filter((d) => d.isNew);
      const cards = list.map((p) => {
        const old = prev.find((d) => !d.isNew && d.providerId === p.id);
        return {
          providerId: p.id,
          name: p.name || "",
          baseUrl: p.baseUrl || "",
          apiKey: "",
          hasKey: p.authMode === "externallyConfigured",
          clearKey: false,
          models: p.models ?? [],
          presetId: "",
          isNew: false,
          expanded: old?.expanded ?? false,
        } satisfies ProviderDraft;
      });
      return [...cards, ...newCards];
    });
  }, [list]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const refresh = () => useAppStore.getState().loadProviders();

  const patchDraft = (idx: number, patch: Partial<ProviderDraft>) => {
    setDrafts((prev) => prev.map((d, i) => (i === idx ? { ...d, ...patch } : d)));
  };

  const addCard = () => {
    setDrafts((prev) => [
      ...prev,
      {
        providerId: "",
        name: "",
        baseUrl: "",
        apiKey: "",
        hasKey: false,
        clearKey: false,
        models: [],
        presetId: "",
        isNew: true,
        expanded: true,
      },
    ]);
  };

  const saveDraft = (d: ProviderDraft) =>
    run(async () => {
      if (!d.name.trim() || !d.baseUrl.trim()) {
        throw new Error("名称和 Base URL 都不能为空");
      }
      const modelsToSave = d.models
        .map(normalizeModel)
        .filter((m): m is ProviderModel => m !== null);
      const body: Record<string, unknown> = {
        providerId: d.providerId,
        name: d.name,
        baseUrl: d.baseUrl,
        models: modelsToSave,
      };
      if (d.apiKey.trim()) body.apiKey = d.apiKey.trim();
      if (d.clearKey) body.clearKey = true;
      await apiPost("/api/providers", body);
      await refresh();
      if (d.isNew) setDrafts((prev) => prev.filter((x) => !x.isNew));
    });

  const saveModelsOnly = (providerId: string, modelsToSave: ProviderModel[]) =>
    run(async () => {
      await apiPost("/api/providers/models", {
        providerId,
        models: modelsToSave.map(normalizeModel).filter((m): m is ProviderModel => m !== null),
      });
      await refresh();
    });

  const removeProvider = (p: ProviderInfo) =>
    run(async () => {
      if (!window.confirm(`删除提供商「${p.name || p.id}」？\n会从 config.toml 移除它，已建的会话不受影响。`))
        return;
      await api(`/api/providers?id=${encodeURIComponent(p.id)}`, { method: "DELETE" });
      await refresh();
    });

  const setDefault = (p: ProviderInfo) =>
    run(async () => {
      await apiPost("/api/providers/default", { providerId: p.id });
      await refresh();
    });

  return (
    <SettingsPage
      title="模型"
      desc="提供商是模型来源（端点 + 密钥），模型挂在提供商下面；内置 OpenAI 的模型由 codex 账号提供，模型配置会写进 codex 的模型目录（上下文窗口、图片输入、推理档位）。"
      status={busy ? <span className="text-[11px] text-muted">处理中…</span> : undefined}
    >
      {err && (
        <div className="break-all rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[11.5px] text-danger">
          {err}
        </div>
      )}

      <div className="space-y-3">
        {drafts.map((d, idx) => {
          const saved = list.find((p) => p.id === d.providerId);
          const isBuiltin = !d.isNew && saved?.canEdit === false;
          const isDefault = !d.isNew && d.providerId === defaultId;
          return (
            <ProviderCard
              key={d.isNew ? `new-${idx}` : d.providerId}
              draft={d}
              saved={saved}
              models={isBuiltin ? models : undefined}
              isBuiltin={isBuiltin}
              isDefault={isDefault}
              busy={busy}
              codexAccount={
                isBuiltin
                  ? {
                      status: codexAccount.status,
                      setStatus: codexAccount.setStatus,
                      error: codexAccount.error,
                      setError: codexAccount.setError,
                      reload: codexAccount.reload,
                      onLogin: () => void loadModels(),
                    }
                  : undefined
              }
              onPatch={(patch) => patchDraft(idx, patch)}
              onToggle={() => patchDraft(idx, { expanded: !d.expanded })}
              onSave={() => void saveDraft(d)}
              onSaveModels={(next) => void saveModelsOnly(d.providerId, next)}
              onSetDefault={() => saved && void setDefault(saved)}
              onRemove={() => {
                if (d.isNew) setDrafts((prev) => prev.filter((_, i) => i !== idx));
                else if (saved) void removeProvider(saved);
              }}
              onOpenPicker={() => setPicking(d.providerId || `new-${idx}`)}
            />
          );
        })}

        <button
          type="button"
          onClick={addCard}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-line-strong py-2.5 text-[12px] font-medium text-muted hover:bg-panel-strong hover:text-ink"
        >
          <IconPlus size={14} />
          添加提供商
        </button>
      </div>

      {picking !== null && (
        <FetchModelsHost
          providerId={picking}
          drafts={drafts}
          onClose={() => setPicking(null)}
          onPicked={(fetched) => {
            const idx = drafts.findIndex(
              (d) => (d.isNew ? `new-${drafts.indexOf(d)}` : d.providerId) === picking,
            );
            if (idx < 0) return;
            const d = drafts[idx];
            const merged = mergeFetched(d.models, fetched);
            patchDraft(idx, { models: merged, expanded: true });
            setPicking(null);
            // 已保存的提供商直接落盘；新建卡片等「保存」时一起提交。
            if (!d.isNew) void saveModelsOnly(d.providerId, merged);
          }}
        />
      )}
    </SettingsPage>
  );
}

// mergeFetched 把拉回来的模型并入现有模型配置：已存在的保留用户填的元数据，只补空缺。
function mergeFetched(existing: ProviderModel[], fetched: FetchedModel[]): ProviderModel[] {
  const byId = new Map(existing.map((m) => [m.id, m]));
  for (const f of fetched) {
    const cur = byId.get(f.id);
    if (!cur) {
      byId.set(f.id, {
        id: f.id,
        displayName: f.name || undefined,
        contextWindow: f.contextWindow || undefined,
        supportsImage: false,
        reasoningEfforts: [],
      });
    }
  }
  return [...byId.values()];
}

// FetchModelsHost：负责拉取请求的状态（打开弹窗时拉一次），弹窗只做选择。
function FetchModelsHost({
  providerId,
  drafts,
  onClose,
  onPicked,
}: {
  providerId: string;
  drafts: ProviderDraft[];
  onClose: () => void;
  onPicked: (models: FetchedModel[]) => void;
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [models, setModels] = useState<FetchedModel[]>([]);
  const [endpoint, setEndpoint] = useState<string | undefined>(undefined);

  const isNew = providerId.startsWith("new-");
  const draft = isNew
    ? drafts[Number(providerId.slice(4))]
    : drafts.find((d) => d.providerId === providerId);
  const providerName = draft?.name || draft?.providerId || providerId;
  const selected = (draft?.models ?? []).map((m) => m.id);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    const body = isNew
      ? { providerId: "", baseUrl: draft?.baseUrl ?? "", apiKey: draft?.apiKey ?? "" }
      : { providerId, baseUrl: draft?.baseUrl ?? "", apiKey: draft?.apiKey ?? "" };
    apiPost<{ models: FetchedModel[]; endpoint?: string }>("/api/providers/fetch-models", body)
      .then((res) => {
        if (!alive) return;
        setModels(res.models ?? []);
        setEndpoint(res.endpoint);
      })
      .catch((e) => {
        if (!alive) return;
        setError((e as Error).message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // 只在打开时拉一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId]);

  return (
    <ModelPickerDialog
      open
      onClose={onClose}
      providerName={providerName}
      models={models}
      selected={selected}
      loading={loading}
      error={error}
      endpoint={endpoint}
      onAdd={onPicked}
    />
  );
}
