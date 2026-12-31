import { useEffect, useLayoutEffect, useMemo, useState, type DragEvent as ReactDragEvent } from "react";
import { useAppStore } from "../../store/useAppStore";
import type { Conversation, WorkspaceEntry } from "../../transport/types";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import type { SettingsTabKey } from "../settings/SettingsDrawer";
import { baseName } from "../../lib/fsBrowse";
import { SESSION_GROUP_LIMIT, cleanPath, workspaceFor } from "../../lib/workspaces";
import {
  FLAT_KEY,
  OTHER_KEY,
  canDrop,
  dropHalf,
  flattenWorkspaceTree,
  loadOrder,
  loadView,
  matchArchive,
  movePath,
  moveStep,
  moveTo,
  saveOrder,
  saveView,
  sessionMark,
  sortGroup,
  type DropHalf,
  type SidebarView,
} from "../../lib/sidebarView";
import {
  syncCurrentWorkspace,
  toggleWorkspaceExpanded,
  useExpandedWorkspaces,
} from "../../lib/workspaceExpand";
import { Menu, type MenuItem } from "../common/Menu";
import { StateDot } from "../common/StateDot";
import {
  BrandMark,
  IconArchive,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconClock,
  IconClose,
  IconCpu,
  IconDots,
  IconFolder,
  IconFolderPlus,
  IconGauge,
  IconGitBranch,
  IconHistory,
  IconHook,
  IconPanel,
  IconPencil,
  IconPin,
  IconPlug,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSliders,
  IconSparkles,
  IconTrash,
} from "../common/Icons";

// LeftSidebar 对齐 ccweb / dsh 的侧栏逻辑：
//   - 顶栏 56px（h-14）：品牌 Mark + 名称 + 收起按钮（不画分隔线）；
//   - 「新对话」全宽按钮：进入**草稿态**新对话页，不预建后端会话；
//   - 功能区在上，「工作区」区块在下：分组来自工作区白名单（/api/workspaces），
//     会话按 cwd 归属（最长前缀），组内按置顶 + 最近更新 / 手动顺序排序，默认只露前 5 条；
//   - 分组方式（按工作区 / 按工作区树 / 单列表）、排序方式（手动 / 最近更新）、
//     归档筛选（隐藏已归档 / 全部 / 仅已归档）存本机（lib/sidebarView）；
//   - 工作区可拖拽排序（落盘到后端 /api/workspaces/order），会话在手动排序下可拖拽；
//   - 状态灯只画两档：需处理（审批挂起 / 出错，强调色）与完成未看（绿点）——
//     所有 thread 共享同一个 app-server 进程，没有「独立进程」可指示，不画灰点；
//   - 展开/收起状态落 localStorage，桌面与移动端抽屉两个实例共用一份；
//   - 收起态（桌面）是一条 64px 图标栏，点品牌 Mark 展开。

interface Group {
  key: string;
  name: string;
  exists: boolean;
  workspace: WorkspaceEntry | null;
  conversations: Conversation[];
  /** 按工作区树分组时的缩进层级。 */
  depth: number;
}

interface DragState {
  id: string;
  groupKey: string;
  pinned: boolean;
  over: { id: string; half: DropHalf } | null;
}

