import { approvalKey, type Item, type PendingApproval, type Snapshot, type Turn } from "../transport/types";
import type { PendingEcho, QueueView } from "../lib/submission";

// 线程实时状态：turns 保持后端的顺序与结构，delta 直接叠加在对应 item 的 raw 上。
export interface ThreadState {
  snapshot: Snapshot | null;
  pending: PendingApproval[];
  /** 本地待发送队列（来自后端 queue/changed 推送与发送响应）。 */
  queue?: QueueView;
  /** 乐观回显（等待 codex 的 userMessage item 到达后退休）。 */
  echoes?: PendingEcho[];
}

export function initialThreadState(): ThreadState {
  return { snapshot: null, pending: [] };
}

/**
 * 把后端来的 item 归一成 `{id, type, raw}`。
 *
 * 两种来源的形状不一样，渲染层却统一读 `it.raw`（lib/items.ts）：
 *   - **快照**（Thread.Snapshot）里的 item 是包装结构 `{id, type, raw, startedAtMs}`；
 *   - **WS 增量事件**（item/started、item/completed、turn/started 的 turn.items）是
 *     codex 的原始扁平 item，没有 `raw` 包裹。
 * 不归一就直接塞进 turns[].items，`it.raw.text` 会抛
 * `Cannot read properties of undefined`，整页白屏（发送消息必现）。
 */
export function normalizeItem(v: unknown): Item | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = typeof o.id === "string" ? o.id : "";
  if (!id) return null;
  const type = (typeof o.type === "string" ? o.type : "") as Item["type"];
  const rawField = o.raw;
  const wrapped = !!rawField && typeof rawField === "object" && !Array.isArray(rawField);
  const item: Item = {
    id,
    type,
    raw: wrapped ? (rawField as Record<string, unknown>) : o,
  };
  if (typeof o.startedAtMs === "number") item.startedAtMs = o.startedAtMs;
  if (typeof o.completedAtMs === "number") item.completedAtMs = o.completedAtMs;
  return item;
}

function normalizeItems(v: unknown): Item[] {
  if (!Array.isArray(v)) return [];
  return v.map(normalizeItem).filter((x): x is Item => x != null);
}

export function applySnapshot(snap: Snapshot): ThreadState {
  const cloned = structuredClone(snap);
  // Go 的 nil 切片会序列化成 `null`（`"items":null`）：归一成数组，
  // 否则 TurnView 的 `turn.items.filter(...)` 会直接抛 TypeError 白屏。
  cloned.turns = (cloned.turns ?? []).map((t) => ({ ...t, items: normalizeItems(t.items) }));
  return {
    snapshot: cloned,
    pending: [...(cloned.pending ?? [])],
  };
}

