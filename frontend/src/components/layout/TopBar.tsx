import { useMemo } from "react";
import { useAppStore } from "../../store/useAppStore";
import { IconClose, IconPanel } from "../common/Icons";
import { BackgroundTerminalsButton } from "./BackgroundTerminalsButton";
import { SubagentButton } from "./SubagentButton";

// TopBar 对齐 ccweb：56px 高、bg-canvas（与主区同色，只画底边线）、左侧标题、右侧图标按钮。
//
// 权限档位不再在标题旁重复显示：输入框工具条里已经有权限菜单（图标 + 名字），
// 页头再挂一颗同名的胶囊只是同一件事写两遍（对齐 ccweb：页头没有权限胶囊）。
//
// 侧栏的收起/展开开关只在左侧栏自己的品牌行里（对齐 ccweb）：桌面收起后侧栏变成
// 64px 图标栏，点品牌 Mark 展开；页头再摆一颗同一个图标只会让人分不清。移动端
// 抽屉入口（md:hidden）保留。
//
// 功能区整页（模型 / MCP / 技能 / Hooks）打开时右侧换成一枚「关闭功能页」：
// 右侧栏在这些页里本来就不显示（见 App 的 columns 计算），留一颗开关只会点了没反应；
// 关闭即回到对话（对齐 ccweb 的 PageShell onClose → setView(null)）。
export function TopBar({ onOpenMobileSidebar }: { onOpenMobileSidebar: () => void }) {
  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const byThread = useAppStore((s) => s.byThread);
  const rightOpen = useAppStore((s) => s.rightOpen);
  const toggleRight = useAppStore((s) => s.toggleRight);
  const view = useAppStore((s) => s.view);
  const setView = useAppStore((s) => s.setView);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const feature = view !== "chat";
  const threadId = conv?.threadId ?? null;
  // 当前会话的全部 item：子智能体入口从消息流里收集（不需要额外接口）。
  const items = useMemo(
    () => (threadId ? (byThread[threadId]?.snapshot?.turns ?? []).flatMap((t) => t.items) : []),
    [threadId, byThread],
  );

  const title =
    view !== "chat"
      ? viewTitle(view)
      : conv
        ? conv.title || "新对话"
        : "新对话";

  return (
    <header className="flex h-14 shrink-0 items-center justify-between border-b border-line bg-canvas px-3 md:px-4 pointer-coarse:h-15">
      <div className="flex min-w-0 items-center gap-2">
        {/* 只有移动端的抽屉入口：桌面收起侧栏的开关在侧栏自己的品牌行里 */}
        <button
          type="button"
          onClick={onOpenMobileSidebar}
          aria-label="打开侧栏"
          className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink md:hidden pointer-coarse:p-2"
        >
          <IconPanel size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
        </button>

        <h1 className="truncate text-[14px] font-medium text-ink pointer-coarse:text-[15px]">{title}</h1>
      </div>

      <div className="flex items-center gap-1">
        {/* 子智能体 / 后台命令两个入口只在对话页显示（功能页没有会话上下文）。 */}
        {!feature && <SubagentButton items={items} />}
        {!feature && <BackgroundTerminalsButton threadId={threadId} />}
        {feature ? (
          <button
            type="button"
            onClick={() => setView("chat")}
            title="回到对话"
            aria-label="关闭功能页"
            className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:p-2"
          >
            <IconClose size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => toggleRight()}
            title="右侧工作区面板"
            aria-label={rightOpen ? "收起右侧栏" : "打开右侧栏"}
            aria-pressed={rightOpen}
            className={`rounded-lg p-1.5 pointer-coarse:p-2 ${
              rightOpen
                ? "bg-panel-strong text-ink"
                : "text-muted hover:bg-black/5 hover:text-ink"
            }`}
          >
            <IconPanel size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
          </button>
        )}
      </div>
    </header>
  );
}

function viewTitle(view: string): string {
  switch (view) {
    case "models":
      return "模型";
    case "mcp":
      return "MCP 服务器";
    case "skills":
      return "技能中心";
    case "hooks":
      return "Hooks";
    case "usage":
      return "用量";
    case "history":
      return "历史记录";
    default:
      return "Codex";
  }
}
