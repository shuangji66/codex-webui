// 右侧栏：顶部一排标签页（文件 / Git / 每个终端各一个），**初始停在开始页**。
//
// 对齐 ccweb / DSH 的几条口径：
//   - 开始页是「这一栏 activeId 为空串」这个视图：三张功能卡片，点哪张开哪个标签；
//   - 标签条最右的 `+` 是「回到开始页」，不是下拉菜单（入口已经在开始页卡片上）；
//   - 标签支持拖动重排（鼠标越过阈值 / 触摸长按 400ms），落位只在松手那一刻；
//   - 标签与终端按对话作用域各存一份（lib/rightTabs）：切对话只换显示、不关别人的
//     终端（每一份面都挂在这里，非当前那份整块 hidden）；删对话时那份面一起丢；
//   - 标签切走 / 关闭标签都只隐藏：终端进程挂在服务端，关闭标签只是解除 WS 附着；
//   - 开始页有「终端会话」入口：列出服务端保留的终端，可重新附着。

import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useAppStore } from "../../store/useAppStore";
import { useSidebarStore } from "../../store/useSidebarStore";
import {
  MAX_TERMINALS,
  loadRightTabs,
  loadRightTabsAny,
  maxTermSeq,
  moveTabTo,
  nextTerminalLabel,
  rightTabsScope,
  saveRightTabs,
  subscribeRightTabsScope,
  tabInsertSlot,
  type RightTab,
  type RightTabKind,
} from "../../lib/rightTabs";
import { listTerminals, type TerminalInfo } from "../../transport/terminal";
import { Menu, type MenuItem } from "../common/Menu";
import {
  IconClose,
  IconFileText,
  IconGitBranch,
  IconPlus,
  IconSettings,
  IconSpark,
  IconTerminal,
} from "../common/Icons";
import { FilesPanel } from "./FilesPanel";
import { GitPanel } from "./GitPanel";
import { RightSidebarSettings } from "./RightSidebarSettings";
import { SubagentPanel } from "./SubagentPanel";

const TerminalView = lazy(() => import("./TerminalView"));

/** 标签拖拽的启动阈值：鼠标走出这么远才算拖，不误伤「点一下切过去」。 */
const TAB_DRAG_THRESHOLD = 5;
/** 手指按住多久算「把标签拿起来」（标签条是横向滚动容器，先长按才分得清拖与滚）。 */
const TAB_LONG_PRESS_MS = 400;

const KIND_LABEL: Record<RightTabKind, string> = {
  files: "文件",
  git: "Git",
  terminal: "bash",
  subagent: "子代理",
};

function defaultTab(kind: RightTabKind): RightTab {
  if (kind === "terminal") return { id: "term-0", kind, label: "bash" };
  return { id: `${kind}-main`, kind, label: KIND_LABEL[kind] };
}

/** 一份「对话作用域」的右侧栏面：标签 + 激活项。 */
interface Surface {
  /** 稳定 id（渲染 key 用，与作用域键无关）：换作用域不重挂整棵子树。 */
  uid: string;
  cwd: string;
  tabs: RightTab[];
  /** 激活的标签 id；空串 = 停在开始页。 */
  activeId: string;
}

const NO_TABS: RightTab[] = [];

/** 标签拖拽状态（按下 → 拿起来 → 松手落位）。 */
interface TabDragState {
  id: string;
  startX: number;
  startY: number;
  pointerId: number;
  el: HTMLElement;
  timer: number | null;
  active: boolean;
  moved: boolean;
  finger: boolean;
  hint: { slot: number; left: number } | null;
}

/** 拖动中要画的那点东西。 */
interface TabDragView {
  id: string;
  left: number | null;
}

