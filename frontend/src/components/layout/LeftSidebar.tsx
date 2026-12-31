import { useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import type { SettingsTabKey } from "../settings/SettingsDrawer";
import {
  BrandMark,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCpu,
  IconDots,
  IconFolder,
  IconFolderPlus,
  IconPanel,
  IconPlus,
  IconSearch,
  IconServer,
  IconSettings,
  IconSparkles,
  IconHook,
  IconPlug,
} from "../common/Icons";

// LeftSidebar 对齐 ccweb 侧栏结构：
//   - 宽 280px、bg-panel、右边框；
//   - 顶栏 56px（h-14）：品牌 Mark + 名称 + 收起侧栏按钮（不画分隔线）；
//   - 「新对话」全宽按钮：白底、1px line-strong 边框、圆角 10px；
//   - 功能区在上（图标 + 12.5px 文字的一行入口），「工作区」区块在下（sticky 工具条 + 分组会话行）；
//   - 底部只有「设置」（打开 SettingsDrawer）。

export function LeftSidebar({
  onCloseMobile,
  onOpenSettings,
  onCollapseDesktop,
}: {
  onCloseMobile?: () => void;
  onOpenSettings: (tab?: SettingsTabKey) => void;
  onCollapseDesktop?: () => void;
}) {
  const conversations = useAppStore((s) => s.conversations);
  const activeId = useAppStore((s) => s.activeConversationId);
  const view = useAppStore((s) => s.view);

  const createConversation = useAppStore((s) => s.createConversation);
  const openConversation = useAppStore((s) => s.openConversation);
  const setView = useAppStore((s) => s.setView);

  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);

  const features = [
    { key: "models" as const, label: "模型", icon: <IconCpu size={15} /> },
    { key: "providers" as const, label: "提供商", icon: <IconServer size={15} /> },
    { key: "mcp" as const, label: "MCP 服务器", icon: <IconPlug size={15} /> },
    { key: "skills" as const, label: "技能中心", icon: <IconSparkles size={15} /> },
    { key: "hooks" as const, label: "Hooks", icon: <IconHook size={15} /> },
  ];

  const filtered = conversations.filter((c) => {
    if (c.archived) return false;
    if (!search.trim()) return true;
    const q = search.toLowerCase();
    return (c.title || "").toLowerCase().includes(q) || (c.cwd || "").toLowerCase().includes(q);
  });

  // 按工作区分组：分组键取 cwd 的最内层名称（或完整路径匹配）。
  const groups = new Map<string, typeof filtered>();
  for (const c of filtered) {
    const key = c.cwd || "";
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }

  const startNewChat = async () => {
    await createConversation();
    onCloseMobile?.();
  };

  return (
    <aside className="flex h-full w-[280px] shrink-0 flex-col border-r border-line bg-panel">
      {/* 顶栏 56px（对齐 ccweb h-14），不画分隔线 */}
      <div className="flex h-14 shrink-0 items-center gap-2 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <BrandMark size={25} className="shrink-0" />
          <span className="truncate text-[15px] font-semibold tracking-tight text-ink">
            Codex WebUI
          </span>
        </div>
        <div className="ml-auto flex items-center gap-0.5">
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink md:hidden"
              title="关闭侧栏"
            >
              <IconClose size={17} />
            </button>
          )}
          {onCollapseDesktop && (
            <button
              type="button"
              onClick={onCollapseDesktop}
              className="hidden rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink md:block"
              title="收起侧栏"
            >
              <IconPanel size={17} />
            </button>
          )}
        </div>
      </div>

      {/* 新对话按钮（全宽、边框、白底） */}
      <div className="px-3">
        <button
          type="button"
          onClick={() => void startNewChat()}
          className="flex w-full items-center justify-center gap-2 rounded-[10px] border border-line-strong bg-canvas py-2 text-[13px] font-medium text-ink transition hover:bg-panel-strong"
        >
          <IconPlus size={15} />
          新对话
        </button>
      </div>

      {/* 统一滚动容器：功能区 + 工作区列表 */}
      <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* 功能区 */}
        <div className="mt-3 px-3">
          {features.map((f) => {
            const active = view === f.key;
            return (
              <div key={f.key} className="flex items-center">
                <button
                  type="button"
                  data-active={active ? "true" : undefined}
                  onClick={() => {
                    setView(f.key);
                    onCloseMobile?.();
                  }}
                  className={`side-row min-w-0 flex-1 ${
                    active ? "bg-panel-strong font-medium text-ink" : "text-ink-2 hover:text-ink"
                  }`}
                >
                  {f.icon}
                  <span className="truncate text-[12.5px]">{f.label}</span>
                </button>
              </div>
            );
          })}
        </div>

        {/* 工作区区块 */}
        <div className="mt-4 pb-4">
          <div className="sticky top-0 z-10 mr-2 flex h-9 items-center gap-1 bg-panel pl-3 pr-1">
            {searchOpen ? (
              <div className="flex flex-1 items-center gap-1.5">
                <IconSearch size={13} className="text-muted" />
                <input
                  autoFocus
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setSearch("");
                      setSearchOpen(false);
                    }
                  }}
                  placeholder="搜索会话"
                  className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-faint"
                />
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setSearchOpen(false);
                  }}
                  className="text-muted hover:text-ink"
                >
                  <IconClose size={12} />
                </button>
              </div>
            ) : (
              <>
                <span className="text-[12px] font-medium text-muted">工作区</span>
                <div className="ml-auto flex items-center gap-0.5">
                  <button
                    type="button"
                    title="搜索会话"
                    onClick={() => setSearchOpen(true)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
                  >
                    <IconSearch size={14} />
                  </button>
                  <button
                    type="button"
                    title="添加工作目录"
                    onClick={() => setPickerOpen(true)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
                  >
                    <IconFolderPlus size={14} />
                  </button>
                </div>
              </>
            )}
          </div>

          <div className="mt-1 px-2 space-y-2">
            {Array.from(groups.entries()).map(([cwd, list]) => (
              <WorkspaceGroup
                key={cwd || "__default"}
                cwd={cwd}
                list={list}
                activeId={activeId}
                menuFor={menuFor}
                setMenuFor={setMenuFor}
                renameTarget={renameTarget}
                setRenameTarget={setRenameTarget}
                onOpen={(id) => {
                  void openConversation(id);
                  onCloseMobile?.();
                }}
              />
            ))}
            {filtered.length === 0 && (
              <div className="py-6 text-center text-[11.5px] text-faint">
                {search ? "没有匹配的会话" : "还没有会话，点上方「新对话」开始"}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 底部只有「设置」（与 ccweb 一致） */}
      <div className="border-t border-line px-3 py-2.5">
        <button
          type="button"
          onClick={() => onOpenSettings("general")}
          className="side-row text-ink-2 hover:text-ink"
        >
          <IconSettings size={15} />
          <span className="text-[12.5px]">设置</span>
        </button>
      </div>

      {pickerOpen && (
        <WorkspacePickerModal
          onClose={() => setPickerOpen(false)}
          onPicked={(path) => {
            useAppStore.getState().setDraftSetting("cwd", path);
            setPickerOpen(false);
          }}
        />
      )}
    </aside>
  );
}