interface WsDragState {
  path: string;
  over: { path: string; half: DropHalf } | null;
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
  const reorderWorkspaces = useAppStore((s) => s.reorderWorkspaces);
  const loadWorkspaces = useAppStore((s) => s.loadWorkspaces);
  const pinConversation = useAppStore((s) => s.pinConversation);
  const archiveConversation = useAppStore((s) => s.archiveConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const renameConversation = useAppStore((s) => s.renameConversation);
  const setView = useAppStore((s) => s.setView);

  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [convMenu, setConvMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  const [wsMenu, setWsMenu] = useState<{ key: string; anchor: HTMLElement } | null>(null);
  const [viewAnchor, setViewAnchor] = useState<HTMLElement | null>(null);
  const [moreSessions, setMoreSessions] = useState<Set<string>>(() => new Set());
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // 分组 / 排序 / 归档筛选（对齐 ccweb / dsh 的工作区菜单），随设备持久化。
  const [viewOpts, setViewOpts] = useState<SidebarView>(loadView);
  // 手动排序的顺序表：{ 工作区路径（或 __flat__）: [会话 id…] }，本机偏好。
  const [order, setOrder] = useState<Record<string, string[]>>(loadOrder);
  const [drag, setDrag] = useState<DragState | null>(null);
  const [wsDrag, setWsDrag] = useState<WsDragState | null>(null);

  useEffect(() => {
    saveView(viewOpts);
  }, [viewOpts]);

  const expanded = useExpandedWorkspaces();
  // 展开状态按当前工作区播种（第一次打开只展开当前那组）。
  useLayoutEffect(() => {
    syncCurrentWorkspace(currentWorkspace);
  }, [currentWorkspace]);

  const features = [
    { key: "models" as const, label: "模型", icon: (size: number) => <IconCpu size={size} /> },
    { key: "mcp" as const, label: "MCP 服务器", icon: (size: number) => <IconPlug size={size} /> },
    { key: "skills" as const, label: "技能中心", icon: (size: number) => <IconSparkles size={size} /> },
    { key: "hooks" as const, label: "Hooks", icon: (size: number) => <IconHook size={size} /> },
    { key: "usage" as const, label: "用量", icon: (size: number) => <IconGauge size={size} /> },
    { key: "history" as const, label: "历史记录", icon: (size: number) => <IconHistory size={size} /> },
  ];

  // 功能区入口：点一下打开整页，再点同一个入口回到对话（对齐 ccweb 的
  // `setView(prev => prev === key ? null : key)`）。
  const toggleFeature = (key: (typeof features)[number]["key"]) => {
    setView(view === key ? "chat" : key);
  };

  const wsNameOf = (cwd: string | undefined): string => {
    const p = workspaceFor(cwd, workspaces);
    if (!p) return "其他对话";
    const w = workspaces.find((x) => cleanPath(x.path) === p);
    return w?.name || baseName(p);
  };

  const groups = useMemo<Group[]>(() => {
    const visible = conversations.filter((c) => matchArchive(c, viewOpts.archive));
    const q = search.trim().toLowerCase();
    const matches = (c: Conversation, groupName: string) =>
      !q ||
      (c.title || "").toLowerCase().includes(q) ||
      (c.cwd || "").toLowerCase().includes(q) ||
      groupName.toLowerCase().includes(q);

    // 单列表：不分组，全部会话按当前排序排成一列（行上标出所属工作区）。
    if (viewOpts.group === "flat") {
      const all = sortGroup(visible, viewOpts.sort, order[FLAT_KEY] ?? []).filter((c) => matches(c, wsNameOf(c.cwd)));
      return [{ key: FLAT_KEY, name: "", exists: true, workspace: null, conversations: all, depth: 0 }];
    }

    const entries =
      viewOpts.group === "tree"
        ? flattenWorkspaceTree(workspaces)
        : workspaces.map((w) => ({ workspace: w, depth: 0 }));
    const result: Group[] = entries.map(({ workspace: w, depth }) => ({
      key: w.path,
      name: w.name || baseName(w.path),
      exists: w.exists,
      workspace: w,
      conversations: [],
      depth,
    }));
    const others: Conversation[] = [];
    for (const c of visible) {
      const p = workspaceFor(c.cwd, workspaces);
      const g = p ? result.find((x) => cleanPath(x.key) === p) : undefined;
      if (g) g.conversations.push(c);
      else others.push(c);
    }
    if (others.length > 0) {
      result.push({
        key: OTHER_KEY,
        name: "其他对话",
        exists: true,
        workspace: null,
        conversations: others,
        depth: 0,
      });
    }
    for (const g of result) g.conversations = sortGroup(g.conversations, viewOpts.sort, order[g.key] ?? []);
    if (!q) return result;
    return result
      .map((g) => ({ ...g, conversations: g.conversations.filter((c) => matches(c, g.name)) }))
      .filter((g) => g.conversations.length > 0 || g.name.toLowerCase().includes(q));
    // wsNameOf 只依赖 workspaces（已在依赖里），不必单列。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversations, workspaces, viewOpts, order, search]);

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

  // ---- 拖拽排序（工作区 / 手动排序下的会话） ----

  const wsReorderable = viewOpts.group === "workspace" && !search.trim();
  const convReorderable = viewOpts.sort === "manual" && !search.trim();

  /** 当前显示的工作区顺序（拖拽与菜单上移/下移共用基准）。 */
  const wsOrderNow = () => workspaces.map((w) => w.path);
  const commitWsOrder = (next: string[]) => {
    const cur = wsOrderNow();
    // 顺序没变就什么都不做：避免拖到相邻等价位置时白写一次后端。
    if (next.length === cur.length && next.every((p, i) => p === cur[i])) return;
    void reorderWorkspaces(next);
  };
  const stepWsOrder = (path: string, delta: -1 | 1) => {
    const cur = wsOrderNow();
    const i = cur.indexOf(path);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= cur.length) return;
    commitWsOrder(movePath(cur, path, cur[j], delta < 0 ? "before" : "after"));
  };
  const wsCanStep = (path: string, delta: -1 | 1) => {
    const cur = wsOrderNow();
    const i = cur.indexOf(path);
    return i >= 0 && i + delta >= 0 && i + delta < cur.length;
  };

  const commitOrder = (key: string, next: string[]) => {
    setOrder((prev) => {
      const merged = { ...prev, [key]: next };
      saveOrder(merged);
      return merged;
    });
  };

  const commitConvDrag = (d: DragState) => {
    if (!d.over) return;
    const g = groups.find((x) => x.key === d.groupKey);
    if (!g) return;
    commitOrder(d.groupKey, moveTo(order[d.groupKey] ?? [], g.conversations, d.id, d.over.id, d.over.half));
  };
  const stepConvOrder = (g: Group, id: string, delta: number) => {
    commitOrder(g.key, moveStep(order[g.key] ?? [], g.conversations, id, delta));
  };

  // ---- 菜单 ----

  const archivedCount = useMemo(
    () => conversations.filter((c) => c.archived).length,
    [conversations],
  );

  const viewItems: MenuItem[] = [
    {
      id: "g-workspace",
      group: "分组方式",
      label: "按工作区",
      icon: <IconFolder size={13} className="text-muted" />,
      checked: viewOpts.group === "workspace",
      onSelect: () => setViewOpts((v) => ({ ...v, group: "workspace" })),
    },
    {
      id: "g-tree",
      label: "按工作区树",
      icon: <IconGitBranch size={13} className="text-muted" />,
      checked: viewOpts.group === "tree",
      onSelect: () => setViewOpts((v) => ({ ...v, group: "tree" })),
    },
    {
      id: "g-flat",
      label: "单列表",
      icon: <IconPanel size={13} className="text-muted" />,
      checked: viewOpts.group === "flat",
      onSelect: () => setViewOpts((v) => ({ ...v, group: "flat" })),
    },
    {
      id: "s-manual",
      group: "排序方式",
      label: "手动排序",
      icon: <IconDots size={13} className="text-muted" />,
      checked: viewOpts.sort === "manual",
      onSelect: () => setViewOpts((v) => ({ ...v, sort: "manual" })),
    },
    {
      id: "s-recent",
      label: "最近更新",
      icon: <IconClock size={13} className="text-muted" />,
      checked: viewOpts.sort === "recent",
      onSelect: () => setViewOpts((v) => ({ ...v, sort: "recent" })),
    },
    {
      id: "f-hide",
      group: "筛选会话",
      label: "隐藏已归档",
      icon: <IconArchive size={13} className="text-muted" />,
      checked: viewOpts.archive === "hide",
      onSelect: () => setViewOpts((v) => ({ ...v, archive: "hide" })),
    },
    {
      id: "f-all",
      label: "全部对话（显示已归档）",
      icon: <IconHistory size={13} className="text-muted" />,
      checked: viewOpts.archive === "all",
      onSelect: () => setViewOpts((v) => ({ ...v, archive: "all" })),
    },
    {
      id: "f-only",
      label: `仅显示已归档${archivedCount ? `（${archivedCount}）` : ""}`,
      icon: <IconArchive size={13} className="text-muted" />,
      checked: viewOpts.archive === "only",
      onSelect: () => setViewOpts((v) => ({ ...v, archive: "only" })),
    },
  ];

  const convMenuConv = convMenu ? conversations.find((c) => c.id === convMenu.id) : undefined;
  const convMenuGroup = convMenuConv
    ? groups.find((g) => g.conversations.some((c) => c.id === convMenuConv.id))
    : undefined;
  const convItems: MenuItem[] = convMenuConv
    ? [
        {
          id: "rename",
          label: "重命名",
          icon: <IconPencil size={13} className="text-muted" />,
          onSelect: () => setRenamingId(convMenuConv.id),
        },
        {
          id: "pin",
          label: convMenuConv.pinned ? "取消置顶" : "置顶",
          icon: <IconPin size={13} className={convMenuConv.pinned ? "text-brand" : "text-muted"} />,
          onSelect: () => void pinConversation(convMenuConv.id, !convMenuConv.pinned),
        },
        {
          id: "archive",
          label: convMenuConv.archived ? "取消归档" : "归档",
          icon: <IconArchive size={13} className={convMenuConv.archived ? "text-brand" : "text-muted"} />,
          onSelect: () => void archiveConversation(convMenuConv.id, !convMenuConv.archived),
        },
        ...(convReorderable && convMenuGroup
          ? [
              {
                id: "move-up",
                label: "上移",
                icon: <IconChevronUp size={13} className="text-muted" />,
                onSelect: () => stepConvOrder(convMenuGroup, convMenuConv.id, -1),
              },
              {
                id: "move-down",
                label: "下移",
                icon: <IconChevronDown size={13} className="text-muted" />,
                onSelect: () => stepConvOrder(convMenuGroup, convMenuConv.id, 1),
              },
            ]
          : []),
        {
          id: "delete",
          label: "删除对话",
          icon: <IconTrash size={13} />,
          danger: true,
          onSelect: () => {
            if (window.confirm("删除这条对话？会同时删除 codex 侧的历史记录，不可恢复。")) void deleteConversation(convMenuConv.id);
          },
        },
      ]
    : [];

  const wsMenuGroup = wsMenu ? groups.find((g) => g.key === wsMenu.key) : undefined;
  const wsItems: MenuItem[] = wsMenu
    ? [
        ...(wsReorderable
          ? [
              {
                id: "move-up",
                label: "上移",
                icon: <IconChevronUp size={13} className="text-muted" />,
                disabled: !wsCanStep(wsMenu.key, -1),
                onSelect: () => stepWsOrder(wsMenu.key, -1),
              },
              {
                id: "move-down",
                label: "下移",
                icon: <IconChevronDown size={13} className="text-muted" />,
                disabled: !wsCanStep(wsMenu.key, 1),
                onSelect: () => stepWsOrder(wsMenu.key, 1),
              },
            ]
          : []),
        {
          id: "rename",
          label: "重命名",
          icon: <IconPencil size={13} className="text-muted" />,
          onSelect: () => askRenameWorkspace(wsMenu.key, wsMenuGroup?.name ?? ""),
        },
        {
          id: "remove",
          label: "移除工作区",
          icon: <IconTrash size={13} />,
          danger: true,
          onSelect: () => askRemoveWorkspace(wsMenu.key),
        },
      ]
    : [];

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
            onClick={() => toggleFeature(f.key)}
            className={`mt-2 flex h-9 w-9 items-center justify-center rounded-lg hover:bg-panel-strong ${
              view === f.key ? "bg-panel-strong text-ink" : "text-muted hover:text-ink"
            }`}
            aria-label={f.label}
            aria-current={view === f.key ? "page" : undefined}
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

  const viewOptsActive = viewOpts.group !== "workspace" || viewOpts.sort !== "recent" || viewOpts.archive !== "hide";

  return (
    <aside className="flex h-full w-full shrink-0 flex-col border-r border-line bg-panel">
      {/* 顶栏 56px（对齐 ccweb h-14、触屏 h-15），不画分隔线 */}
      <div className="flex h-14 shrink-0 items-center gap-2 px-3 pointer-coarse:h-15">
        <div className="flex min-w-0 items-center gap-2">
          <BrandMark size={25} className="shrink-0 pointer-coarse:h-[28px] pointer-coarse:w-[28px]" />
          <span className="truncate text-[15px] font-semibold tracking-tight text-ink pointer-coarse:text-[16px]">
            Codex
          </span>
        </div>
        <div className="ml-auto flex items-center gap-0.5">
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink md:hidden pointer-coarse:p-2"
              aria-label="关闭侧栏"
              title="关闭侧栏"
            >
              <IconClose size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
            </button>
          )}
          {onToggleCollapse && (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="hidden rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink md:block pointer-coarse:p-2"
              aria-label="收起侧栏"
              title="收起侧栏"
            >
              <IconPanel size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
            </button>
          )}
        </div>
      </div>

      {/* 新对话按钮（全宽、边框、白底）：进入草稿态，不预建后端会话 */}
      <div className="px-3">
        <button
          type="button"
          onClick={startNewChat}
          className="flex w-full items-center justify-center gap-2 rounded-[10px] border border-line-strong bg-canvas py-2 text-[13px] font-medium text-ink transition hover:bg-panel-strong pointer-coarse:py-2.5 pointer-coarse:text-[14px]"
        >
          <IconPlus size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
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
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    toggleFeature(f.key);
                    onCloseMobile?.();
                  }}
                  className={`side-row min-w-0 flex-1 ${
                    active ? "bg-panel-strong font-medium text-ink" : "text-ink-2 hover:text-ink"
                  }`}
                >
                  {f.icon(15)}
                  <span className="truncate text-[12.5px] pointer-coarse:text-[13.5px]">{f.label}</span>
                </button>
              </div>
            );
          })}
        </div>

        {/* 工作区区块 */}
        <div className="mt-4 pb-4">
          <div className="sticky top-0 z-10 mr-2 flex h-9 items-center gap-1 bg-panel pl-3 pr-1 pointer-coarse:h-11">
            {searchOpen ? (
              <div className="flex flex-1 items-center gap-1.5">
                <IconSearch size={13} className="shrink-0 text-faint pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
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
                  className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-faint pointer-coarse:text-[13px]"
                />
                <button
                  type="button"
                  onClick={() => {
                    setSearch("");
                    setSearchOpen(false);
                  }}
                  className="shrink-0 rounded px-1 text-[11px] text-muted transition hover:bg-black/5 hover:text-ink pointer-coarse:px-1.5 pointer-coarse:text-[12px]"
                >
                  取消
                </button>
              </div>
            ) : (
              <>
                <span className="text-[12px] font-medium text-muted pointer-coarse:text-[13px]">工作区</span>
                <div className="ml-auto flex items-center gap-0.5">
                  <button
                    type="button"
                    title="搜索工作区或对话"
                    aria-label="搜索工作区或对话"
                    onClick={() => setSearchOpen(true)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink pointer-coarse:p-2"
                  >
                    <IconSearch size={14} className="pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
                  </button>
                  <button
                    type="button"
                    title="分组、排序与筛选"
                    aria-label="分组、排序与筛选"
                    aria-haspopup="menu"
                    aria-expanded={viewAnchor !== null}
                    onClick={(e) => {
                      const anchor = e.currentTarget;
                      setViewAnchor((prev) => (prev ? null : anchor));
                    }}
                    className={`rounded-md p-1 hover:bg-panel-strong pointer-coarse:p-2 ${
                      viewOptsActive ? "text-brand" : "text-muted hover:text-ink"
                    }`}
                  >
                    <IconSliders size={14} className="pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
                  </button>
                  <button
                    type="button"
                    title="添加工作区"
                    aria-label="添加工作区"
                    onClick={() => setPickerOpen(true)}
                    className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink pointer-coarse:p-2"
                  >
                    <IconFolderPlus size={14} className="pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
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
              // 单列表：没有工作区分组标题，行首标出所属工作区。
              if (g.key === FLAT_KEY) {
                return (
                  <div key={FLAT_KEY} className="mb-1">
                    {newChatDraft && !search.trim() && (
                      <DraftRow onOpen={() => { openNewChatDraft(); onCloseMobile?.(); }} />
                    )}
                    {g.conversations.length === 0 && !newChatDraft && (
                      <p className="px-2 py-1.5 text-[11px] text-faint">暂无对话</p>
                    )}
                    {g.conversations.map((c) => (
                      <SessionRow
                        key={c.id}
                        conv={c}
                        groupKey={FLAT_KEY}
                        active={c.id === activeId}
                        showWorkspace
                        workspaceName={wsNameOf(c.cwd)}
                        reorderable={convReorderable}
                        drag={drag}
                        setDrag={setDrag}
                        onDropDrag={commitConvDrag}
                        renaming={renamingId === c.id}
                        onStartRename={() => setRenamingId(c.id)}
                        onRenameEnd={() => setRenamingId(null)}
                        onRename={(title) => void renameConversation(c.id, title)}
                        onOpen={() => {
                          void openConversation(c.id);
                          onCloseMobile?.();
                        }}
                        onMenu={(anchor) => setConvMenu(anchor ? { id: c.id, anchor } : null)}
                      />
                    ))}
                  </div>
                );
              }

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
              const wsDraggable = wsReorderable && g.key !== OTHER_KEY && g.exists;

              return (
                <div
                  key={g.key}
                  className="mb-1"
                  style={g.depth > 0 ? { marginLeft: g.depth * 12 } : undefined}
                >
                  {/* 工作区行：只负责展开/收起（对齐 ccweb），不切当前工作区 */}
                  <div
                    className={`group/ws side-row relative gap-1 ${
                      wsDraggable ? "cursor-grab" : ""
                    } ${wsDrag?.path === g.key ? "cursor-grabbing select-none opacity-50" : ""}`}
                    data-workspace={g.key}
                    draggable={wsDraggable}
                    onDragStart={
                      wsDraggable
                        ? (e: ReactDragEvent<HTMLDivElement>) => {
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", g.key);
                            setWsDrag({ path: g.key, over: null });
                          }
                        : undefined
                    }
                    onDragOver={
                      wsDraggable
                        ? (e: ReactDragEvent<HTMLDivElement>) => {
                            if (!wsDrag) return;
                            if (wsDrag.path === g.key) {
                              setWsDrag((prev) => (prev?.over ? { ...prev, over: null } : prev));
                              return;
                            }
                            e.preventDefault();
                            e.dataTransfer.dropEffect = "move";
                            const half = dropHalf(e.clientY, e.currentTarget.getBoundingClientRect());
                            setWsDrag((prev) =>
                              prev && prev.over?.path === g.key && prev.over.half === half
                                ? prev
                                : prev
                                  ? { ...prev, over: { path: g.key, half } }
                                  : prev,
                            );
                          }
                        : undefined
                    }
                    onDrop={
                      wsDraggable
                        ? (e: ReactDragEvent<HTMLDivElement>) => {
                            if (!wsDrag?.over || wsDrag.over.path === wsDrag.path) {
                              setWsDrag(null);
                              return;
                            }
                            e.preventDefault();
                            commitWsOrder(movePath(wsOrderNow(), wsDrag.path, wsDrag.over.path, wsDrag.over.half));
                            setWsDrag(null);
                          }
                        : undefined
                    }
                    onDragEnd={wsDraggable ? () => setWsDrag(null) : undefined}
                  >
                    {wsDrag?.over?.path === g.key && wsDrag.path !== g.key && (
                      <span
                        aria-hidden
                        className={`side-drop-line ${
                          wsDrag.over.half === "before" ? "side-drop-line-before" : "side-drop-line-after"
                        }`}
                      />
                    )}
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
                        className={`relative flex h-[15px] w-[15px] shrink-0 items-center justify-center pointer-coarse:h-[17px] pointer-coarse:w-[17px] ${
                          holdsActive ? "text-brand" : "text-muted"
                        }`}
                      >
                        <span className="flex items-center justify-center transition-opacity md-hover:group-hover/ws:opacity-0">
                          <IconFolder size={14} />
                        </span>
                        <span className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity md-hover:group-hover/ws:opacity-100">
                          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                        </span>
                      </span>
                      <span className="truncate text-[12.5px] font-medium pointer-coarse:text-[13.5px]">{g.name}</span>
                      {!g.exists && <span className="shrink-0 text-[10px] text-warn pointer-coarse:text-[11px]">不可用</span>}
                    </button>
                    {g.workspace && (
                      <>
                        <button
                          type="button"
                          title="工作区操作"
                          aria-label={`工作区操作 ${g.key}`}
                          aria-haspopup="menu"
                          onClick={(e) => {
                            e.stopPropagation();
                            const anchor = e.currentTarget;
                            setWsMenu(wsMenu?.key === g.key ? null : { key: g.key, anchor });
                          }}
                          className={`rounded-md p-0.5 text-muted transition hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5 pointer-coarse:h-9 pointer-coarse:w-9 ${
                            wsMenu?.key === g.key ? "block" : "opacity-0 md-hover:group-hover/ws:opacity-100"
                          }`}
                        >
                          <IconDots size={13} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                        </button>
                        <button
                          type="button"
                          title="在此工作区新建对话"
                          aria-label={`在此工作区新建对话 ${g.key}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            startNewChatIn(g.key);
                          }}
                          className="rounded-md p-0.5 text-muted opacity-0 transition hover:bg-black/5 hover:text-ink md-hover:group-hover/ws:opacity-100 pointer-coarse:p-1.5 pointer-coarse:h-9 pointer-coarse:w-9 pointer-coarse:opacity-100"
                        >
                          <IconPlus size={13} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                        </button>
                      </>
                    )}
                  </div>

                  {open && (
                    <div className="mb-1 mt-0.5 space-y-0.5">
                      {showDraftRow && <DraftRow onOpen={() => { openNewChatDraft(); onCloseMobile?.(); }} />}
                      {g.conversations.length === 0 && !showDraftRow && (
                        <p className="px-2 py-1.5 text-[11px] text-faint">暂无对话</p>
                      )}
                      {shown.map((c) => (
                        <SessionRow
                          key={c.id}
                          conv={c}
                          groupKey={g.key}
                          active={c.id === activeId}
                          reorderable={convReorderable}
                          drag={drag}
                          setDrag={setDrag}
                          onDropDrag={commitConvDrag}
                          renaming={renamingId === c.id}
                          onStartRename={() => setRenamingId(c.id)}
                          onRenameEnd={() => setRenamingId(null)}
                          onRename={(title) => void renameConversation(c.id, title)}
                          onOpen={() => {
                            void openConversation(c.id);
                            onCloseMobile?.();
                          }}
                          onMenu={(anchor) => setConvMenu(anchor ? { id: c.id, anchor } : null)}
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
                          <span className="pl-[22px] text-[11.5px]">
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

      <Menu
        open={viewAnchor !== null}
        anchor={viewAnchor}
        onClose={() => setViewAnchor(null)}
        width={236}
        align="end"
        items={viewItems}
      />

      <Menu
        open={convMenu !== null}
        anchor={convMenu?.anchor ?? null}
        onClose={() => setConvMenu(null)}
        width={200}
        items={convItems}
      />

      <Menu
        open={wsMenu !== null}
        anchor={wsMenu?.anchor ?? null}
        onClose={() => setWsMenu(null)}
        width={180}
        items={wsItems}
      />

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
        {/* 状态灯位空着：草稿态没有 thread，也没有任何需要指示的状态 */}
        <span className="h-[14px] w-[14px] shrink-0 pointer-coarse:h-4 pointer-coarse:w-4" />
        <span className="truncate text-[12px] font-medium text-ink pointer-coarse:text-[13px]">新对话</span>
      </button>
    </div>
  );
}

function SessionRow({
  conv,
  groupKey,
  active,
  showWorkspace = false,
  workspaceName = "",
  reorderable,
  drag,
  setDrag,
  onDropDrag,
  renaming,
  onStartRename,
  onRenameEnd,
  onRename,
  onOpen,
  onMenu,
}: {
  conv: Conversation;
  groupKey: string;
  active: boolean;
  showWorkspace?: boolean;
  workspaceName?: string;
  reorderable: boolean;
  drag: DragState | null;
  setDrag: (d: DragState | null) => void;
  onDropDrag: (d: DragState) => void;
  renaming: boolean;
  onStartRename: () => void;
  onRenameEnd: () => void;
  onRename: (title: string) => void;
  onOpen: () => void;
  onMenu: (anchor: HTMLElement | null) => void;
}) {
  const byThread = useAppStore((s) => s.byThread);
  const doneIds = useAppStore((s) => s.doneIds);
  const archiveConversation = useAppStore((s) => s.archiveConversation);
  const pinConversation = useAppStore((s) => s.pinConversation);

  const title = conv.title || (conv.threadId ? conv.threadId.slice(0, 8) : "新对话");
  const mark = sessionMark(conv, byThread, doneIds);
  const marker = drag?.over?.id === conv.id ? drag.over.half : null;
  const draggable = reorderable;

  return (
    <div
      className={`group/session side-row relative gap-1 py-1.5 pr-1.5 ${active ? "bg-panel-strong" : ""} ${
        drag?.id === conv.id ? "opacity-50" : ""
      }`}
      data-active={active ? "true" : undefined}
      draggable={draggable}
      onDragStart={
        draggable
          ? (e: ReactDragEvent<HTMLDivElement>) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", conv.id);
              setDrag({ id: conv.id, groupKey, pinned: Boolean(conv.pinned), over: null });
            }
          : undefined
      }
      onDragOver={
        draggable
          ? (e: ReactDragEvent<HTMLDivElement>) => {
              if (!drag) return;
              const valid = canDrop(drag, conv, groupKey);
              if (valid) {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
              }
              // 提示线永远跟着指针所在的那一行：飘到不能落的行（自己 / 置顶组）上就收掉。
              const over = valid
                ? { id: conv.id, half: dropHalf(e.clientY, e.currentTarget.getBoundingClientRect()) }
                : null;
              setDrag(
                drag.over?.id === over?.id && drag.over?.half === over?.half
                  ? drag
                  : { ...drag, over },
              );
            }
          : undefined
      }
      onDrop={
        draggable
          ? (e: ReactDragEvent<HTMLDivElement>) => {
              if (!drag) return;
              e.preventDefault();
              onDropDrag(drag);
              setDrag(null);
            }
          : undefined
      }
      onDragEnd={draggable ? () => setDrag(null) : undefined}
    >
      <button
        type="button"
        onClick={onOpen}
        className={`flex min-w-0 flex-1 items-center gap-2 text-left ${conv.archived ? "opacity-60" : ""}`}
      >
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center pointer-coarse:h-4 pointer-coarse:w-4">
          <SessionDot mark={mark} />
        </span>
        {showWorkspace && (
          <span className="max-w-[38%] shrink-0 truncate text-[10px] text-faint pointer-coarse:text-[11px]">{workspaceName}</span>
        )}
        {renaming ? (
          <input
            autoFocus
            defaultValue={title}
            onClick={(e) => e.stopPropagation()}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== title) onRename(v);
              onRenameEnd();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") onRenameEnd();
            }}
            className="min-w-0 flex-1 rounded border border-line-strong bg-canvas px-1 text-[12px] text-ink pointer-coarse:text-[13px]"
          />
        ) : (
          <span
            onDoubleClick={(e) => {
              e.stopPropagation();
              onStartRename();
            }}
            className={`truncate text-[12px] pointer-coarse:text-[13px] ${active ? "font-medium text-ink" : "text-ink-2"}`}
          >
            {title}
          </span>
        )}
        {conv.pinned && <IconPin size={11} className="shrink-0 text-brand pointer-coarse:h-3 pointer-coarse:w-3" />}
        {conv.archived && (
          <span className="shrink-0 rounded-full bg-black/[0.06] px-1 text-[9px] text-muted pointer-coarse:px-1.5 pointer-coarse:text-[10px]">归档</span>
        )}
      </button>

      {/* 行尾快捷操作：桌面靠悬停显形；触屏常驻只留「···」，归档/置顶在菜单里点得到 */}
      <div className="flex items-center gap-0.5 md-hover:opacity-0 md-hover:transition md-hover:group-hover/session:opacity-100 md-hover:group-has-focus-visible/session:opacity-100">
        <button
          type="button"
          title={conv.archived ? "取消归档" : "归档"}
          aria-label={conv.archived ? "取消归档" : "归档"}
          onClick={(e) => {
            e.stopPropagation();
            void archiveConversation(conv.id, !conv.archived);
          }}
          className={`hidden rounded p-0.5 hover:bg-black/5 md-hover:inline-flex pointer-coarse:p-1.5 ${
            conv.archived ? "text-brand" : "text-muted hover:text-ink"
          }`}
        >
          <IconArchive size={13} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
        <button
          type="button"
          title={conv.pinned ? "取消置顶" : "置顶"}
          aria-label={conv.pinned ? "取消置顶" : "置顶"}
          aria-pressed={Boolean(conv.pinned)}
          onClick={(e) => {
            e.stopPropagation();
            void pinConversation(conv.id, !conv.pinned);
          }}
          className={`hidden rounded p-0.5 hover:bg-black/5 md-hover:inline-flex pointer-coarse:p-1.5 ${conv.pinned ? "text-brand" : "text-muted hover:text-ink"}`}
        >
          <IconPin size={13} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
        <button
          type="button"
          aria-label="会话菜单"
          aria-haspopup="menu"
          onClick={(e) => {
            e.stopPropagation();
            onMenu(e.currentTarget);
          }}
          className="rounded p-0.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-1.5"
        >
          <IconDots size={13} className="pointer-coarse:h-4 pointer-coarse:w-4" />
        </button>
      </div>

      {marker && (
        <span
          aria-hidden
          className={`side-drop-line ${marker === "before" ? "side-drop-line-before" : "side-drop-line-after"}`}
        />
      )}
    </div>
  );
}

/**
 * 侧栏状态灯（对齐 ccweb 的 StateDot）：
 *   - 进行中：转圈（thread active / 有 inProgress 轮次）；
 *   - 需处理：审批挂起 / thread 出错 → 强调色点；
 *   - 完成未看：一轮在别的对话里跑完 → 绿点。
 * 其余一律不画：所有 thread 共享同一个 app-server 进程，「未运行」灰点在这里没有含义。
 */
function SessionDot({ mark }: { mark: "ongoing" | "attention" | "done" | null }) {
  if (mark === "ongoing") return <StateDot state="ongoing" size={12} title="进行中" />;
  if (!mark) return null;
  const cls = mark === "attention" ? "bg-brand" : "bg-ok";
  return (
    <span
      className={`h-1.5 w-1.5 rounded-full ${cls}`}
      title={mark === "attention" ? "需要处理" : "已完成"}
    />
  );
}
