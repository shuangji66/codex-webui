import { useState, type ReactNode } from "react";
import type { Item } from "../../transport/types";
import { IconChevronRight } from "../common/Icons";
import { dominantCategory, groupTitle, type ToolCategory } from "../../lib/process";
import { stepIcon } from "./StepIcon";
import type { StepKind } from "../../lib/steps";

/** 组头图标：取组里占主导的那一类步骤（与卡片同一份图标映射，见 `stepIcon`）。 */
const CATEGORY_STEP_KIND: Record<ToolCategory, StepKind> = {
  commands: "command",
  edit: "edit",
  read: "read",
  webSearch: "web",
  tools: "tool",
  plan: "plan",
  review: "review",
  context: "context",
  wait: "wait",
  hook: "hook",
  imageGen: "imageGen",
  subagents: "subagents",
  analysis: "thinking",
};

/**
 * 过程组：同一轮内连续出现的思考与工具调用折成一行（「简洁」档专用）。
 *
 * **这里只负责组级开合，不再管收起时机**：整轮过程什么时候收进轮首那一行，由
 * `MessageList` 的轮级收起按「收起时机」统一决定（见 `lib/viewMode`）。
 * 两层折叠各管一件事：组级只决定「组内细节折不折」。
 *
 * 组默认收起，点一下看每一步。
 * 组头按 `running` 两套文案（见 `lib/process.groupTitle`）：进行中写「正在… + 摘要」，
 * 已结束写「已读取文件并执行了命令」。
 */
export function ProcessGroup({
  items,
  running = false,
  locale = "zh",
  children,
}: {
  items: Item[];
  /** 这一组此刻还在跑（这一轮还没结束，且组里有工具没拿到结果）。 */
  running?: boolean;
  locale?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const title = groupTitle(items, running ? "running" : "done", locale);
  const icon = stepIcon(CATEGORY_STEP_KIND[dominantCategory(items)] ?? "thinking", 12);

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-muted hover:bg-panel-strong/60 hover:text-ink"
      >
        <IconChevronRight
          size={12}
          className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
        />
        <span className="shrink-0">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-ink-2">{title}</span>
      </button>
      {open && (
        <div className="px-1 pb-1">
          <div className="space-y-1">{children}</div>
        </div>
      )}
    </div>
  );
}

/**
 * 一轮的过程收起来之后，轮首那一行（「已完成，用时 2 分 37 秒 ⌄」）。
 *
 * **收起是轮级的**：整轮的思考与工具调用一起消失，只留正文输出；点这一行才把过程
 * 按当前档位还原回原来的位置。
 *
 * 只有**已经结束**的轮才挂这一行：正在跑的轮必须看得见步骤。
 * 「结束」不等于「做完了」（`outcome`）：被中断 / 出错的轮写「已停止 / 本轮失败」，
 * 且**不报用时**——那个数只描述「跑了多久然后被打断」，挂在「已完成」后面读起来像
 * 完成耗时。没做完的轮**收不起来**（`collapsible=false`）：这一行仍然画出来（它是
 * 这一轮的结局），但不再是按钮、没有箭头。
 */
export function TurnCollapse({
  durationMs,
  outcome = "ok",
  collapsible = true,
  open,
  onToggle,
}: {
  durationMs?: number;
  outcome?: "ok" | "stopped" | "failed";
  collapsible?: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const elapsed = durationMs === undefined || outcome !== "ok" ? "" : formatElapsed(durationMs);
  const label =
    outcome === "stopped"
      ? "已停止"
      : outcome === "failed"
        ? "本轮失败"
        : elapsed
          ? `已完成，用时 ${elapsed}`
          : "已完成";
  const text = <span className="shrink-0">{label}</span>;

  return (
    <div className="my-1.5 border-b border-brand/50">
      {collapsible ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="flex w-full items-center gap-1 py-1.5 text-left text-xs text-muted hover:text-ink"
        >
          {text}
          {/* 收起＝朝右（「这里还有东西」），展开＝朝下。 */}
          <IconChevronRight
            size={13}
            className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
          />
        </button>
      ) : (
        <div className="flex w-full items-center gap-1 py-1.5 text-xs text-muted">{text}</div>
      )}
    </div>
  );
}

/** 耗时的人话写法（中文口语：2 分 37 秒 / 1 小时 5 分）。 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时 ${minutes % 60} 分`;
}