export function RightSidebar({ onClose }: { onClose?: () => void }) {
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

  // 每一份对话各自的面都挂在这里（非当前那份 hidden），切对话只换显示：
  // 别的对话开着的终端 shell 继续活着，不会断线重连。
  const [surfaces, setSurfaces] = useState<Record<string, Surface>>({});
  const current = scope ? surfaces[scope] : undefined;
  const surfaceReady = Boolean(current);
  const tabs = current?.tabs ?? NO_TABS;
  const activeTabId = current?.activeId ?? "";

  /** 已经接过存档的作用域（切回来不重读，否则终端标签会被换掉）。 */
  const hydrated = useRef(new Set<string>());
  /** 面 id 发号器：只增不减，与作用域键无关。 */
  const surfaceSeq = useRef(0);
  /** 每份面自己的终端序号（新终端往后编）。 */
  const seqs = useRef(new Map<string, number>());

  // 开始页第二层的「右侧栏设置」（不是标签、也不占会话存档）。
  const [settingsOpen, setSettingsOpen] = useState(false);

  // 开始页「终端会话」：关闭标签只隐藏（进程仍在服务端），这里提供重新进入的入口。
  const [terminalRoster, setTerminalRoster] = useState<TerminalInfo[]>([]);
  const [terminalMenuAnchor, setTerminalMenuAnchor] = useState<HTMLElement | null>(null);
  const [closingTermLabels, setClosingTermLabels] = useState<string[]>([]);

  // 标签拖动重排。
  const [tabDrag, setTabDrag] = useState<TabDragView | null>(null);
  const tabPress = useRef<TabDragState | null>(null);
  const tabSuppressClick = useRef(false);
  const tabStripRef = useRef<HTMLDivElement | null>(null);

  // ── 作用域 / 存档 ─────────────────────────────────────────────────────────

  const patchSurface = (patch: (surface: Surface) => Surface) => {
    if (!scope) return;
    setSurfaces((prev) => {
      const surface = prev[scope];
      if (!surface) return prev;
      const next = patch(surface);
      return next === surface ? prev : { ...prev, [scope]: next };
    });
  };

  /** 改激活标签（`""` = 回开始页）。 */
  const setActive = (id: string) => {
    patchSurface((surface) => (surface.activeId === id ? surface : { ...surface, activeId: id }));
    setSettingsOpen(false);
  };

  /** 把服务端终端 id 写回某个作用域里的一条终端标签。 */
  const setTabTerminalId = (surfaceKey: string, tabId: string, terminalId: string) => {
    setSurfaces((prev) => {
      const surface = prev[surfaceKey];
      if (!surface) return prev;
      let changed = false;
      const tabsNext = surface.tabs.map((tab) => {
        if (tab.id !== tabId || tab.kind !== "terminal" || tab.terminalId === terminalId) return tab;
        changed = true;
        return { ...tab, terminalId };
      });
      return changed ? { ...prev, [surfaceKey]: { ...surface, tabs: tabsNext } } : prev;
    });
  };

  /**
   * 把某个作用域的一份存档接进 `surfaces`。
   *
   * 已经接过的就不再读：那一份可能挂着正在跑的终端，重读存档等于把终端标签换掉
   * （面板按 id 重挂 = 断线重连、画面闪断）。切走再切回来只换显示。
   */
  const hydrate = (scopeKey: string, dir: string) => {
    if (!scopeKey || hydrated.current.has(scopeKey)) return;
    const saved = loadRightTabs(scopeKey, dir);
    if (!saved) {
      const any = loadRightTabsAny(scopeKey);
      if (any && any.cwd !== dir) {
        // 存档属于另一个目录（cwd 还没对齐）：不能当成「没有存档」建一份空面——
        // 紧随其后的落盘 effect 会把空面写回同一个 key，把原存档抹掉。
        return;
      }
    }
    hydrated.current.add(scopeKey);
    if (saved) {
      seqs.current.set(scopeKey, maxTermSeq(saved.tabs));
    }
    const next: Surface = saved
      ? { uid: `surface-${surfaceSeq.current++}`, cwd: dir, tabs: saved.tabs, activeId: saved.activeId }
      : // 没有存档（或存档是空标签 = 开始页）：一份空面，停在开始页。
        { uid: `surface-${surfaceSeq.current++}`, cwd: dir, tabs: [], activeId: "" };
    setSurfaces((prev) => (prev[scopeKey] ? prev : { ...prev, [scopeKey]: next }));
  };

  useEffect(() => {
    if (!cwd) return;
    void setCwd(cwd);
  }, [cwd, setCwd]);

  useEffect(() => {
    if (!scope || !cwd) return;
    hydrate(scope, cwd);
    // hydrate 只依赖传入的这两个值。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, cwd]);

  // 这一份面记的目录与当前 cwd 对不上时收口：清掉标签、回开始页。
  useEffect(() => {
    if (!scope || !cwd) return;
    setSurfaces((prev) => {
      const surface = prev[scope];
      if (!surface || surface.cwd === cwd) return prev;
      return { ...prev, [scope]: { ...surface, cwd, tabs: [], activeId: "" } };
    });
  }, [scope, cwd]);

  // 每一份改动都落盘：刷新页面 / 重进前端之后接着上次那排标签。
  useEffect(() => {
    for (const [key, surface] of Object.entries(surfaces)) {
      if (!surface.cwd) continue;
      saveRightTabs(key, { cwd: surface.cwd, tabs: surface.tabs, activeId: surface.activeId });
    }
  }, [surfaces]);

  // 换对话 / 换作用域时收起开始页第二层的设置。
  useEffect(() => {
    setSettingsOpen(false);
  }, [scope]);

  // 打开子代理对话的请求（store 里的 subagentView，对齐 ccweb 的同名机制）：
  // 消息卡片 / 页头的子智能体菜单点一下会写它，这里消费一次后清掉。
  // 走 store 而不是事件：右栏收起时整棵 RightSidebar 不挂载，事件发出去就丢了。
  const subagentView = useAppStore((s) => s.subagentView);
  const clearSubagentView = useAppStore((s) => s.clearSubagentView);
  const handledSubagent = useRef(0);
  useEffect(() => {
    if (!subagentView || subagentView.nonce === handledSubagent.current) return;
    // 作用域 / 它的面还没就绪（cwd 未知或 hydrate 尚未跑）：先留着请求，等下一次渲染再消费。
    if (!scope || !surfaces[scope]) return;
    handledSubagent.current = subagentView.nonce;
    const id = `sub-${subagentView.threadId}`;
    const tab: RightTab = {
      id,
      kind: "subagent",
      label: subagentView.label || "子代理",
      agentThreadId: subagentView.threadId,
    };
    setSurfaces((prev) => {
      const surface = prev[scope];
      if (!surface) return prev;
      return {
        ...prev,
        [scope]: {
          ...surface,
          tabs: surface.tabs.some((t) => t.id === id) ? surface.tabs : [...surface.tabs, tab],
          activeId: id,
        },
      };
    });
    clearSubagentView();
  }, [subagentView, scope, surfaces, clearSubagentView]);

  // 作用域生命周期事件（store 发、这里收）：新对话落地 / 删除对话 / 打开子代理标签。
  useEffect(() => {
    return subscribeRightTabsScope((event) => {
      if (event.kind === "drop") {
        const key = `s:${event.id}`;
        hydrated.current.delete(key);
        seqs.current.delete(key);
        setSurfaces((prev) => {
          if (!prev[key]) return prev;
          const next = { ...prev };
          delete next[key];
          return next;
        });
        return;
      }
      const from = event.kind === "rekey" ? `s:${event.from}` : rightTabsScope(event.cwd, null);
      const to = event.kind === "rekey" ? `s:${event.to}` : `s:${event.id}`;
      // 只有源面真的在本机活着（hydrated 里有它）时才把新键也标成已接过。
      if (hydrated.current.has(from)) {
        hydrated.current.add(to);
        hydrated.current.delete(from);
      }
      setSurfaces((prev) => {
        const source = prev[from];
        if (!source) return prev;
        const next = { ...prev };
        if (!next[to]) next[to] = source;
        delete next[from];
        return next;
      });
      const movedSeq = seqs.current.get(from);
      if (movedSeq !== undefined) {
        if (!seqs.current.has(to)) seqs.current.set(to, movedSeq);
        seqs.current.delete(from);
      }
    });
  }, []);

  // ── 标签操作 ──────────────────────────────────────────────────────────────

  /** 打开标签：文件 / Git 各占一份（已开着就切过去），终端每次新建。 */
  const openTab = (kind: RightTabKind) => {
    if (!scope) return;
    if (kind === "terminal") {
      if (tabs.filter((tab) => tab.kind === "terminal").length >= MAX_TERMINALS) return;
      const nextSeq = (seqs.current.get(scope) ?? 0) + 1;
      seqs.current.set(scope, nextSeq);
      const tab: RightTab = {
        id: `term-${nextSeq}`,
        kind: "terminal",
        label: nextTerminalLabel(tabs, [
          ...terminalRoster.map((info) => info.title ?? ""),
          ...closingTermLabels,
        ]),
      };
      patchSurface((surface) => ({
        ...surface,
        tabs: [...surface.tabs, tab],
        activeId: tab.id,
      }));
      return;
    }
    const id = `${kind}-main`;
    patchSurface((surface) => ({
      ...surface,
      tabs: surface.tabs.some((existing) => existing.id === id) ? surface.tabs : [...surface.tabs, defaultTab(kind)],
      activeId: id,
    }));
  };

  /** 关闭标签只隐藏（解除 WS 附着），服务端终端进程继续运行；要结束进程走开始页的「终端会话」。 */
  const closeTab = (id: string) => {
    const closing = tabs.find((tab) => tab.id === id);
    if (closing?.kind === "terminal" && closing.terminalId) {
      setClosingTermLabels((prev) => (prev.includes(closing.label) ? prev : [...prev, closing.label]));
    }
    patchSurface((surface) => {
      const next = surface.tabs.filter((tab) => tab.id !== id);
      if (next.length === surface.tabs.length) return surface;
      let activeId = surface.activeId;
      if (activeId === id) {
        const at = surface.tabs.findIndex((tab) => tab.id === id);
        const fallback = next[Math.min(Math.max(at, 0), next.length - 1)];
        activeId = fallback?.id ?? "";
      }
      return { ...surface, tabs: next, activeId };
    });
  };

  /** 拖动重排：只改同一份面内标签的相对顺序（面板按 tab.id 做 key，不会重挂）。 */
  const moveTabWithin = (id: string, slot: number) => {
    patchSurface((surface) => {
      const ids = surface.tabs.map((tab) => tab.id);
      const next = moveTabTo(ids, id, slot);
      if (next.every((tabId, index) => tabId === ids[index])) return surface;
      const byId = new Map(surface.tabs.map((tab) => [tab.id, tab]));
      return { ...surface, tabs: next.map((tabId) => byId.get(tabId)!) };
    });
  };

  /** 指针下方的落点：插槽下标 + 提示线位置（标签条内容坐标）。 */
  const dropHintAt = (tabId: string, x: number, y: number): { slot: number; left: number } | null => {
    const strip = tabStripRef.current;
    if (!strip) return null;
    const box = strip.getBoundingClientRect();
    if (x < box.left - 12 || x > box.right + 12 || y < box.top - 10 || y > box.bottom + 12) return null;
    const nodes = Array.from(strip.querySelectorAll<HTMLElement>("[data-tab-id]"));
    if (nodes.length === 0) return null;
    const rects = nodes.map((el) => el.getBoundingClientRect());
    const slot = tabInsertSlot(rects, x);
    const self = nodes.findIndex((el) => el.dataset.tabId === tabId);
    if (self >= 0 && (slot === self || slot === self + 1)) return null;
    const toContent = (viewportX: number) => viewportX - box.left + strip.scrollLeft;
    const left = slot >= rects.length ? toContent(rects[rects.length - 1].right) : toContent(rects[slot].left) - 3;
    return { slot, left };
  };

  const beginTabDrag = () => {
    const press = tabPress.current;
    if (!press || press.active) return;
    press.active = true;
    if (press.timer !== null) window.clearTimeout(press.timer);
    press.timer = null;
    try {
      press.el.setPointerCapture(press.pointerId);
    } catch {
      // 老 WebView 没有 pointer capture：window 上的监听兜着
    }
    window.getSelection()?.removeAllRanges();
    setTabDrag({ id: press.id, left: null });
  };

  const onTabPointerDown = (event: ReactPointerEvent<HTMLElement>, tab: RightTab) => {
    if (event.pointerType !== "touch" && event.button !== 0) return;
    if (tabPress.current?.active) return;
    tabSuppressClick.current = false;
    const finger = event.pointerType === "touch";
    tabPress.current = {
      id: tab.id,
      startX: event.clientX,
      startY: event.clientY,
      pointerId: event.pointerId,
      el: event.currentTarget,
      timer: finger ? window.setTimeout(beginTabDrag, TAB_LONG_PRESS_MS) : null,
      active: false,
      moved: false,
      finger,
      hint: null,
    };
  };

  const endTabPress = (commit: boolean) => {
    const press = tabPress.current;
    tabPress.current = null;
    if (!press) return;
    if (press.timer !== null) window.clearTimeout(press.timer);
    try {
      press.el.releasePointerCapture(press.pointerId);
    } catch {
      // 没有 capture 过
    }
    if (!press.active || !press.moved) {
      setTabDrag(null);
      return;
    }
    if (commit && press.hint !== null) moveTabWithin(press.id, press.hint.slot);
    setTabDrag(null);
    // 松手后浏览器还会补一次 click：吞掉它，别顺手又切一次标签。
    tabSuppressClick.current = true;
    window.setTimeout(() => {
      tabSuppressClick.current = false;
    }, 120);
  };

  /** 拖到标签条两端时跟着横向滚一点。 */
  const scrollStripAtEdge = (x: number) => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const box = strip.getBoundingClientRect();
    const EDGE = 24;
    const delta =
      x < box.left + EDGE
        ? -Math.ceil((box.left + EDGE - x) / 2)
        : x > box.right - EDGE
          ? Math.ceil((x - (box.right - EDGE)) / 2)
          : 0;
    if (delta === 0) return;
    const max = strip.scrollWidth - strip.clientWidth;
    if (max <= 0) return;
    strip.scrollLeft = Math.max(0, Math.min(max, strip.scrollLeft + delta));
  };

  const onTabPointerMove = (event: { pointerId: number; clientX: number; clientY: number; buttons: number }) => {
    const press = tabPress.current;
    if (!press || press.pointerId !== event.pointerId) return;
    if (!press.active) {
      // 没有按键还收到 move = 上一次的 pointerup 丢了：复位，别让鼠标划过标签就起拖。
      if (event.buttons === 0) {
        if (press.timer !== null) window.clearTimeout(press.timer);
        tabPress.current = null;
        return;
      }
      const dx = Math.abs(event.clientX - press.startX);
      const dy = Math.abs(event.clientY - press.startY);
      if (press.timer !== null) {
        // 触摸：手指先动了就按「在横滑这一排标签」处理，取消长按。
        if (dx > 10 || dy > 10) {
          window.clearTimeout(press.timer);
          press.timer = null;
          tabPress.current = null;
        }
        return;
      }
      if (dx < TAB_DRAG_THRESHOLD && dy < TAB_DRAG_THRESHOLD) return;
      beginTabDrag();
    }
    press.moved = true;
    scrollStripAtEdge(event.clientX);
    press.hint = dropHintAt(press.id, event.clientX, event.clientY);
    const left = press.hint?.left ?? null;
    setTabDrag((prev) => {
      if (!prev) return prev;
      if (Math.abs((prev.left ?? 0) - (left ?? 0)) < 0.5) return prev;
      return { ...prev, left };
    });
  };

  const handlers = useRef({ move: onTabPointerMove, end: endTabPress });
  useEffect(() => {
    handlers.current = { move: onTabPointerMove, end: endTabPress };
  });

  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (tabPress.current !== null) handlers.current.move(event);
    };
    const lostWindow = () => {
      if (tabPress.current !== null) handlers.current.end(false);
    };
    const up = (event: PointerEvent) => {
      if (tabPress.current?.pointerId === event.pointerId) handlers.current.end(true);
    };
    const cancel = (event: PointerEvent) => {
      if (tabPress.current?.pointerId === event.pointerId) handlers.current.end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("blur", lostWindow);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("blur", lostWindow);
    };
    // 只挂一次：处理函数经 handlers 取当帧那一份。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 拖动期间必须在 document 上挡掉 touchmove（否则浏览器仍会横滑标签条）。 */
  useEffect(() => {
    if (!tabDrag || !tabPress.current?.finger) return;
    const stop = (event: TouchEvent) => {
      if (event.cancelable) event.preventDefault();
    };
    document.addEventListener("touchmove", stop, { passive: false });
    return () => document.removeEventListener("touchmove", stop);
  }, [tabDrag]);

  /** 组件卸载时把「等长按到点」的定时器收掉。 */
  useEffect(() => {
    return () => {
      const press = tabPress.current;
      if (press?.timer != null) window.clearTimeout(press.timer);
      tabPress.current = null;
    };
  }, []);

  // ── 开始页「终端会话」────────────────────────────────────────────────────

  useEffect(() => {
    setTerminalRoster([]);
    setClosingTermLabels([]);
  }, [scope]);

  useEffect(() => {
    if (!scope || !surfaceReady) return;
    if (activeTabId !== "") return; // 不在开始页就不轮询
    let cancelled = false;
    const load = async () => {
      try {
        const list = await listTerminals(activeId ? { conversation: activeId } : { cwd });
        if (cancelled) return;
        const items = Array.isArray(list) ? list : [];
        setTerminalRoster(activeId ? items : items.filter((info) => !info.conversation));
        setClosingTermLabels([]);
      } catch {
        if (!cancelled) setTerminalRoster([]);
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [scope, surfaceReady, activeTabId, activeId, cwd]);

  /** 为一个已有服务端终端开绑定 terminalId 的标签页（已存在则选中；不新建进程）。 */
  const openBoundTerminalTab = (terminalId: string, title?: string): boolean => {
    if (!scope || !current) return false;
    const existing = current.tabs.find((tab) => tab.kind === "terminal" && tab.terminalId === terminalId);
    if (existing) {
      setActive(existing.id);
      return true;
    }
    if (current.tabs.filter((tab) => tab.kind === "terminal").length >= MAX_TERMINALS) return false;
    const nextSeq = (seqs.current.get(scope) ?? 0) + 1;
    seqs.current.set(scope, nextSeq);
    const clean = title?.trim();
    const label = (
      clean
        ? clean
        : nextTerminalLabel(current.tabs, [
            ...terminalRoster.map((info) => info.title ?? ""),
            ...closingTermLabels,
          ])
    ).slice(0, 40);
    const tab: RightTab = { id: `term-${nextSeq}`, kind: "terminal", label, terminalId };
    patchSurface((surface) => ({
      ...surface,
      tabs: [...surface.tabs, tab],
      activeId: tab.id,
    }));
    return true;
  };

  const terminalRosterLabel = (info: TerminalInfo): string => {
    const title = info.title?.trim();
    if (title) return title;
    const shellName = info.shell ? info.shell.split("/").pop() || info.shell : "";
    return shellName || "终端";
  };

  const openRosterTerminal = (info: TerminalInfo) => {
    const title = info.title?.trim();
    openBoundTerminalTab(info.id, title || undefined);
  };

  const terminalMenuItems: MenuItem[] = terminalRoster.map((info) => ({
    id: info.id,
    icon: <IconTerminal size={13} className="shrink-0 text-brand" />,
    label: terminalRosterLabel(info),
    meta: info.cwd,
    onSelect: () => openRosterTerminal(info),
  }));

  // 激活标签自己滚进视野。
  useLayoutEffect(() => {
    const strip = tabStripRef.current;
    if (!strip || !activeTabId) return;
    const el = strip.querySelector<HTMLElement>(`[data-tab-id="${activeTabId}"]`);
    if (!el) return;
    const box = strip.getBoundingClientRect();
    const tab = el.getBoundingClientRect();
    if (tab.left < box.left || tab.right > box.right) {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [activeTabId, tabs]);

  // ── 渲染 ──────────────────────────────────────────────────────────────────

  const onStartPage = activeTabId === "";

  return (
    <div className="flex h-full min-h-0 w-full" data-right-sidebar>
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col border-l border-line bg-panel">
        {/* 标签条 */}
        <div className="flex h-14 shrink-0 items-center gap-1 border-b border-line pl-1.5 pr-1 pointer-coarse:h-15">
          <div
            ref={tabStripRef}
            className="relative flex min-w-0 flex-1 items-center gap-1 overflow-x-auto thin-scroll"
          >
            {onStartPage && <span className="shrink-0 px-1.5 text-[12px] font-medium text-ink pointer-coarse:text-[13.5px]">开始</span>}
            {tabs.map((tab) => {
              const active = tab.id === activeTabId;
              const dragging = tabDrag?.id === tab.id;
              return (
                <span
                  key={tab.id}
                  data-tab-id={tab.id}
                  onPointerDown={(event) => onTabPointerDown(event, tab)}
                  className={`flex shrink-0 items-center gap-1 rounded-md text-[11.5px] pointer-coarse:text-[13px] ${
                    active ? "bg-canvas font-medium text-ink shadow-sm" : "text-muted hover:bg-panel-strong hover:text-ink"
                  }${dragging ? " cursor-grabbing select-none opacity-50" : ""}`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      // 拖动松手后浏览器还会补一次 click：那一下只该结束拖拽，不切标签。
                      if (tabSuppressClick.current) return;
                      setActive(tab.id);
                    }}
                    aria-pressed={active}
                    className="flex max-w-[9rem] items-center gap-1 py-1.5 pl-2 pr-1 pointer-coarse:max-w-[11rem] pointer-coarse:py-2 pointer-coarse:pl-2.5"
                    title={tab.label}
                  >
                    {tab.kind === "files" && <IconFileText size={12} className="shrink-0 pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />}
                    {tab.kind === "git" && <IconGitBranch size={12} className="shrink-0 pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />}
                    {tab.kind === "terminal" && <IconTerminal size={12} className="shrink-0 pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />}
                    {tab.kind === "subagent" && <IconSpark size={12} className="shrink-0 pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />}
                    <span className="truncate">{tab.label}</span>
                  </button>
                  <button
                    type="button"
                    // 从 × 上按下不该起拖：那是一次「关掉这个标签」。
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={() => closeTab(tab.id)}
                    className="mr-1 rounded p-0.5 text-faint hover:bg-panel-strong hover:text-danger pointer-coarse:p-1.5"
                    aria-label={`关闭 ${tab.label}`}
                    title={tab.kind === "terminal" ? "隐藏终端标签（进程继续运行）" : "关闭该标签"}
                  >
                    <IconClose size={11} className="pointer-coarse:h-[14px] pointer-coarse:w-[14px]" />
                  </button>
                </span>
              );
            })}
            {/* 落点提示线：绝对定位、不参与排版；位置换算成标签条内容坐标。 */}
            {tabDrag?.left != null && (
              <span
                data-tab-caret=""
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-brand"
                style={{ left: tabDrag.left }}
              />
            )}
          </div>
          {/* 固定动作区（不跟着标签横向滚动）：`+` = 回到开始页（已在开始页时不显示）。 */}
          <div className="flex shrink-0 items-center gap-0.5">
            {!onStartPage && (
              <button
                type="button"
                onClick={() => setActive("")}
                className="rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink pointer-coarse:p-2"
                aria-label="回到开始页"
                title="回到开始页"
              >
                <IconPlus size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
              </button>
            )}
            <button
              type="button"
              onClick={() => (onClose ? onClose() : toggleRight(false))}
              className="rounded-md p-1.5 text-faint hover:bg-panel-strong hover:text-ink pointer-coarse:p-2"
              title="关闭右侧栏"
              aria-label="关闭右侧栏"
            >
              <IconClose size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
            </button>
          </div>
        </div>

        {/* 面板区：每一份对话的面都挂在这里，非当前那份 hidden（终端不断线）。 */}
        <div className="relative min-h-0 flex-1 overflow-hidden">
          {!cwd ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <p className="text-[13px] font-medium text-ink">还没有工作区</p>
              <p className="text-[11.5px] leading-relaxed text-muted">
                先在左侧选择或添加一个授权目录，右侧栏会显示它的文件与 Git 状态。
              </p>
            </div>
          ) : (
            <>
              {Object.entries(surfaces).map(([key, surface]) => {
                const live = key === scope;
                return (
                  <div key={surface.uid} className={live ? "contents" : "hidden"}>
                    {surface.tabs.map((tab) => {
                      const on = live && surface.activeId === tab.id;
                      return (
                        <div key={tab.id} className={`absolute inset-0 ${on ? "" : "hidden"}`}>
                          {tab.kind === "files" && <FilesPanel cwd={surface.cwd} active={on} />}
                          {tab.kind === "git" && <GitPanel cwd={surface.cwd} active={on} />}
                          {tab.kind === "subagent" && tab.agentThreadId && (
                            <SubagentPanel threadId={tab.agentThreadId} label={tab.label} />
                          )}
                          {tab.kind === "terminal" && (
                            <Suspense
                              fallback={
                                <div className="flex h-full items-center justify-center text-[12px] text-muted">
                                  正在加载终端…
                                </div>
                              }
                            >
                              <TerminalView
                                cwd={surface.cwd}
                                active={on}
                                terminalId={tab.terminalId}
                                title={tab.label}
                                conversationId={key.startsWith("s:") ? key.slice(2) : undefined}
                                onTerminalId={(id) => setTabTerminalId(key, tab.id, id)}
                              />
                            </Suspense>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}

              {/* 开始页：`activeId` 为空串就是这一栏的开始页（盖在标签面板上面，面板不卸载）。 */}
              {onStartPage && (
                <div className="thin-scroll absolute inset-0 z-10 flex flex-col justify-center overflow-y-auto bg-canvas px-3 py-6">
                  {terminalRoster.length > 0 && (
                    <div className="mb-2 flex justify-center">
                      <button
                        type="button"
                        aria-haspopup="menu"
                        aria-expanded={terminalMenuAnchor !== null}
                        title="查看服务端保留的终端"
                        onClick={(event) => setTerminalMenuAnchor(event.currentTarget)}
                        className="inline-flex items-center gap-1.5 rounded-full border border-line bg-canvas px-2.5 py-1 text-[11.5px] font-medium text-ink-2 transition hover:border-line-strong hover:text-ink pointer-coarse:px-3 pointer-coarse:py-1.5 pointer-coarse:text-[12.5px]"
                      >
                        <IconTerminal size={13} className="shrink-0 text-brand pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
                        <span>终端会话 {terminalRoster.length}</span>
                      </button>
                    </div>
                  )}
                  <div className="grid grid-cols-1 gap-2">
                    {(
                      [
                        {
                          kind: "files" as RightTabKind,
                          title: "工作区文件",
                          desc: "浏览工作区文件",
                          icon: IconFileText,
                          tone: "text-warn",
                        },
                        {
                          kind: "git" as RightTabKind,
                          title: "Git",
                          desc: "变更、历史与分支",
                          icon: IconGitBranch,
                          tone: "text-ok",
                        },
                        {
                          kind: "terminal" as RightTabKind,
                          title: "新建终端",
                          desc: "在工作区运行命令",
                          icon: IconTerminal,
                          tone: "text-brand",
                        },
                      ]
                    ).map((card) => {
                      const Icon = card.icon;
                      return (
                        <button
                          key={card.kind}
                          type="button"
                          onClick={() => openTab(card.kind)}
                          className="flex h-full min-w-0 items-start gap-2.5 rounded-2xl border border-line bg-canvas px-3 py-3 text-left transition hover:border-line-strong hover:bg-panel/60 pointer-coarse:gap-3 pointer-coarse:px-3.5 pointer-coarse:py-4"
                        >
                          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-panel-strong pointer-coarse:h-9 pointer-coarse:w-9">
                            <Icon size={15} className={`${card.tone} pointer-coarse:h-[18px] pointer-coarse:w-[18px]`} />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[12.5px] font-medium text-ink pointer-coarse:text-[13.5px]">{card.title}</span>
                            <span className="mt-0.5 block text-[10.5px] leading-relaxed text-muted pointer-coarse:text-[11.5px]">{card.desc}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                  <div className="mt-4 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setSettingsOpen(true)}
                      aria-label="右侧栏设置"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-canvas px-2.5 py-1.5 text-[11.5px] font-medium text-muted transition hover:border-line-strong hover:bg-panel hover:text-ink pointer-coarse:px-3 pointer-coarse:py-2 pointer-coarse:text-[12.5px]"
                    >
                      <IconSettings size={14} className="shrink-0 pointer-coarse:h-[16px] pointer-coarse:w-[16px]" />
                      设置
                    </button>
                  </div>
                </div>
              )}

              {/* 右侧栏设置盖在开始页上面（z-20 > 开始页 z-10）：返回键只回开始页。 */}
              {settingsOpen && onStartPage && (
                <div className="absolute inset-0 z-20 bg-canvas">
                  <RightSidebarSettings onBack={() => setSettingsOpen(false)} />
                </div>
              )}
            </>
          )}
        </div>
      </div>

      <Menu
        open={terminalMenuAnchor !== null && terminalRoster.length > 0}
        anchor={terminalMenuAnchor}
        items={terminalMenuItems}
        onClose={() => setTerminalMenuAnchor(null)}
        width={280}
        align="start"
      />
    </div>
  );
}
