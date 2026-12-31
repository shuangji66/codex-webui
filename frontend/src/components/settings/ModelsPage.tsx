import { useEffect, useMemo, useState } from "react";
import { api, apiPost } from "../../lib/api";
import { useAppStore } from "../../store/useAppStore";
import { isCatalogProvider, OPENAI_PROVIDER_ID } from "../../lib/models";
import type { ModelInfo, ProviderInfo } from "../../transport/types";
import { Button } from "../common/Button";
import { Section, SETTINGS_INPUT, SettingRow, SettingRows, SettingsPage, StatusPill } from "../common/Section";
import { IconPlus, IconTrash } from "../common/Icons";

// 「模型」页：提供商（config.toml 的 [model_providers.*]）与模型合在一页。
//
// 为什么合在一起：模型在 codex 里不是全局目录，而是「某个提供商有哪些模型」——
// 选提供商（thread 级）和选模型（turn 级）本来就是同一件事的两半。
// 内置 OpenAI 的模型来自 model/list 目录；自定义提供商的模型 id 手填（存 settings.json）。

interface ProviderForm {
  // 空串表示新建。
  providerId: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  // 编辑已有提供商时，界面上是否已有密钥（决定要不要显示「清除密钥」）。
  hasKey: boolean;
  clearKey: boolean;
}

const EMPTY_FORM: ProviderForm = {
  providerId: "",
  name: "",
  baseUrl: "",
  apiKey: "",
  hasKey: false,
  clearKey: false,
};

