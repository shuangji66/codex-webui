// 审批弹窗（对齐 ccweb 的 PermissionPanel）：吸附在输入框上方、覆盖消息区。
//
// 三种 codex ServerRequest 走这里：
//   - item/commandExecution/requestApproval → 命令块（bg-cmd + 绿字）+ 目录/原因/网络
//   - item/fileChange/requestApproval        → 标题 + 写入根目录/原因
//   - item/permissions/requestApproval       → 文件系统条目 + 网络 + 原始权限 JSON
//   - mcpServer/elicitation/request          → 说明 + 链接（只能拒绝/取消，不收表单）
//
// 模型提问（item/tool/requestUserInput）**不在这里**：见 AskPanel（它不是审批）。
import { useState } from "react";
import { approvalKey, type PendingApproval } from "../../transport/types";
import { approvalOptions, approvalView, type ApprovalOption } from "../../lib/approval";
import { IconAlert, IconShield, IconSpark } from "../common/Icons";

export function ApprovalPanel({
  approval,
  onResolve,
  onOpenSubagent,
}: {
  approval: PendingApproval;
  onResolve: (requestId: string, result: unknown) => Promise<void> | void;
  /** 子代理发来的审批（父会话接管展示）：点徽章跳到那个子代理的对话。 */
  onOpenSubagent?: (threadId: string, label?: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const view = approvalView(approval);
  const opts = approvalOptions(approval);
  const allow = opts.filter((o) => !o.deny);
  const deny = opts.filter((o) => o.deny);

  const resolve = async (o: ApprovalOption) => {
    setBusy(true);
    try {
      await onResolve(approvalKey(approval.requestId), o.result);
    } finally {
      setBusy(false);
    }
  };

  const btn = (o: ApprovalOption, extra = "") => (
    <button
      key={o.label}
      type="button"
      title={o.hint || ""}
      disabled={busy}
      onClick={() => void resolve(o)}
      className={`${buttonClass(o)} ${extra}`}
    >
      {o.label}
    </button>
  );

  return (
    <div
      role="dialog"
      aria-label="审批请求"
      // 背景**不透明**：这块浮在对话之上，半透明时下面的消息会透上来，和命令/JSON
      // 叠在一起糊成一团。阴影用 shadow-sm（大外扩的 shadow-soft 会在圆角外留下方角）。
      // `max-h` + `flex-col`：卡片限高，只有正文区滚动，按钮永远在视野里。
      className="flex max-h-[60dvh] flex-col overflow-hidden rounded-2xl border border-amber-300/70 bg-amber-50 shadow-sm dark:border-amber-800/60 dark:bg-amber-950"
    >
      <div className="flex shrink-0 items-center gap-2 px-3.5 pt-3 pb-1 text-[13px] font-semibold text-amber-900 dark:text-amber-200">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
          <IconAlert size={15} />
        </span>
        <span className="min-w-0 truncate">需要授权：{view.kindLabel}</span>
        {approval.fromSubagent && (
          <button
            type="button"
            onClick={() => approval.agentThreadId && onOpenSubagent?.(approval.agentThreadId, "子代理")}
            disabled={!approval.agentThreadId || !onOpenSubagent}
            aria-label="打开子代理对话"
            title="这次审批来自子代理，点开看它的对话"
            className="inline-flex min-w-0 shrink items-center gap-1 rounded-full bg-amber-100/70 px-2 py-0.5 text-[10px] font-normal text-amber-800 hover:bg-amber-200/70 disabled:pointer-events-none dark:bg-amber-900/40 dark:text-amber-300"
          >
            <IconSpark size={11} />
            <span className="truncate">来自子代理</span>
            {approval.agentThreadId && (
              <span className="mono shrink-0">{approval.agentThreadId.slice(0, 8)}…</span>
            )}
          </button>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-100/70 px-2 py-0.5 text-[10px] font-normal text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
          <IconShield size={11} />
          待确认
        </span>
      </div>

      {/* 正文区：**唯一**可滚动的部分。`min-h-0` 不能省——没有它 flex 子项的最小高度
          是内容高度，overflow-y-auto 永远不会生效。 */}
      <div className="dsh-scroll min-h-0 flex-1 overflow-y-auto pb-1">
        {view.command ? (
          <div className="mx-3.5 mt-2 overflow-hidden rounded-xl border border-amber-200/60 bg-cmd dark:border-amber-900/40">
            <pre className="thin-scroll max-h-60 overflow-auto px-3 py-2.5 text-[11.5px] leading-relaxed text-cmd-ink">
              <code className="mono whitespace-pre">
                <span className="select-none text-cmd-dim">$ </span>
                {view.command}
              </code>
            </pre>
          </div>
        ) : (
          <div className="px-3.5 pt-1 text-[12.5px] font-medium text-amber-900 dark:text-amber-200">
            {view.title}
          </div>
        )}

        {view.detail.length > 0 && (
          <div className="space-y-1 px-3.5 pt-2">
            {view.detail.map((d, i) => (
              <div key={i} className="flex gap-2 text-[11.5px] leading-relaxed">
                <span className="shrink-0 text-amber-700 dark:text-amber-400">{d.label}</span>
                <span
                  className={`min-w-0 flex-1 whitespace-pre-wrap break-all text-amber-900 dark:text-amber-200 ${
                    d.mono ? "mono" : ""
                  }`}
                >
                  {d.value}
                </span>
              </div>
            ))}
          </div>
        )}

        {view.body && (
          <pre className="thin-scroll mono mx-3.5 mt-2 max-h-40 overflow-auto rounded-xl border border-amber-200/60 bg-white p-2.5 text-[11px] leading-relaxed text-ink-2 dark:border-amber-900/40 dark:bg-black/40">
            {view.body}
          </pre>
        )}
      </div>

      {/* 底栏 `shrink-0`：正文再长也不许把它压扁。允许组在左、拒绝组靠右（防误点）。 */}
      <div className="mt-1 flex shrink-0 flex-wrap items-center gap-2 border-t border-amber-200/60 px-3.5 py-3 dark:border-amber-900/40">
        {allow.map((o) => btn(o))}
        {deny.map((o, i) => btn(o, i === 0 ? "ml-auto" : ""))}
        {opts.length === 0 && (
          <span className="text-[11.5px] text-amber-800 dark:text-amber-300">
            这个请求没有可选的响应动作。
          </span>
        )}
      </div>
    </div>
  );
}

/** 按钮配色对齐 ccweb：允许 = 墨色实底；本会话一档 = 天蓝；其余 = 描边；拒绝 = 危险色描边。 */
function buttonClass(o: ApprovalOption): string {
  const base = "rounded-lg px-3 py-1.5 text-[11.5px] font-medium transition disabled:opacity-50";
  if (o.style === "primary") return `${base} bg-ink text-canvas hover:opacity-90`;
  if (o.style === "danger") {
    return `${base} text-danger ring-1 ring-rose-300 hover:bg-rose-50 dark:ring-rose-900`;
  }
  if (o.soft) {
    return `${base} bg-sky-50 text-sky-800 ring-1 ring-sky-300 hover:bg-sky-100 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-800`;
  }
  return `${base} text-muted ring-1 ring-line-strong hover:bg-canvas hover:text-ink`;
}
