import { useLayoutEffect, useMemo, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import type { Conversation, WorkspaceEntry } from "../../transport/types";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import type { SettingsTabKey } from "../settings/SettingsDrawer";
import { baseName } from "../../lib/fsBrowse";
import { SESSION_GROUP_LIMIT, sortConversations, workspaceIndexOf } from "../../lib/workspaces";
import {
  syncCurrentWorkspace,
  toggleWorkspaceExpanded,
  useExpandedWorkspaces,
} from "../../lib/workspaceExpand";
import {
  BrandMark,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCpu,
  IconDots,
  IconFolder,
  IconFolderPlus,
  IconHook,
  IconPanel,
  IconPlug,
  IconPlus,
  IconSearch,
  IconServer,
  IconSettings,
  IconSparkles,
} from "../common/Icons";

// LeftSidebar 对齐 ccweb / dsh 的侧栏逻辑：
//   - 顶栏 56px（h-14）：品牌 Mark + 名称 + 收起按钮（不画分隔线）；
//   - 「新对话」全宽按钮：进入**草稿态**新对话页，不预建后端会话；
//   - 功能区在上，「工作区」区块在下：分组来自工作区白名单（/api/workspaces），
//     会话按 cwd 归属（最长前缀），组内按置顶 + 最近更新排序，默认只露前 5 条；
//   - 草稿态在当前工作区那组的最前摆一行虚拟的「新对话（尚未发送）」；
//   - 展开/收起状态落 localStorage，桌面与移动端抽屉两个实例共用一份；
//   - 收起态（桌面）是一条 64px 图标栏，点品牌 Mark 展开。

const OTHER_KEY = "__other__";

interface Group {
  key: string;
  name: string;
  exists: boolean;
  workspace: WorkspaceEntry | null;
  conversations: Conversation[];
}

export function LeftSidebar({
  collapsed = false,
  onToggleCollapse,
  onCloseMobile,
  onOpenSettings,
}: {
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onCloseMobile?: () => void;
  onOpenSettings: (tab?: SettingsTabKey) => void;
}) {
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const activeId = useAppStore((s) => s.activeConversationId);
  const newChatDraft = useAppStore((s) => s.newChatDraft);
  const view = useAppStore((s) => s.view);

  const openNewChatDraft = useAppStore((s) => s.openNewChatDraft);
  const openConversation = useAppStore((s) => s.openConversation);
  const setCurrentWorkspace = useAppStore((s) => s.setCurrentWorkspace);
  const removeWorkspace = useAppStore((s) => s.removeWorkspace);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const loadWorkspaces = useAppStore((s) => s.loadWorkspaces);
  const setView = useAppStore((s) => s.setView);

  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [wsMenu, setWsMenu] = useState<string | null>(null);
  const [moreSessions, setMoreSessions] = useState<Set<string>>(() => new Set());

  const expanded = useExpandedWorkspaces();
  // 展开状态按当前工作区播种（第一次打开只展开当前那组）。
  useLayoutEffect(() => {
    syncCurrentWorkspace(currentWorkspace);
  }, [currentWorkspace]);

  const features = [
    { key: "models" as const, label: "模型", icon: (size: number) => <IconCpu size={size} /> },
    { key: "providers" as const, label: "提供商", icon: (size: number) => <IconServer size={size} /> },
    { key: "mcp" as const, label: "MCP 服务器", icon: (size: number) => <IconPlug size={size} /> },
    { key: "skills" as const, label: "技能中心", icon: (size: number) => <IconSparkles size={size} /> },
    { key: "hooks" as const, label: "Hooks", icon: (size: number) => <IconHook size={size} /> },
  ];

  const groups = useMemo<Group[]>(() => {
    const visible = conversations.filter((c) => !c.archived);
    const q = search.trim().toLowerCase();
    const matches = (c: Conversation, groupName: string) =>
      !q ||
      (c.title || "").toLowerCase().includes(q) ||
      (c.cwd || "").toLowerCase().includes(q) ||
      groupName.toLowerCase().includes(q);

    const result: Group[] = workspaces.map((w) => ({
      key: w.path,
      name: w.name || baseName(w.path),
      exists: w.exists,
      workspace: w,
      conversations: [],
    }));
    const others: Conversation[] = [];
    for (const c of visible) {
      const idx = workspaceIndexOf(c.cwd, workspaces);
      if (idx >= 0) result[idx].conversations.push(c);
      else others.push(c);
    }
    if (others.length > 0) {
      result.push({
        key: OTHER_KEY,
        name: "其他对话",
        exists: true,
        workspace: null,
        conversations: others,
      });
    }
    for (const g of result) g.conversations = sortConversations(g.conversations);
    if (!q) return result;
    return result
      .map((g) => ({ ...g, conversations: g.conversations.filter((c) => matches(c, g.name)) }))
      .filter((g) => g.conversations.length > 0 || g.name.toLowerCase().includes(q));
  }, [conversations, workspaces, search]);

  const startNewChat = () => {
    openNewChatDraft();
    onCloseMobile?.();
  };

  const startNewChatIn = (path: string) => {
    void setCurrentWorkspace(path);
    openNewChatDraft();
    onCloseMobile?.();
  };

  const pickWorkspaceFromModal = async (path: string) => {
    // 弹窗已经登记了工作区（POST /api/workspaces 会把它设为 current），
    // 这里只要把列表拉新 + 落回草稿页。
    await loadWorkspaces();
    await setCurrentWorkspace(path);
    openNewChatDraft();
  };

  const onWorkspaceClick = (g: Group) => {
    if (!g.workspace) return;
    if (expanded.has(g.key)) {
      // 收起时把「展开其余」也复位：下次展开回到默认的前 5 条。
      setMoreSessions((prev) => {
        if (!prev.has(g.key)) return prev;
        const next = new Set(prev);
        next.delete(g.key);
        return next;
      });
    }
    toggleWorkspaceExpanded(g.key);
  };

  const askRenameWorkspace = (path: string, current: string) => {
    const next = window.prompt("重命名工作区（只改显示名，不改真实目录）", current);
    if (next === null || !next.trim()) return;
    void renameWorkspace(path, next.trim());
  };

  const askRemoveWorkspace = (path: string) => {
    if (!window.confirm(`从工作区列表移除「${path}」？\n（不会删除目录本身，历史会话仍可在「其他对话」里找到。）`)) return;
    void removeWorkspace(path);
  };

  // ---- 收起态（桌面 64px 图标栏，对齐 ccweb） ----
  if (collapsed) {
    return (
      <aside className="flex h-full w-16 shrink-0 flex-col items-center border-r border-line bg-panel px-2 py-3">
        <button
          type="button"
          onClick={onToggleCollapse}
          className="rounded-lg p-1.5 text-ink hover:bg-black/5"
          aria-label="展开侧栏"
          title="展开侧栏"
        >
          <BrandMark size={26} />
        </button>
        <button
          type="button"
          onClick={startNewChat}
          className="mt-4 flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-canvas text-ink hover:bg-panel-strong"
          aria-label="新对话"
          title="新对话"
        >
          <IconPlus size={17} />
        </button>
        {features.map((f) => (
          <button
            key={f.key}
            type="button"
            onClick={() => setView(f.key)}
            className={`mt-2 flex h-9 w-9 items-center justify-center rounded-lg hover:bg-panel-strong ${
              view === f.key ? "bg-panel-strong text-ink" : "text-muted hover:text-ink"
            }`}
            aria-label={f.label}
            title={f.label}
          >
            {f.icon(18)}
          </button>
        ))}
        <div className="flex-1" />
        <button
          type="button"
          onClick={() => onOpenSettings("general")}
          className="flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-black/5 hover:text-ink"
          aria-label="设置"
          title="设置"
        >
          <IconSettings size={18} />
        </button>
      </aside>
    );
  }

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
              aria-label="关闭侧栏"
              title="关闭侧栏"
            >
              <IconClose size={17} />
            </button>
          )}
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="hidden rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink md:block"
              aria-label="收起侧栏"
              title="收起侧栏"
            >
              <IconPanel size={17} />
            </button>
          )}
        </div>
      </div>

      {/* 新对话按钮（全宽、边框、白底）：进入草稿态，不预建后端会话 */}
      <div className="px-3">
        <button
          type="button"
          onClick={startNewChat}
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
                  {f.icon(15)}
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
                <IconSearch size={13} className="shrink-0 text-faint" />
                <input
                  autoFocus
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
                      setSearch("");
                      setSearchOpen(false);
                    }
                  }}
                  placeholder="搜索工作区或对话"
                  aria-label="搜索工作区或对话"
                  className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-faint"
                />
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setSearchOpen(false);
                  }}
                  className="shrink-0 rounded px-1 text-[11px] text-muted transition hover:bg-black/5 hover:text-ink"
                >
                  取消
                </button>
              </div>
            ) : (
              <>
                <span className="text-[12px] font-medium text-muted">工作区</span>
                <div className="ml-auto flex items-center gap-0.5">
                  <button
                    type="button"
                    title="搜索工作区或对话"
                    aria-label="搜索工作区或对话"
                    onClick={() => setSearchOpen(true)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
                  >
                    <IconSearch size={14} />
                  </button>
                  <button
                    type="button"
                    title="添加工作区"
                    aria-label="添加工作区"
                    onClick={() => setPickerOpen(true)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
                  >
                    <IconFolderPlus size={14} />
                  </button>
                </div>
              </>
            )}
          </div>

          <div className="mt-1 px-2">
            {groups.length === 0 && search.trim() && (
              <p className="mt-6 px-2 text-center text-[11.5px] leading-relaxed text-faint">
                没有匹配的工作区或对话
              </p>
            )}
            {groups.length === 0 && !search.trim() && (
              <button
                type="button"
                onClick={() => setPickerOpen(true)}
                className="mt-4 flex w-full flex-col items-center gap-2 rounded-xl border border-dashed border-line-strong px-4 py-6 text-center hover:bg-black/[0.02]"
              >
                <IconFolder size={22} className="text-faint" />
                <span className="text-[12px] font-medium text-ink">添加工作区</span>
                <span className="text-[11px] leading-relaxed text-muted">
                  授权一个目录后，Codex 就能在其中工作。
                </span>
              </button>
            )}

            {groups.map((g) => {
              const open = expanded.has(g.key) || Boolean(search.trim());
              const isCurrent = g.key === currentWorkspace;
              const holdsActive = Boolean(activeId) && g.conversations.some((c) => c.id === activeId);
              const shown = search.trim()
                ? g.conversations
                : moreSessions.has(g.key)
                  ? g.conversations
                  : g.conversations.slice(0, SESSION_GROUP_LIMIT);
              const hiddenCount = g.conversations.length - shown.length;
              const showDraftRow = newChatDraft && isCurrent && !search.trim() && Boolean(g.workspace);

              return (
                <div key={g.key} className="mb-1">
                  {/* 工作区行：只负责展开/收起（对齐 ccweb），不切当前工作区 */}
                  <div className="group/ws side-row relative gap-1" data-workspace={g.key}>
                    <button
                      type="button"
                      onClick={() => onWorkspaceClick(g)}
                      disabled={!g.exists}
                      aria-expanded={open}
                      className={`flex min-w-0 flex-1 items-center gap-2 text-left ${
                        isCurrent ? "text-ink" : "text-ink-2"
                      } ${!g.exists ? "opacity-50" : ""}`}
                    >
                      {/* 图标位：平时是文件夹，悬停换成展开箭头方向；组里有当前会话时带主题色 */}
                      <span
                        className={`relative flex h-[15px] w-[15px] shrink-0 items-center justify-center ${
                          holdsActive ? "text-brand" : "text-muted"
                        }`}
                      >
                        <span className="flex items-center justify-center transition-opacity group-hover/ws:opacity-0">
                          <IconFolder size={14} />
                        </span>
                        <span className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover/ws:opacity-100">
                          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                        </span>
                      </span>
                      <span className="truncate text-[12.5px] font-medium">{g.name}</span>
                      {!g.exists && <span className="shrink-0 text-[10px] text-warn">不可用</span>}
                    </button>
                    {g.workspace && (
                      <>
                        <div className="relative">
                          <button
                            type="button"
                            title="工作区操作"
                            aria-label={`工作区操作 ${g.key}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setWsMenu(wsMenu === g.key ? null : g.key);
                            }}
                            className={`rounded-md p-0.5 text-muted transition hover:bg-black/5 hover:text-ink ${
                              wsMenu === g.key ? "block" : "opacity-0 group-hover/ws:opacity-100"
                            }`}
                          >
                            <IconDots size={13} />
                          </button>
                          {wsMenu === g.key && (
                            <>
                              <div className="fixed inset-0 z-20" onClick={() => setWsMenu(null)} />
                              <div className="absolute right-0 top-full z-30 mt-1 w-36 rounded-xl border border-line bg-canvas py-1 shadow-soft">
                                <button
                                  type="button"
                                  className="block w-full px-3 py-1.5 text-left text-[12px] text-ink hover:bg-panel"
                                  onClick={() => {
                                    setWsMenu(null);
                                    askRenameWorkspace(g.key, g.name);
                                  }}
                                >
                                  重命名
                                </button>
                                <button
                                  type="button"
                                  className="block w-full px-3 py-1.5 text-left text-[12px] text-danger hover:bg-danger/10"
                                  onClick={() => {
                                    setWsMenu(null);
                                    askRemoveWorkspace(g.key);
                                  }}
                                >
                                  移除工作区
                                </button>
                              </div>
                            </>
                          )}
                        </div>
                        <button
                          type="button"
                          title="在此工作区新建对话"
                          aria-label={`在此工作区新建对话 ${g.key}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            startNewChatIn(g.key);
                          }}
                          className="rounded-md p-0.5 text-muted opacity-0 transition hover:bg-black/5 hover:text-ink group-hover/ws:opacity-100"
                        >
                          <IconPlus size={13} />
                        </button>
                      </>
                    )}
                  </div>

                  {open && (
                    <div className="mb-1 mt-0.5 ml-3 space-y-0.5 border-l border-line pl-2">
                      {showDraftRow && <DraftRow onOpen={() => { openNewChatDraft(); onCloseMobile?.(); }} />}
                      {g.conversations.length === 0 && !showDraftRow && (
                        <p className="px-2 py-1.5 text-[11px] text-faint">暂无对话</p>
                      )}
                      {shown.map((c) => (
                        <SessionRow
                          key={c.id}
                          conv={c}
                          active={c.id === activeId}
                          menuOpen={menuFor === c.id}
                          onMenu={(v) => setMenuFor(v ? c.id : null)}
                          onOpen={() => {
                            void openConversation(c.id);
                            onCloseMobile?.();
                          }}
                        />
                      ))}
                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setMoreSessions((prev) => new Set(prev).add(g.key))
                          }
                          className="side-row text-faint hover:text-ink-2"
                        >
                          <span className="pl-[14px] text-[11.5px]">
                            展开其余 {hiddenCount} 个会话
                          </span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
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
            void pickWorkspaceFromModal(path);
            setPickerOpen(false);
          }}
        />
      )}
    </aside>
  );
}

