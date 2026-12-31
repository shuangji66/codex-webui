import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ModelInfo, ProviderInfo } from "../../transport/types";
import { modelGroups, type ModelOption } from "../../lib/models";
import { anchoredPanelPosition, useDismiss, type AnchoredPanelPosition } from "../common/Menu";
import { IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconSpark } from "../common/Icons";
import { useEffect } from "react";

// 输入框里的模型 / 推理等级菜单（对齐 ccweb 的 ModelMenu）。
//
// 一级只有「模型」「推理等级」两行（值 + 右箭头），点进去分别是**按提供商分组**的模型列表
// 和档位列表。融合提供商与模型：选中一个模型即同时定下提供商与模型（草稿页可换提供商；
// 已建 thread 的会话 provider 锁定，只列当前提供商那一组）。
//
// 档位列表是「默认 / 模型声明的档位」：「默认」不向 API 声明推理等级。

type Pane = "root" | "model" | "effort";

export function ModelMenu({
  providers,
  models,
  providerId,
  lockProvider,
  curModel,
  curEffort,
  efforts,
  onPickModel,
  onPickEffort,
}: {
  providers: ProviderInfo[] | undefined;
  models: ModelInfo[];
  providerId: string;
  lockProvider: boolean;
  curModel: string;
  curEffort: string;
  efforts: string[];
  /** 选中模型：同时给出提供商与模型 id。 */
  onPickModel: (providerId: string, modelId: string) => void;
  onPickEffort: (effort: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<Pane>("root");
  const [query, setQuery] = useState("");
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [pos, setPos] = useState<AnchoredPanelPosition | null>(null);

  const groups = useMemo(
    () => modelGroups(providers, models, { currentProviderId: providerId, lockProvider }),
    [providers, models, providerId, lockProvider],
  );

  const selectedLabel = useMemo(() => {
    for (const g of groups) {
      const hit = g.models.find((m) => m.id === curModel);
      if (hit) return hit.label;
    }
    if (curModel) return curModel;
    // 还没选过模型（对齐 dsh 的「请选择模型」/ ccweb 的「未添加模型」）：
    // 没有可用模型时说清原因，有可选模型时提示用户去选。
    const total = groups.reduce((n, g) => n + g.models.length, 0);
    return total === 0 ? "未添加模型" : "请选择模型";
  }, [groups, curModel]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((g) => ({
        ...g,
        models: g.models.filter(
          (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
        ),
      }))
      .filter((g) => g.models.length > 0);
  }, [groups, query]);

  const showSearch = groups.reduce((n, g) => n + g.models.length, 0) > 4;
  const effortLabel = curEffort || "默认";

  const close = () => {
    setOpen(false);
    setPane("root");
    setQuery("");
  };

  // 浮层位置：固定在打开时算一次（内容变高时不再整体上移，向上展开用 bottom 锚定）。
  const reposition = () => {
    if (!anchorRef.current) return;
    setPos(anchoredPanelPosition(anchorRef.current, 280, 420, "start"));
  };
  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  useDismiss(open, menuRef, anchorRef.current, close, () => {
    // Esc 先从二级页退回一级，再按一次才关闭。
    if (pane === "root") return false;
    setPane("root");
    setQuery("");
    return true;
  });

  useEffect(() => {
    if (!open) return;
    if (pane === "model" && showSearch) searchRef.current?.focus();
  }, [open, pane, showSearch]);

  const header = (title: string) => (
    <div className="flex items-center gap-1 px-1 pb-1">
      <button
        type="button"
        onClick={() => {
          setPane("root");
          setQuery("");
        }}
        className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
        aria-label="返回"
      >
        <IconChevronLeft size={14} />
      </button>
      <span className="text-[10.5px] font-medium text-muted">{title}</span>
    </div>
  );

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setPane("root");
          setQuery("");
          setOpen(true);
        }}
        aria-label="模型与推理等级"
        aria-haspopup="menu"
        aria-expanded={open}
        title={`${selectedLabel}${efforts.length > 0 ? ` · ${effortLabel}` : ""}`}
        className="flex h-8 max-w-[14rem] shrink-0 items-center gap-1 rounded-full px-2 text-[11.5px] text-muted outline-none transition hover:bg-panel-strong hover:text-ink pointer-coarse:h-10 pointer-coarse:text-[12.5px]"
      >
        <IconSpark size={13} className="shrink-0 pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
        <span className="min-w-0 truncate text-left">{selectedLabel}</span>
        {efforts.length > 0 && <span className="shrink-0 text-[10.5px] text-faint">{effortLabel}</span>}
        <IconChevronDown size={11} className={`shrink-0 opacity-60 transition-transform pointer-coarse:h-[13px] pointer-coarse:w-[13px] ${open ? "rotate-180" : ""}`} />
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label="模型与推理等级"
              style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight }}
              className="fixed z-[80] overflow-y-auto rounded-xl border border-line bg-canvas p-1 shadow-soft thin-scroll"
            >
              {pane === "root" && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setPane("model")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-panel-strong"
                  >
                    <span className="shrink-0 text-[11.5px] text-muted">模型</span>
                    <span className="min-w-0 flex-1 truncate text-right text-[12px] font-medium text-ink">
                      {selectedLabel}
                    </span>
                    <IconChevronRight size={13} className="shrink-0 text-faint" />
                  </button>
                  {efforts.length > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => setPane("effort")}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-panel-strong"
                    >
                      <span className="shrink-0 text-[11.5px] text-muted">推理等级</span>
                      <span className="min-w-0 flex-1 truncate text-right text-[12px] font-medium text-ink">
                        {effortLabel}
                      </span>
                      <IconChevronRight size={13} className="shrink-0 text-faint" />
                    </button>
                  )}
                </>
              )}

              {pane === "model" && (
                <>
                  {header("模型")}
                  {showSearch && (
                    <input
                      ref={searchRef}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索模型…"
                      aria-label="搜索模型"
                      className="mb-1 w-full rounded-lg border border-line-strong bg-canvas px-2 py-1.5 text-[11.5px] outline-none placeholder:text-faint focus:border-brand/60"
                    />
                  )}
                  {filtered.length === 0 && (
                    <p className="px-2 py-4 text-center text-[11px] text-faint">
                      {groups.length === 0 ? "还没有可用模型。" : "没有匹配的模型。"}
                    </p>
                  )}
                  {filtered.map((group) => (
                    <div key={group.id}>
                      <div className="sticky top-0 z-10 bg-canvas px-2.5 py-1 text-[10px] font-medium text-faint">
                        {group.name}
                      </div>
                      {group.models.map((option: ModelOption) => {
                        const active = option.id === curModel && group.id === providerId;
                        return (
                          <button
                            key={`${group.id}/${option.id}`}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            onClick={() => {
                              if (!active) onPickModel(group.id, option.id);
                              close();
                            }}
                            className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-panel-strong ${
                              active ? "bg-panel-strong" : ""
                            }`}
                          >
                            <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{option.label}</span>
                            {active && <IconCheck size={13} className="shrink-0 text-brand" />}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </>
              )}

              {pane === "effort" && (
                <>
                  {header("推理等级")}
                  {["", ...efforts].map((effort) => {
                    const active = effort === curEffort;
                    return (
                      <button
                        key={effort || "__default"}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          if (!active) onPickEffort(effort);
                          close();
                        }}
                        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-panel-strong ${
                          active ? "bg-panel-strong text-ink" : "text-ink-2"
                        }`}
                      >
                        <span className="min-w-0 flex-1 truncate">{effort || "默认"}</span>
                        {active && <IconCheck size={13} className="shrink-0 text-brand" />}
                      </button>
                    );
                  })}
                </>
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
