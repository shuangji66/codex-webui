// 模型提问卡（codex 的 item/tool/requestUserInput）。
//
// 与审批面板的区别（别混用）：
//   - 它不是「批准某个动作」，而是模型在任务中途问人：标题写「模型提问」，不写「需要授权」；
//   - 回包是 `{answers: {<题目 id>: {answers: [文本]}}}`（见 lib/askQuestion）；
//   - 每题单选：一个选项，或一段自由文本；「这题不答」= 提交时不写进 answers，
//     codex 收到空答案会按自己的判断继续（没有占位文本这回事，别照搬 ccweb 的 ASK_SKIP_*）。
//
// 交互约定（对齐 ccweb）：
//   - 每题一份草稿，翻页不丢，每次改动落 localStorage（切会话 / 刷新不丢）；
//   - 下一页 / 上一页随时可翻，只有「提交」做完整性自检（未答的题会跳过去并提示）；
//   - 推荐项只显示徽章、**不预选**（codex 的 TUI 会预选第一个，这里不跟着做：预选会让人
//     以为「已经答了」）；
//   - 收起成一行标题后**离开浮层、进文档流**（收起就是为了先读上面那段话，留在浮层里
//     照样把正文盖住）。
import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { approvalKey, type PendingApproval } from "../../transport/types";
import {
  buildAskAnswers,
  emptyAskDrafts,
  firstUnanswered,
  isDraftAnswered,
  parseAskQuestions,
  type AskDraft,
  type AskQuestion,
} from "../../lib/askQuestion";
import { clearAskProgress, loadAskProgress, saveAskProgress } from "../../lib/askDrafts";
import { useTouchLayout } from "../../lib/touchLayout";
import { IconAlert, IconChat, IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp } from "../common/Icons";
import { Button } from "../common/Button";
import { Markdown } from "./Markdown";

interface Props {
  approval: PendingApproval;
  onResolve: (requestId: string, result: unknown) => Promise<void> | void;
  /** 收起态由外层持有（`PendingDock`）：收起后卡片要进文档流，只有布局的拥有者能决定。 */
  collapsed?: boolean;
  onToggleCollapsed?: (collapsed: boolean) => void;
}

/** 解析不出题目（老版本 / 载荷坏了）就返回 null，由调用方回落到通用审批面板。 */
export function AskPanel({ approval, onResolve, collapsed: collapsedProp, onToggleCollapsed }: Props) {
  const questions = useMemo(() => parseAskQuestions(approval.params), [approval.params]);
  if (questions.length === 0) return null;
  return (
    <AskCard
      approval={approval}
      questions={questions}
      onResolve={onResolve}
      collapsed={collapsedProp}
      onToggleCollapsed={onToggleCollapsed}
    />
  );
}

