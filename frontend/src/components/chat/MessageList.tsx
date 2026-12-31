import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Snapshot, Turn } from "../../transport/types";
import { ItemCard } from "./ItemCard";
import type { PendingEcho } from "../../lib/submission";
import { ProcessGroup, TurnCollapse } from "./ProcessGroup";
import { agentMessageText, fileChangeView } from "../../lib/items";
import { IconChevronDown } from "../common/Icons";
import { ScrollFollow, useFollowGrowth, withMomentumStopped } from "../../lib/scrollFollow";
import {
  buildProcessRows,
  collapsedTurns,
  hiddenReplyIds,
  isProcessItem,
  replyCopyText,
  replyDividerIds,
  runningItem,
  turnFinished,
  turnOutcome,
  type ProcessEntry,
} from "../../lib/process";
import { useCollapseTiming, useFoldedReplies, useProcessView } from "../../lib/viewMode";

// MessageList 渲染一轮一轮的对话。
//
// 三条轴（口径对齐 ccweb，见 lib/viewMode 与 lib/process）：
//   - **过程展示档位**（简洁 / 标准 / 详细）决定「展开之后每一步怎么画」：
//     简洁把连续过程折成一行组头，标准一步一行，详细铺开完整卡片；
//   - **收起**是轮级的：一轮结束就把整轮过程收进轮首一行，只留正文输出；
//     点那一行才按档位把思考与工具调用还原回原位；
//   - **收起后的回复**：`all` 保留阶段回复（过渡正文），`final` 只留最后一条回答，
//     过渡正文随过程一起隐藏（只对收起的轮次生效，点开即回来）。
export function MessageList({
  snapshot,
  echoes,
}: {
  snapshot: Snapshot;
  /** 本地乐观回显（插话尚未被 codex 消费 / 新消息尚未落库），挂在对话尾部。 */
  echoes?: PendingEcho[];
}) {
  const scroller = useRef<HTMLDivElement>(null);
  /** 滚动内容的外层：它的高度变化（展开折叠块、图片加载）触发贴底跟随。 */
  const content = useRef<HTMLDivElement>(null);
  /**
   * 贴底跟随的意图与归因（见 `lib/scrollFollow`）：往上翻就停、回到底部恢复。
   * 不用「上一次 scroll 的位置」判方向：内容变短（收起过程）、输入框聚焦、
   * 浏览器自己的 scroll anchoring 都会产生朝上的位移，但它们不是读者在往上滚。
   */
  const [follow] = useState(() => new ScrollFollow(true));
  const [atBottom, setAtBottom] = useState(true);
  /** 不贴底时来了新内容：按钮上点一个提示点。 */
  const [unseen, setUnseen] = useState(false);
  /**
   * 触屏按下「回到底部」之后，按钮先别卸载，原地透明地留到这次点击结束。
   *
   * 它在 `pointerdown` 就跳到底（触屏惯性期间浏览器会把第一次点按当成「刹车」吃掉，
   * 只挂 onClick 就是「点一下没反应、得再点一下」）。可手指还在屏幕上：抬起时浏览器
   * 要派发 `click`，按钮已经不在了——它按指尖位置重新命中判定，落到此刻在那个坐标上
   * 的那一行（往往正是一条过程行），于是思维链自己展开。保留同一个元素、只把它变
   * 透明并退出无障碍树，`click` 到达之后才真的卸载。
   */
  const [fabHeld, setFabHeld] = useState(false);
  const fabTimer = useRef<number | null>(null);
  const clearFabTimer = () => {
    if (fabTimer.current !== null) {
      window.clearTimeout(fabTimer.current);
      fabTimer.current = null;
    }
  };
  const releaseFab = () => {
    clearFabTimer();
    setFabHeld(false);
  };
  const holdFab = () => {
    setFabHeld(true);
    clearFabTimer();
    // 兜底：松手信号真的不来（WebView 吞事件）时别让按钮一直留着。
    fabTimer.current = window.setTimeout(releaseFab, 10_000);
  };

  const turns = snapshot.turns;
  const view = useProcessView();
  const timing = useCollapseTiming();
  const folded = useFoldedReplies();
  const dense = view !== "detailed";
  const grouping = view === "concise";

  /** 用户手动开合过的轮：键是 turn id，值是「要不要展开」。自动逻辑不再改它。 */
  const [manual, setManual] = useState<Record<string, boolean>>({});
  const threadId = snapshot.meta.id;
  /** 上一次见到的最后一条用户消息 id：变了就说明「用户刚发了一条」，要强制回到底部。 */
  const lastUser = useRef<string | null>(null);

  // 换会话（快照换了）：清掉手动记录、复位跟随，并在绘制前贴到底。
  useLayoutEffect(() => {
    setManual({});
    follow.resume();
    setAtBottom(true);
    setUnseen(false);
    clearFabTimer();
    setFabHeld(false);
    lastUser.current = null;
    const el = scroller.current;
    if (el) follow.pin(el);
    // 只认 threadId：turns 变化不该重跑（那会反复贴底）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, follow]);

  const collapsed = useMemo(
    () => collapsedTurns(turns, { manual, deferTail: timing === "onNextSend" }),
    [turns, manual, timing],
  );
  const toggleTurn = useCallback((key: string, collapsedNow: boolean) => {
    // `manual` 记的是「用户要它展开吗」：点一下就是取反当前的收起态。
    setManual((prev) => ({ ...prev, [key]: collapsedNow }));
  }, []);

  // 每次提交后决定「视口该在哪」：自己刚发的一条无条件回到底、跟随中钉到底、
  // 不跟随则只记一个「有新内容」的点。写在 layout 阶段，长对话打开不会先闪中段再跳底。
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const items = turns[turns.length - 1]?.items ?? [];
    const tail = items[items.length - 1];
    const sentNow = tail?.type === "userMessage" && tail.id !== lastUser.current;
    if (tail?.type === "userMessage") lastUser.current = tail.id;
    if (sentNow) {
      follow.resume();
      follow.pin(el);
      setAtBottom(true);
      setUnseen(false);
      return;
    }
    if (follow.following) {
      follow.pin(el);
      setAtBottom(true);
      setUnseen(false);
      return;
    }
    setUnseen(true);
  }, [turns, follow]);

  // 内容变高（展开折叠块、图片加载完）也跟随贴底：只认条数变化的 effect 会漏掉这些。
  useFollowGrowth(
    scroller,
    content,
    () => follow.following,
    (el) => follow.pin(el),
  );

  useEffect(
    () => () => {
      clearFabTimer();
    },
    [],
  );

  /** 一次 scroll 事件 = 一次位置变化，按它结算跟随意图（归因见 `ScrollFollow.read`）。 */
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const { metrics, movedByReader } = follow.read(el);
    const following = follow.sample(metrics, movedByReader);
    setAtBottom(following);
    if (following) setUnseen(false);
  };

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    follow.resume();
    setAtBottom(true);
    setUnseen(false);
    // 不写 smooth：要跨过的可能是整段历史，而流式输出每帧都在长高会把动画打断成瞬移。
    // 先掐掉惯性再写（触屏上惯性期间写的 scrollTop 会被丢弃或被随后几帧覆盖）。
    withMomentumStopped(el, () => follow.pin(el));
  };

  return (
    <div className="relative min-h-0 flex-1">
      {/* `overflow-x-hidden` 不能省：只写 `overflow-y-auto` 时另一轴的 visible 会被算成
          auto，消息区就成了横向滚动容器——一条长路径 / 长文件名就能把整屏推出去。
          正文靠 `[overflow-wrap:anywhere]` 折行，代码块与表格各自是内部横向滚动容器。 */}
      <div
        ref={scroller}
        className="dsh-scroll dsh-chat-scroll h-full overflow-x-hidden overflow-y-auto"
        onScroll={onScroll}
      >
        {/* `min-w-0` 显式拦住「子元素按 min-content 撑开」，与上面的 overflow-x-hidden
            一起构成围栏。宽度与输入框共用 `--chat-content-width`，中轴才对得齐。 */}
        <div
          ref={content}
          className="mx-auto w-full min-w-0 max-w-[var(--chat-content-width,820px)] px-4 pb-3 pt-4 md:px-6 md:pt-6"
        >
          {turns.length === 0 && (
            <div className="py-16 text-center text-sm text-muted">
              {snapshot.meta.preview || "还没有消息，发一条消息开始。"}
            </div>
          )}
          {turns.map((turn, idx) => (
            <TurnView
              key={turn.id || idx}
              turn={turn}
              collapsed={collapsed[idx]}
              folded={folded}
              dense={dense}
              grouping={grouping}
              isTail={idx === turns.length - 1}
              onToggle={toggleTurn}
            />
          ))}

          {snapshot.plan && snapshot.plan.plan && snapshot.plan.plan.length > 0 && (
            <PlanChecklist plan={snapshot.plan.plan} explanation={snapshot.plan.explanation} />
          )}

          {snapshot.diff && (
            <details className="mt-4 rounded-xl border border-line bg-panel">
              <summary className="cursor-pointer px-3 py-2 text-xs text-muted">本轮累计 diff</summary>
              <pre className="mono thin-scroll max-h-80 overflow-x-auto px-3 pb-3 text-xs text-ink-2">
                {snapshot.diff}
              </pre>
            </details>
          )}

          {echoes && echoes.length > 0 && (
            <div className="mt-1">
              {echoes.map((e) => (
                <div key={e.localId} className="flex flex-col items-end my-2 opacity-85">
                  <div className="max-w-[85%] rounded-2xl bg-bubble px-4 py-2.5 text-[14px] text-ink whitespace-pre-wrap break-words border border-brand/25">
                    {e.text}
                  </div>
                  <div className="mt-0.5 pr-1 text-[11px] text-faint">
                    {e.placement === "steering" ? "已插话 · 当前步骤结束后生效…" : "发送中…"}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {(!atBottom || fabHeld) && (
        <div className="to-bottom-slot">
          <button
            type="button"
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
              holdFab();
              toBottom();
            }}
            onClick={() => {
              toBottom();
              releaseFab();
            }}
            aria-label={unseen ? "有新内容，回到底部" : "回到底部"}
            title="回到底部"
            // 只在「本来就是它该消失的那一态」里隐形：留着它的唯一理由就是接住这次点击。
            aria-hidden={(fabHeld && atBottom) || undefined}
            tabIndex={fabHeld && atBottom ? -1 : undefined}
            className={`pointer-events-auto relative flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-canvas/95 text-ink shadow-soft transition hover:bg-panel-strong ${
              fabHeld && atBottom ? "opacity-0" : ""
            }`}
          >
            <IconChevronDown size={16} />
            {unseen && (
              <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-brand" />
            )}
          </button>
        </div>
      )}
    </div>
  );
}

function PlanChecklist({
  plan,
  explanation,
}: {
  plan: Array<{ step: string; status: string }>;
  explanation?: string | null;
}) {
  return (
    <div className="my-2 rounded-xl border border-line bg-panel px-3 py-2.5">
      <div className="text-xs font-medium text-ink mb-1.5">执行清单（update_plan）</div>
      {explanation && <div className="text-xs text-muted mb-1.5">{explanation}</div>}
      <ul className="space-y-1">
        {plan.map((s, i) => (
          <li key={i} className="text-xs flex items-center gap-2">
            <span className="w-4 text-center">
              {s.status === "completed" ? "✓" : s.status === "inProgress" ? "▶" : "○"}
            </span>
            <span className={s.status === "completed" ? "text-muted line-through" : "text-ink"}>
              {s.step}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function TurnView({
  turn,
  collapsed,
  folded,
  dense,
  grouping,
  isTail,
  onToggle,
}: {
  turn: Turn;
  collapsed: boolean;
  folded: "all" | "final";
  dense: boolean;
  grouping: boolean;
  /** 是不是最后（正在跑）的那一轮：只有尾轮的 reasoning 才可能还在流式增长。 */
  isTail: boolean;
  onToggle: (key: string, collapsedNow: boolean) => void;
}) {
  const finished = turnFinished(turn);
  const outcome = turnOutcome(turn);
  const processItems = useMemo(() => turn.items.filter(isProcessItem), [turn.items]);
  // 「仅最终回答」：被收起的轮次只留最后一条回答，过渡正文随过程一起隐藏。
  const hiddenReplies = useMemo(
    () => (folded === "final" ? hiddenReplyIds(turn, collapsed) : null),
    [folded, turn, collapsed],
  );
  // 过渡正文 → 最终回答之间的分隔线（只在正常收尾、有最终回答时画）。
  const dividers = useMemo(
    () => replyDividerIds(turn, hiddenReplies ?? undefined, finished && outcome === "ok"),
    [turn, hiddenReplies, finished, outcome],
  );
  // 轮内按档位排行：简洁档把连续过程折成一行组头，标准 / 详细不分组。
  const rows = useMemo(
    () => buildProcessRows(turn.items, grouping),
    [turn.items, grouping],
  );

  // 「最终回答」的复制文本（整轮正文，口径见 `lib/process.replyCopyText`）：
  // 只有这一轮已经结束、且最后一条有正文的 agentMessage 才拿得到值；流式输出中途
  // 与过渡正文都不给复制入口。每轮至多一条，找到最后一条有正文的再问一次即可。
  const copy = useMemo(() => {
    if (!finished) return undefined;
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      const it = turn.items[i];
      if (it.type !== "agentMessage" || !agentMessageText(it).trim()) continue;
      const text = replyCopyText(turn, it, true);
      return text === undefined ? undefined : { id: it.id, text };
    }
    return undefined;
  }, [turn, finished]);
  const copyTargetId = copy?.id;
  const copyText = copy?.text;

  const changedFiles = useMemo(() => {
    const map = new Map<string, { adds: number; dels: number }>();
    for (const it of turn.items) {
      if (it.type !== "fileChange") continue;
      for (const c of fileChangeView(it)) {
        let adds = 0;
        let dels = 0;
        for (const line of c.diff.split("\n")) {
          if (line.startsWith("+") && !line.startsWith("+++")) adds++;
          if (line.startsWith("-") && !line.startsWith("---")) dels++;
        }
        const prev = map.get(c.path) ?? { adds: 0, dels: 0 };
        map.set(c.path, { adds: prev.adds + adds, dels: prev.dels + dels });
      }
    }
    return Array.from(map.entries());
  }, [turn.items]);

  const collapseRow = processItems.length > 0 && finished && (
    <TurnCollapse
      durationMs={turn.durationMs}
      outcome={outcome}
      // 没做完的轮收不起来（`collapsedTurns` 的第③条）：只剩「已停止 / 本轮失败」这句结论。
      collapsible={outcome === "ok"}
      open={!collapsed}
      onToggle={() => onToggle(turn.id, collapsed)}
    />
  );

  // 收起/展开那一行排在**用户消息下方**：放到轮首会跑到用户气泡上方，一进来只看见
  // 一行「已完成」还以为自己刚发的话被折没了。
  const head = rows[0];
  const headIsUser = head?.type === "item" && head.item.type === "userMessage";

  const renderRow = (entry: ProcessEntry) => {
    // 过程收起来了：整批跳过，只留正文（用户消息与 agentMessage）。
    if (collapsed && (entry.type === "process" || entry.type === "thinking" || isProcessItem(entry.item))) {
      return null;
    }
    // 「仅最终回答」：过渡正文与过程一起收起，展开时一起回来。
    if (entry.type === "item" && hiddenReplies?.has(entry.item.id)) return null;

    if (entry.type === "process") {
      return (
        <div key={entry.key} className="my-1">
          <ProcessGroup
            items={entry.items}
            // 组头写「正在…」还是「已…」：这一轮还没结束，且组里确有未完成的步骤。
            running={!finished && runningItem(entry.items) !== undefined}
          >
            {entry.items.map((it) => (
              <ItemCard
                key={it.id}
                item={it}
                dense={dense}
                streaming={isTail && !finished && it.type === "reasoning"}
              />
            ))}
          </ProcessGroup>
        </div>
      );
    }
    if (entry.type === "thinking") {
      return (
        <div key={entry.key} className="my-1">
          <ItemCard
            item={{ ...entry.items[0], raw: mergedReasoningRaw(entry.items) }}
            dense={dense}
            streaming={isTail && !finished}
          />
        </div>
      );
    }
    const item = entry.item;
    if (item.type === "userMessage") {
      return (
        <div key={entry.key} data-item-id={item.id}>
          <ItemCard item={item} dense={dense} />
        </div>
      );
    }
    const isReply = item.type === "agentMessage";
    const divider = isReply && dividers.has(item.id);
    return (
      <div
        key={entry.key}
        data-item-id={item.id}
        className={
          divider ? "border-t border-brand/50 pt-3 mt-3" : isReply ? "" : dense ? "mt-1" : "mt-2"
        }
      >
        <ItemCard
          item={item}
          dense={dense}
          streaming={isTail && !finished && item.type === "reasoning"}
          copyText={item.id === copyTargetId ? copyText : undefined}
        />
      </div>
    );
  };

  const body = rows.map(renderRow);

  return (
    <div className="mb-5">
      {/* 收起/展开那一行排在用户消息之后：放到轮首会跑到用户气泡上方。 */}
      {headIsUser ? (
        <>
          {body[0]}
          {collapseRow}
          {body.slice(1)}
        </>
      ) : (
        <>
          {collapseRow}
          {body}
        </>
      )}

      {changedFiles.length > 0 && (
        <div className="mt-2 rounded-lg border border-line bg-panel px-3 py-2 text-xs">
          <span className="text-muted">本轮修改 {changedFiles.length} 个文件：</span>
          {changedFiles.map(([p, c]) => (
            <div key={p} className="mt-1 flex items-center justify-between">
              <span className="mono text-ink-2 truncate">{p}</span>
              <span className="ml-2 shrink-0">
                <span className="text-ok">+{c.adds}</span>{" "}
                <span className="text-danger">-{c.dels}</span>
              </span>
            </div>
          ))}
        </div>
      )}

      {turn.error && (
        <div className="mt-2 text-xs text-danger bg-danger/5 border border-danger/30 rounded-lg px-3 py-2 break-all">
          {formatError(turn.error)}
        </div>
      )}

      {/* 有过程的轮已经由 `TurnCollapse` 那一行写着「已停止」，这里只在没有过程
          （纯问答被中断）时补一句，免得同一件事说两遍。 */}
      {turn.status === "interrupted" && processItems.length === 0 && (
        <div className="mt-2 text-xs text-muted">已中断</div>
      )}
      {!finished && processItems.length === 0 && (
        <div className="text-xs text-muted mt-2">正在思考…</div>
      )}
    </div>
  );
}

/** 连续 reasoning 合成一行时，把各块的 summary / content 拼成一份 raw。 */
function mergedReasoningRaw(items: Turn["items"]): Record<string, unknown> {
  const summary: string[] = [];
  const content: string[] = [];
  for (const it of items) {
    if (Array.isArray(it.raw.summary)) summary.push(...(it.raw.summary as string[]));
    if (Array.isArray(it.raw.content)) content.push(...(it.raw.content as string[]));
  }
  return { ...items[0].raw, summary, content };
}

function formatError(raw: string): string {
  try {
    const obj = JSON.parse(raw) as { message?: string };
    return obj.message || raw;
  } catch {
    return raw;
  }
}
