// 右侧栏设置占位页：只放与右侧栏直接相关的本机偏好，后端设置项待后续接入。

import { Switch } from "../common/Switch";
import { usePreviewWrap, setPreviewWrap } from "../../lib/previewWrap";
import { useSidebarCollapsed } from "../../lib/sidebarCollapsed";

export function RightSidebarSettings() {
  const wrap = usePreviewWrap();
  const collapsed = useSidebarCollapsed();
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto p-3 thin-scroll">
      <h3 className="text-[12.5px] font-semibold text-ink">右侧栏设置</h3>
      <p className="mt-1 text-[11px] leading-relaxed text-muted">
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

        <div className="flex items-center justify-between gap-3 rounded-xl border border-line bg-canvas px-3 py-2">
          <div className="min-w-0">
            <div className="text-[12px] font-medium text-ink">左侧栏收起</div>
            <div className="text-[10.5px] leading-relaxed text-muted">
              收起左侧会话栏，给主区与右侧栏更多空间。
            </div>
          </div>
          <span className="text-[11px] text-faint">{collapsed ? "已收起" : "展开"}</span>
        </div>
      </div>

      <p className="mt-4 text-[10.5px] leading-relaxed text-faint">
        提示：标签页与终端按对话各存一份，刷新页面后会恢复；关闭终端标签不会结束服务端进程，可点「重启终端」显式重开。
      </p>
    </div>
  );
}
