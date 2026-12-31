// 右侧栏：顶部一排标签页（文件 / Git / 每个终端各一个 / 设置），桌面停靠。
//
// 参照 ccweb / DSH：没有「启动页 + 返回」那种切换，标签本身就是入口与关闭按钮，`+` 回到开始页。
// 标签切走 / 关闭标签都只隐藏：终端进程挂在服务端，关闭标签只是解除 WS 附着。
// 标签按对话作用域各存一份（lib/rightTabs），刷新页面能恢复。

import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import {
  MAX_TERMINALS,
  loadRightTabs,
  maxTermSeq,
  nextTerminalLabel,
  rightTabsScope,
  saveRightTabs,
  type RightTab,
  type RightTabKind,
} from "../../lib/rightTabs";
import {
  IconClose,
  IconFileText,
  IconGitBranch,
  IconPlus,
  IconSettings,
  IconTerminal,
} from "../common/Icons";
import { FilesPanel } from "./FilesPanel";
import { GitPanel } from "./GitPanel";
import { RightSidebarSettings } from "./RightSidebarSettings";

const TerminalView = lazy(() => import("./TerminalView"));

const WIDTH_KEY = "codexwebui-right-width";
const RIGHT_MIN_WIDTH = 300;
const RIGHT_MAX_WIDTH = 680;
const RIGHT_DEFAULT_WIDTH = 380;

function readWidth(): number {
  try {
    const raw = Number(localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= RIGHT_MIN_WIDTH) return Math.min(raw, RIGHT_MAX_WIDTH);
  } catch {
    // 隐私模式
  }
  return RIGHT_DEFAULT_WIDTH;
}

function clampWidth(width: number): number {
  return Math.round(Math.min(Math.max(width, RIGHT_MIN_WIDTH), RIGHT_MAX_WIDTH));
}

const KIND_LABEL: Record<RightTabKind, string> = {
  files: "文件",
  git: "Git",
  terminal: "bash",
  settings: "设置",
};

function defaultTab(kind: RightTabKind): RightTab {
  if (kind === "terminal") return { id: "term-0", kind, label: "bash" };
  return { id: `${kind}-main`, kind, label: KIND_LABEL[kind] };
}

