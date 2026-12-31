// 待处理卡片（审批 / 模型提问）的挂载点：吸附在输入框上方、覆盖消息区（对齐 ccweb）。
//
// 为什么不放进 `MessageList`（旧做法）：消息区是滚动容器，卡片挂在文档流末尾时，
// 用户往上翻历史就看不见它，长对话里更是被滚出屏幕——而审批/提问是**阻塞**的，
// 看不见就等于卡死。浮层挂在输入框上方，与滚动位置无关。
//
// 两类卡片分开：
//   - 审批（3 种 requestApproval + MCP elicitation）→ `ApprovalPanel`，永远是浮层；
//   - 模型提问（requestUserInput）→ `AskPanel`，可收起成一行标题；**收起后进文档流**
//     （收起就是为了先读上面那段话，留在浮层里照样把正文盖住）。
import { useMemo, useState } from "react";
import { approvalKey, type PendingApproval } from "../../transport/types";
import { isAskRequest } from "../../lib/approval";
import { parseAskQuestions } from "../../lib/askQuestion";
import { ApprovalPanel } from "./ApprovalPanel";
import { AskPanel } from "./AskPanel";

export function PendingDock({
  pending,
  onResolve,
  onOpenSubagent,
}: {
  pending: PendingApproval[];
  onResolve: (requestId: string, result: unknown) => Promise<void> | void;
  onOpenSubagent?: (threadId: string, label?: string) => void;
}) {
  // 收起态：键是 requestId。放在外层是为了让「收起 = 离开浮层进文档流」成立
  // （卡片自己决定不了它该占哪里的布局）。
  const [collapsedAsks, setCollapsedAsks] = useState<Record<string, boolean>>({});

  const items = useMemo(
    () =>
      pending.map((pa) => ({
        pa,
        // 题目解析不出来（老版本 / 载荷坏了）就当审批卡渲染：至少还能拒绝，比一张空卡强。
        ask: isAskRequest(pa) ? parseAskQuestions(pa.params) : [],
      })),
    [pending],
  );
  const isAsk = (it: (typeof items)[number]) => it.ask.length > 0;
  const keyOf = (pa: PendingApproval) => approvalKey(pa.requestId);
  const overlay = items.filter((it) => !isAsk(it) || collapsedAsks[keyOf(it.pa)] !== true);
  const collapsed = items.filter((it) => isAsk(it) && collapsedAsks[keyOf(it.pa)] === true);

  const setCollapsed = (requestId: string, v: boolean) =>
    setCollapsedAsks((prev) => ({ ...prev, [requestId]: v }));

  return (
    <>
      {overlay.length > 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-full z-20 px-3 pb-2 md:px-6">
          {/* 外层 pointer-events-none：空白处的点击/滚轮照常落到下面的消息上。 */}
          <div className="thin-scroll mx-auto max-h-[64dvh] w-full max-w-[var(--chat-content-width,820px)] overflow-y-auto">
            <div className="pointer-events-auto space-y-2">
              {overlay.map((it) =>
                isAsk(it) ? (
                  <AskPanel
                    key={keyOf(it.pa)}
                    approval={it.pa}
                    collapsed={false}
                    onToggleCollapsed={(v) => setCollapsed(keyOf(it.pa), v)}
                    onResolve={onResolve}
                  />
                ) : (
                  <ApprovalPanel
                    key={keyOf(it.pa)}
                    approval={it.pa}
                    onResolve={onResolve}
                    onOpenSubagent={onOpenSubagent}
                  />
                ),
              )}
            </div>
          </div>
        </div>
      )}

      {collapsed.length > 0 && (
        <div className="px-3 pt-1 md:px-6">
          <div className="mx-auto w-full min-w-0 max-w-[var(--chat-content-width,820px)] space-y-2">
            {collapsed.map((it) => (
              <AskPanel
                key={keyOf(it.pa)}
                approval={it.pa}
                collapsed
                onToggleCollapsed={(v) => setCollapsed(keyOf(it.pa), v)}
                onResolve={onResolve}
              />
            ))}
          </div>
        </div>
      )}
    </>
  );
}
