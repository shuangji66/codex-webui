import { useMemo, useState } from "react";
import {
  formatCapacity,
  parseCapacity,
  REASONING_EFFORTS,
} from "../../lib/models";
import type { ModelInfo, ProviderInfo, ProviderModel } from "../../transport/types";
import { Button } from "../common/Button";
import { SETTINGS_INPUT } from "../common/Section";
import { IconChevronDown, IconRefresh, IconSearch, IconTrash } from "../common/Icons";
import { Switch } from "../common/Switch";
import {
  CodexAccountBadge,
  CodexAccountPanel,
  CodexAccountRefresh,
  type LoginStatus,
} from "./CodexAccountPanel";

// 提供商卡片（「模型」页的列表项）：字段表单 + 模型目录（获取可用模型 / 手动添加 /
// 逐模型配置）。内置 OpenAI 卡片只读，展开后是 Codex 账号面板 + 内置模型列表
// （内置模型就挂在它下面，账号是它的凭证——不另起一张「Codex 账号」卡片）。

/** 内置 OpenAI 卡片展开时需要的账号面板状态（由 ModelsPage 拉取并传下来）。 */
export interface CodexAccountProps {
  status: LoginStatus | null;
  setStatus: (st: LoginStatus | null) => void;
  error: string | null;
  setError: (msg: string | null) => void;
  reload: () => Promise<LoginStatus | null>;
  onLogin?: () => void;
}

export interface ProviderDraft {
  providerId: string;
  /** 显示名，留空跟随 providerId（对齐 ccweb / dsh）。 */
  name: string;
  baseUrl: string;
  apiKey: string;
  hasKey: boolean;
  clearKey: boolean;
  models: ProviderModel[];
  /** 新建卡片：可先选一个预置模板快速填 id 与地址。 */
  presetId: string;
  isNew: boolean;
  expanded: boolean;
}

interface Preset {
  id: string;
  name: string;
  baseUrl: string;
}