// applyEvent 处理一条服务端推送（kind + data），返回新状态（不可变更新）。
export function applyEvent(state: ThreadState, kind: string, data: unknown): ThreadState {
  const d = (data ?? {}) as Record<string, unknown>;

  switch (kind) {
    case "snapshot": {
      const snap = data as Snapshot;
      const next = applySnapshot(snap);
      // 保留客户端已有的队列视图（队列不随 thread snapshot 走，后端另推 queue/changed）。
      next.queue = state.queue;
      next.echoes = state.echoes;
      return next;
    }

    case "queue/changed":
      return { ...state, queue: data as QueueView };

    case "items/pruned": {
      if (!state.snapshot) return state;
      const ids = new Set(((d.itemIds as string[]) || []).filter((x) => typeof x === "string"));
      if (ids.size === 0) return state;
      const snap = structuredClone(state.snapshot);
      for (const turn of snap.turns) {
        turn.items = turn.items.filter((it) => !ids.has(it.id));
      }
      return { ...state, snapshot: snap };
    }

    case "turn/started":
    case "turn/completed": {
      if (!state.snapshot) return state;
      const turnPayload = (d.turn ?? d) as {
        id: string;
        status: string;
        items?: Item[];
        durationMs?: number | null;
        startedAt?: number | null;
        completedAt?: number | null;
        error?: { message?: string } | null;
      };
      if (!turnPayload?.id) return state;
      const snap = structuredClone(state.snapshot);
      const turns = snap.turns;
      const idx = turns.findIndex((t) => t.id === turnPayload.id);
      if (idx >= 0) {
        const cur = turns[idx];
        cur.status = turnPayload.status;
        if (turnPayload.durationMs != null) cur.durationMs = turnPayload.durationMs;
        if (turnPayload.startedAt != null) cur.startedAt = turnPayload.startedAt;
        if (turnPayload.completedAt != null) cur.completedAt = turnPayload.completedAt;
        if (turnPayload.error?.message) cur.error = turnPayload.error.message;
        // 完成时若服务端带了 items 则对齐（保留本地已渲染 item）。
        if (turnPayload.items?.length) {
          for (const it of normalizeItems(turnPayload.items)) {
            mergeItem(cur, it);
          }
        }
      } else {
        turns.push({
          id: turnPayload.id,
          status: turnPayload.status,
          startedAt: turnPayload.startedAt ?? undefined,
          items: normalizeItems(turnPayload.items),
        });
      }
      // turn 结束时清理挂起审批里属于该轮的项（服务端通常也会发 serverRequest/resolved）。
      const nextPending = kind === "turn/completed"
        ? state.pending.filter((p) => p.turnId !== turnPayload.id)
        : state.pending;
      return { ...state, snapshot: snap, pending: nextPending };
    }

    case "item/started": {
      if (!state.snapshot) return state;
      const item = normalizeItem(d.item);
      const turnId = (d.turnId as string) || "";
      if (!item) return state;
      const snap = structuredClone(state.snapshot);
      const turn = ensureTurn(snap.turns, turnId);
      if (typeof d.startedAtMs === "number") item.startedAtMs = d.startedAtMs;
      const idx = turn.items.findIndex((i) => i.id === item.id);
      if (idx >= 0) turn.items[idx] = item;
      else turn.items.push(item);
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "item/completed": {
      if (!state.snapshot) return state;
      const item = normalizeItem(d.item);
      const turnId = (d.turnId as string) || "";
      if (!item) return state;
      const snap = structuredClone(state.snapshot);
      const turn = ensureTurn(snap.turns, turnId);
      if (typeof d.completedAtMs === "number") item.completedAtMs = d.completedAtMs;
      mergeItem(turn, item);
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "item/delta": {
      if (!state.snapshot) return state;
      const itemId = d.itemId as string;
      const kindOfDelta = d.kind as string;
      const delta = (d.delta as string) || "";
      if (!itemId) return state;
      const snap = structuredClone(state.snapshot);
      applyDeltaToSnapshot(snap, itemId, kindOfDelta, delta, d as DeltaMeta);
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "item/fileChange/patchUpdated": {
      if (!state.snapshot) return state;
      const itemId = d.itemId as string;
      const changes = d.changes;
      const snap = structuredClone(state.snapshot);
      const found = findItem(snap.turns, itemId);
      if (found) found.raw.changes = changes;
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "item/commandExecution/terminalInteraction": {
      // 模型往一个后台命令的 stdin 写了东西（write_stdin）。
      // 记到 item.raw.terminalInputs 里，卡片据此显示「→ 写入 stdin: …」。
      // 后端 default 分支原样透传该通知，data 就是 params。
      if (!state.snapshot) return state;
      const itemId = d.itemId as string;
      const stdin = (d.stdin as string) || "";
      if (!itemId) return state;
      const snap = structuredClone(state.snapshot);
      const found = findItem(snap.turns, itemId);
      if (found) {
        const list = Array.isArray(found.raw.terminalInputs)
          ? (found.raw.terminalInputs as unknown[])
          : [];
        list.push(stdin);
        found.raw.terminalInputs = list;
      }
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "approval/request": {
      const pa = data as PendingApproval;
      // requestId 可能是数字 0（codex 服务端请求的 id 实测就是 0 起）——不能写 `if (!pa?.requestId)`，
      // 那会把首条审批当假值丢掉：审批不自动显示，发条消息带回 snapshot 才出现。
      if (approvalKey(pa?.requestId) === "") return state;
      if (state.pending.some((p) => approvalKey(p.requestId) === approvalKey(pa.requestId))) return state;
      return { ...state, snapshot: state.snapshot, pending: [...state.pending, pa] };
    }

    case "approval/resolved": {
      const key = approvalKey(d.requestId as string | number | undefined);
      return {
        snapshot: state.snapshot,
        pending: state.pending.filter((p) => approvalKey(p.requestId) !== key),
      };
    }

    case "turn/diff/updated": {
      if (!state.snapshot) return state;
      const snap = structuredClone(state.snapshot);
      snap.diff = (d.diff as string) ?? "";
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "turn/plan/updated": {
      if (!state.snapshot) return state;
      const snap = structuredClone(state.snapshot);
      snap.plan = d as unknown as Snapshot["plan"];
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "thread/tokenUsage/updated": {
      if (!state.snapshot) return state;
      const snap = structuredClone(state.snapshot);
      // 后端推的是归一后的 `TokenUsage` 投影（`thread/tokenusage.go`）；兼容老形状
      // （`{threadId, turnId, tokenUsage:{total,last,modelContextWindow}}`）时剥一层。
      const raw = data as unknown as Record<string, unknown>;
      const nested = raw && typeof raw === "object" ? (raw.tokenUsage as Record<string, unknown> | undefined) : undefined;
      const usage = nested && typeof nested === "object" ? ({ ...nested, threadId: raw.threadId, turnId: raw.turnId } as unknown as Snapshot["tokenUsage"]) : (data as Snapshot["tokenUsage"]);
      snap.tokenUsage = usage;
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "thread/status/changed": {
      if (!state.snapshot) return state;
      const snap = structuredClone(state.snapshot);
      snap.status = (d.status as string) || snap.status;
      snap.activeFlags = (d.activeFlags as string[]) ?? [];
      return { ...state, snapshot: snap, pending: state.pending };
    }

    case "thread/name/updated":
    case "thread/settings/updated": {
      if (!state.snapshot) return state;
      const snap = structuredClone(state.snapshot);
      if (kind === "thread/name/updated") {
        const n = d.threadName as string | null;
        if (n != null) snap.meta.name = n;
      } else {
        const ts = d as Record<string, unknown>;
        if (typeof ts.model === "string") snap.meta.model = ts.model;
        if (ts.sandboxPolicy && typeof ts.sandboxPolicy === "object") {
          const t = (ts.sandboxPolicy as { type?: string }).type;
          if (t) snap.meta.sandbox = sandboxPolicyTypeToMode(t);
        }
        // 审批策略与审查者：后端 events.go 的 onSettingsUpdated 是读的，
        // 前端不读会让「档位显示」在服务端推送 settings 后停在上一次的值。
        if (typeof ts.approvalPolicy === "string" && ts.approvalPolicy) {
          snap.meta.approvalPolicy = ts.approvalPolicy;
        } else if (ts.approvalPolicy && typeof ts.approvalPolicy === "object") {
          // granular 形态：只要展示用，统一记成 "granular"。
          snap.meta.approvalPolicy = "granular";
        }
        if (typeof ts.approvalsReviewer === "string" && ts.approvalsReviewer) {
          snap.meta.approvalsReviewer = ts.approvalsReviewer;
        }
        if (ts.collaborationMode && typeof ts.collaborationMode === "object") {
          const m = (ts.collaborationMode as { mode?: string }).mode;
          if (m) snap.meta.collaborationMode = m;
        }
      }
      return { ...state, snapshot: snap, pending: state.pending };
    }

    default:
      return state;
  }
}

function ensureTurn(turns: Turn[], turnId: string): Turn {
  let t = turns.find((x) => x.id === turnId);
  if (!t) {
    // 没收到 turn/started 时（如断线重连后只补了 item），兜底建一个 turn。
    t = { id: turnId || `local-${Date.now()}`, status: "inProgress", items: [] };
    turns.push(t);
  }
  return t;
}

function mergeItem(turn: Turn, item: Item) {
  const idx = turn.items.findIndex((i) => i.id === item.id);
  if (idx >= 0) {
    if (!item.startedAtMs) item.startedAtMs = turn.items[idx].startedAtMs;
    turn.items[idx] = item;
  } else {
    turn.items.push(item);
  }
}

function findItem(turns: Turn[], itemId: string): Item | undefined {
  for (const t of turns) {
    const it = t.items.find((i) => i.id === itemId);
    if (it) return it;
  }
  return undefined;
}

// applyDeltaToSnapshot 把 delta 叠到 item.raw 对应字段上。
// 注意：item 还没在 turns 里（item/started 未达）时创建占位 item，避免丢字。
// meta 带 reasoning 的 contentIndex / summaryIndex（codex 一个 reasoning item 可有多段）。
interface DeltaMeta {
  contentIndex?: number;
  summaryIndex?: number;
}

function applyDeltaToSnapshot(
  snap: Snapshot,
  itemId: string,
  kind: string,
  delta: string,
  meta: DeltaMeta = {},
) {
  let it = findItem(snap.turns, itemId);
  if (!it) {
    // 没有 turn 归属信息时，先放进最后一个 turn（或新建一个）。
    let last = snap.turns[snap.turns.length - 1];
    if (!last) {
      last = { id: "live", status: "inProgress", items: [] };
      snap.turns.push(last);
    }
    it = { id: itemId, type: deltaTypeFor(kind), raw: { id: itemId, type: deltaTypeFor(kind) } };
    last.items.push(it);
  }
  switch (kind) {
    case "agentMessage":
      it.raw.text = String(it.raw.text ?? "") + delta;
      break;
    case "reasoning": {
      // reasoning 的正文在 content[] 里；0.180.0 实测元素是**字符串**（schema: string[]）。
      const content = Array.isArray(it.raw.content) ? (it.raw.content as unknown[]) : [];
      const idx = typeof meta.contentIndex === "number" ? meta.contentIndex : content.length - 1;
      if (idx < 0) {
        content.push(delta);
      } else if (idx >= content.length) {
        content.push(...Array(idx - content.length).fill(""), delta);
      } else {
        const cur = content[idx];
        content[idx] =
          typeof cur === "string" ? cur + delta : String((cur as Record<string, unknown>)?.text ?? "") + delta;
      }
      it.raw.content = content;
      break;
    }
    case "reasoningSummary": {
      // summary[] 同样是字符串数组；summaryIndex 指出是第几段（缺省追加到末段）。
      const summary = Array.isArray(it.raw.summary) ? (it.raw.summary as unknown[]) : [];
      const idx = typeof meta.summaryIndex === "number" ? meta.summaryIndex : summary.length - 1;
      if (idx < 0) {
        summary.push(delta);
      } else if (idx >= summary.length) {
        summary.push(...Array(idx - summary.length).fill(""), delta);
      } else {
        const cur = summary[idx];
        summary[idx] =
          typeof cur === "string" ? cur + delta : String((cur as Record<string, unknown>)?.text ?? "") + delta;
      }
      it.raw.summary = summary;
      break;
    }
    case "commandOutput":
      it.raw.aggregatedOutput = String(it.raw.aggregatedOutput ?? "") + delta;
      break;
    case "plan":
      it.raw.text = String(it.raw.text ?? "") + delta;
      break;
    default:
      break;
  }
}

function deltaTypeFor(kind: string): Item["type"] {
  switch (kind) {
    case "reasoning":
    case "reasoningSummary":
      return "reasoning";
    case "commandOutput":
      return "commandExecution";
    case "plan":
      return "plan";
    default:
      return "agentMessage";
  }
}

function sandboxPolicyTypeToMode(t: string): string {
  switch (t.toLowerCase()) {
    case "workspacewrite":
      return "workspace-write";
    case "dangerfullaccess":
      return "danger-full-access";
    default:
      return "read-only";
  }
}
