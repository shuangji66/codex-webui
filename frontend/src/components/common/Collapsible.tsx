import { useState, type ReactNode } from "react";
import { IconChevronRight } from "./Icons";

/**
 * 通用折叠块：思考过程与工具行共用，保证默认收起、只显示一行摘要。
 *
 * 两档外观（对齐 ccweb 的 `common/Collapsible`）：
 *   - `dense`（简洁 / 标准档）：无边框，压成一行（图标 + 标题 + 摘要），点开才看内容；
 *   - 非 dense（详细档）：圆角卡片 + 边框，标题行下面直接铺正文。
 *
 * 摘要那一格是**单行 `truncate`**：思考的首行、工具命令都是长文本，折行会把一行
 * 变成三四行，整轮过程的节奏就散了。溢出的处理交给 CSS，不读几何（读 `scrollWidth`
 * 是强制同步布局，会把触摸滚动的帧挤掉）。
 */
export function Collapsible({
  title,
  defaultOpen = false,
  summary,
  children,
  tone = "neutral",
  icon,
  actions,
  dense = false,
}: {
  title: string;
  defaultOpen?: boolean;
  summary?: string;
  children: ReactNode;
  tone?: "neutral" | "muted";
  icon?: ReactNode;
  actions?: ReactNode;
  dense?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  const summaryCell = summary ? (
    <span className="ml-auto min-w-0 truncate pl-2 text-[11px] font-normal text-faint">{summary}</span>
  ) : null;

  if (dense) {
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-muted hover:bg-panel-strong/60 hover:text-ink"
        >
          <IconChevronRight
            size={12}
            className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`}
          />
          {icon && <span className="shrink-0">{icon}</span>}
          <span className="shrink-0 truncate">{title}</span>
          {summaryCell}
        </button>
        {open && <div className="px-2 pb-1.5 pt-1">{children}</div>}
      </div>
    );
  }

  return (
    <div
      className={`overflow-hidden rounded-xl border border-line ${
        tone === "muted" ? "bg-panel/60" : "bg-canvas"
      }`}
    >
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-xs font-medium text-muted hover:bg-panel-strong/60 hover:text-ink"
        >
          <IconChevronRight
            size={13}
            className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}
          />
          {icon && <span className="shrink-0">{icon}</span>}
          <span className="shrink-0 truncate">{title}</span>
          {summaryCell}
        </button>
        {actions && <span className="shrink-0 pr-3">{actions}</span>}
      </div>
      {open && <div className="border-t border-line px-3 py-2.5">{children}</div>}
    </div>
  );
}