function WorkspaceGroup({
  cwd,
  list,
  activeId,
  onOpen,
  menuFor,
  setMenuFor,
  renameTarget,
  setRenameTarget,
}: {
  cwd: string;
  list: ReturnType<typeof useAppStore.getState>["conversations"];
  activeId: string | null;
  onOpen: (id: string) => void;
  menuFor: string | null;
  setMenuFor: (id: string | null) => void;
  renameTarget: string | null;
  setRenameTarget: (id: string | null) => void;
}) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const createConversation = useAppStore((s) => s.createConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);

  const name = cwd ? cwd.replace(/\/+$/, "").split("/").pop() || cwd : "默认目录";
  const shown = expanded ? list : list.slice(0, 5);

  return (
    <div>
      {/* 工作区行：文件夹图标 + 名字 + 悬停加号 */}
      <div className="group/ws side-row py-1.5" onClick={() => setOpen(!open)}>
        <span
          onClick={(e) => {
            e.stopPropagation();
            setOpen(!open);
          }}
          className="flex h-[14px] w-[14px] shrink-0 items-center justify-center text-muted"
        >
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
        </span>
        <IconFolder size={14} className="shrink-0 text-muted" />
        <span className="truncate text-[12.5px] text-ink-2" title={cwd || undefined}>
          {name}
        </span>
        <button
          type="button"
          title="在此目录新建对话"
          onClick={(e) => {
            e.stopPropagation();
            void createConversation({ cwd: cwd || undefined });
          }}
          className="ml-auto rounded-md p-0.5 text-muted opacity-0 transition hover:bg-black/10 group-hover/ws:opacity-100"
        >
          <IconPlus size={13} />
        </button>
      </div>

      {open && (
        <div className="mt-0.5 ml-3 space-y-0.5 border-l border-line pl-2">
          {shown.map((c) => {
            const isActive = c.id === activeId;
            const title = c.title || (c.threadId ? c.threadId.slice(0, 8) : "新对话");
            return (
              <div
                key={c.id}
                className={`group/session side-row py-1.5 pr-1.5 ${
                  isActive ? "bg-panel-strong" : ""
                }`}
              >
                <button
                  type="button"
                  onClick={() => onOpen(c.id)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center">
                    <SessionDot threadId={c.threadId} />
                  </span>
                  {renameTarget === c.id ? (
                    <input
                      autoFocus
                      defaultValue={title}
                      onClick={(e) => e.stopPropagation()}
                      onBlur={(e) => {
                        const v = e.target.value.trim();
                        if (v && v !== title) void renameConversation(c.id, v);
                        setRenameTarget(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                        if (e.key === "Escape") setRenameTarget(null);
                      }}
                      className="min-w-0 flex-1 rounded border border-line-strong bg-canvas px-1 text-[12px] text-ink"
                    />
                  ) : (
                    <span
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setRenameTarget(c.id);
                      }}
                      className={`truncate text-[12px] ${isActive ? "font-medium text-ink" : "text-ink-2"}`}
                    >
                      {title}
                    </span>
                  )}
                </button>

                {/* 行尾「更多」菜单：悬停显形 */}
                <div className="relative">
                  <button
                    type="button"
                    aria-label="会话菜单"
                    onClick={(e) => {
                      e.stopPropagation();
                      setMenuFor(menuFor === c.id ? null : c.id);
                    }}
                    className={`rounded p-0.5 text-muted hover:bg-black/5 ${
                      menuFor === c.id ? "block" : "opacity-0 group-hover/session:opacity-100"
                    }`}
                  >
                    <IconDots size={13} />
                  </button>
                  {menuFor === c.id && (
                    <>
                      <div className="fixed inset-0 z-20" onClick={() => setMenuFor(null)} />
                      <div className="absolute right-0 top-full z-30 mt-1 w-32 rounded-xl border border-line bg-canvas py-1 shadow-soft">
                        <button
                          type="button"
                          className="block w-full px-3 py-1.5 text-left text-[12px] text-ink hover:bg-panel"
                          onClick={() => {
                            setMenuFor(null);
                            setRenameTarget(c.id);
                          }}
                        >
                          重命名
                        </button>
                        <button
                          type="button"
                          className="block w-full px-3 py-1.5 text-left text-[12px] text-danger hover:bg-danger/10"
                          onClick={() => {
                            setMenuFor(null);
                            if (window.confirm("删除这条对话？")) void deleteConversation(c.id);
                          }}
                        >
                          删除对话
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            );
          })}
          {list.length > 5 && (
            <button
              type="button"
              onClick={() => setExpanded(!expanded)}
              className="ml-1 px-1 py-1 text-[11px] text-faint hover:text-muted"
            >
              {expanded ? "收起" : `展开其余 ${list.length - 5} 个`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function SessionDot({ threadId }: { threadId?: string }) {
  const byThread = useAppStore((s) => s.byThread);
  if (!threadId || !byThread[threadId]?.snapshot) {
    return <span className="h-1.5 w-1.5 rounded-full bg-faint/60" />;
  }
  const snap = byThread[threadId]!.snapshot!;
  const st = snap.status;
  const cls =
    st === "active"
      ? "bg-brand"
      : st === "systemError"
        ? "bg-danger"
        : snap.pending?.length
          ? "bg-warn"
          : "bg-ok";
  return <span className={`h-1.5 w-1.5 rounded-full ${cls}`} title={st} />;
}
