import { useEffect, useMemo, useRef, useState } from "react";
import { APPROVAL_POLICIES, SANDBOX_MODES } from "../../transport/types";
import { useAppStore } from "../../store/useAppStore";
import { modelsForProvider, resolveProviderId } from "../../lib/models";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import { IconChevronDown, IconFolder, IconSend, IconStop } from "../common/Icons";
import { cleanPath, workspaceIndexOf } from "../../lib/workspaces";
import { baseName } from "../../lib/fsBrowse";

// Composer 对齐 ccweb / dsh：
//   - 输入框是一张大圆角卡片（bg-canvas + border-line + shadow-soft），顶部文本区，
//     底部一行药丸选择器（模型 / 强度 / 沙箱 / 审批）+ 右端品牌色圆形发送/停止键；
//   - **工作区选择器与 Plan 模式在卡片外面、输入框上方**（对齐 ccweb 的新对话页胶囊
//     与 dsh 的 hero 结构）：它们是「这条对话怎么起」的参数，不该挤在工具条里；
//   - `centered`：新对话页把输入框摆进居中布局里（不再贴底）。
export function Composer({ centered = false }: { centered?: boolean }) {
  const [text, setText] = useState("");
  const [wsPicker, setWsPicker] = useState(false);
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const draftSettings = useAppStore((s) => s.draftSettings);
  const models = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const byThread = useAppStore((s) => s.byThread);

  const sendMessage = useAppStore((s) => s.sendMessage);
  const interrupt = useAppStore((s) => s.interrupt);
  const updateConvSettings = useAppStore((s) => s.updateConversationSettings);
  const setDraftSetting = useAppStore((s) => s.setDraftSetting);
  const setCurrentWorkspace = useAppStore((s) => s.setCurrentWorkspace);
  const loadWorkspaces = useAppStore((s) => s.loadWorkspaces);
  const busy = useAppStore((s) => s.busy);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const ts = conv?.threadId ? byThread[conv.threadId] : null;
  const snapshot = ts?.snapshot;

  const curModel = conv ? conv.model || "" : draftSettings.model;
  // provider 是 thread 级：已建 thread 的会话不能换（codex resume 会拒），所以只允许草稿换。
  const curProvider = conv
    ? conv.modelProvider || ""
    : draftSettings.modelProvider || "";
  const providerId = resolveProviderId(curProvider, providers?.defaultProviderId);
  const providerLocked = Boolean(conv?.threadId);
  const curSandbox =
    snapshot?.meta.sandbox || (conv ? conv.sandbox || "" : draftSettings.sandbox) || "workspace-write";
  const curApproval = conv ? conv.approvalPolicy || "" : draftSettings.approvalPolicy || "on-request";
  const curEffort = conv ? conv.effort || "" : "";
  const curReviewer = snapshot?.meta.approvalsReviewer || conv?.approvalsReviewer || "user";

  // 可选模型：内置 OpenAI 用模型目录，自定义提供商用手填的 id 列表。
  const providerModels = useMemo(
    () => modelsForProvider(providerId, providers?.data, models),
    [providerId, providers, models],
  );

  // 草稿换提供商后，旧模型 id 在新提供商下无效：清成「默认模型」。
  // 已建 thread 的会话不能换提供商（选择器锁定），这里不动它，避免静默改配置。
  useEffect(() => {
    if (conv || !curModel) return;
    if (providerModels.some((m) => m.id === curModel)) return;
    setDraftSetting("model", "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, providerModels.length]);

  // 当前会话已选的模型若不在列表里（换过提供商 / 改过模型列表），也要把它显示出来，
  // 否则下拉框会显示成「默认模型」，与实际发送的模型 id 不符。
  const modelOptions = useMemo(() => {
    if (curModel && !providerModels.some((m) => m.id === curModel)) {
      return [...providerModels, { id: curModel, label: `${curModel}（不在当前提供商列表）` }];
    }
    return providerModels;
  }, [providerModels, curModel]);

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
  const onProvider = async (v: string) => {
    if (conv) await updateConvSettings({ modelProvider: v });
    else setDraftSetting("modelProvider", v);
  };

  // 已有会话看记录里的 collaborationMode；草稿页看草稿设置（两者不混用）。
  const planActive = conv ? conv.collaborationMode === "plan" : draftSettings.planMode;

  // 当前工作目录（对话绑定的 cwd 优先，草稿页用当前工作区）
  const curCwd = cleanPath(snapshot?.meta.cwd || conv?.cwd || currentWorkspace);
  const curWs = workspaces[workspaceIndexOf(curCwd, workspaces)] || null;
  const wsLabel = curWs?.name || (curCwd ? baseName(curCwd) : "");

  const pickWorkspace = async (path: string) => {
    setWsMenuOpen(false);
    if (conv) {
      await updateConvSettings({ cwd: path });
      return;
    }
    await setCurrentWorkspace(path);
  };

  // 弹窗选完目录（弹窗里已经 POST /api/workspaces 登记并设为 current）。
  const pickWorkspaceFromModal = async (path: string) => {
    await loadWorkspaces();
    await pickWorkspace(path);
  };

  const pickPlan = async () => {
    const next = !planActive;
    if (conv) {
      await updateConvSettings({ collaborationMode: next ? "plan" : "default" });
    } else {
      setDraftSetting("planMode", next);
    }
  };

  // 输入框卡片本体（新对话页与对话页共用，只是外面包不包居中/贴底）。
  const card = (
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
        rows={centered ? 3 : 3}
        placeholder="给 Codex 发消息，或输入 / 使用命令…"
        className="w-full resize-none bg-transparent px-3 pt-2 pb-1 text-[14px] text-ink placeholder:text-faint outline-none"
      />

      <div className="flex flex-wrap items-center gap-1.5 px-1.5 pb-1">
        {/* 提供商（thread 级，已建 thread 的会话锁定）+ 模型（turn 级，可换） */}
        <select
          value={curProvider}
          onChange={(e) => void onProvider(e.target.value)}
          disabled={providerLocked}
          aria-label="提供商"
          title={providerLocked ? "已开始的会话不能更换提供商（codex 限制）；新建会话可换" : "模型提供商"}
          className="h-8 max-w-[130px] rounded-[10px] border-0 bg-panel px-2 text-[11.5px] text-muted outline-none transition hover:bg-panel-strong disabled:opacity-50"
        >
          <option value="">默认提供商</option>
          {providers?.data?.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name || p.id}
            </option>
          ))}
        </select>

        <select
          value={curModel || ""}
          onChange={(e) => void onModel(e.target.value)}
          aria-label="模型"
          className="h-8 max-w-[155px] rounded-[10px] border-0 bg-panel px-2.5 text-[11.5px] font-medium text-ink-2 outline-none transition hover:bg-panel-strong focus:bg-panel-strong"
        >
          <option value="">默认模型</option>
          {modelOptions.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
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
            className="flex h-8 w-8 items-center justify-center rounded-full bg-brand text-on-brand transition hover:bg-brand-hover disabled:opacity-40"
          >
            <IconSend size={15} />
          </button>
        </div>
      </div>
    </div>
  );

  // 输入框上方那一排：工作区胶囊 + Plan 模式胶囊（都在卡片外面，对齐 ccweb / dsh）。
  const accessory = (
    <div className="mb-2 flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        onClick={() => setWsMenuOpen((v) => !v)}
        title={curCwd || "选择工作区"}
        aria-label="工作区"
        aria-haspopup="menu"
        aria-expanded={wsMenuOpen}
        className="flex max-w-full items-center gap-1.5 rounded-full bg-panel-strong/70 px-2.5 py-1 text-[11.5px] text-ink-2 hover:bg-panel-strong"
      >
        <IconFolder size={13} className="shrink-0 text-muted" />
        <span className="max-w-[12rem] truncate">{wsLabel || "选择工作区"}</span>
        <IconChevronDown size={12} className="shrink-0 text-faint" />
      </button>
      <button
        type="button"
        title="Plan 模式（对话式规划，纯提示词约束）"
        aria-label="Plan 模式"
        aria-pressed={planActive}
        onClick={() => void pickPlan()}
        className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-medium transition ${
          planActive
            ? "bg-brand text-on-brand hover:bg-brand-hover"
            : "bg-panel-strong/70 text-ink-2 hover:bg-panel-strong"
        }`}
      >
        Plan
      </button>
    </div>
  );

  const wsMenuEl = wsMenuOpen ? (
    <>
      <div className="fixed inset-0 z-20" onClick={() => setWsMenuOpen(false)} />
      <div className="absolute left-0 top-full z-30 mt-1 w-60 rounded-xl border border-line bg-canvas py-1 shadow-soft">
        {workspaces.map((w) => (
          <button
            key={w.path}
            type="button"
            onClick={() => void pickWorkspace(w.path)}
            title={w.path}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-ink hover:bg-panel"
          >
            <IconFolder size={13} className="shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate">{w.name || baseName(w.path)}</span>
            {cleanPath(w.path) === curCwd && <span className="shrink-0 text-[10px] text-brand">当前</span>}
          </button>
        ))}
        <button
          type="button"
          onClick={() => {
            setWsMenuOpen(false);
            setWsPicker(true);
          }}
          className="flex w-full items-center gap-2 border-t border-line px-3 py-1.5 text-left text-[12px] text-ink hover:bg-panel"
        >
          添加工作区…
        </button>
      </div>
    </>
  ) : null;

  return (
    <div
      className={
        centered
          ? "shrink-0"
          : "shrink-0 px-3 pb-4 pt-2 md:px-6"
      }
    >
      <div className={centered ? "" : "mx-auto max-w-3xl"}>
        {/* 相对定位容器：工作区下拉菜单挂在胶囊下方 */}
        <div className="relative">
          {accessory}
          {wsMenuEl}
        </div>
        {card}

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
            void pickWorkspaceFromModal(p);
          }}
        />
      )}
    </div>
  );
}

function sandboxShort(s: string): string {
  return SANDBOX_MODES.find((m) => m.value === s)?.label || s;
}

function approvalShort(s: string): string {
  return APPROVAL_POLICIES.find((m) => m.value === s)?.label || s || "默认";
}
