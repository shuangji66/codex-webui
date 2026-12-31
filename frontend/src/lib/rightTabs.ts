// 右侧栏标签页的状态模型与持久化（对齐 ccweb 的 lib/rightTabs）。
//
// 标签状态只活在组件 state 里，刷新页面 / 移动端切回前台整棵子树会重挂——
// 用户看到的是「刚开的文件 / Git / 终端全没了」。这里按对话作用域各存一份。
//
// 边界：
//   - 按对话各记一份（新对话页按工作区分桶）；**空标签也是合法存档**（= 开始页）；
//   - 终端按 terminalId 重新附着（刷新后按它重连并恢复服务端重放的输出）；
//   - localStorage 里的东西不可信：kind / id 一律按 kind 重建，数量夹在合法区间。

export type RightTabKind = "files" | "git" | "terminal" | "subagent";

export interface RightTab {
  id: string;
  kind: RightTabKind;
  label: string;
  /** 终端标签绑定的服务端终端 id（缺省 = 新建终端）。 */
  terminalId?: string;
  /** 子代理标签对应的子代理 thread id（codex 的子代理就是一个 thread）。 */
  agentThreadId?: string;
}

export interface RightTabsState {
  cwd: string;
  tabs: RightTab[];
  /** 激活的标签 id；空串 = 这一栏停在开始页。 */
  activeId: string;
}

const STORAGE_PREFIX = "codexwebui-right-tabs:";
/** 一个页面最多开几个终端标签（单页面自己的上限，与后端槽位 32 不是同一个数）。 */
export const MAX_TERMINALS = 8;
const MAX_TABS = 24;
const KINDS: readonly RightTabKind[] = ["files", "git", "terminal", "subagent"];
const TERM_ID = /^term-(\d{1,4})$/;
const KIND_LABEL: Record<RightTabKind, string> = {
  files: "文件",
  git: "Git",
  terminal: "bash",
  subagent: "子代理",
};

const isKind = (value: unknown): value is RightTabKind =>
  typeof value === "string" && (KINDS as readonly string[]).includes(value);
const text = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.slice(0, max) : "";

function parseTab(raw: unknown): RightTab | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  if (!isKind(v.kind)) return null;
  if (v.kind === "terminal") {
    const hit = TERM_ID.exec(text(v.id));
    if (!hit) return null;
    const terminalId = text(v.terminalId, 128);
    const valid = /^[\w-]{1,128}$/.test(terminalId) ? terminalId : "";
    return {
      id: `term-${hit[1]}`,
      kind: "terminal",
      label: text(v.label, 40) || "bash",
      ...(valid ? { terminalId: valid } : {}),
    };
  }
  if (v.kind === "subagent") {
    // 子代理标签按 agentThreadId 重建 id：存档里那份 id 不可信，但 agentThreadId
    // 是定位这个子代理的唯一依据，缺了就没法复原（整条丢掉）。
    const agent = text(v.agentThreadId, 128);
    if (!/^[\w-]{1,128}$/.test(agent)) return null;
    return {
      id: `sub-${agent}`,
      kind: "subagent",
      label: text(v.label, 60) || KIND_LABEL.subagent,
      agentThreadId: agent,
    };
  }
  // 固定标签的 id 由 kind 决定（存档里那份不可信）；标题按当前语言重算。
  return { id: `${v.kind}-main`, kind: v.kind, label: KIND_LABEL[v.kind] };
}

/** 解析一份存档（JSON.parse 之后的原始值）。认不出根结构就返回 null。 */
export function parseRightTabs(raw: unknown): RightTabsState | null {
  if (!raw || typeof raw !== "object") return null;
  const v = raw as Record<string, unknown>;
  const cwd = text(v.cwd, 4096);
  if (!cwd) return null;
  const tabs: RightTab[] = [];
  const seen = new Set<string>();
  let terminals = 0;
  for (const item of Array.isArray(v.tabs) ? v.tabs : []) {
    if (tabs.length >= MAX_TABS) break;
    const tab = parseTab(item);
    if (!tab || seen.has(tab.id)) continue;
    if (tab.kind === "terminal") {
      if (terminals >= MAX_TERMINALS) continue;
      terminals += 1;
    }
    seen.add(tab.id);
    tabs.push(tab);
  }
  const activeId = typeof v.activeId === "string" && tabs.some((t) => t.id === v.activeId) ? v.activeId : "";
  return { cwd, tabs, activeId };
}

/** 这一排标签属于哪个作用域：对话 id；没有对话（新对话页）时按工作区分桶。 */
export function rightTabsScope(cwd: string, sessionId: string | null): string {
  if (sessionId) return `s:${sessionId}`;
  return cwd ? `c:${cwd}` : "";
}

const storageKey = (scope: string): string => `${STORAGE_PREFIX}${scope}`;

/** 读某个作用域的存档；只在存档记的 cwd 与当前工作区一致时返回。 */
export function loadRightTabs(scope: string, cwd: string): RightTabsState | null {
  if (!scope || !cwd) return null;
  try {
    const raw = localStorage.getItem(storageKey(scope));
    if (!raw) return null;
    const state = parseRightTabs(JSON.parse(raw) as unknown);
    return state && state.cwd === cwd ? state : null;
  } catch {
    return null;
  }
}

/**
 * 不管 cwd 读某个作用域的存档（用于判断「存在但属于别的目录」）。
 *
 * cwd 还没对齐时不能把别人的存档当成「没有」再写一份空的回去。
 */