function AskCard({
  approval,
  questions,
  onResolve,
  collapsed: collapsedProp,
  onToggleCollapsed,
}: Props & { questions: AskQuestion[] }) {
  const requestId = approvalKey(approval.requestId);
  const touch = useTouchLayout();
  const [progress, setProgress] = useState(() => {
    const saved = loadAskProgress(requestId, questions);
    return saved ?? { index: 0, drafts: emptyAskDrafts(questions) };
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 受控优先（外层要把收起态的卡片挪进文档流）；没有受控时自己管。
  const [ownCollapsed, setOwnCollapsed] = useState(false);
  const collapsed = collapsedProp ?? ownCollapsed;
  const setCollapsed = (next: boolean) => {
    if (onToggleCollapsed) onToggleCollapsed(next);
    else setOwnCollapsed(next);
  };

  const { index, drafts } = progress;
  const last = questions.length - 1;
  const question = questions[index];
  const draft: AskDraft = drafts[question.id] ?? { selected: "", custom: "", skipped: false };
  const answered = questions.filter((q) => isDraftAnswered(drafts[q.id])).length;

  // 每次改动立刻落盘（localStorage 同步写）：切对话 / 刷新都不丢。
  useEffect(() => {
    saveAskProgress(requestId, index, drafts);
  }, [requestId, index, drafts]);

  const go = (next: number) => {
    setError(null);
    setProgress((p) => ({ ...p, index: Math.min(Math.max(0, next), last) }));
  };

  const patch = (update: (cur: AskDraft) => AskDraft, nextIndex = index) => {
    setError(null);
    setProgress((p) => ({
      index: nextIndex,
      drafts: { ...p.drafts, [question.id]: update(p.drafts[question.id] ?? { selected: "", custom: "", skipped: false }) },
    }));
  };

  const choose = (label: string) => {
    // 单选：选中即答完，顺手翻到下一题（最后一题停在原地，由「提交」收尾）。
    patch(() => ({ selected: label, custom: "", skipped: false }), index < last ? index + 1 : index);
  };

  const writeCustom = (value: string) => {
    // 自由回答与选项互斥（codex 的单选语义：选项 or 自由文本）。
    patch((cur) => ({ ...cur, selected: value.trim() === "" ? cur.selected : "", custom: value, skipped: false }));
  };

  const submit = async () => {
    const missing = firstUnanswered(questions, drafts);
    if (missing >= 0) {
      setProgress((p) => ({ ...p, index: missing }));
      setError(`第 ${missing + 1} 题还没有回答`);
      return;
    }
    setBusy(true);
    try {
      await onResolve(requestId, buildAskAnswers(questions, drafts));
      // 提交成功后这份草稿就没用了（卡片会被卸载）。
      clearAskProgress(requestId);
    } finally {
      setBusy(false);
    }
  };

  const continueFlow = () => {
    if (index < last) go(index + 1);
    else void submit();
  };

  const onCustomKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    // IME 组合期按 Enter 是在确认候选，不能当成「下一题」。
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    continueFlow();
  };

  // 逐题跳过：只影响这一题。整批放弃走输入框的「停止」（中断整轮）。
  const toggleSkip = () => {
    if (draft.skipped) {
      patch((cur) => ({ ...cur, skipped: false }));
      return;
    }
    patch(() => ({ selected: "", custom: "", skipped: true }), index < last ? index + 1 : index);
  };

  const checked = draft.selected !== "" && draft.custom.trim() === "";

  return (
    <div
      role="dialog"
      aria-label="模型提问"
      // 浮层卡片不用 shadow-soft（28px 外扩阴影会在圆角外留方角），用 shadow-sm。
      className="flex max-h-[60dvh] flex-col overflow-hidden rounded-2xl border border-brand/30 bg-panel shadow-sm"
    >
      <div className={`flex shrink-0 items-center gap-2 px-3.5 pt-3 ${collapsed ? "pb-3" : ""} text-[13px] font-semibold text-ink`}>
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
          <IconChat size={15} />
        </span>
        <span className="shrink-0">模型提问</span>
        {question.header && (
          <span className="min-w-0 truncate rounded-full bg-panel-strong px-2 py-0.5 text-[10px] font-normal text-muted">
            {question.header}
          </span>
        )}
        <span className="ml-auto shrink-0 text-[11px] font-normal text-muted">
          {index + 1} / {questions.length}
        </span>
        {/* 收起只改渲染，不碰 progress：页码、已选答案、自由回答都还在。 */}
        <button
          type="button"
          onClick={() => setCollapsed(!collapsed)}
          aria-expanded={!collapsed}
          aria-label={collapsed ? "展开提问" : "收起提问"}
          title={collapsed ? "展开提问" : "收起提问，先看对话"}
          className="-mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-panel-strong hover:text-ink"
        >
          {collapsed ? <IconChevronUp size={15} /> : <IconChevronDown size={15} />}
        </button>
      </div>

      {collapsed ? null : (
        <>
          <div className="dsh-scroll min-h-0 flex-1 overflow-y-auto pb-2">
            <div className="md px-3.5 pt-2 text-[12.5px] leading-relaxed text-ink">
              <Markdown text={question.question} />
            </div>

            <div className="px-3.5 pt-2">
              {question.options.length > 0 ? (
                <div role="radiogroup" aria-label={question.question} className="space-y-1.5">
                  {question.options.map((option, optionIndex) => {
                    const on = checked && draft.selected === option.label;
                    return (
                      <button
                        key={`${optionIndex}-${option.label}`}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        onClick={() => choose(option.label)}
                        className={`flex w-full items-start gap-2 rounded-xl border px-2.5 py-2 text-left transition ${
                          on ? "border-brand bg-brand-soft" : "border-line hover:bg-panel-strong/60"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border text-white ${
                            on ? "border-brand bg-brand" : "border-line-strong bg-canvas"
                          }`}
                        >
                          {on && <IconCheck size={11} />}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-1.5 text-[12px] font-medium text-ink">
                            <span className="break-words">{option.display}</span>
                            {option.recommended && (
                              <span className="rounded-full bg-brand-soft px-1.5 py-0.5 text-[9.5px] font-normal text-brand">
                                推荐
                              </span>
                            )}
                          </span>
                          {option.description && (
                            <span className="mt-0.5 block text-[11px] leading-relaxed text-muted">
                              {option.description}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-[11.5px] text-muted">这题没有给出选项，直接写下你的回答。</p>
              )}

              <label className="mt-2 block">
                <span className="sr-only">自由回答</span>
                {question.isSecret ? (
                  <input
                    type="password"
                    value={draft.custom}
                    onChange={(e) => writeCustom(e.target.value)}
                    onKeyDown={onCustomKeyDown}
                    autoFocus={question.options.length === 0}
                    placeholder="输入你的回答…"
                    className="w-full rounded-xl border border-line bg-canvas px-2.5 py-2 text-[12px] leading-relaxed text-ink outline-none placeholder:text-faint focus:border-brand/60"
                  />
                ) : (
                  <textarea
                    value={draft.custom}
                    onChange={(e) => writeCustom(e.target.value)}
                    onKeyDown={onCustomKeyDown}
                    autoFocus={question.options.length === 0}
                    rows={2}
                    placeholder={
                      question.options.length > 0 ? "或者自己写一个回答…" : "输入你的回答…"
                    }
                    className="w-full resize-y rounded-xl border border-line bg-canvas px-2.5 py-2 text-[12px] leading-relaxed text-ink outline-none placeholder:text-faint focus:border-brand/60"
                  />
                )}
              </label>

              {draft.skipped && (
                <p className="mt-1.5 text-[10.5px] leading-relaxed text-warn">
                  已跳过这题：提交时不会带上它，模型会按自己的判断继续。
                </p>
              )}
              {!touch && (
                <p className="pb-1 pt-1 text-[10px] text-faint">
                  Enter 下一题 / 提交，Shift+Enter 换行
                </p>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line bg-panel px-3.5 py-3">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="上一题"
                disabled={index === 0}
                onClick={() => go(index - 1)}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-panel-strong disabled:opacity-30"
              >
                <IconChevronLeft size={15} />
              </button>
              <button
                type="button"
                aria-label="下一题"
                disabled={index === last}
                onClick={() => go(index + 1)}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-muted hover:bg-panel-strong disabled:opacity-30"
              >
                <IconChevronRight size={15} />
              </button>
              <span className="ml-1 text-[10.5px] text-faint">
                {answered}/{questions.length} 已答
              </span>
            </div>

            {error && (
              <span role="status" className="flex min-w-0 items-center gap-1 text-[11px] text-danger">
                <IconAlert size={12} className="shrink-0" />
                <span className="truncate">{error}</span>
              </span>
            )}

            <Button
              size="sm"
              variant={draft.skipped ? "secondary" : "ghost"}
              className="ml-auto"
              aria-pressed={draft.skipped}
              title="只跳过这一题：提交时不带它，模型会按自己的判断继续"
              onClick={toggleSkip}
            >
              {draft.skipped ? "已跳过这题" : "这题不答"}
            </Button>
            <Button size="sm" variant="primary" disabled={busy} onClick={continueFlow}>
              {index === last ? "提交回答" : "下一题"}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