// 预置提供商模板（对齐 dsh 的 OpenAI 兼容 provider 列表；codex 只支持 Responses 协议）。
// 预置只填 id 与 Base URL（名称留空跟随 id，用户要改名再填）；模型用「获取可用模型」从端点拉。
export const PROVIDER_PRESETS: Preset[] = [
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com" },
  { id: "moonshot", name: "Kimi (Moonshot)", baseUrl: "https://api.moonshot.cn/v1" },
  { id: "zai", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/v1" },
  { id: "qwen", name: "阿里云百炼 (Qwen)", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  { id: "xai", name: "xAI (Grok)", baseUrl: "https://api.x.ai/v1" },
];

export function ProviderCard({
  draft,
  saved,
  models,
  isBuiltin,
  busy,
  codexAccount,
  onPatch,
  onToggle,
  onSave,
  onSaveModels,
  onRemove,
  onOpenPicker,
}: {
  draft: ProviderDraft;
  saved?: ProviderInfo;
  /** 内置 OpenAI 卡片展开后展示的 codex 内置模型目录（model/list 的可见项）。 */
  models?: ModelInfo[];
  isBuiltin: boolean;
  busy: boolean;
  /** 内置 OpenAI 卡片展开后展示的账号面板状态（非内置卡片不用传）。 */
  codexAccount?: CodexAccountProps;
  onPatch: (patch: Partial<ProviderDraft>) => void;
  onToggle: () => void;
  onSave: () => void;
  onSaveModels: (models: ProviderModel[]) => void;
  onRemove: () => void;
  onOpenPicker: () => void;
}) {
  const displayName = draft.name.trim() || draft.providerId || "未命名提供商";
  const dirty = useMemo(() => {
    if (draft.isNew) return true;
    if (!saved) return false;
    return (
      draft.name !== (saved.name || "") ||
      draft.baseUrl !== (saved.baseUrl || "") ||
      draft.apiKey.trim() !== "" ||
      draft.clearKey ||
      JSON.stringify(draft.models) !== JSON.stringify(saved.models ?? [])
    );
  }, [draft, saved]);

  const applyPreset = (presetId: string) => {
    const preset = PROVIDER_PRESETS.find((x) => x.id === presetId);
    if (!preset) {
      onPatch({ presetId: "" });
      return;
    }
    onPatch({ presetId, providerId: preset.id, name: "", baseUrl: preset.baseUrl });
  };

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-canvas">
      <div className="flex items-center gap-2 border-b border-line bg-panel/50 px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink" title={displayName}>
          {displayName}
        </span>
        {isBuiltin ? (
          <CodexAccountBadge status={codexAccount?.status ?? null} />
        ) : (
          <span className="shrink-0 rounded-full border border-line px-2 py-0.5 text-[10px] text-muted">
            {draft.models.length} 个模型
          </span>
        )}
        {!isBuiltin && (
          <button
            type="button"
            onClick={onRemove}
            disabled={busy}
            className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-danger"
            aria-label="删除提供商"
            title="删除提供商"
          >
            <IconTrash size={14} />
          </button>
        )}
        {isBuiltin && codexAccount && (
          <CodexAccountRefresh onRefresh={() => void codexAccount.reload()} disabled={busy} />
        )}
        <button
          type="button"
          onClick={onToggle}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink"
          aria-label={draft.expanded ? "收起提供商" : "展开提供商"}
          aria-expanded={draft.expanded}
        >
          <IconChevronDown
            size={14}
            className={draft.expanded ? "rotate-180 transition-transform" : "transition-transform"}
          />
        </button>
      </div>

      {isBuiltin
        ? draft.expanded && (
            <div className="space-y-3 px-3 py-3">
              {codexAccount && (
                <CodexAccountPanel
                  status={codexAccount.status}
                  setStatus={codexAccount.setStatus}
                  error={codexAccount.error}
                  setError={codexAccount.setError}
                  reload={codexAccount.reload}
                  onLogin={codexAccount.onLogin}
                />
              )}
              <div className="space-y-1.5 border-t border-line pt-3">
                <div className="flex items-center gap-2">
                  <span className="text-[10.5px] font-medium text-muted">内置模型</span>
                  <span className="text-[10px] text-faint">
                    {models && models.length > 0 ? `${models.length} 个` : ""}
                  </span>
                </div>
                {models && models.length > 0 ? (
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {models.map((m) => (
                      <div
                        key={m.id}
                        className="flex min-w-0 items-center gap-1.5 rounded-lg border border-line bg-panel/40 px-2 py-1"
                        title={m.description}
                      >
                        <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink">
                          {m.displayName || m.id}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[10.5px] text-faint">
                    暂无内置模型（codex 未启动或模型目录不可用）。
                  </p>
                )}
              </div>
            </div>
          )
        : draft.expanded && (
        <div className="space-y-2.5 px-3 py-3">
          {draft.isNew && (
            <label className="block">
              <span className="block text-[10.5px] text-faint">预置模板（可选）</span>
              <select
                value={draft.presetId}
                onChange={(e) => applyPreset(e.target.value)}
                aria-label="预置模板"
                className={`${SETTINGS_INPUT} mt-0.5 h-8 w-full`}
              >
                <option value="">自定义（手动填写）</option>
                {PROVIDER_PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[10px] leading-relaxed text-faint">
                预置只填 ID 与 Base URL（codex 只支持 OpenAI Responses 协议）；名称留空跟随 ID，模型用下方「获取可用模型」从端点拉。
              </p>
            </label>
          )}

          <div className={draft.isNew ? "grid grid-cols-2 gap-2" : "block"}>
            {draft.isNew && (
              <label className="block">
                <span className="block text-[10.5px] text-faint">提供商 ID（必填）</span>
                <input
                  value={draft.providerId}
                  onChange={(e) => onPatch({ providerId: e.target.value })}
                  placeholder="例如 deepseek"
                  aria-label="提供商 ID"
                  aria-required
                  className={`${SETTINGS_INPUT} mt-0.5 h-8 w-full mono ${
                    draft.providerId.trim() ? "" : "border-warn/60"
                  }`}
                />
              </label>
            )}
            <label className="block">
              <span className="block text-[10.5px] text-faint">名称</span>
              <input
                value={draft.name}
                onChange={(e) => onPatch({ name: e.target.value })}
                placeholder={draft.providerId.trim() ? "留空跟随 ID" : "例如 DeepSeek"}
                className={`${SETTINGS_INPUT} mt-0.5 h-8 w-full`}
              />
            </label>
          </div>
          <p className="text-[10px] leading-relaxed text-faint">
            {draft.isNew
              ? "ID 是配置里的键名，保存后不能再改；名称只是给人看的，留空就等于 ID。"
              : "名称留空就等于提供商 ID。"}
          </p>

          <label className="block">
            <span className="block text-[10.5px] text-faint">Base URL</span>
            <input
              value={draft.baseUrl}
              onChange={(e) => onPatch({ baseUrl: e.target.value })}
              placeholder="https://api.example.com/v1"
              className={`${SETTINGS_INPUT} mt-0.5 h-8 w-full mono`}
            />
            <p className="mt-1 text-[10px] leading-relaxed text-faint">
              OpenAI Responses 协议根地址；codex 会在它后面拼 /responses。
            </p>
          </label>

          <label className="block">
            <span className="block text-[10.5px] text-faint">API 密钥</span>
            <div className="mt-0.5 flex gap-2">
              <input
                type="text"
                value={draft.apiKey}
                onChange={(e) => onPatch({ apiKey: e.target.value, clearKey: false })}
                placeholder={draft.hasKey ? "已设置（留空不修改）" : "未设置（无鉴权网关可留空）"}
                autoComplete="off"
                className={`${SETTINGS_INPUT} h-8 min-w-0 flex-1 mono`}
              />
              {draft.hasKey && (
                <button
                  type="button"
                  onClick={() => onPatch({ clearKey: !draft.clearKey, apiKey: "" })}
                  className={`shrink-0 rounded-lg px-2 py-1 text-[10.5px] ring-1 ${
                    draft.clearKey
                      ? "bg-rose-50 text-danger ring-rose-300 dark:bg-rose-950/40"
                      : "text-muted ring-line-strong"
                  }`}
                >
                  {draft.clearKey ? "将清除" : "清除"}
                </button>
              )}
            </div>
            <p className="mt-1 text-[10px] leading-relaxed text-faint">
              密钥写进 config.toml 的 experimental_bearer_token（0600），不回显。
            </p>
          </label>

          <div className="rounded-lg border border-line bg-panel/40 p-2">
            <div className="flex items-center gap-2">
              <span className="text-[10.5px] font-medium text-muted">模型目录</span>
              <button
                type="button"
                onClick={onOpenPicker}
                disabled={!draft.baseUrl.trim()}
                title={draft.baseUrl.trim() ? undefined : "先填 Base URL：没有地址就没有可以询问的端点。"}
                className="ml-auto flex items-center gap-1 rounded-md px-2 py-1 text-[10.5px] font-medium text-brand hover:bg-brand-soft disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
              >
                <IconSearch size={12} />
                获取可用模型
              </button>
            </div>

            <div className="mt-2 space-y-1.5">
              {draft.models.length === 0 && (
                <p className="px-1 py-1 text-[10.5px] text-faint">
                  还没有模型。从上方获取，或在下面手动添加。
                </p>
              )}
              {draft.models.map((m, i) => (
                <ModelRow
                  key={m.id}
                  model={m}
                  onChange={(patch) =>
                    onPatch({
                      models: draft.models.map((x, j) => (j === i ? { ...x, ...patch } : x)),
                    })
                  }
                  onRemove={() =>
                    onPatch({ models: draft.models.filter((_, j) => j !== i) })
                  }
                />
              ))}
            </div>

            <AddModelInput
              onAdd={(id) =>
                onPatch({
                  models: [...draft.models, { id, supportsImage: true, reasoningEfforts: [] }],
                })
              }
            />
          </div>

          {!draft.isNew && dirty && (
            <div className="flex items-center justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => onSaveModels(saved?.models ?? [])} disabled={busy}>
                重置模型
              </Button>
              <Button size="sm" variant="primary" onClick={onSave} disabled={busy}>
                保存
              </Button>
            </div>
          )}
          {draft.isNew && (
            <div className="flex items-center justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={onRemove} disabled={busy}>
                取消
              </Button>
              <Button size="sm" variant="primary" onClick={onSave} disabled={busy}>
                保存
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AddModelInput({ onAdd }: { onAdd: (id: string) => void }) {
  const [value, setValue] = useState("");
  const submit = () => {
    const id = value.trim();
    if (!id) return;
    onAdd(id);
    setValue("");
  };
  return (
    <div className="mt-2 flex gap-2">
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        }}
        placeholder="手动添加模型 ID"
        className="min-w-0 flex-1 rounded-md border border-line-strong bg-canvas px-2 py-1 font-mono text-[11px] outline-none focus:border-brand/60"
      />
      <button
        type="button"
        onClick={submit}
        className="rounded-md border border-line-strong px-2 py-1 text-[10.5px] text-ink hover:bg-panel-strong"
      >
        添加
      </button>
    </div>
  );
}

function ModelRow({
  model,
  onChange,
  onRemove,
}: {
  model: ProviderModel;
  onChange: (patch: Partial<ProviderModel>) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [ctxText, setCtxText] = useState(() => formatCapacity(model.contextWindow));
  const [ctxBad, setCtxBad] = useState(false);
  const efforts = model.reasoningEfforts ?? [];

  const editCapacity = (text: string) => {
    setCtxText(text);
    const parsed = parseCapacity(text);
    setCtxBad(parsed === null);
    if (parsed === null) return;
    onChange({ contextWindow: parsed });
  };

  const toggleEffort = (level: string) => {
    const next = efforts.includes(level)
      ? efforts.filter((e) => e !== level)
      : [...efforts, level];
    const ordered = REASONING_EFFORTS.filter((e) => next.includes(e));
    const extra = next.filter((e) => !(REASONING_EFFORTS as readonly string[]).includes(e));
    const all = [...ordered, ...extra];
    onChange({
      reasoningEfforts: all,
      // 取消的正好是默认档位时一并清掉，避免悬空。
      defaultEffort: model.defaultEffort && !all.includes(model.defaultEffort) ? "" : model.defaultEffort,
    });
  };

  return (
    <div className="rounded-lg border border-line bg-canvas">
      <div className="flex items-center gap-2 px-2 py-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={open}
        >
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{model.id}</span>
          {model.contextWindow ? (
            <span className="shrink-0 rounded bg-panel-strong px-1.5 py-0.5 text-[9px] text-muted">
              {formatCapacity(model.contextWindow)}
            </span>
          ) : null}
          {model.supportsImage && (
            <span className="shrink-0 rounded bg-brand-soft px-1.5 py-0.5 text-[9px] text-brand">
              图片
            </span>
          )}
          {efforts.length > 0 && (
            <span className="shrink-0 rounded bg-panel-strong px-1.5 py-0.5 text-[9px] text-muted">
              推理 {efforts.length} 档
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="rounded p-1 text-muted hover:text-ink"
          aria-label="模型配置"
          title="模型配置"
        >
          <IconRefresh size={12} className="opacity-70" />
        </button>
        <button
          type="button"
          onClick={onRemove}
          className="rounded p-1 text-muted hover:text-danger"
          aria-label="移除模型"
          title="移除模型"
        >
          <IconTrash size={13} />
        </button>
      </div>

      {open && (
        <div className="space-y-2.5 border-t border-line px-2.5 py-2.5">
          <label className="block">
            <span className="block text-[10px] text-faint">显示名称</span>
            <input
              value={model.displayName ?? ""}
              onChange={(e) => onChange({ displayName: e.target.value })}
              placeholder={model.id}
              className="mt-0.5 w-full rounded-md border border-line-strong bg-canvas px-2 py-1 text-[11.5px] outline-none focus:border-brand/60"
            />
          </label>

          <label className="block">
            <span className="block text-[10px] text-faint">上下文窗口</span>
            <input
              value={ctxText}
              onChange={(e) => editCapacity(e.target.value)}
              onBlur={() => {
                if (!ctxBad) return;
                setCtxText(formatCapacity(model.contextWindow));
                setCtxBad(false);
              }}
              placeholder="128K / 1M"
              aria-invalid={ctxBad}
              className={`mt-0.5 w-full rounded-md border bg-canvas px-2 py-1 font-mono text-[11.5px] outline-none focus:border-brand/60 ${
                ctxBad ? "border-danger" : "border-line-strong"
              }`}
            />
            <p className="mt-1 text-[9.5px] leading-relaxed text-faint">
              支持 128K / 1M 写法（1000 进位）；留空不声明，codex 用默认窗口。
            </p>
          </label>

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-ink-2">支持图片输入</span>
            <Switch
              checked={Boolean(model.supportsImage)}
              onChange={(next) => onChange({ supportsImage: next })}
              label={model.supportsImage ? "关闭支持图片输入" : "开启支持图片输入"}
            />
          </div>

          <div>
            <div className="flex items-center gap-1.5 text-[10px] text-faint">
              推理档位
              <span className="text-[9px] opacity-70">至少选一个才会在输入框显示</span>
            </div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {REASONING_EFFORTS.map((level) => {
                const active = efforts.includes(level);
                return (
                  <button
                    key={level}
                    type="button"
                    aria-pressed={active}
                    onClick={() => toggleEffort(level)}
                    className={`rounded-full border px-2 py-0.5 text-[10px] ${
                      active
                        ? "border-brand bg-brand-soft text-brand"
                        : "border-line-strong text-muted hover:bg-panel-strong"
                    }`}
                  >
                    {level}
                  </button>
                );
              })}
            </div>
            {efforts.length > 0 && (
              <label className="mt-2 flex items-center gap-2 text-[10.5px] text-muted">
                默认档位
                <select
                  value={model.defaultEffort ?? ""}
                  onChange={(e) => onChange({ defaultEffort: e.target.value })}
                  className={`${SETTINGS_INPUT} h-7 text-[11px]`}
                >
                  <option value="">跟随端点</option>
                  {efforts.map((e) => (
                    <option key={e} value={e}>
                      {e}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
