// 「自动换行」开关：文件预览的源码行与 Git 面板的 diff 共用这一颗。
import { IconWrap } from "./Icons";

export function WrapToggle({ wrap, onToggle }: { wrap: boolean; onToggle: () => void }) {
  const label = wrap ? "关闭自动换行" : "开启自动换行";
  return (
    <button
      type="button"
      onClick={onToggle}
      className={`rounded-md p-1.5 hover:bg-black/5 ${wrap ? "text-brand" : "text-muted hover:text-ink"}`}
      aria-label={label}
      aria-pressed={wrap}
      title={label}
    >
      <IconWrap size={14} />
    </button>
  );
}
