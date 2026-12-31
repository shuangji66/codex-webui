// 插话（steer）与排队（queue）的纯函数逻辑：提交模式解析、快捷键手势识别、
// 队列列表合并与「乐观回显」对账。与后端 backend/internal/gateway/queue.go 对齐。

export type SubmitMode = "queue" | "steer";

export interface QueuedMessage {
  id: string;
  clientUserMessageId: string;
  text: string;
  input?: Array<Record<string, unknown>>;
  plan?: boolean;
  createdAt: number;
  lastError?: string;
}

export interface QueueView {
  threadId?: string;
  paused: boolean;
  dispatching?: boolean;
  items: QueuedMessage[];
}

/** 本地乐观回显：发送请求已发出 / 已插话但 codex 的 userMessage item 还没到达。 */
export interface PendingEcho {
  /** 本地临时 id（`echo-<clientUserMessageId>`）。 */
  localId: string;
  clientUserMessageId?: string;
  text: string;
  /** transcript：直接起的新轮 / 空闲发送；steering：插话，正在等本轮消费。 */
  placement: "transcript" | "steering";
  createdAt: number;
}

/**
 * 决定一次提交走「排队」还是「插话」。
 *
 * 对齐 dsh 的 `resolveSubmitMode`：
 *   - 不在运行中：永远是普通发送（后端 mode=queue 时空闲直接起新轮）。
 *   - 运行中：普通 Enter / 点主按钮走 `busyEnter` 偏好；Cmd/Ctrl+Enter 取反。
 */
export function resolveSubmitMode(
  preferred: SubmitMode,
  running: boolean,
  accelerated: boolean,
): SubmitMode {
  if (!running) return "queue";
  if (!accelerated) return preferred;
  return preferred === "queue" ? "steer" : "queue";
}

export interface EnterKeyLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

/**
 * 解析一次 textarea 按键的投递意图：
 *   - `send`（普通 Enter）：按 busyEnter 偏好；
 *   - `"steer"`（Cmd/Ctrl+Enter，运行中）：强制插话；空闲时普通排队（新轮）。
 *   - 返回 `null` 表示不拦截（换行或其它快捷键）。
 *
 * 规则（对齐 dsh）：
 *   - Shift+Enter 换行；
 *   - Alt / AltGraph / 同时按 Ctrl 与 Meta 不提交；
 *   - 输入法组合中（isComposing）不提交。
 */
export function resolveKeySubmit(
  e: EnterKeyLike,
  preferred: SubmitMode,
  running: boolean,
): SubmitMode | null {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return null;
  if (e.altKey || (e.ctrlKey && e.metaKey)) return null;
  if (e.ctrlKey || e.metaKey) {
    return running ? "steer" : "queue";
  }
  return resolveSubmitMode(preferred, running, false);
}

/** 把后端队列与本地乐观 pending 合并（Host 队列项带 clientUserMessageId，按它去重）。 */
export function mergeQueueItems(server: QueueView | undefined, optimistic: QueuedMessage[]): QueueView {
  const base: QueueView = server ?? { paused: false, items: [] };
  const knownClientIds = new Set(base.items.map((it) => it.clientUserMessageId));
  const extra = optimistic.filter((it) => !knownClientIds.has(it.clientUserMessageId));
  return { ...base, items: [...base.items, ...extra] };
}

/**
 * 过滤「还该显示」的乐观回显：
 *   - 按 codex 回填到 userMessage item 上的 `clientId`（= 我们发出的 clientUserMessageId）
 *     精确对账——不按文本猜（连发两条一样的消息也不会误清）；
 *   - 插话（steering）回显在本轮 `turn/completed` 时必定已被消费（或被取消），一律退休；
 *   - 保险丝：60 秒仍未对账上的自动清掉，避免异常断流留下永久气泡。
 */
export function retireEchoes(
  echoes: PendingEcho[],
  turns: Array<{ items: Array<{ type: string; raw: Record<string, unknown> }>; status?: string }>,
  turnJustCompleted?: boolean,
): PendingEcho[] {
  const seenClientIds = new Set<string>();
  for (const t of turns) {
    for (const it of t.items) {
      if (it.type !== "userMessage") continue;
      const cid = it.raw.clientId;
      if (typeof cid === "string" && cid) seenClientIds.add(cid);
    }
  }
  const now = Date.now();
  return echoes.filter((echo) => {
    if (echo.clientUserMessageId && seenClientIds.has(echo.clientUserMessageId)) return false;
    if (turnJustCompleted && echo.placement === "steering") return false;
    if (now - echo.createdAt > 60_000) return false;
    return true;
  });
}

/** 按 localId 去重插入一条乐观回显。 */
export function upsertEcho(echoes: PendingEcho[] | undefined, echo: PendingEcho): PendingEcho[] {
  const rest = (echoes || []).filter((e) => e.localId !== echo.localId);
  return [...rest, echo];
}