export function loadRightTabsAny(scope: string): RightTabsState | null {
  if (!scope) return null;
  try {
    const raw = localStorage.getItem(storageKey(scope));
    if (!raw) return null;
    return parseRightTabs(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/** 落盘。 */
export function saveRightTabs(scope: string, state: RightTabsState): void {
  if (!scope || !state.cwd) return;
  try {
    localStorage.setItem(storageKey(scope), JSON.stringify(state));
  } catch {
    // 隐私模式 / 配额满：丢一份布局偏好不影响使用
  }
}

/** 删掉某个作用域的存档（对话被删除）。 */
export function dropRightTabs(scope: string): void {
  if (!scope) return;
  try {
    localStorage.removeItem(storageKey(scope));
  } catch {
    // 隐私模式
  }
}

/** 把一份存档搬到另一个作用域（`to` 已有存档就不覆盖）。 */
export function rekeyRightTabs(from: string, to: string): void {
  if (!from || !to || from === to) return;
  try {
    const raw = localStorage.getItem(storageKey(from));
    if (raw === null) return;
    if (localStorage.getItem(storageKey(to)) === null) localStorage.setItem(storageKey(to), raw);
    localStorage.removeItem(storageKey(from));
  } catch {
    // 隐私模式
  }
}

/* ── 作用域的生命周期事件 ──────────────────────────────────────────────────
 *
 * 存档能跟着搬，**内存里那份**（RightSidebar 的标签与那些挂着的终端面板）不能只靠
 * 重读 localStorage：侧栏不重新挂载就读不到新存档。而侧栏并不知道 store 里什么时候
 * 新对话落地、什么时候删了一条对话，store 也不该反过来去 import 一个 UI 组件。
 *
 * 所以这里给一条单向的窄通道：store 在那里发事件，RightSidebar 订阅。
 */
export type RightTabsScopeEvent =
  | { kind: "rekey"; from: string; to: string }
  | { kind: "adopt"; cwd: string; id: string }
  | { kind: "drop"; id: string };

const scopeListeners = new Set<(event: RightTabsScopeEvent) => void>();

/** 订阅作用域事件；返回退订函数（Sidebar 卸载时调）。 */
export function subscribeRightTabsScope(listener: (event: RightTabsScopeEvent) => void): () => void {
  scopeListeners.add(listener);
  return () => scopeListeners.delete(listener);
}

function emitScope(event: RightTabsScopeEvent): void {
  for (const listener of [...scopeListeners]) listener(event);
}

/** `/clear` 换了会话 id：存档与内存里那份一起搬到新 id 下。 */
export function rekeyRightTabsScope(from: string, to: string): void {
  if (!from || !to || from === to) return;
  rekeyRightTabs(`s:${from}`, `s:${to}`);
  emitScope({ kind: "rekey", from, to });
}

/**
 * 新对话页（草稿态，按工作区分桶）落地成一条真实对话：那一份搬到它的 id 下。
 *
 * 用户可以在还没发第一条消息时就开终端 / 文件标签（新对话页的右栏是可以用的）。
 * 落地后 activeId 从 null 变成新 id，作用域跟着从 `c:<cwd>` 换成 `s:<id>`——
 * 不搬的话那排标签当场消失，而里面的终端还在后台跑着。
 */
export function adoptDraftRightTabsScope(cwd: string, id: string): void {
  if (!cwd || !id) return;
  const from = rightTabsScope(cwd, null);
  rekeyRightTabs(from, `s:${id}`);
  emitScope({ kind: "adopt", cwd, id });
}

/** 对话被删除：那一排标签（连同里面的终端）不该再留着。 */
export function dropRightTabsScope(id: string): void {
  if (!id) return;
  dropRightTabs(`s:${id}`);
  emitScope({ kind: "drop", id });
}

/** 存档里终端标签的最大序号：新终端接着往后编号，不撞上已经恢复的那几个。 */
export function maxTermSeq(tabs: readonly RightTab[]): number {
  let max = 0;
  for (const tab of tabs) {
    const hit = TERM_ID.exec(tab.id);
    if (hit) max = Math.max(max, Number(hit[1]));
  }
  return max;
}

/**
 * 终端标签的显示编号：取当前未占用的最小正整数（关掉一个终端再新建，数字不该只增不减）。
 */
export function nextTerminalLabel(tabs: readonly RightTab[], extraLabels: string[] = []): string {
  const used = new Set<number>();
  const mark = (label: string) => {
    const m = /^bash(?: (\d+))?$/.exec(label.trim());
    if (!m) return;
    used.add(m[1] ? Number(m[1]) : 1);
  };
  for (const tab of tabs) {
    if (tab.kind === "terminal") mark(tab.label);
  }
  for (const label of extraLabels) mark(label);
  let n = 1;
  while (used.has(n)) n += 1;
  return n === 1 ? "bash" : `bash ${n}`;
}

/**
 * 拖动中的落点插槽：按每个标签的水平中线算「插到第几个前面」。
 *
 * 插槽是标签之间的缝隙，按全部标签计数（被拖的那一个也算在内）——所以「插在自己
 * 左边或右边那个缝隙」算出来还是自己的位置，落位时不会有任何变化。
 */
export function tabInsertSlot(rects: readonly { left: number; width: number }[], x: number): number {
  let slot = 0;
  for (const rect of rects) {
    if (x < rect.left + rect.width / 2) break;
    slot += 1;
  }
  return slot;
}

/**
 * 把 `id` 挪到插槽 `slot`，返回新的顺序。
 *
 * `slot` 按含被拖那一个计数（见 `tabInsertSlot`）：先摘掉自己再插，所以目标是
 * 「它右边的缝隙」时要减一格。顺序没变时原样返回。
 */
export function moveTabTo(ids: readonly string[], id: string, slot: number): string[] {
  const from = ids.indexOf(id);
  const next = [...ids];
  if (from < 0) return next;
  const to = Math.max(0, Math.min(ids.length - 1, slot > from ? slot - 1 : slot));
  if (to === from) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
