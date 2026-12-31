import { useState } from "react";
import type { Item } from "../../transport/types";
import {
  agentMessageText,
  collabView,
  commandView,
  fileChangeStatus,
  fileChangeView,
  genericToolView,
  hookPromptText,
  imageViewPath,
  planItemText,
  sleepView,
  str,
  subAgentActivityView,
  userLocalImages,
  userMessageText,
  webSearchView,
} from "../../lib/items";
import { Markdown } from "./Markdown";
import { ThinkingBlock } from "./ThinkingBlock";

// ItemCard 按 ThreadItem.type 分派渲染。
//
// `dense` 由「过程展示」档位决定（见 lib/viewMode）：简洁 / 标准档为 true（过程项压成
// 一行、点开看正文），详细档为 false（完整卡片、直接铺开）。正文与用户消息不受它影响。
export function ItemCard({
  item,
  streamCommand,
  dense = false,
  streaming = false,
}: {
  item: Item;
  streamCommand?: string;
  dense?: boolean;
  /** 这一条此刻还在流式增长（思考块据此把摘要跟着最后段落走）。 */
  streaming?: boolean;
}) {
  switch (item.type) {
    case "userMessage":
      return <UserMessageCard item={item} />;
    case "agentMessage":
      return <AgentMessageCard item={item} />;
    case "reasoning":
      return <ThinkingBlock text={reasoningFullText(item)} dense={dense} streaming={streaming} />;
    case "commandExecution":
      return <CommandCard item={item} streamOutput={streamCommand} dense={dense} />;
    case "fileChange":
      return <FileChangeCard item={item} dense={dense} />;
    case "plan":
      return <PlanItemCard item={item} />;
    case "collabAgentToolCall":
      return <CollabCard item={item} />;
    case "subAgentActivity":
      return <SubAgentActivityCard item={item} />;
    case "webSearch":
      return <WebSearchCard item={item} />;
    case "mcpToolCall":
    case "dynamicToolCall":
    case "functionCallOutput":
      return <GenericToolCard item={item} dense={dense} />;
    case "imageView":
      return <ImageViewCard item={item} />;
    case "sleep":
      return <SimpleLine label="等待" text={`${(sleepView(item) / 1000).toFixed(1)} 秒`} />;
    case "hookPrompt":
      return <SimpleLine label="Hook 提示" text={hookPromptText(item)} />;
    case "enteredReviewMode":
      return <SimpleLine label="进入代码评审" text={str(item.raw.review)} />;
    case "exitedReviewMode":
      return <SimpleLine label="退出代码评审" text={str(item.raw.review)} />;
    case "imageGeneration":
      return <SimpleLine label="图片生成" text={str(item.raw.revisedPrompt) || str(item.raw.status)} />;
    case "contextCompaction":
      return <SimpleLine label="上下文压缩" text="已压缩历史上下文以继续对话" />;
    default:
      return <SimpleLine label={item.type} text="" />;
  }
}

/**
 * reasoning item 的完整文本：summary 段与 content 段拼在一起。
 *
 * codex 的 reasoning 常常只有 content（推理正文）没有 summary，两者都可能是空数组；
 * 这里统一拼成一段交给 `ThinkingBlock`（它自己按首行取摘要）。
 */
function reasoningFullText(item: Item): string {
  const join = (v: unknown): string => {
    if (!Array.isArray(v)) return "";
    return v
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object") return str((p as Record<string, unknown>).text);
        return "";
      })
      .filter(Boolean)
      .join("\n");
  };
  return [join(item.raw.summary), join(item.raw.content)].filter(Boolean).join("\n\n");
}

function UserMessageCard({ item }: { item: Item }) {
  const text = userMessageText(item);
  const images = userLocalImages(item);
  return (
    <div className="flex justify-end my-2">
      <div className="max-w-[85%] rounded-2xl bg-bubble px-4 py-2.5 text-[14px] text-ink whitespace-pre-wrap break-words">
        {text}
        {images.map((p) => (
          <div key={p} className="text-xs text-muted mt-1">
            [图片] {p}
          </div>
        ))}
      </div>
    </div>
  );
}