export function RightSidebar() {
  const toggleRight = useAppStore((s) => s.toggleRight);
  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const byThread = useAppStore((s) => s.byThread);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);

  const setCwd = useSidebarStore((s) => s.setCwd);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const snap = conv?.threadId ? byThread[conv.threadId]?.snapshot : null;
  // 新对话页还没有会话，右栏跟着当前工作区走（与输入框上方的工作区胶囊同一份）。
  const cwd = snap?.meta.cwd || conv?.cwd || currentWorkspace;

  const scope = cwd ? rightTabsScope(cwd, activeId) : "";

  const [tabs, setTabs] = useState<RightTab[]>([]);
  const [activeTabId, setActiveTabId] = useState("");
  const [termSeq, setTermSeq] = useState(0);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(readWidth);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const hydratedScope = useRef("");
  const tabsRef = useRef<RightTab[]>([]);
  tabsRef.current = tabs;

  // 切换作用域 / 首次进入：把存档接回来（或给一排默认标签）。
  useEffect(() => {
    if (!cwd) return;
    void setCwd(cwd);
  }, [cwd, setCwd]);

  useEffect(() => {
    if (!scope) return;
    if (hydratedScope.current === scope) return;
    const prevScope = hydratedScope.current;
    hydratedScope.current = scope;
    const saved = loadRightTabs(scope, cwd);
    if (saved && saved.tabs.length > 0) {
      setTabs(saved.tabs);
      setActiveTabId(saved.activeId || saved.tabs[0]!.id);
      setTermSeq(maxTermSeq(saved.tabs));
      return;
    }
    // 新对话页（按工作区分桶）落地成真实对话：那一排标签跟着搬过来，
    // 否则首次发送后右栏会凭空重置（里面还挂着跑着的终端）。
    if (prevScope.startsWith("c:") && scope.startsWith("s:")) {
      const carried = tabsRef.current;
      if (carried.length > 0) {
        setTabs(carried);
        setActiveTabId((cur) => (carried.some((t) => t.id === cur) ? cur : carried[0]!.id));
        return;
      }
    }
    const base = [defaultTab("files"), defaultTab("git")];
    setTabs(base);
    setActiveTabId(base[0]!.id);
    setTermSeq(0);
  }, [scope, cwd]);

  // 落盘（scope / cwd 就绪后）。
  //
  // 必须确认「这一排标签已经是当前作用域的那一份」才写：切换对话的那一次渲染里，
  // 落盘 effect 会带着上一个对话的 tabs 跑，不加这道守卫就会把别人的标签写进新作用域。
  useEffect(() => {
    if (!scope || !cwd || tabs.length === 0) return;
    if (hydratedScope.current !== scope) return;
    saveRightTabs(scope, { cwd, tabs, activeId: activeTabId });
  }, [scope, cwd, tabs, activeTabId]);

  // 拖拽改宽度。
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      // 右侧栏在右边：鼠标往左拖是变宽。
      const next = clampWidth(drag.startWidth + (drag.startX - e.clientX));
      setWidth(next);
      try {
        localStorage.setItem(WIDTH_KEY, String(next));
      } catch {
        // 隐私模式
      }
    };
    const onUp = () => {
      dragRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    dragRef.current = { startX: e.clientX, startWidth: width };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  /** 打开 / 激活某个 kind 的固定标签（files / git / settings 各一份）。 */
  const openKind = (kind: RightTabKind) => {
    setMenuAnchor(null);
    const existing = tabs.find((t) => t.kind === kind);
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }
    const tab = defaultTab(kind);
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  };

  /** 新建一个终端标签（到上限就不给新建）。 */
  const openTerminal = () => {
    setMenuAnchor(null);
    const count = tabs.filter((t) => t.kind === "terminal").length;
    if (count >= MAX_TERMINALS) return;
    const seq = termSeq + 1;
    setTermSeq(seq);
    const label = nextTerminalLabel(tabs);
    const tab: RightTab = { id: `term-${seq}`, kind: "terminal", label };
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  };

  const closeTab = (id: string) => {
    const prev = tabs;
    const next = prev.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      const idx = prev.findIndex((t) => t.id === id);
      const fallback = next[idx] ?? next[idx - 1] ?? next[0];
      setActiveTabId(fallback?.id ?? "");
    }
  };

  const updateTerminalId = (tabId: string, terminalId: string) => {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, terminalId } : t)));
  };

  return (
    <div className="flex h-full min-h-0" style={{ width }} data-right-sidebar>
      <div
        role="separator"
        aria-orientation="vertical"
        onMouseDown={startDrag}
        className="w-1 shrink-0 cursor-col-resize bg-transparent transition hover:bg-brand/20"
        title="拖动调整宽度"
      />
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col border-l border-line bg-panel">
        {/* 标签条 */}
        <div className="flex h-[42px] shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-1.5 thin-scroll">
          {tabs.map((tab) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className={`group flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11.5px] ${
                  active ? "bg-canvas font-medium text-ink shadow-sm" : "text-muted hover:text-ink"
                }`}
              >
                <button
                  type="button"
                  onClick={() => setActiveTabId(tab.id)}
                  aria-pressed={active}
                  className="flex min-w-0 items-center gap-1"
                  title={tab.label}
                >
                  {tab.kind === "files" && <IconFileText size={12} />}
                  {tab.kind === "git" && <IconGitBranch size={12} />}
                  {tab.kind === "terminal" && <IconTerminal size={12} />}
                  {tab.kind === "settings" && <IconSettings size={12} />}
                  <span className="max-w-[120px] truncate">{tab.label}</span>
                </button>
                <button
                  type="button"
                  onClick={() => closeTab(tab.id)}
                  aria-label={`关闭 ${tab.label}`}
                  className="rounded p-0.5 text-faint opacity-0 transition hover:bg-panel-strong hover:text-ink group-hover:opacity-100"
                >
                  <IconClose size={11} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={(e) => setMenuAnchor((prev) => (prev ? null : e.currentTarget))}
            className="shrink-0 rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
            aria-label="打开新标签"
            title="打开新标签"
          >
            <IconPlus size={14} />
          </button>
          <button
            type="button"
            onClick={() => toggleRight(false)}
            className="ml-auto shrink-0 rounded-md p-1 text-faint hover:bg-panel-strong hover:text-ink"
            title="收起右侧面板"
            aria-label="收起右侧面板"
          >
            <IconClose size={14} />
          </button>
        </div>

        {/* 标签面板：同一作用域内始终挂载、只改可见性（终端不因切标签断开重连）；
            换对话（scope 变）时整组按 scope 重挂，避免上一段对话的终端 id 串到新对话的标签上。 */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {tabs.map((tab) => (
            <TabPanel
              key={`${scope}:${tab.id}`}
              tab={tab}
              visible={tab.id === activeTabId}
              cwd={cwd}
              activeId={activeId}
              onTerminalId={updateTerminalId}
            />
          ))}
          {tabs.length === 0 && <StartPage onPick={openKind} onTerminal={openTerminal} />}
        </div>

        {/* 「+」菜单 */}
        {menuAnchor && (
          <AddTabMenu
            anchor={menuAnchor}
            onClose={() => setMenuAnchor(null)}
            onPick={openKind}
            onTerminal={openTerminal}
            termDisabled={tabs.filter((t) => t.kind === "terminal").length >= MAX_TERMINALS}
          />
        )}
      </div>
    </div>
  );
}

function TabPanel({
  tab,
  visible,
  cwd,
  activeId,
  onTerminalId,
}: {
  tab: RightTab;
  visible: boolean;
  cwd: string;
  activeId: string | null;
  onTerminalId: (tabId: string, terminalId: string) => void;
}) {
  const style: CSSProperties = visible
    ? { display: "flex", flexDirection: "column", height: "100%" }
    : { display: "none" };
  return (
    <div style={style} className="min-h-0">
      {tab.kind === "files" && <FilesPanel cwd={cwd} active={visible} />}
      {tab.kind === "git" && <GitPanel cwd={cwd} active={visible} />}
      {tab.kind === "settings" && <RightSidebarSettings />}
      {tab.kind === "terminal" && (
        <Suspense fallback={<p className="p-3 text-[11.5px] text-faint">加载终端…</p>}>
          <TerminalView
            cwd={cwd}
            active={visible}
            terminalId={tab.terminalId}
            title={tab.label}
            conversationId={activeId ?? undefined}
            onTerminalId={(id) => onTerminalId(tab.id, id)}
          />
        </Suspense>
      )}
    </div>
  );
}

function StartPage({
  onPick,
  onTerminal,
}: {
  onPick: (kind: RightTabKind) => void;
  onTerminal: () => void;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <p className="text-[12.5px] font-medium text-ink">右侧栏</p>
      <div className="flex flex-wrap justify-center gap-2">
        <button
          type="button"
          onClick={() => onPick("files")}
          className="rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-ink hover:bg-panel-strong"
        >
          文件
        </button>
        <button
          type="button"
          onClick={() => onPick("git")}
          className="rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-ink hover:bg-panel-strong"
        >
          Git
        </button>
        <button
          type="button"
          onClick={onTerminal}
          className="rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-ink hover:bg-panel-strong"
        >
          终端
        </button>
      </div>
    </div>
  );
}

function AddTabMenu({
  anchor,
  onClose,
  onPick,
  onTerminal,
  termDisabled,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  onPick: (kind: RightTabKind) => void;
  onTerminal: () => void;
  termDisabled: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (ref.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose]);

  const rect = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - 200));
  const top = rect.bottom + 4;

  const items: Array<{ id: string; label: string; onClick: () => void; disabled?: boolean }> = [
    { id: "files", label: "文件", onClick: () => onPick("files") },
    { id: "git", label: "Git", onClick: () => onPick("git") },
    { id: "terminal", label: "终端", onClick: onTerminal, disabled: termDisabled },
    { id: "settings", label: "右侧栏设置", onClick: () => onPick("settings") },
  ];

  return (
    <div
      ref={ref}
      role="menu"
      style={{ position: "fixed", left, top, width: 180 }}
      className="z-[80] rounded-xl border border-line bg-canvas p-1 shadow-soft"
    >
      {items.map((item) => (
        <button
          key={item.id}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          onClick={item.onClick}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] text-ink hover:bg-panel-strong disabled:opacity-40"
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