export function ModelsPage() {
  const models = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const loadProviders = useAppStore((s) => s.loadProviders);
  const loadModels = useAppStore((s) => s.loadModels);

  const [selected, setSelected] = useState<string>("");
  const [form, setForm] = useState<ProviderForm | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [newModel, setNewModel] = useState("");

  useEffect(() => {
    void loadProviders();
    void loadModels();
  }, [loadProviders, loadModels]);

  const list = providers?.data ?? [];
  const defaultId = providers?.defaultProviderId || OPENAI_PROVIDER_ID;
  // 选中项默认跟随默认提供商；被删掉时回落到默认。
  const activeId = selected && list.some((p) => p.id === selected) ? selected : defaultId;
  const active = list.find((p) => p.id === activeId) ?? null;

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

  const refresh = async () => {
    await useAppStore.getState().loadProviders();
  };

  const saveProvider = () =>
    run(async () => {
      if (!form) return;
      const body: Record<string, unknown> = {
        providerId: form.providerId,
        name: form.name,
        baseUrl: form.baseUrl,
      };
      if (form.apiKey.trim()) body.apiKey = form.apiKey.trim();
      if (form.clearKey) body.clearKey = true;
      const res = await apiPost<{ provider: ProviderInfo }>("/api/providers", body);
      await refresh();
      setSelected(res.provider.id);
      setForm(null);
    });

  const removeProvider = (p: ProviderInfo) =>
    run(async () => {
      if (!window.confirm(`删除提供商「${p.name || p.id}」？\n会从 config.toml 移除它，已建的会话不受影响。`)) return;
      await api(`/api/providers?id=${encodeURIComponent(p.id)}`, { method: "DELETE" });
      await refresh();
    });

  const setDefault = (p: ProviderInfo) =>
    run(async () => {
      await apiPost("/api/providers/default", { providerId: p.id });
      await refresh();
    });

  const saveModels = (providerId: string, ids: string[]) =>
    run(async () => {
      await apiPost("/api/providers/models", { providerId, models: ids });
      await refresh();
    });

  return (
    <SettingsPage
      title="模型"
      desc="提供商是模型来源（端点 + 密钥），模型挂在提供商下面。切换提供商只影响新会话。"
      status={busy ? <span className="text-[11px] text-muted">处理中…</span> : undefined}
    >
      {err && (
        <div className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[11.5px] text-danger break-all">
          {err}
        </div>
      )}

      <Section
        title="提供商"
        desc="配置在 codex 的 config.toml（[model_providers.*]）；API 密钥存进 config 的 experimental_bearer_token（文件权限 0600），不回显。"
        actions={
          <Button
            size="sm"
            onClick={() => setForm(form ? null : { ...EMPTY_FORM })}
            disabled={busy}
          >
            <IconPlus size={13} />
            添加提供商
          </Button>
        }
      >
        {form && (
          <div className="mb-3 rounded-xl border border-line bg-panel p-4">
            <div className="text-[12.5px] font-medium text-ink mb-3">
              {form.providerId ? `编辑提供商 ${form.providerId}` : "新建自定义提供商"}
            </div>
            <div className="space-y-3">
              <Field label="名称" hint="必填；新建时 codex 会按名称生成 id。">
                <input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="例如 DeepSeek"
                  className={`${SETTINGS_INPUT} h-8 w-full`}
                />
              </Field>
              <Field label="Base URL" hint="OpenAI Responses 协议的根地址，例如 https://api.deepseek.com/v1。">
                <input
                  value={form.baseUrl}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                  placeholder="https://api.example.com/v1"
                  className={`${SETTINGS_INPUT} h-8 w-full mono`}
                />
              </Field>
              <Field
                label="API 密钥"
                hint={
                  form.hasKey
                    ? "已保存（不回显）。留空表示不改。"
                    : "可留空（无鉴权网关）。保存后写入 config.toml，不回显。"
                }
              >
                <input
                  type="password"
                  value={form.apiKey}
                  onChange={(e) => setForm({ ...form, apiKey: e.target.value, clearKey: false })}
                  placeholder={form.hasKey ? "••••••（留空不改）" : "sk-…"}
                  className={`${SETTINGS_INPUT} h-8 w-full mono`}
                  autoComplete="off"
                />
              </Field>
              {form.hasKey && (
                <label className="flex items-center gap-2 text-[11.5px] text-muted">
                  <input
                    type="checkbox"
                    checked={form.clearKey}
                    onChange={(e) => setForm({ ...form, clearKey: e.target.checked, apiKey: "" })}
                  />
                  清除已保存的密钥
                </label>
              )}
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setForm(null)} disabled={busy}>
                取消
              </Button>
              <Button size="sm" variant="primary" onClick={() => void saveProvider()} disabled={busy}>
                保存
              </Button>
            </div>
          </div>
        )}

        <div className="space-y-2">
          {list.map((p) => {
            const isDefault = p.id === defaultId;
            return (
              <div
                key={p.id}
                className={`rounded-xl border p-3.5 transition ${
                  p.id === activeId ? "border-brand/40 bg-panel" : "border-line bg-panel"
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setSelected(p.id)}
                    className="min-w-0 flex-1 text-left"
                    title="查看该提供商的模型"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-medium text-ink">{p.name || p.id}</span>
                      {isDefault && <StatusPill tone="brand">默认</StatusPill>}
                      <AuthPill p={p} />
                      <span className="text-[11px] text-faint mono">{p.id}</span>
                    </div>
                    {p.baseUrl && <div className="mt-1 text-[11.5px] text-muted mono break-all">{p.baseUrl}</div>}
                  </button>
                  <div className="flex shrink-0 items-center gap-1">
                    {!isDefault && p.canEdit !== false && (
                      <Button size="sm" variant="ghost" onClick={() => void setDefault(p)} disabled={busy}>
                        设为默认
                      </Button>
                    )}
                    {p.canEdit && (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            setForm({
                              providerId: p.id,
                              name: p.name || "",
                              baseUrl: p.baseUrl || "",
                              apiKey: "",
                              hasKey: p.authMode === "externallyConfigured",
                              clearKey: false,
                            })
                          }
                          disabled={busy}
                        >
                          编辑
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void removeProvider(p)}
                          disabled={busy}
                          title="删除提供商"
                          aria-label="删除提供商"
                        >
                          <IconTrash size={14} />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          {!list.length && (
            <div className="text-[12px] text-muted py-4">
              {providers ? "暂无提供商信息" : "加载中…"}
            </div>
          )}
        </div>
      </Section>

      <Section
        title="模型"
        desc={
          active
            ? isCatalogProvider(active.id)
              ? "OpenAI 的模型来自 codex 内置模型目录（model/list）。"
              : "第三方提供商的模型 id 手填：codex 不会去拉网关的 /models，也不校验 slug。"
            : "选择一个提供商查看它的模型。"
        }
        actions={
          <select
            value={activeId}
            onChange={(e) => setSelected(e.target.value)}
            className={`${SETTINGS_INPUT} h-8`}
            aria-label="查看的提供商"
          >
            {list.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || p.id}
              </option>
            ))}
          </select>
        }
      >
        {active && isCatalogProvider(active.id) ? (
          <CatalogModels models={models} />
        ) : active ? (
          <CustomModels
            provider={active}
            busy={busy}
            newModel={newModel}
            setNewModel={setNewModel}
            onAdd={() => {
              const id = newModel.trim();
              if (!id) return;
              void saveModels(active.id, [...(active.models ?? []), id]).then(() => setNewModel(""));
            }}
            onRemove={(id) => void saveModels(active.id, (active.models ?? []).filter((m) => m !== id))}
          />
        ) : null}
      </Section>
    </SettingsPage>
  );
}

function AuthPill({ p }: { p: ProviderInfo }) {
  if (p.authMode === "externallyConfigured") return <StatusPill tone="ok">已存密钥</StatusPill>;
  if (p.authMode === "environmentVariable") {
    return <StatusPill tone="warn">env_key：{p.envKey || "?"}</StatusPill>;
  }
  if (p.authMode === "none") return <StatusPill tone="muted">无鉴权</StatusPill>;
  return null;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 flex items-baseline gap-2">
        <span className="text-[12px] font-medium text-ink">{label}</span>
        {hint && <span className="text-[11px] text-muted">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function CatalogModels({ models }: { models: ModelInfo[] }) {
  if (!models.length) {
    return <div className="text-[12px] text-muted py-6">暂无模型（未登录或模型目录不可用）。</div>;
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {models.map((m) => (
        <div key={m.id} className="rounded-xl border border-line bg-panel p-4">
          <div className="flex items-center justify-between">
            <span className="text-[13px] font-medium text-ink">{m.displayName || m.id}</span>
            {m.isDefault && <StatusPill tone="brand">默认</StatusPill>}
          </div>
          <div className="mt-1 text-[11.5px] text-muted">{m.description}</div>
          <div className="mt-2 space-y-1 text-[11px] text-faint">
            <div>
              推理档位：
              {m.supportedReasoningEfforts?.map((r) => r.reasoningEffort).join(" / ") || "默认"}
            </div>
            <div>
              模型 id：<code className="mono">{m.id}</code>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

function CustomModels({
  provider,
  busy,
  newModel,
  setNewModel,
  onAdd,
  onRemove,
}: {
  provider: ProviderInfo;
  busy: boolean;
  newModel: string;
  setNewModel: (v: string) => void;
  onAdd: () => void;
  onRemove: (id: string) => void;
}) {
  const ids = useMemo(() => provider.models ?? [], [provider.models]);
  return (
    <div>
      <SettingRows>
        <SettingRow
          title="添加模型 id"
          desc="填网关支持的模型名（如 deepseek-chat、qwen-max）；它会被原样透传给提供商的 /responses 端点。"
        >
          <div className="flex items-center gap-2">
            <input
              value={newModel}
              onChange={(e) => setNewModel(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onAdd();
              }}
              placeholder="例如 deepseek-chat"
              className={`${SETTINGS_INPUT} h-8 w-56 mono`}
            />
            <Button size="sm" variant="primary" onClick={onAdd} disabled={busy || !newModel.trim()}>
              添加
            </Button>
          </div>
        </SettingRow>
      </SettingRows>

      {ids.length > 0 ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {ids.map((id) => (
            <span
              key={id}
              className="inline-flex items-center gap-1.5 rounded-[10px] border border-line bg-panel px-2.5 py-1.5 text-[12px] text-ink"
            >
              <code className="mono">{id}</code>
              <button
                type="button"
                onClick={() => onRemove(id)}
                disabled={busy}
                title={`移除 ${id}`}
                aria-label={`移除 ${id}`}
                className="rounded p-0.5 text-muted hover:bg-panel-strong hover:text-danger disabled:opacity-40"
              >
                <IconTrash size={13} />
              </button>
            </span>
          ))}
        </div>
      ) : (
        <div className="mt-3 text-[12px] text-muted">
          还没有模型。先在输入框里填一个模型 id 并「添加」，之后就能在输入框的模型下拉里选它。
        </div>
      )}
    </div>
  );
}
