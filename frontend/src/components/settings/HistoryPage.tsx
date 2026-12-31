// 历史记录页（侧栏功能区的一整页视图，对齐 ccweb 的 HistoryPage）。
//
// 数据来源就是本地会话列表（`GET /api/conversations` → conversations.json，codex 侧
// 由 `syncExternalThreads` 从 `thread/list` 补齐）：与左侧栏同一份数据，只是换了
// 视角——侧栏是导航（按工作区分组、每组只露几条），这里是清单（全部平铺、可搜索、
// 可多选删除）。
//
// 与 ccweb 的差别（按 codex 的实际情况，别照抄回来）：
//   - **没有保留期倒计时 / 续期**：claude 会按 cleanupPeriodDays 扫盘删旧 jsonl，
//     codex 不清理 rollout（删只能靠 thread/delete），所以没有「还剩 N 天」这一列；
//   - **没有「被 /clear 取代的旧历史」**：codex 没有 /clear；
//   - **已归档的条目照样能点开**：codex 的归档只是本地列表状态（conversations.json
//     的 archived），不是墓碑，也不影响 thread 能否 resume；
//   - 行上不展示工作区路径（UI 硬规矩），只展示工作区显示名。
//
// **多选删除只有多选，没有全选**：每条背后都是一份不可恢复的 rollout（后端删本地
// 记录时会连 thread/delete 一起删），「全选」会把「清理几条」变成一次手滑清空。
// 用户要批量删就一条条勾，按钮上写几条就是几条。
//
// 页面拆成两层：`HistoryPage` 只负责接 store（取数据、绑动作），渲染全在纯 props 的
// `HistoryView` 里——前端单测没有 jsdom，SSR 也读不到 zustand 的 store 快照，
// 只有纯 props 组件才能被测到（与 RuntimesSettings 的 `RuntimeRow` 同一做法）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import type { Conversation, WorkspaceEntry } from "../../transport/types";
import {
  filterHistory,
  historyStats,
  historyTitle,
  loadHistorySort,
  pruneSelection,
  relativeTime,
  saveHistorySort,
  sortHistory,
  workspaceLabel,
  type HistorySort,
} from "../../lib/historyView";
import { Button } from "../common/Button";
import { Menu, type MenuItem } from "../common/Menu";
import { askConfirm } from "../common/SystemDialogs";
import { SettingsPage } from "../common/Section";
import {
  IconArchive,
  IconCheck,
  IconClock,
  IconFolder,
  IconHistory,
  IconSearch,
  IconTrash,
  IconType,
} from "../common/Icons";

/** 页面需要的全部外部依赖（由 `HistoryPage` 从 store 取，单测直接传）。 */
export interface HistoryViewProps {
  conversations: Conversation[];
  workspaces: WorkspaceEntry[];
  /** 打开一条会话（成功后由外层切回对话页）。 */
  onOpen: (c: Conversation) => void | Promise<void>;
  onArchive: (id: string, archived: boolean) => void | Promise<void>;
  /** 单条删除（已确认后调用）。 */
  onDelete: (c: Conversation) => void | Promise<void>;
  /** 批量删除：返回成功删除的条数。 */
  onDeleteMany: (ids: string[]) => Promise<number>;
}

/** 接 store 的薄壳。 */
export function HistoryPage() {
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const loadConversations = useAppStore((s) => s.loadConversations);
  const openConversation = useAppStore((s) => s.openConversation);
  const setView = useAppStore((s) => s.setView);
  const archiveConversation = useAppStore((s) => s.archiveConversation);
  const deleteConversation = useAppStore((s) => s.deleteConversation);
  const deleteConversations = useAppStore((s) => s.deleteConversations);

  // 进页面就拉一次列表（别处可能刚新建 / 归档过会话）。
  useEffect(() => {
    void loadConversations();
  }, [loadConversations]);

  return (
    <HistoryView
      conversations={conversations}
      workspaces={workspaces}
      onOpen={async (c) => {
        await openConversation(c.id);
        // 打开成功才回到对话页（失败时错误已进全局横幅，这里留在列表）。
        if (useAppStore.getState().activeConversationId === c.id) setView("chat");
      }}
      onArchive={(id, archived) => archiveConversation(id, archived)}
      onDelete={(c) => deleteConversation(c.id)}
      onDeleteMany={(ids) => deleteConversations(ids)}
    />
  );
}

