// ItemCard 按 ThreadItem.type 分派渲染。
//
// 过程步骤（工具调用、思考、等待、子代理…）**统一走 `StepShell`**：步骤名 / 摘要 /
// 状态从 `lib/steps` 取（口径对齐 ccweb 的 `toolLabel` / `toolSummary` / `toolStatus`
// 与 DSH 的 `tool-call-model`），各类型只负责「展开后看到什么」（正文）。
// 正文与用户消息（agentMessage / userMessage）不进外壳，始终可见。
//
// `dense` 由「过程展示」档位决定（见 lib/viewMode）：简洁 / 标准档为 true（过程项压成
// 一行、点开看正文），详细档为 false（完整卡片、正文默认铺开）。
import type { Item } from "../../transport/types";
import { CopyButton } from "./CopyButton";
import {
  agentMessageText,
  collabView,
  commandView,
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
import {
  fileChangeStat,
  stepKind,
  stepSummary,
  stepTitle,
  type StepStatus,
} from "../../lib/steps";
import { Markdown } from "./Markdown";
import { ThinkingBlock } from "./ThinkingBlock";
import { StepShell } from "./StepShell";
import { McpCard, isBuiltinMcpItem } from "./McpCard";
import { stepIcon } from "./StepIcon";
import { useAppStore } from "../../store/useAppStore";
import { formatElapsed } from "../../lib/backgroundTerminals";
import { clockTime } from "../../lib/time";

export function ItemCard({
  item,
  streamCommand,
  dense = false,
  streaming = false,
  /** 这一条是最终回答时该复制的整轮正文（`lib/process.replyCopyText`）；不传就不给复制按钮。 */
  copyText,
}: {
  item: Item;
  streamCommand?: string;
  dense?: boolean;
  /** 这一条此刻还在流式增长（思考块据此把摘要跟着最后段落走）。 */
  streaming?: boolean;
  copyText?: string;
}) {
  switch (item.type) {
    case "userMessage":
      return <UserMessageCard item={item} />;
    case "agentMessage":
      return <AgentMessageCard item={item} copyText={copyText} />;
    case "reasoning":
      return <ThinkingBlock text={reasoningFullText(item)} dense={dense} streaming={streaming} />;
    case "commandExecution":
      return <CommandCard item={item} streamOutput={streamCommand} dense={dense} />;
    case "fileChange":
      return <FileChangeCard item={item} dense={dense} />;
    case "plan":
      return <PlanItemCard item={item} dense={dense} />;
    case "collabAgentToolCall":
      return <CollabCard item={item} dense={dense} />;
    case "subAgentActivity":
      return <SubAgentActivityCard item={item} dense={dense} />;
    case "webSearch":
      return <WebSearchCard item={item} dense={dense} />;
    case "mcpToolCall":
      // 内置 MCP（联网搜索 / 浏览器 / Office）有专属卡片；第三方服务仍走兜底卡片。
      return isBuiltinMcpItem(item) ? <McpCard item={item} dense={dense} /> : <GenericToolCard item={item} dense={dense} />;
    case "dynamicToolCall":
    case "functionCallOutput":
      return <GenericToolCard item={item} dense={dense} />;
    case "imageView":
      return <SimpleStep item={item} dense={dense} body={imageViewPath(item)} />;
    case "sleep":
      return <SimpleStep item={item} dense={dense} body={`等待 ${(sleepView(item) / 1000).toFixed(1)} 秒`} />;
    case "hookPrompt":
      return <SimpleStep item={item} dense={dense} body={hookPromptText(item)} />;
    case "enteredReviewMode":
      return <SimpleStep item={item} dense={dense} body={str(item.raw.review)} />;
    case "exitedReviewMode":
      return <SimpleStep item={item} dense={dense} body={str(item.raw.review)} />;
    case "imageGeneration":
      return (
        <SimpleStep
          item={item}
          dense={dense}
          body={str(item.raw.revisedPrompt) || str(item.raw.savedPath) || str(item.raw.status)}
        />
      );
    case "contextCompaction":
      return <SimpleStep item={item} dense={dense} body="已压缩历史上下文以继续对话" />;
    default:
      return <SimpleStep item={item} dense={dense} body="" />;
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
  // 时间：userMessage 的完成时刻（codex 给的是同一时刻的 startedAtMs / completedAtMs；
  // 历史回放里的 item 本体也带这两个字段，见后端 ParseItem）。
  const at = clockTime(item.completedAtMs ?? item.startedAtMs ?? 0);
  return (
    <div className="flex flex-col items-end my-2">
      <div className="max-w-[85%] rounded-2xl bg-bubble px-4 py-2.5 text-[14px] text-ink whitespace-pre-wrap break-words">
        {text}
        {images.map((p) => (
          <div key={p} className="text-xs text-muted mt-1">
            [图片] {p}
          </div>
        ))}
      </div>
      {(text.trim() !== "" || at) && (
        <div className="flex items-center gap-1 pr-1 mt-0.5 text-[11px] text-faint">
          {at && <span className="whitespace-nowrap tabular-nums">{at}</span>}
          {text.trim() !== "" && <CopyButton text={text} label="复制消息" />}
        </div>
      )}
    </div>
  );
}

function AgentMessageCard({ item, copyText }: { item: Item; copyText?: string }) {
  const text = agentMessageText(item);
  if (!text.trim()) return null;
  // 时间只挂在最终回答上（`copyText` 传了才说明它是本轮最终回答）：过渡正文不挂，
  // 与复制入口同一口径。时刻取完成时间（没有就退回开始时间）。
  const at = copyText ? clockTime(item.completedAtMs ?? item.startedAtMs ?? 0) : "";
  const actions = (copyText && copyText.trim() !== "") || at ? (
    <div className="flex items-center gap-1 mt-1 text-[11px] text-faint">
      {at && <span className="whitespace-nowrap tabular-nums">{at}</span>}
      {copyText && copyText.trim() !== "" && <CopyButton text={copyText} label="复制回复" />}
    </div>
  ) : undefined;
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
        {actions}
      </div>
    );
  }
  return (
    <div className="md my-3 text-ink text-[15px]">
      <Markdown text={text} />
      {actions}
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

/** 后台会话徽章（unified exec 转入后台的命令）。 */
function BackgroundBadge({ processId }: { processId?: string }) {
  return (
    <span
      className="shrink-0 rounded bg-brand-soft px-1 text-[10px] text-brand"
      title={`后台会话（processId ${processId || "未知"}）`}
    >
      后台
    </span>
  );
}

/**
 * 命令卡片：外壳走 `StepShell`（步骤名「运行命令」+ 命令首行摘要），正文是
 * 「目录 + 输出 + 模型写入的 stdin」。
 *
 * 后台会话（unified exec）：codex 的命令超时后会转入后台，item 上带 `processId`
 * 与 `source=unifiedExecStartup|unifiedExecInteraction`。这类命令还在跑时不是
 * 「卡住了」，而是「转入后台了」——给一个「后台」徽章把这件事说出来，别让人以为
 * 一直挂在那里。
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
  const v = commandView(item);
  const out = v.output || streamOutput || "";
  const background = Boolean(v.processId) || v.source.startsWith("unifiedExec");
  const elapsed = v.durationMs !== undefined ? formatElapsed(v.durationMs) : "";
  const inputs = Array.isArray(item.raw.terminalInputs)
    ? (item.raw.terminalInputs as unknown[]).map((x) => String(x))
    : undefined;
  const hasBody = Boolean(out || v.cwd || (inputs && inputs.length > 0));

  return (
    <StepShell
      item={item}
      dense={dense}
      icon={stepIcon("command")}
      title={stepTitle(item)}
      summary={stepSummary(item)}
      meta={
        <>
          {background && <BackgroundBadge processId={v.processId} />}
          {elapsed && <span className="shrink-0 text-[10.5px] text-faint">{elapsed}</span>}
        </>
      }
    >
      {hasBody ? <CommandOutput cwd={v.cwd} out={out} inputs={inputs} /> : undefined}
    </StepShell>
  );
}

/** 命令正文：目录 + 输出 + 模型写入的 stdin。 */
function CommandOutput({ cwd, out, inputs }: { cwd: string; out: string; inputs?: string[] }) {
  return (
    <div className="space-y-1">
      {cwd && <div className="mono text-[11px] text-faint">{cwd}</div>}
      <pre className="mono m-0 max-h-72 overflow-y-auto whitespace-pre-wrap break-all text-xs text-ink-2">
        {out || "(暂无输出)"}
      </pre>
      {inputs && inputs.length > 0 && (
        <div className="mt-1.5 border-t border-line pt-1.5">
          <div className="mb-0.5 text-[10.5px] text-faint">模型写入的 stdin（write_stdin）</div>
          {inputs.map((s, i) => (
            <pre key={i} className="mono m-0 whitespace-pre-wrap break-all text-[11px] text-ink-2">
              → {JSON.stringify(s)}
            </pre>
          ))}
        </div>
      )}
    </div>
  );
}

function FileChangeCard({ item, dense }: { item: Item; dense: boolean }) {
  const changes = fileChangeView(item);
  const stat = fileChangeStat(item);

  return (
    <StepShell
      item={item}
      dense={dense}
      icon={stepIcon("edit")}
      title={`${stepTitle(item)}（${changes.length}）`}
      summary={stepSummary(item)}
      meta={
        (stat.added > 0 || stat.removed > 0) && (
          <span className="shrink-0 text-[10.5px]">
            <span className="text-ok">+{stat.added}</span> <span className="text-danger">−{stat.removed}</span>
          </span>
        )
      }
    >
      <FileChangeBody changes={changes} />
    </StepShell>
  );
}

function FileChangeBody({ changes }: { changes: ReturnType<typeof fileChangeView> }) {
  return (
    <div className="divide-y divide-line rounded-lg border border-line bg-canvas">
      {changes.map((c, idx) => (
        <div key={`${c.path}-${idx}`} className="px-3 py-2">
          <div className="flex items-center gap-2 text-xs mb-1">
            <KindBadge kind={c.kind} />
            <span className="mono text-ink">{c.path}</span>
            {c.movePath && <span className="text-muted mono">→ {c.movePath}</span>}
          </div>
          {c.diff && (
            <pre className="mono m-0 overflow-x-auto whitespace-pre-wrap break-all rounded border border-line bg-code p-2 text-[11.5px] leading-relaxed text-code-ink">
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

function PlanItemCard({ item, dense }: { item: Item; dense: boolean }) {
  const text = planItemText(item);
  return (
    <StepShell item={item} dense={dense} icon={stepIcon("plan")} title={stepTitle(item)} summary={stepSummary(item)}>
      <div className="md rounded-lg border border-brand/30 bg-brand-soft/30 px-3 py-2 text-sm text-ink">
        <Markdown text={text} />
      </div>
    </StepShell>
  );
}

/**
 * CollabAgentStatus（子代理状态机：agentsStates[threadId].status）→ 步骤状态。
 *
 * 只给**单个子代理行**用：协作工具调用自己的 `status` 是
 * CollabAgentToolCallStatus（inProgress / completed / failed / interrupted），
 * 走 `stepStatus(item)` 那一套，别把两张表混用。
 */
const AGENT_STATUS: Record<string, StepStatus> = {
  pendingInit: { tone: "run", label: "准备中" },
  running: { tone: "run", label: "运行中" },
  completed: { tone: "ok", label: "已完成" },
  interrupted: { tone: "warn", label: "已中断" },
  errored: { tone: "fail", label: "出错" },
  shutdown: { tone: "off", label: "已关闭" },
  notFound: { tone: "fail", label: "找不到" },
};

function agentStatus(status: string): StepStatus {
  return AGENT_STATUS[status] ?? { tone: "off", label: status || "未知" };
}

/** 子代理 thread 的短 id（UUID 太长，列表里只取前 8 位）。 */
function shortID(id: string): string {
  return id ? `${id.slice(0, 8)}…` : "";
}

function CollabCard({ item, dense }: { item: Item; dense: boolean }) {
  const v = collabView(item);
  const showSubagent = useAppStore((s) => s.showSubagent);
  const single = v.receiverThreadIds.length === 1 ? v.receiverThreadIds[0] : "";
  const openOne = () => {
    if (single) showSubagent(single, v.prompt ? v.prompt.split("\n")[0].slice(0, 40) : stepTitle(item));
  };

  return (
    <StepShell
      item={item}
      dense={dense}
      icon={stepIcon("subagents")}
      title={stepTitle(item)}
      summary={stepSummary(item)}
      meta={v.reasoningEffort && <span className="shrink-0 text-[10.5px] text-faint">{v.reasoningEffort}</span>}
    >
      <div className="space-y-2 rounded-lg border border-line bg-canvas px-3 py-2">
        {v.model && (
          <div className="text-[11px] text-muted">
            模型：<span className="mono text-ink-2">{v.model}</span>
          </div>
        )}
        {v.prompt && (
          <div className="text-xs text-muted whitespace-pre-wrap break-words line-clamp-4">{v.prompt}</div>
        )}
        {v.agents.length > 0 && (
          <div className="space-y-1">
            {v.agents.map((a) => {
              const as = agentStatus(a.status);
              return (
                <div key={a.threadId} className="flex flex-wrap items-center gap-2 text-[11px] text-muted">
                  <button
                    type="button"
                    onClick={() => showSubagent(a.threadId, a.message || stepTitle(item))}
                    title="打开子代理对话"
                    className="mono text-ink-2 underline decoration-dotted underline-offset-2 hover:text-brand"
                  >
                    {shortID(a.threadId)}
                  </button>
                  <span className={`rounded bg-panel-strong px-1.5 ${toneClass(as.tone)}`}>{as.label}</span>
                  {a.message && <span className="max-w-full truncate">{a.message}</span>}
                </div>
              );
            })}
          </div>
        )}
        {/* 没有 agentsStates（例如 spawn 刚发出、状态还没回来）时，用 receiverThreadIds
            给一个入口：子代理已经存在了，只是状态未知。 */}
        {v.agents.length === 0 && v.receiverThreadIds.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {v.receiverThreadIds.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => showSubagent(id, stepTitle(item))}
                title="打开子代理对话"
                className="mono text-[11px] text-ink-2 underline decoration-dotted underline-offset-2 hover:text-brand"
              >
                {shortID(id)}
              </button>
            ))}
          </div>
        )}
        {v.agents.length === 1 && single && (
          <button type="button" onClick={openOne} className="text-[11px] text-brand hover:underline">
            查看子代理对话 →
          </button>
        )}
      </div>
    </StepShell>
  );
}

function SubAgentActivityCard({ item, dense }: { item: Item; dense: boolean }) {
  const v = subAgentActivityView(item);
  const showSubagent = useAppStore((s) => s.showSubagent);
  return (
    <StepShell
      item={item}
      dense={dense}
      icon={stepIcon("subagents")}
      title={stepTitle(item)}
      summary={v.agentPath || v.agentThreadId}
      meta={v.model && <span className="shrink-0 text-[10.5px] text-faint">{v.model}</span>}
    >
      {v.agentThreadId ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          <button
            type="button"
            onClick={() => showSubagent(v.agentThreadId, v.agentPath || "子代理")}
            title="打开子代理对话"
            className="mono text-ink-2 underline decoration-dotted underline-offset-2 hover:text-brand"
          >
            {shortID(v.agentThreadId)}
          </button>
          {v.agentPath && <span className="mono text-ink-2">{v.agentPath}</span>}
        </div>
      ) : (
        <div className="text-xs text-muted">{v.agentPath || "没有子代理 id"}</div>
      )}
    </StepShell>
  );
}

function WebSearchCard({ item, dense }: { item: Item; dense: boolean }) {
  const v = webSearchView(item);
  return (
    <StepShell item={item} dense={dense} icon={stepIcon("web")} title={stepTitle(item)} summary={stepSummary(item)}>
      <div className="space-y-1 rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-ink-2">
        <div className="whitespace-pre-wrap break-words">{v.query || v.url || "(搜索中)"}</div>
        {v.url && v.query && <div className="mono truncate text-[11px] text-muted">{v.url}</div>}
      </div>
    </StepShell>
  );
}

function GenericToolCard({ item, dense }: { item: Item; dense: boolean }) {
  const v = genericToolView(item);
  const hasBody = Boolean(v.input || v.output || v.error);
  return (
    <StepShell
      item={item}
      dense={dense}
      icon={stepIcon(stepKind(item))}
      title={stepTitle(item)}
      summary={v.title}
      meta={v.subtitle && <span className="shrink-0 text-[10.5px] text-faint">{v.subtitle}</span>}
    >
      {hasBody ? <GenericToolBody v={v} /> : undefined}
    </StepShell>
  );
}

function GenericToolBody({ v }: { v: ReturnType<typeof genericToolView> }) {
  return (
    <div className="space-y-2 rounded-lg border border-line bg-canvas px-3 py-2">
      {v.input && (
        <div>
          <div className="text-[11px] text-faint">输入</div>
          <pre className="mono m-0 max-h-40 overflow-y-auto whitespace-pre-wrap break-all text-[11px] text-ink-2">
            {v.input}
          </pre>
        </div>
      )}
      {v.output && (
        <div>
          <div className="text-[11px] text-faint">输出</div>
          <pre className="mono m-0 max-h-48 overflow-y-auto whitespace-pre-wrap break-all text-[11px] text-ink-2">
            {v.output}
          </pre>
        </div>
      )}
      {v.error && <div className="text-xs text-danger">{v.error}</div>}
    </div>
  );
}

/**
 * 只有一行说明的步骤（等待 / 图片查看 / hook 提示 / 评审 / 上下文压缩 / 图片生成）：
 * 外壳照旧给步骤名 + 摘要 + 状态，点开看那一行正文。
 */
function SimpleStep({ item, dense, body }: { item: Item; dense: boolean; body: string }) {
  return (
    <StepShell
      item={item}
      dense={dense}
      icon={stepIcon(stepKind(item))}
      title={stepTitle(item)}
      summary={stepSummary(item)}
    >
      {body ? (
        <div className="whitespace-pre-wrap break-words rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-ink-2">
          {body}
        </div>
      ) : undefined}
    </StepShell>
  );
}

function toneClass(tone: StepStatus["tone"]): string {
  switch (tone) {
    case "run":
      return "text-brand";
    case "fail":
      return "text-danger";
    case "warn":
      return "text-warn";
    case "ok":
      return "text-ok";
    default:
      return "text-muted";
  }
}