function AgentMessageCard({ item }: { item: Item }) {
  const text = agentMessageText(item);
  if (!text.trim()) return null;
  // Plan 模式产物：<proposed_plan> 块单独渲染。
  const planMatch = text.match(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/);
  if (planMatch) {
    const rest = text.replace(/<proposed_plan>[\s\S]*?<\/proposed_plan>/, "").trim();
    return (
      <div className="my-3">
        {rest && (
          <div className="md text-ink">
            <Markdown text={rest} />
          </div>
        )}
        <ProposedPlan text={planMatch[1].trim()} />
      </div>
    );
  }
  return (
    <div className="md my-3 text-ink text-[15px]">
      <Markdown text={text} />
    </div>
  );
}

function ProposedPlan({ text }: { text: string }) {
  return (
    <div className="my-2 rounded-xl border border-brand/40 bg-brand-soft/40 p-4">
      <div className="flex items-center gap-2 mb-2 text-sm font-semibold text-brand">
        <span>提案计划</span>
        <span className="text-xs font-normal text-muted">Plan 模式（退出后按 default 模式执行）</span>
      </div>
      <div className="md text-ink">
        <Markdown text={text} />
      </div>
    </div>
  );
}

function statusBadge(status: string, exitCode?: number): { text: string; cls: string } {
  switch (status) {
    case "inProgress":
      return { text: "执行中…", cls: "text-brand" };
    case "completed":
      return {
        text: exitCode != null && exitCode !== 0 ? `退出码 ${exitCode}` : "完成",
        cls: exitCode != null && exitCode !== 0 ? "text-danger" : "text-ok",
      };
    case "failed":
      return { text: `失败${exitCode != null ? ` (${exitCode})` : ""}`, cls: "text-danger" };
    case "declined":
      return { text: "已拒绝", cls: "text-danger" };
    case "interrupted":
      return { text: "已中断", cls: "text-muted" };
    default:
      return { text: status, cls: "text-muted" };
  }
}

/**
 * 命令卡片。
 *
 * 紧凑档（`dense`）：一行「$ 命令 + 状态」，点开才看输出；详细档：卡片铺开、默认展开。
 */