/** 纯展示层：所有数据与动作都从 props 来（可 SSR 单测）。 */
export function HistoryView({
  conversations,
  workspaces,
  onOpen,
  onArchive,
  onDelete,
  onDeleteMany,
}: HistoryViewProps) {
  const [query, setQuery] = useState("");
  /** 排序方式：只存本机（换台设备各看各的），默认「最近更新」。 */
  const [sort, setSort] = useState<HistorySort>(loadHistorySort);
  /** 右键菜单：锚在这一行上，选项与行内按钮一致。 */
  const [menu, setMenu] = useState<{ id: string; anchor: HTMLElement } | null>(null);
  /** 多选模式：开启后点行是「勾选」而不是「打开」。 */
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  /** 批量删除进行中：锁住行与按钮，别让用户在删除途中又改一遍选择。 */
  const [purging, setPurging] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 搜索过滤 + 排序。**排序排在过滤之后**：三种模式都只看看得见的行。
  const rows = useMemo(
    () => sortHistory(filterHistory(conversations, query, workspaces), sort),
    [conversations, query, workspaces, sort],
  );

  // 页头统计用**完整**列表（不跟搜索框变）：它说的是「一共有多少条会话、其中
  // 多少条已归档」，与此刻搜了什么无关。
  const stats = useMemo(() => historyStats(conversations), [conversations]);

  // 搜索把某几条筛掉时，把它们从选择里摘掉（见 lib/historyView.pruneSelection）。
  useEffect(() => {
    setSelected((prev) => pruneSelection(prev, rows.map((c) => c.id)));
  }, [rows]);

  const exitSelect = useCallback(() => {
    setSelecting(false);
    setSelected(new Set());
  }, []);

  const toggleSelected = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /** 按 id 找行：用完整列表，别用 rows（否则规则跟着搜索框变）。 */
  const findRow = (id: string) => conversations.find((c) => c.id === id);

  const archiveLabel = (c: Conversation) => (c.archived ? "取消归档" : "归档");

  /**
   * 删除会连 codex 侧的 thread（rollout）一起删掉，不可撤销——先问一句。
   *
   * 文案说的是**实际后果**：后端删本地记录时会调 thread/delete，rollout 文件与
   * state DB 行一起没了，不是「只是从列表里隐藏」。
   */
  const askDelete = async (c: Conversation) => {
    const ok = await askConfirm({
      title: "删除对话",
      message: `「${historyTitle(c)}」会被永久删除（含 codex 侧的历史记录），此操作不可撤销。`,
      danger: true,
      confirmText: "删除",
    });
    if (!ok) return;
    setErr(null);
    setNotice(null);
    await onDelete(c);
  };

  /** 批量删除：一次确认、逐条删（后端每条都要等 app-server 回 thread/delete）。 */
  const askDeleteSelected = async () => {
    const ids = rows.filter((c) => selected.has(c.id)).map((c) => c.id);
    if (ids.length === 0) return;
    const ok = await askConfirm({
      title: `删除 ${ids.length} 条对话`,
      message: `这 ${ids.length} 条对话会被永久删除（含 codex 侧的历史记录），此操作不可撤销。`,
      danger: true,
      confirmText: `删除 ${ids.length} 条`,
    });
    if (!ok) return;
    setPurging(true);
    setErr(null);
    setNotice(null);
    try {
      const done = await onDeleteMany(ids);
      // 有失败就留在多选态（error 由单条路径设过），别退出——
      // 用户还要看着哪几条没删掉、再试一次。
      if (done === ids.length) {
        exitSelect();
        setNotice(`已删除 ${done} 条对话。`);
      } else {
        setErr(`已删除 ${done} 条，其余 ${ids.length - done} 条删除失败，请重试。`);
      }
    } finally {
      setPurging(false);
    }
  };

  const menuConv = menu ? findRow(menu.id) : undefined;
  /** 任何一条正在进行的工作都锁住整页交互。 */
  const locked = purging;

  return (
    <SettingsPage
      title="历史记录"
      desc="全部会话的清单（含已归档）：搜索、排序、归档与删除。删除会同时删掉 codex 侧的历史记录。"
      status={
        selecting ? (
          <>
            <Button
              variant="danger"
              size="sm"
              disabled={locked || selected.size === 0}
              onClick={() => void askDeleteSelected()}
            >
              删除 {selected.size} 条
            </Button>
            <Button variant="ghost" size="sm" disabled={purging} onClick={exitSelect}>
              取消
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            disabled={locked || rows.length === 0}
            onClick={() => setSelecting(true)}
          >
            多选
          </Button>
        )
      }
    >
      <div className="mx-auto w-full">
        <div className="border-b border-line pb-2.5">
          <div className="flex items-center gap-2 rounded-[10px] border border-line-strong px-2.5 py-1.5 focus-within:border-brand/60">
            <IconSearch size={14} className="text-muted" />
            {/* 不要 autoFocus：手机上打开历史记录会直接弹出键盘，把大半个列表顶走。 */}
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索历史会话"
              aria-label="搜索历史会话"
              className="min-w-0 flex-1 bg-transparent text-[12px] outline-none placeholder:text-faint"
            />
          </div>
          {/* 统计 + 排序：左边是「一共多少条、其中多少条已归档」，右边是排序方式。
              两者都基于**完整**列表，不跟搜索框变。 */}
          <div className="mt-2 flex items-center justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-[10px] leading-relaxed text-faint">
              {stats.total} 条对话
              {stats.archived > 0 && <> · {stats.archived} 条已归档</>}
            </p>
            <SortMenu
              sort={sort}
              onChange={(next) => {
                setSort(next);
                saveHistorySort(next);
              }}
            />
          </div>
          {/* 提示行兼作反馈行：报错 / 提示替换掉说明文字，不额外占一条底部栏。 */}
          <p className="mt-1.5 text-[10px] leading-relaxed text-faint">
            {err ? (
              <span className="text-danger">{err}</span>
            ) : notice ? (
              <span className="text-brand">{notice}</span>
            ) : selecting ? (
              "点条目勾选要删除的对话，再按右上角删除。"
            ) : (
              "点击条目会打开该对话并回放历史内容。"
            )}
          </p>
        </div>

        <div className="mt-2 space-y-0.5">
          {rows.length === 0 && (
            <p className="px-3 py-8 text-center text-[12px] text-muted">
              {query.trim() ? "没有匹配的历史会话。" : "还没有会话。"}
            </p>
          )}
          {rows.map((c) => {
            const checked = selecting && selected.has(c.id);
            const ws = workspaceLabel(c.cwd, workspaces);
            return (
              <div
                key={c.id}
                className={`side-row items-start ${checked ? "bg-brand/10" : ""}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  // 多选模式下右键菜单没有意义（删除已在页头），弹出来只会让人以为
                  // 那两颗行内按钮还能用。
                  if (locked || selecting) return;
                  // 同一行再右键一次 = 收起（与侧栏、页头的「更多」同一套循环开合）。
                  const anchor = e.currentTarget;
                  setMenu((prev) => (prev?.anchor === anchor ? null : { id: c.id, anchor }));
                }}
              >
                <button
                  type="button"
                  disabled={locked}
                  // 多选模式下这一下是「勾选」而不是「打开」：同一次点击不能既选又切走。
                  onClick={() => (selecting ? toggleSelected(c.id) : void onOpen(c))}
                  aria-pressed={selecting ? checked : undefined}
                  className="flex min-w-0 flex-1 items-start gap-2 text-left disabled:opacity-50"
                >
                  {selecting ? (
                    // 勾选位占用原来文件夹图标的位置：多选时那个图标没有信息量，
                    // 而两颗图标并排会把标题挤窄。
                    <span
                      className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
                        checked
                          ? "border-brand bg-brand text-white"
                          : "border-line-strong bg-panel-strong text-transparent"
                      }`}
                    >
                      <IconCheck size={13} />
                    </span>
                  ) : (
                    <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-panel-strong text-muted">
                      <IconFolder size={14} />
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span
                        className={`block min-w-0 flex-1 truncate text-[12.5px] ${
                          c.archived ? "text-muted" : "text-ink"
                        }`}
                      >
                        {historyTitle(c)}
                      </span>
                    </span>
                    <span className="mt-0.5 block truncate text-[10px] text-faint">
                      {/* 工作区显示名（不展示路径）。 */}
                      {ws}
                      {" · "}
                      {relativeTime(c.updatedAt)}
                      {/* 「未归档」是默认态、绝大多数行都如此，写出来只是噪音；
                          已归档的才标出来。 */}
                      {c.archived && " · 已归档"}
                      {!c.threadId && " · 草稿"}
                    </span>
                  </span>
                </button>
                {/* 固定按钮（不靠悬停）：触屏没有 hover，历史记录在手机上用得最多。
                    多选模式下整组隐藏：删除已经在页头，归档同时可点只会误触。
                    **没有置顶按钮**：置顶只影响侧栏的排序，这一页有自己的排序方式，
                    摆一颗点了「看不出变化」的按钮只会让人困惑。 */}
                {!selecting && (
                  <span className="ml-1 flex shrink-0 items-center gap-1 self-center">
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => void onArchive(c.id, !c.archived)}
                      // 已归档的行这颗按钮是「取消归档」：用主题色，与灰色的「归档」区分开，
                      // 否则同一颗图标两种语义只能靠 tooltip 分辨。
                      className={`rounded-md p-1.5 transition disabled:opacity-50 ${
                        c.archived
                          ? "text-brand hover:bg-brand/10"
                          : "text-muted hover:bg-black/5 hover:text-ink"
                      }`}
                      aria-label={`${archiveLabel(c)} ${historyTitle(c)}`}
                      title={archiveLabel(c)}
                    >
                      <IconArchive size={15} />
                    </button>
                    <button
                      type="button"
                      disabled={locked}
                      onClick={() => void askDelete(c)}
                      className="rounded-md p-1.5 text-muted transition hover:bg-black/5 hover:text-danger disabled:opacity-50"
                      aria-label={`删除 ${historyTitle(c)}`}
                      title="删除"
                    >
                      <IconTrash size={15} />
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 右键等同于点行内那两颗按钮：统一的 Menu 原语，不在组件里另写一套监听。 */}
      <Menu
        open={Boolean(menuConv)}
        anchor={menu?.anchor ?? null}
        onClose={() => setMenu(null)}
        width={168}
        items={
          menuConv
            ? ([
                {
                  id: "archive",
                  label: archiveLabel(menuConv),
                  icon: <IconArchive size={13} className={menuConv.archived ? "text-brand" : "text-muted"} />,
                  onSelect: () => void onArchive(menuConv.id, !menuConv.archived),
                },
                {
                  id: "delete",
                  label: "删除",
                  icon: <IconTrash size={13} />,
                  danger: true,
                  onSelect: () => void askDelete(menuConv),
                },
              ] satisfies MenuItem[])
            : []
        }
      />
    </SettingsPage>
  );
}

/** 排序方式（三档）：用统一的 Menu 原语，不引原生 <select>。 */
function SortMenu({ sort, onChange }: { sort: HistorySort; onChange: (s: HistorySort) => void }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const items: MenuItem[] = [
    { id: "recent", label: "最近更新", icon: <IconClock size={13} className="text-muted" /> },
    { id: "created", label: "创建时间", icon: <IconHistory size={13} className="text-muted" /> },
    { id: "title", label: "名称排列", icon: <IconType size={13} className="text-muted" /> },
  ].map((it) => ({
    ...it,
    checked: sort === it.id,
    onSelect: () => onChange(it.id as HistorySort),
  }));
  return (
    <>
      <button
        type="button"
        aria-label="排序方式"
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((prev) => (prev ? null : el));
        }}
        className="flex shrink-0 items-center gap-1 rounded-full border border-line-strong bg-canvas px-2 py-1 text-[10.5px] text-muted transition hover:bg-panel-strong hover:text-ink"
      >
        <IconClock size={12} />
        {sortLabel(sort)}
      </button>
      <Menu open={anchor !== null} anchor={anchor} items={items} onClose={() => setAnchor(null)} width={150} align="end" />
    </>
  );
}

function sortLabel(sort: HistorySort): string {
  switch (sort) {
    case "created":
      return "创建时间";
    case "title":
      return "名称排列";
    default:
      return "最近更新";
  }
}
