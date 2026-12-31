// 右侧栏标签页的状态模型与持久化（借鉴 ccweb 的 lib/rightTabs）。
//
// 标签状态只活在组件 state 里，刷新页面 / 移动端切回前台整棵子树会重挂——
// 用户看到的是「刚开的文件 / Git / 终端全没了」。这里按对话作用域各存一份。
//
// 边界：
//   - 按对话各记一份（新对话页按工作区分桶）；
//   - 终端按 terminalId 重新附着（刷新后按它重连并恢复服务端重放的输出）；
//   - localStorage 里的东西不可信：kind / id 一律按 kind 重建，数量夹在合法区间。

export type RightTabKind = "files" | "git" | "terminal" | "settings";

export interface RightTab {
  id: string;
  kind: RightTabKind;
  label: string;
  /** 终端标签绑定的服务端终端 id（缺省 = 新建终端）。 */
  terminalId?: string;
}

export interface RightTabsState {
  cwd: string;
  tabs: RightTab[];
  activeId: string;
}

const STORAGE_PREFIX = "codexwebui-right-tabs:";
/** 一个页面最多开几个终端标签（单页面自己的上限，与后端槽位 32 不是同一个数）。 */
export const MAX_TERMINALS = 8;
const MAX_TABS = 24;
const KINDS: readonly RightTabKind[] = ["files", "git", "terminal", "settings"];
const TERM_ID = /^term-(\d{1,4})$/;
const KIND_LABEL: Record<RightTabKind, string> = {
  files: "文件",
  git: "Git",
  terminal: "bash",
  settings: "设置",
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
  // 固定标签的 id 由 kind 决定（存档里那份不可信）；标题由调用方按当前语言重算。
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
