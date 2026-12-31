import { useMemo, useRef, useState } from "react";
import { APPROVAL_POLICIES, SANDBOX_MODES } from "../../transport/types";
import { useAppStore } from "../../store/useAppStore";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import { IconFolder, IconSend, IconStop } from "../common/Icons";

// Composer 对齐 ccweb：大圆角卡片（bg-canvas + border-line + shadow-soft）、
// 顶部文本区，底部一行药丸选择器 + 右端陶土色圆形发送/停止键。

export function Composer() {
  const [text, setText] = useState("");
  const [wsPicker, setWsPicker] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const draftSettings = useAppStore((s) => s.draftSettings);
  const models = useAppStore((s) => s.models);
  const byThread = useAppStore((s) => s.byThread);

  const sendMessage = useAppStore((s) => s.sendMessage);
  const interrupt = useAppStore((s) => s.interrupt);
  const updateConvSettings = useAppStore((s) => s.updateConversationSettings);
  const setDraftSetting = useAppStore((s) => s.setDraftSetting);
  const busy = useAppStore((s) => s.busy);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const ts = conv?.threadId ? byThread[conv.threadId] : null;
  const snapshot = ts?.snapshot;

  const curModel = conv ? conv.model || "" : draftSettings.model;
  const curSandbox =
    snapshot?.meta.sandbox || (conv ? conv.sandbox || "" : draftSettings.sandbox) || "workspace-write";
  const curApproval = conv ? conv.approvalPolicy || "" : draftSettings.approvalPolicy || "on-request";
  const curEffort = conv ? conv.effort || "" : "";
  const curReviewer = snapshot?.meta.approvalsReviewer || conv?.approvalsReviewer || "user";

  const currentModelInfo = useMemo(
    () => models.find((m) => m.id === curModel || m.model === curModel) || null,
    [models, curModel],
  );

  const efforts = useMemo(() => {
    const fromModel = currentModelInfo?.supportedReasoningEfforts?.map((e) => e.reasoningEffort) ?? [];
    const all = fromModel.length ? fromModel : ["low", "medium", "high"];
    if (curEffort && !all.includes(curEffort)) all.push(curEffort);
    return all;
  }, [currentModelInfo, curEffort]);

  const turns = snapshot?.turns ?? [];
  const activeTurn = [...turns].reverse().find((t) => t.status === "inProgress");
  const isRunning = activeTurn != null || (snapshot?.status === "active" && turns.length > 0);

  const submit = async () => {
    const t = text.trim();
    if (!t) return;
    setText("");
    await sendMessage(t);
  };

  const onSandbox = async (v: string) => {
    if (conv) await updateConvSettings({ sandbox: v });
    else setDraftSetting("sandbox", v);
  };
  const onApproval = async (v: string) => {
    if (conv) await updateConvSettings({ approvalPolicy: v });
    else setDraftSetting("approvalPolicy", v);
  };
  const onModel = async (v: string) => {
    if (conv) await updateConvSettings({ model: v });
    else setDraftSetting("model", v);
  };

  const planActive = conv?.collaborationMode === "plan" || draftSettings.planMode;

  return (
    <div className="shrink-0 px-3 pb-4 pt-2 md:px-6">
      <div className="mx-auto max-w-3xl">
        <div className="rounded-panel border border-line bg-canvas p-2 shadow-soft transition focus-within:border-brand/40">
          <textarea
            ref={taRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
            rows={3}
            placeholder="给 Codex 发消息，或输入 / 使用命令…"
            className="w-full resize-none bg-transparent px-3 pt-2 pb-1 text-[14px] text-ink placeholder:text-faint outline-none"
          />

          <div className="flex flex-wrap items-center gap-1.5 px-1.5 pb-1">
            {/* 工作目录选择（图标按钮 + 目录名） */}
            <button
              type="button"
              onClick={() => setWsPicker(true)}
              title="切换工作目录（可触发飞牛授权）"
              className="inline-flex h-8 max-w-[150px] items-center gap-1 rounded-[10px] px-2 text-[11.5px] text-muted transition hover:bg-panel hover:text-ink"
            >
              <IconFolder size={13} />
              <span className="truncate">
                {cwdShort(snapshot?.meta.cwd || conv?.cwd || draftSettings.cwd) || "目录"}
              </span>
            </button>

            {/* 模型 + 推理档位合并选择器外观：模型 */}
            <select
              value={curModel || ""}
              onChange={(e) => void onModel(e.target.value)}
              aria-label="模型"
              className="h-8 max-w-[155px] rounded-[10px] border-0 bg-panel px-2.5 text-[11.5px] font-medium text-ink-2 outline-none transition hover:bg-panel-strong focus:bg-panel-strong"
            >
              <option value="">默认模型</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName || m.id}
                </option>
              ))}
            </select>

            <select
              value={curEffort || ""}
              onChange={(e) => {
                if (conv) void updateConvSettings({ effort: e.target.value });
              }}
              aria-label="推理强度"
              className="h-8 rounded-[10px] border-0 bg-panel px-2 text-[11.5px] text-muted outline-none transition hover:bg-panel-strong"
            >
              <option value="">强度默认</option>
              {efforts.map((ef) => (
                <option key={ef} value={ef}>
                  {ef}
                </option>
              ))}
            </select>

            {/* 两维权限：沙箱 × 审批 */}
            <select
              value={curSandbox}
              onChange={(e) => void onSandbox(e.target.value)}
              title="沙箱模式（第一维）"
              className={`h-8 rounded-[10px] border-0 px-2 text-[11.5px] outline-none transition ${
                curSandbox === "danger-full-access"
                  ? "bg-danger/10 text-danger"
                  : "bg-panel text-muted hover:bg-panel-strong"
              }`}
            >
              {SANDBOX_MODES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>

            <select
              value={curApproval}
              onChange={(e) => void onApproval(e.target.value)}
              title="审批策略（第二维）"
              className="h-8 rounded-[10px] border-0 bg-panel px-2 text-[11.5px] text-muted outline-none transition hover:bg-panel-strong"
            >
              {APPROVAL_POLICIES.map((p) => (
                <option key={p.value} value={p.value}>
                  审批：{p.label}
                </option>
              ))}
            </select>

            {/* Plan 模式 */}
            <button
              type="button"
              title="Plan 模式（对话式规划，纯提示词约束）"
              onClick={() => {
                const next = !planActive;
                if (conv) void updateConvSettings({ collaborationMode: next ? "plan" : "default" });
                else setDraftSetting("planMode", next);
              }}
              className={`h-8 rounded-[10px] px-2.5 text-[11.5px] font-medium transition ${
                planActive ? "bg-brand text-white" : "bg-panel text-muted hover:bg-panel-strong hover:text-ink"
              }`}
            >
              Plan
            </button>

            <div className="ml-auto flex items-center gap-1.5 pl-1">
              {isRunning && (
                <button
                  type="button"
                  onClick={() => void interrupt()}
                  aria-label="中断本轮"
                  title="中断本轮"
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-canvas transition hover:opacity-90"
                >
                  <IconStop size={13} />
                </button>
              )}
              <button
                type="button"
                disabled={busy || !text.trim()}
                onClick={() => void submit()}
                aria-label="发送"
                title="发送（Enter）"
                className="flex h-8 w-8 items-center justify-center rounded-full bg-brand text-white transition hover:bg-brand-hover disabled:opacity-40"
              >
                <IconSend size={15} />
              </button>
            </div>
          </div>
        </div>

        <div className="mt-1.5 flex items-center justify-between px-1 text-[10.5px] text-faint">
          <span className="truncate">
            沙箱 {sandboxShort(curSandbox)} · 审批 {approvalShort(curApproval)}
            {curReviewer !== "user" ? " · 自动审查" : ""}
          </span>
          <span className="mono shrink-0">
            {(() => {
              const tu = snapshot?.tokenUsage?.tokenUsage;
              if (!tu?.total?.totalTokens) return "Enter 发送 · Shift+Enter 换行";
              return `tokens ${tu.total.totalTokens.toLocaleString()}`;
            })()}
          </span>
        </div>
      </div>

      {wsPicker && (
        <WorkspacePickerModal
          onClose={() => setWsPicker(false)}
          onPicked={(p) => {
            if (conv) void updateConvSettings({ cwd: p });
            else setDraftSetting("cwd", p);
          }}
        />
      )}
    </div>
  );
}

function cwdShort(p?: string): string {
  if (!p) return "";
  return p.replace(/\/+$/, "").split("/").pop() || p;
}

function sandboxShort(s: string): string {
  return SANDBOX_MODES.find((m) => m.value === s)?.label || s;
}

function approvalShort(s: string): string {
  return APPROVAL_POLICIES.find((m) => m.value === s)?.label || s || "默认";
}
