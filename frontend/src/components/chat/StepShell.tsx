// 过程步骤的卡片外壳（对齐 ccweb 的 `ToolShell` 与 DSH 的 `ToolRow`）。
//
// 所有过程步骤（命令 / 文件修改 / MCP 调用 / 网页搜索 / 等待…）共用这一套外壳，
// 各自的正文由调用方作为 children 传入：这样「紧凑行展开」与「详细卡片」不会出现
// 两套标题行、两套状态词，也不会出现某个类型忘了画状态。
//
// 两档外观：
//   - `dense`（简洁 / 标准档）：一行「箭头 + 图标 + 步骤名 + 摘要」，点开才看正文；
//     状态**只在非完成态显示**（一屏十几行每行都挂一个「完成」是噪音，对齐 ccweb）；
//   - 非 dense（详细档）：圆角卡片 + 标题行（图标 + 步骤名 + 摘要 + 状态胶囊），
//     正文默认铺开。
//
// 步骤名 / 摘要 / 状态一律来自 `lib/steps`（`stepTitle` / `stepSummary` / `stepStatus`），
// 组件不自己拼文案。
import { useState, type ReactNode } from "react";
import type { Item } from "../../transport/types";
import { stepStatus, type StepStatus } from "../../lib/steps";
import { IconChevronRight } from "../common/Icons";

/** 状态色（tone → 文字色）。紧凑行与详细档胶囊共用一份。 */
const TONE_TEXT: Record<StepStatus["tone"], string> = {
  run: "text-brand",
  fail: "text-danger",
  warn: "text-warn",
  ok: "text-muted",
  off: "text-muted",
};

export function StepShell({
  item,
  icon,
  title,
  summary,
  /** 标题旁的附加信息（后台徽章、增删行数…）：紧凑行里跟在摘要后面，详细档在状态前。 */
  meta,
  /** 正文。没有正文时整行不可展开（不画箭头）。 */
  children,
  dense = false,
  /** 覆盖默认展开态：紧凑行默认收起、详细档默认展开。 */
  defaultOpen,
  /** 详情档状态胶囊文案覆盖（子代理有自己的状态机）。 */
  status,
}: {
  item: Item;
  icon: ReactNode;
  title: string;
  summary?: string;
  meta?: ReactNode;
  children?: ReactNode;
  dense?: boolean;
  defaultOpen?: boolean;
  status?: StepStatus;
}) {
  const badge = status ?? stepStatus(item);
  const expandable = children != null;
  const [open, setOpen] = useState(defaultOpen ?? !dense);

  // 摘要与步骤名说的是同一件事时不再重复一遍（`调用 MCP 工具 · fs / read` 除外）。
  const subtitle = summary && summary !== title ? summary : "";

  if (dense) {
    const body = (
      <>
        {expandable && (
          <IconChevronRight
            size={12}
            className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
          />
        )}
        <span className={`shrink-0 ${badge.tone === "fail" ? "text-danger" : "text-muted"}`}>
          {icon}
        </span>
        <span
          className={`shrink-0 truncate text-xs font-medium ${
            badge.tone === "fail" ? "text-danger" : "text-ink-2"
          }`}
        >
          {title}
        </span>
        {subtitle && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{subtitle}</span>
        )}
        {meta}
        {/* 紧凑行只写非完成态：异常（进行中 / 失败 / 已中断）才需要被看见。 */}
        {badge.tone !== "ok" && badge.tone !== "off" && (
          <span className={`ml-auto shrink-0 text-[11px] ${TONE_TEXT[badge.tone]}`}>{badge.label}</span>
        )}
      </>
    );
    return (
      <div>
        {expandable ? (
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs hover:bg-panel-strong/60"
          >
            {body}
          </button>
        ) : (
          <div className="flex w-full items-center gap-1.5 px-1.5 py-1 text-xs">{body}</div>
        )}
        {expandable && open && <div className="px-2 pb-1.5 pt-1">{children}</div>}
      </div>
    );
  }

  return (
    <div className="my-2 overflow-hidden rounded-xl border border-line bg-panel">
      <div className="flex items-center gap-2 border-b border-line bg-panel/60 px-3 py-2">
        <span className={`shrink-0 ${badge.tone === "fail" ? "text-danger" : "text-muted"}`}>{icon}</span>
        <span className={`min-w-0 shrink-0 truncate text-xs font-medium ${badge.tone === "fail" ? "text-danger" : "text-ink"}`}>
          {title}
        </span>
        {subtitle && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">{subtitle}</span>
        )}
        {meta}
        <span
          className={`ml-auto shrink-0 rounded-full px-2 py-0.5 text-[10px] ${
            badge.tone === "ok" ? "bg-panel-strong text-muted" : `${TONE_TEXT[badge.tone]} bg-panel-strong`
          }`}
        >
          {badge.label}
        </span>
      </div>
      {/* 详细档正文默认铺开、也没有折叠入口（对齐 ccweb 的 ToolShell）：卡片本身就是
          展开态，再挂一个「点了才看」等于多一次点击。 */}
      {expandable && <div>{children}</div>}
    </div>
  );
}
