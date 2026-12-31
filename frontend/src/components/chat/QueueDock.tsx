import { useEffect, useMemo, useState } from "react";
import type { QueuedMessage, QueueView } from "../../lib/submission";
import { useAppStore } from "../../store/useAppStore";
import { IconCheck, IconChevronDown, IconChevronUp, IconClose, IconSend } from "../common/Icons";

// 待发送队列条（QueueDock，对齐 dsh 的 QueueDock）：
//   - 挂在输入框卡片正上方；
//   - 0 条不渲染；1 条平铺；≥2 条默认折叠成「{n} 条排队消息」，点开看每一行；
//   - 每行支持：编辑（仅纯文本，含附件的行不给编辑）、删除、插话发送（仅运行中可用）；
//   - 队列被暂停（手动中断过 / 上次自动派发失败）时显示「继续队列」与「清空」。

export function QueueDock({ queue, running }: { queue: QueueView | undefined; running: boolean }) {
  const items = useMemo(() => queue?.items ?? [], [queue]);
  const queueAction = useAppStore((s) => s.queueAction);
  const [collapsed, setCollapsed] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (items.length === 0 && !collapsed) setCollapsed(true);
    if (editingId && !items.some((it) => it.id === editingId)) setEditingId(null);
  }, [items, collapsed, editingId]);

  if (items.length === 0) return null;

  const paused = Boolean(queue?.paused);
  const runAction = async (key: string, action: "update" | "remove" | "clear" | "steer" | "steerAll" | "resume", opts?: { itemId?: string; text?: string }) => {
    setBusyId(key);
    try {
      await queueAction(action, opts);
    } finally {
      setBusyId(null);
    }
  };

  const hasTextOnly = (it: QueuedMessage): boolean =>
    !it.input || it.input.every((x) => x.type === "text" || !x.type);

  return (
    <div
      data-queue-dock=""
      className="mb-2 rounded-xl border border-line bg-panel px-2.5 py-1.5 text-[12px] shadow-soft"
    >
      {items.length > 1 && (
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          className="flex w-full items-center gap-1.5 py-0.5 text-left text-ink-2 hover:text-ink"
        >
          <span className="text-[11.5px] font-medium">{items.length} 条排队消息</span>
          {paused && <span className="text-[11px] text-warn">· 已暂停</span>}
          {queue?.dispatching && !paused && <span className="text-[11px] text-muted">· 发送中…</span>}
          {collapsed ? <IconChevronDown size={13} /> : <IconChevronUp size={13} />}
          <span className="ml-auto flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
            {paused && (
              <button
                type="button"
                onClick={() => void runAction("__all__", "resume")}
                className="rounded px-1.5 py-0.5 text-[11px] text-brand hover:bg-brand/10"
              >
                继续队列
              </button>
            )}
            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => void runAction("__all__", "clear")}
              className="rounded px-1 py-0.5 text-[11px] text-muted hover:text-danger disabled:opacity-40"
            >
              清空
            </button>
          </span>
        </button>
      )}

      {items.length === 1 && (
        <div className="flex items-center gap-1.5 pb-1 text-[11px] text-muted">
          <span>排队消息</span>
          {paused && <span className="text-warn">· 已暂停（手动中断后保留）</span>}
          <button
            type="button"
            onClick={() => void runAction("__all__", "clear")}
            className="ml-auto text-muted hover:text-danger"
          >
            清空
          </button>
        </div>
      )}
      {items.length === 1 && paused && (
        <div className="mb-1 flex justify-end">
          <button
            type="button"
            onClick={() => void runAction("__all__", "resume")}
            className="rounded px-2 py-0.5 text-[11px] text-brand hover:bg-brand/10"
          >
            继续队列
          </button>
        </div>
      )}

      {(items.length === 1 || !collapsed || editingId !== null) && (
        <ul className="space-y-1">
          {items.map((it) => {
            const editable = hasTextOnly(it);
            const editing = editingId === it.id;
            const itemBusy = busyId === it.id;
            return (
              <li key={it.id} className="flex items-center gap-2 rounded-lg bg-canvas px-2 py-1.5">
                {editing ? (
                  <>
                    <input
                      autoFocus
                      value={editText}
                      onChange={(e) => setEditText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          if (editText.trim()) {
                            void runAction(it.id, "update", { itemId: it.id, text: editText }).then(() =>
                              setEditingId(null),
                            );
                          }
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-line bg-canvas px-2 py-0.5 text-[12px] text-ink outline-none focus:border-brand"
                    />
                    <button
                      type="button"
                      disabled={!editText.trim() || itemBusy}
                      onClick={() =>
                        void runAction(it.id, "update", { itemId: it.id, text: editText }).then(() =>
                          setEditingId(null),
                        )
                      }
                      aria-label="保存排队消息"
                      className="rounded p-1 text-brand hover:bg-brand/10 disabled:opacity-40"
                    >
                      <IconCheck size={13} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      aria-label="取消编辑"
                      className="rounded p-1 text-muted hover:text-ink"
                    >
                      <IconClose size={13} />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="min-w-0 flex-1 truncate text-ink-2" title={it.text}>
                      {it.lastError && <span className="mr-1 text-danger">[失败已暂停] </span>}
                      {it.text || (it.input?.length ? `[附件 ${it.input.length} 个]` : "")}
                    </span>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={!editable || itemBusy}
                        title={editable ? "编辑" : "包含附件的排队消息暂不支持编辑"}
                        aria-label="编辑排队消息"
                        onClick={() => {
                          setEditingId(it.id);
                          setEditText(it.text);
                        }}
                        className="rounded px-1.5 py-0.5 text-[11px] text-muted hover:text-ink disabled:opacity-35"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={!running || itemBusy}
                        title={running ? "立即插话发送" : "仅运行中可插话发送"}
                        onClick={() => void runAction(it.id, "steer", { itemId: it.id })}
                        className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-brand hover:bg-brand/10 disabled:opacity-35"
                      >
                        <IconSend size={11} />
                        插话
                      </button>
                      <button
                        type="button"
                        disabled={itemBusy}
                        onClick={() => void runAction(it.id, "remove", { itemId: it.id })}
                        aria-label="删除排队消息"
                        title="删除"
                        className="rounded p-1 text-muted hover:text-danger disabled:opacity-40"
                      >
                        <IconClose size={12} />
                      </button>
                    </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {items.length > 1 && running && (
        <div className="mt-1 flex justify-end">
          <button
            type="button"
            onClick={() => void runAction("__all__", "steerAll")}
            className="text-[11px] text-muted hover:text-brand"
            title="把所有排队消息插进当前轮"
          >
            全部插话
          </button>
        </div>
      )}
    </div>
  );
}
