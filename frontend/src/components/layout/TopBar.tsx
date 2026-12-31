import { useAppStore } from "../../store/useAppStore";
import { IconPanel } from "../common/Icons";

// TopBar 对齐 ccweb：56px 高、bg-canvas（与主区同色，只画底边线）、左侧标题 + 模式胶囊、右侧图标按钮。
//
// 侧栏的收起/展开开关只在左侧栏自己的品牌行里（对齐 ccweb）：桌面收起后侧栏变成
// 64px 图标栏，点品牌 Mark 展开；页头再摆一颗同一个图标只会让人分不清。移动端
// 抽屉入口（md:hidden）保留。
export function TopBar({ onOpenMobileSidebar }: { onOpenMobileSidebar: () => void }) {
  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const byThread = useAppStore((s) => s.byThread);
  const rightOpen = useAppStore((s) => s.rightOpen);
  const toggleRight = useAppStore((s) => s.toggleRight);
  const view = useAppStore((s) => s.view);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const snap = conv?.threadId ? byThread[conv.threadId]?.snapshot : null;

  const title =
    view !== "chat"
      ? viewTitle(view)
      : conv
        ? conv.title || "新对话"
        : "新对话";

  return (
    <header className="flex h-14 shrink-0 items-center justify-between border-b border-line bg-canvas px-3 md:px-4">
      <div className="flex min-w-0 items-center gap-2">
        {/* 只有移动端的抽屉入口：桌面收起侧栏的开关在侧栏自己的品牌行里 */}
        <button
          type="button"
          onClick={onOpenMobileSidebar}
          aria-label="打开侧栏"
          className="rounded-lg p-1.5 text-muted hover:bg-black/5 hover:text-ink md:hidden"
        >
          <IconPanel size={17} />
        </button>

        <h1 className="truncate text-[14px] font-medium text-ink">{title}</h1>

        {view === "chat" && conv && (
          <div className="hidden items-center gap-1.5 md:flex">
            <span className="rounded-full bg-panel px-2 py-0.5 text-[10.5px] text-muted">
              {sandboxLabel(snap?.meta.sandbox || conv.sandbox)}
            </span>
            {(conv.collaborationMode === "plan" || snap?.meta.collaborationMode === "plan") && (
              <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[10.5px] font-medium text-brand">
                Plan 模式
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => toggleRight()}
          title="右侧工作区面板"
          className={`rounded-lg p-1.5 ${
            rightOpen
              ? "bg-panel-strong text-ink"
              : "text-muted hover:bg-black/5 hover:text-ink"
          }`}
        >
          <IconPanel size={17} />
        </button>
      </div>
    </header>
  );
}

function sandboxLabel(s?: string): string {
  switch (s) {
    case "read-only":
      return "只读沙箱";
    case "danger-full-access":
      return "完全访问";
    default:
      return "工作区可写";
  }
}

function viewTitle(view: string): string {
  switch (view) {
    case "models":
      return "模型";
    case "providers":
      return "提供商";
    case "mcp":
      return "MCP 服务器";
    case "skills":
      return "技能中心";
    case "hooks":
      return "Hooks";
    default:
      return "Codex WebUI";
  }
}
