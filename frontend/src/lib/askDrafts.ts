// 模型提问卡片（requestUserInput）的作答进度：按 requestId 存浏览器本地。
//
// 为什么要落盘：待回答的卡片在 store 里是**会话级**的，切走对话再切回来组件会重新挂载、
// React state 归零；页面重载同样会丢。用户答到第 3 题被打断，回来看到第 1 题空白——
// 比没有卡片更让人恼火。对齐 ccweb 的 `lib/askDrafts`。
//
// 只存纯文本（选项 label 与自由回答），有界、能容忍坏 JSON 与配额满（读不出来就当没有，
// 绝不让卡片报错）。
import type { AskDraft, AskQuestion } from "./askQuestion";

const STORAGE_KEY = "codexwebui-ask-drafts";

/** 最多保留多少条（被提问打断的请求不会太多，超出的按最近编辑淘汰）。 */
export const MAX_ASK_DRAFTS = 10;
/** 保留时长：太老的提问早就被结算掉了，草稿留着只会占配额。 */
export const ASK_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 一次提问的作答进度：当前第几题 + 每题草稿（按题目 id 存）。 */
export interface AskProgress {
  index: number;
  drafts: Record<string, AskDraft>;
}

interface StoredProgress {
  index: number;
  drafts: Record<string, AskDraft>;
  /** 最后一次编辑时间（unix ms），用于淘汰。 */
  at: number;
}

type ProgressMap = Record<string, StoredProgress>;

function readMap(): ProgressMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: ProgressMap = {};
    const now = Date.now();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const p = value as Partial<StoredProgress>;
      if (typeof p.at !== "number" || now - p.at > ASK_DRAFT_MAX_AGE_MS) continue;
      if (typeof p.index !== "number" || !Number.isFinite(p.index)) continue;
      if (!p.drafts || typeof p.drafts !== "object" || Array.isArray(p.drafts)) continue;
      const drafts: Record<string, AskDraft> = {};
      for (const [id, d] of Object.entries(p.drafts as Record<string, unknown>)) {
        if (!d || typeof d !== "object") continue;
        const o = d as Partial<AskDraft>;
        drafts[id] = {
          selected: typeof o.selected === "string" ? o.selected : "",
          custom: typeof o.custom === "string" ? o.custom : "",
          skipped: o.skipped === true,
        };
      }
      out[key] = { index: p.index, drafts, at: p.at };
    }
    return out;
  } catch {
    return {};
  }
}

function writeMap(map: ProgressMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // 配额满 / 隐私模式：草稿是便利功能，不能因为它让卡片崩掉。
  }
}

/** 淘汰到上限（按 at 从新到旧保留最近 MAX_ASK_DRAFTS 条）。 */
function pruneMap(map: ProgressMap): ProgressMap {
  const keys = Object.keys(map);
  if (keys.length <= MAX_ASK_DRAFTS) return map;
  const order = new Map(keys.map((key, i) => [key, i]));
  const keep = keys
    .sort((a, b) => (map[b]?.at ?? 0) - (map[a]?.at ?? 0) || (order.get(b) ?? 0) - (order.get(a) ?? 0))
    .slice(0, MAX_ASK_DRAFTS);
  const out: ProgressMap = {};
  for (const key of keep) {
    const entry = map[key];
    if (entry) out[key] = entry;
  }
  return out;
}

/**
 * 读取一次提问的进度。
 *
 * `questions` 是本次解析出的题目：存下的草稿里出现的 id 与本次对不上（模型重开了一轮提问、
 * 卡片结构变了）就丢弃——半份草稿套到另一批题上会给出错误的默认选中。
 */
export function loadAskProgress(requestId: string, questions: AskQuestion[]): AskProgress | null {
  if (!requestId || questions.length === 0) return null;
  const entry = readMap()[requestId];
  if (!entry) return null;
  const ids = new Set(questions.map((q) => q.id));
  const keys = Object.keys(entry.drafts);
  if (keys.length !== ids.size || keys.some((k) => !ids.has(k))) return null;
  const index = Math.min(Math.max(0, Math.trunc(entry.index)), questions.length - 1);
  return { index, drafts: entry.drafts };
}

/**
 * 保存进度（每次改动都写：localStorage 同步写，几 KB 的 JSON 可以忽略）。
 *
 * 「没有任何作答、停在第 1 题」= 没有进度：**不落空草稿**，否则每看一次提问就多一条空记录，
 * 把 10 条的配额挤掉真正有用的草稿。
 */
export function saveAskProgress(
  requestId: string,
  index: number,
  drafts: Record<string, AskDraft>,
): void {
  const entries = Object.values(drafts);
  if (!requestId || entries.length === 0) return;
  const untouched =
    index === 0 && entries.every((d) => d.selected === "" && d.custom.trim() === "" && !d.skipped);
  if (untouched) {
    const current = readMap();
    if (!(requestId in current)) return;
    delete current[requestId];
    writeMap(current);
    return;
  }
  const map = readMap();
  map[requestId] = {
    index,
    drafts: Object.fromEntries(
      Object.entries(drafts).map(([id, d]) => [
        id,
        { selected: d.selected, custom: d.custom, skipped: d.skipped === true },
      ]),
    ),
    at: Date.now(),
  };
  writeMap(pruneMap(map));
}

/** 这次提问已经有结论（提交 / 被别的设备答掉 / codex 自己收尾）：清掉草稿。 */
export function clearAskProgress(requestId: string): void {
  if (!requestId) return;
  const map = readMap();
  if (!(requestId in map)) return;
  delete map[requestId];
  writeMap(map);
}
