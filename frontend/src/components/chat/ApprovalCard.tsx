import { useState } from "react";
import type { PendingApproval } from "../../transport/types";
import { approvalOptions, approvalView } from "../../lib/approval";

// ApprovalCard 按 RequestPermissionProfile / 命令 / 文件 的形状渲染审批卡。
export function ApprovalCard({
  approval,
  onResolve,
}: {
  approval: PendingApproval;
  onResolve: (requestId: string, result: unknown, error?: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [answers, setAnswers] = useState<Record<string, string>>({});

  // 模型提问（requestUserInput）是特殊形状：问题列表 + answers。
  if (approval.method === "item/tool/requestUserInput") {
    const qs =
      (approval.params.questions as Array<{
        id: string;
        header: string;
        question: string;
        isSecret?: boolean;
        isOther?: boolean;
        options?: Array<{ label: string; description: string }>;
      }>) || [];
    return (
      <div className="my-3 rounded-xl border border-brand bg-brand-soft/40 p-4">
        <div className="text-sm font-semibold text-ink mb-3">模型向你提问</div>
        <div className="space-y-3">
          {qs.map((q) => (
            <div key={q.id}>
              <div className="text-xs text-muted mb-0.5">{q.header}</div>
              <div className="text-sm text-ink mb-1.5">{q.question}</div>
              {q.options && q.options.length > 0 ? (
                <div className="flex flex-wrap gap-2 mb-1.5">
                  {q.options.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      title={opt.description}
                      className={`text-xs px-2.5 py-1 rounded-md border ${
                        answers[q.id] === opt.label
                          ? "border-brand bg-brand text-on-brand"
                          : "border-line bg-panel text-ink hover:border-brand"
                      }`}
                      onClick={() => setAnswers((a) => ({ ...a, [q.id]: opt.label }))}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              ) : null}
              <input
                type={q.isSecret ? "password" : "text"}
                placeholder="输入你的回答…"
                value={answers[q.id] || ""}
                onChange={(e) => setAnswers((a) => ({ ...a, [q.id]: e.target.value }))}
                className="w-full text-sm px-2.5 py-1.5 rounded-md border border-line bg-canvas text-ink outline-none focus:border-brand"
              />
            </div>
          ))}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            className="text-xs px-3 py-1.5 rounded-md bg-brand text-on-brand disabled:opacity-50"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const payload: Record<string, { answers: string[] }> = {};
              for (const q of qs) {
                const v = answers[q.id];
                if (v) payload[q.id] = { answers: [v] };
              }
              await onResolve(approval.requestId, { answers: payload });
            }}
          >
            提交回答
          </button>
        </div>
      </div>
    );
  }

  const view = approvalView(approval);
  const opts = approvalOptions(approval);

  return (
    <div className="my-3 rounded-xl border-2 border-brand bg-brand-soft/30 p-4">
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold text-brand">
          {view.kindLabel}
          {approval.fromSubagent && (
            <span className="ml-2 font-normal text-muted">
              来自子代理{" "}
              <span className="mono">
                {approval.agentThreadId ? `${approval.agentThreadId.slice(0, 8)}…` : ""}
              </span>
            </span>
          )}
        </span>
        {approval.turnId && (
          <span className="text-[11px] text-faint mono">turn {approval.turnId.slice(0, 8)}</span>
        )}
      </div>
      <div className="text-sm font-medium text-ink mono break-all whitespace-pre-wrap">
        {view.title}
      </div>

      {view.detail.length > 0 && (
        <div className="mt-2 space-y-1">
          {view.detail.map((d, i) => (
            <div key={i} className="text-xs text-muted flex gap-2">
              <span className="shrink-0 text-faint">{d.label}</span>
              <span className="text-ink-2 break-all">{d.value}</span>
            </div>
          ))}
        </div>
      )}

      {view.body && (
        <pre className="mono text-[11px] text-muted bg-panel rounded-lg p-2 mt-2 max-h-32 overflow-auto">
          {view.body}
        </pre>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        {opts.map((o) => {
          const cls =
            o.style === "primary"
              ? "bg-brand text-on-brand hover:opacity-90"
              : o.style === "danger"
                ? "border border-danger text-danger hover:bg-danger/10"
                : "border border-line-strong bg-panel text-ink hover:border-brand";
          return (
            <button
              key={o.label}
              type="button"
              title={o.hint || ""}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onResolve(approval.requestId, o.result);
                } finally {
                  setBusy(false);
                }
              }}
              className={`text-xs px-3 py-1.5 rounded-md disabled:opacity-50 ${cls}`}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
