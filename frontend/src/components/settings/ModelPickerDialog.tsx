import { useEffect, useMemo, useState } from "react";
import type { FetchedModel } from "../../transport/types";
import { Button } from "../common/Button";
import { formatCapacity } from "../../lib/models";

// 「获取可用模型」弹窗：搜索 + 全选 + 勾选，确认时才把结果写进提供商（对齐 ccweb）。
//
// 候选来自提供商端点的 GET {base}/models（OpenAI 兼容格式）。codex 自己不会去拉这个
// 列表（model/list 只返回内置目录），所以这是本应用提供的能力：拉回来的 id 直接作为
// 模型配置写进 settings，并同步进 codex 的模型目录。

export function ModelPickerDialog({
  open,
  onClose,
  providerName,
  models,
  selected,
  loading,
  error,
  endpoint,
  onAdd,
}: {
  open: boolean;
  onClose: () => void;
  providerName: string;
  models: FetchedModel[];
  /** 提供商当前已有的模型 id：打开时默认勾上。 */
  selected: string[];
  loading: boolean;
  error: string | null;
  /** 实际请求的端点（失败时提示用）。 */
  endpoint?: string;
  onAdd: (models: FetchedModel[]) => void;
}) {
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(selected));

  // 每次打开都从「当前已有 + 空搜索」重来：上次关掉前的勾选是草稿。
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setPicked(new Set(selected));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) => m.id.toLowerCase().includes(q) || (m.name ?? "").toLowerCase().includes(q),
    );
  }, [models, search]);

  const allSelected = filtered.length > 0 && filtered.every((m) => picked.has(m.id));
  const toggleAll = () => {
    setPicked((prev) => {
      const next = new Set(prev);
      for (const m of filtered) {
        if (allSelected) next.delete(m.id);
        else next.add(m.id);
      }
      return next;
    });
  };

  const confirm = () => {
    onAdd(models.filter((m) => picked.has(m.id)));
  };

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-canvas shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="text-[13px] font-semibold text-ink">选择模型</div>
            <div className="mt-0.5 truncate text-[11px] text-muted">
              从「{providerName}」的端点拉取；已添加的默认勾选。
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col px-4 py-3">
          <div className="flex items-center gap-2">
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索模型…"
              aria-label="搜索模型"
              autoFocus
              className="min-w-0 flex-1 rounded-md border border-line-strong bg-canvas px-2 py-1.5 text-[11.5px] outline-none focus:border-brand/60"
            />
            <Button size="sm" variant="secondary" disabled={filtered.length === 0} onClick={toggleAll}>
              {allSelected ? "取消全选" : "全选"}
            </Button>
          </div>

          <div className="thin-scroll mt-2 min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {loading && (
              <p className="px-2 py-6 text-center text-[11px] text-muted">正在获取模型列表…</p>
            )}
            {!loading && filtered.length === 0 && (
              <p className="px-2 py-6 text-center text-[11px] text-muted">
                {models.length === 0
                  ? error
                    ? "拉取失败；也可以关掉弹窗手动添加模型 id。"
                    : "端点没有返回任何模型。"
                  : "没有匹配的模型。"}
              </p>
            )}
            {!loading &&
              filtered.map((m) => (
                <label
                  key={m.id}
                  title={m.name && m.name !== m.id ? m.name : undefined}
                  className="flex items-center gap-2 rounded-md px-2 py-1 text-[11.5px] hover:bg-panel-strong"
                >
                  <input
                    type="checkbox"
                    checked={picked.has(m.id)}
                    onChange={(e) => {
                      setPicked((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(m.id);
                        else next.delete(m.id);
                        return next;
                      });
                    }}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-ink">{m.id}</span>
                  {m.contextWindow ? (
                    <span className="shrink-0 text-[10px] text-faint">
                      {formatCapacity(m.contextWindow)}
                    </span>
                  ) : null}
                </label>
              ))}
          </div>

          {!loading && error && (
            <div className="mt-2 shrink-0 rounded-md bg-amber-50 px-2 py-1.5 text-[10.5px] text-warn dark:bg-amber-950/20">
              <p className="break-words">{error}</p>
              {endpoint && <p className="mt-0.5 break-all font-mono opacity-80">{endpoint}</p>}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-line px-4 py-3">
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted">
            已选 {picked.size} 个
          </span>
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" disabled={picked.size === 0} onClick={confirm}>
            添加所选
          </Button>
        </div>
      </div>
    </div>
  );
}