/** 草稿态新对话行：钉在当前工作区那组的最前，不可重命名/删除（它还没有后端记录）。 */
function DraftRow({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="group/session side-row py-1.5 pr-1.5" data-active="true" data-new-chat-draft>
      <button
        type="button"
        onClick={onOpen}
        aria-label="新对话（尚未发送）"
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        {/* 状态点空着：草稿态没有进程，画任何颜色的点都是假的 */}
        <span className="h-[14px] w-[14px] shrink-0" />
        <span className="truncate text-[12px] font-medium text-ink">新对话</span>
      </button>
    </div>
  );
}

function SessionRow({
  conv,
  active,
  menuOpen,
  onMenu,
  onOpen,
}: {
  conv: Conversation;
  active: boolean;
  menuOpen: boolean;
  onMenu: (open: boolean) => void;
  onOpen: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);

  const title = conv.title || (conv.threadId ? conv.threadId.slice(0, 8) : "新对话");

  return (
    <div
      className={`group/session side-row py-1.5 pr-1.5 ${active ? "bg-panel-strong" : ""}`}
      data-active={active ? "true" : undefined}
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center">
          <SessionDot threadId={conv.threadId} />
        </span>
        {renaming ? (
          <input
            autoFocus
            defaultValue={title}
            onClick={(e) => e.stopPropagation()}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== title) void renameConversation(conv.id, v);
              setRenaming(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") setRenaming(false);
            }}
            className="min-w-0 flex-1 rounded border border-line-strong bg-canvas px-1 text-[12px] text-ink"
          />
        ) : (
          <span
            onDoubleClick={(e) => {
              e.stopPropagation();
              setRenaming(true);
            }}
            className={`truncate text-[12px] ${active ? "font-medium text-ink" : "text-ink-2"}`}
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
            onMenu(!menuOpen);
          }}
          className={`rounded p-0.5 text-muted hover:bg-black/5 ${
            menuOpen ? "block" : "opacity-0 group-hover/session:opacity-100"
          }`}
        >
          <IconDots size={13} />
        </button>
        {menuOpen && (
          <>
            <div className="fixed inset-0 z-20" onClick={() => onMenu(false)} />
            <div className="absolute right-0 top-full z-30 mt-1 w-32 rounded-xl border border-line bg-canvas py-1 shadow-soft">
              <button
                type="button"
                className="block w-full px-3 py-1.5 text-left text-[12px] text-ink hover:bg-panel"
                onClick={() => {
                  onMenu(false);
                  setRenaming(true);
                }}
              >
                重命名
              </button>
              <button
                type="button"
                className="block w-full px-3 py-1.5 text-left text-[12px] text-danger hover:bg-danger/10"
                onClick={() => {
                  onMenu(false);
                  if (window.confirm("删除这条对话？")) void deleteConversation(conv.id);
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