function CommandCard({
  item,
  streamOutput,
  dense,
}: {
  item: Item;
  streamOutput?: string;
  dense: boolean;
}) {
  const [open, setOpen] = useState(!dense);
  const v = commandView(item);
  const badge = statusBadge(v.status, v.exitCode);
  const out = v.output || streamOutput || "";

  if (dense) {
    return (
      <div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-muted hover:bg-panel-strong/60 hover:text-ink"
        >
          <span className="shrink-0 text-faint">$</span>
          <code className="mono min-w-0 flex-1 truncate text-ink-2">{v.command}</code>
          <span className={`shrink-0 text-[11px] ${badge.cls}`}>{badge.text}</span>
        </button>
        {open && (
          <div className="px-2 pb-1.5 pt-1">
            <CommandOutput cwd={v.cwd} out={out} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="my-2 rounded-xl border border-line bg-panel overflow-hidden">
      <button
        type="button"
        className="w-full text-left px-3 py-2 flex items-center justify-between gap-2"
        onClick={() => setOpen(!open)}
      >
        <div className="min-w-0 flex items-center gap-2">
          <span className="text-xs text-muted shrink-0">$</span>
          <code className="mono text-xs text-ink truncate">{v.command}</code>
        </div>
        <div className={`text-xs shrink-0 ${badge.cls}`}>{badge.text}</div>
      </button>
      {open && (out || v.cwd) && (
        <div className="border-t border-line px-3 py-2 bg-panel-strong/50">
          <CommandOutput cwd={v.cwd} out={out} />
        </div>
      )}
    </div>
  );
}

function CommandOutput({ cwd, out }: { cwd: string; out: string }) {
  return (
    <>
      {cwd && <div className="text-[11px] text-faint mb-1 mono">{cwd}</div>}
      <pre className="mono text-xs text-ink-2 whitespace-pre-wrap break-all max-h-72 overflow-y-auto m-0">
        {out || "(暂无输出)"}
      </pre>
    </>
  );
}

function FileChangeCard({ item, dense }: { item: Item; dense: boolean }) {
  const [open, setOpen] = useState(!dense);
  const changes = fileChangeView(item);
  const st = statusBadge(fileChangeStatus(item));

  if (dense) {
    const paths = changes.map((c) => c.path).filter(Boolean);
    return (
      <div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-muted hover:bg-panel-strong/60 hover:text-ink"
        >
          <span className="min-w-0 flex-1 truncate text-ink-2">
            文件修改（{changes.length}）{paths.length > 0 && <span className="ml-1 text-faint">{paths.join(", ")}</span>}
          </span>
          <span className={`shrink-0 text-[11px] ${st.cls}`}>{st.text}</span>
        </button>
        {open && (
          <div className="px-2 pb-1.5 pt-1">
            <FileChangeBody changes={changes} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="my-2 rounded-xl border border-line bg-panel overflow-hidden">
      <button
        type="button"
        className="w-full text-left px-3 py-2 flex items-center justify-between"
        onClick={() => setOpen(!open)}
      >
        <span className="text-xs font-medium text-ink">文件修改（{changes.length}）</span>
        <span className={`text-xs ${st.cls}`}>{st.text}</span>
      </button>
      {open && (
        <div className="border-t border-line">
          <FileChangeBody changes={changes} />
        </div>
      )}
    </div>
  );
}

function FileChangeBody({ changes }: { changes: ReturnType<typeof fileChangeView> }) {
  return (
    <div className="divide-y divide-line">
      {changes.map((c, idx) => (
        <div key={`${c.path}-${idx}`} className="px-3 py-2">
          <div className="flex items-center gap-2 text-xs mb-1">
            <KindBadge kind={c.kind} />
            <span className="mono text-ink">{c.path}</span>
            {c.movePath && <span className="text-muted mono">→ {c.movePath}</span>}
          </div>
          {c.diff && (
            <pre className="mono text-[11.5px] leading-relaxed overflow-x-auto m-0 rounded bg-canvas p-2 border border-line">
              {c.diff.split("\n").map((line, i) => (
                <div
                  key={i}
                  className={
                    line.startsWith("+") && !line.startsWith("+++")
                      ? "text-ok"
                      : line.startsWith("-") && !line.startsWith("---")
                        ? "text-danger"
                        : "text-muted"
                  }
                >
                  {line}
                </div>
              ))}
            </pre>
          )}
        </div>
      ))}
      {changes.length === 0 && <div className="px-3 py-2 text-xs text-muted">暂无 diff</div>}
    </div>
  );
}

function KindBadge({ kind }: { kind: string }) {
  const map: Record<string, string> = { add: "新增", delete: "删除", update: "修改" };
  const cls =
    kind === "add"
      ? "bg-green-500/15 text-ok"
      : kind === "delete"
        ? "bg-red-500/15 text-danger"
        : "bg-brand-soft text-brand";
  return <span className={`px-1.5 py-0.5 rounded text-[11px] ${cls}`}>{map[kind] || kind}</span>;
}

function PlanItemCard({ item }: { item: Item }) {
  const text = planItemText(item);
  return (
    <div className="my-2 rounded-xl border border-brand/30 bg-brand-soft/30 px-4 py-3">
      <div className="text-xs font-semibold text-brand mb-1">计划</div>
      <div className="md text-sm text-ink">
        <Markdown text={text} />
      </div>
    </div>
  );
}

const COLLAB_LABELS: Record<string, string> = {
  spawnAgent: "派生子代理",
  sendInput: "给子代理发消息",
  resumeAgent: "恢复子代理",
  wait: "等待子代理",
  closeAgent: "关闭子代理",
  sendMessage: "发送消息给子代理",
  followupTask: "追加子代理任务",
  interruptAgent: "中断子代理",
  listAgents: "列出子代理",
};

function CollabCard({ item }: { item: Item }) {
  const v = collabView(item);
  const label = COLLAB_LABELS[v.tool] || v.tool;
  const st = statusBadge(v.status);
  return (
    <div className="my-2 rounded-xl border border-line bg-panel px-3 py-2.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-medium text-ink">
          [子代理] {label} {v.model && <span className="text-muted font-normal">({v.model})</span>}
        </span>
        <span className={st.cls}>{st.text}</span>
      </div>
      {v.prompt && (
        <div className="mt-1.5 text-xs text-muted whitespace-pre-wrap break-words line-clamp-4">
          {v.prompt}
        </div>
      )}
      {v.agents.length > 0 && (
        <div className="mt-2 space-y-1">
          {v.agents.map((a) => (
            <div key={a.threadId} className="text-[11px] text-muted flex items-center gap-2 flex-wrap">
              <span className="mono text-ink-2">{a.threadId.slice(0, 8)}…</span>
              <span className="px-1.5 rounded bg-panel-strong text-ink">{a.status}</span>
              {a.message && <span className="truncate max-w-full">{a.message}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SubAgentActivityCard({ item }: { item: Item }) {
  const v = subAgentActivityView(item);
  const labelMap: Record<string, string> = {
    started: "子代理已启动",
    interacted: "与子代理交互",
    interrupted: "子代理已中断",
    completed: "子代理已完成",
  };
  return (
    <div className="my-1 text-xs text-muted flex items-center gap-2">
      <span>└</span>
      <span>{labelMap[v.kind] || v.kind}</span>
      {v.agentPath && <span className="mono text-ink-2">{v.agentPath}</span>}
    </div>
  );
}

function WebSearchCard({ item }: { item: Item }) {
  const v = webSearchView(item);
  return (
    <div className="my-1.5 rounded-lg border border-line bg-panel px-3 py-2 flex items-center justify-between gap-2">
      <span className="text-xs text-muted shrink-0">网页搜索</span>
      <span className="text-xs text-ink truncate flex-1 text-right">{v.query || v.url || "(搜索中)"}</span>
    </div>
  );
}

function GenericToolCard({ item, dense }: { item: Item; dense: boolean }) {
  const [open, setOpen] = useState(false);
  const v = genericToolView(item);
  const st = statusBadge(v.status);

  if (dense) {
    return (
      <div>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex w-full items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-muted hover:bg-panel-strong/60 hover:text-ink"
        >
          <span className="min-w-0 flex-1 truncate text-ink-2">
            <span className="mr-1.5 text-faint">{v.subtitle || item.type}</span>
            {v.title}
          </span>
          <span className={`shrink-0 text-[11px] ${st.cls}`}>{st.text}</span>
        </button>
        {open && (
          <div className="px-2 pb-1.5 pt-1">
            <GenericToolBody v={v} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="my-1.5 rounded-lg border border-line bg-panel">
      <button
        type="button"
        className="w-full text-left px-3 py-2 flex items-center justify-between gap-2"
        onClick={() => setOpen(!open)}
      >
        <span className="text-xs text-ink truncate">
          <span className="text-muted mr-2">{v.subtitle || item.type}</span>
          {v.title}
        </span>
        <span className={`text-xs shrink-0 ${st.cls}`}>{st.text}</span>
      </button>
      {open && (
        <div className="px-3 pb-2 border-t border-line space-y-2">
          <GenericToolBody v={v} />
        </div>
      )}
    </div>
  );
}

function GenericToolBody({ v }: { v: ReturnType<typeof genericToolView> }) {
  return (
    <>
      {v.input && (
        <div>
          <div className="text-[11px] text-faint mt-1">输入</div>
          <pre className="mono text-[11px] text-ink-2 whitespace-pre-wrap break-all m-0 max-h-40 overflow-y-auto">
            {v.input}
          </pre>
        </div>
      )}
      {v.output && (
        <div>
          <div className="text-[11px] text-faint">输出</div>
          <pre className="mono text-[11px] text-ink-2 whitespace-pre-wrap break-all m-0 max-h-48 overflow-y-auto">
            {v.output}
          </pre>
        </div>
      )}
      {v.error && <div className="text-xs text-danger">{v.error}</div>}
    </>
  );
}

function ImageViewCard({ item }: { item: Item }) {
  return (
    <div className="my-1.5 text-xs text-muted">
      查看图片：<span className="mono text-ink-2">{imageViewPath(item)}</span>
    </div>
  );
}

function SimpleLine({ label, text }: { label: string; text: string }) {
  return (
    <div className="my-1.5 text-xs text-muted">
      {label}
      {text && <span className="ml-2 text-ink-2">{text}</span>}
    </div>
  );
}
