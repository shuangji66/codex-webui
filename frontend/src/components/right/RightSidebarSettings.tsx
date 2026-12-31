// 右侧栏设置：开始页的第二层（顶部返回键回到开始页）。

import { Switch } from "../common/Switch";
import { IconChevronLeft } from "../common/Icons";
import { usePreviewWrap, setPreviewWrap } from "../../lib/previewWrap";

export function RightSidebarSettings({ onBack }: { onBack: () => void }) {
  const wrap = usePreviewWrap();
  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      <div className="flex h-[42px] shrink-0 items-center gap-1 border-b border-line px-2">
        <button
          type="button"
          onClick={onBack}
          className="rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink"
          aria-label="返回开始页"
          title="返回开始页"
        >
          <IconChevronLeft size={15} />
        </button>
        <h3 className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink">右侧栏设置</h3>
      </div>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <p className="text-[11px] leading-relaxed text-muted">
          这里先占位：与右侧栏相关的本机偏好，后端设置项后续接入。
        </p>

        <div className="mt-3 space-y-2">
          <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-canvas px-3 py-2">
            <div className="min-w-0">
              <div className="text-[12px] font-medium text-ink">代码自动换行</div>
              <div className="text-[10.5px] leading-relaxed text-muted">
                文件预览与 Git diff 的长行按面板宽度折行。
              </div>
            </div>
            <Switch checked={wrap} onChange={(v) => setPreviewWrap(v)} label="代码自动换行" />
          </div>
        </div>

        <p className="mt-4 text-[10.5px] leading-relaxed text-faint">
          提示：标签页与终端按对话各存一份，刷新页面后会恢复；关闭终端标签不会结束服务端进程，可在开始页的「终端会话」里重新进入。
        </p>
      </div>
    </div>
  );
}
