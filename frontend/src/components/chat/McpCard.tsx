// 内置 MCP 工具（codexwebui-web / codexwebui-browser / codexwebui-office）的专属卡片。
//
// 为什么要有（对齐 ccweb 的 WebCard / BrowserCard / OfficeCard）：兜底卡片把
// arguments / result 整段 JSON 塞进 <pre>——搜索结果里标题与链接用等宽字体连成一片、
// 链接点不开；browser_open 打开的是哪个地址、browser_screenshot 存了哪个文件、
// office_render 渲染出来的图，全都埋在花括号里（图干脆看不到）。
//
// 解析全在 `lib/mcpTools` 的纯函数里（认不出就退回原文），这里只负责画。
// 外壳统一走 `StepShell`（步骤名 / 摘要 / 状态来自 `lib/steps`）。
//
// **界面不展示文件系统路径**（AGENTS.md 的 UI 硬规矩）：摘要与结果里的绝对路径
// 一律在 `lib/mcpTools` 里换成文件名，卡片不自己拼路径。
import { useState, type ReactNode } from "react";
import type { Item } from "../../transport/types";
import { mcpCallView, type McpCallView } from "../../lib/items";
import { stepKind, stepSummary, stepTitle } from "../../lib/steps";
import {
  browserOptionKeys,
  browserScript,
  mcpKind,
  mcpOptions,
  officeEnvLabel,
  officeEnvVerdict,
  officeOptionKeys,
  officeSpec,
  officeSpecSummary,
  parseBrowserResult,
  parseOfficeResult,
  parseWebFetch,
  parseWebSearch,
  unknownArgs,
  type BrowserResult,
  type McpOption,
  type WebFetchResult,
  type WebSearchResult,
} from "../../lib/mcpTools";
import { Collapsible } from "../common/Collapsible";
import { IconGlobe, IconImage, IconMonitor, IconWrench } from "../common/Icons";
import { StepShell } from "./StepShell";
import { stepIcon } from "./StepIcon";
import { formatElapsed } from "../../lib/backgroundTerminals";
import { Markdown } from "./Markdown";

/* ------------------------------------------------------------ 正文零件 */

/** 正文里统一的框（与 `Collapsible` / `StepShell` 同一组圆角与边框 token）。 */
const PANEL_BOX = "rounded-xl border border-line bg-canvas";

function OptionRow({ options }: { options: McpOption[] }) {
  if (options.length === 0) return null;
  return (
    <div className={`${PANEL_BOX} flex flex-wrap gap-x-3 gap-y-1 px-3 py-2 font-mono text-[11px] text-faint`}>
      {options.map((o) => (
        <span key={o.key} className="min-w-0 truncate" title={`${o.key}=${o.value}`}>
          {o.key}=<span className="text-muted">{o.value}</span>
        </span>
      ))}
    </div>
  );
}

/** 其它参数（schema 之外的字段；正常路径上为空）。 */
function UnknownArgs({ tool, args }: { tool: string; args: McpCallView["args"] }) {
  const json = unknownArgs(tool, args);
  if (json === "") return null;
  return (
    <Collapsible title="其它参数" summary="{}">
      <pre className="mono thin-scroll -mr-3 max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 text-[11px] text-ink-2">
        {json}
      </pre>
    </Collapsible>
  );
}

/** 结果原文：短结果包框、长结果进折叠块（判据是行数，不是工具名）。 */
function ResultText({
  text,
  error = false,
  foldOver = 6,
  content,
}: {
  text: string;
  error?: boolean;
  foldOver?: number;
  /** 已经有结构化排版时给这一份（Markdown 正文），本组件只管外壳。 */
  content?: ReactNode;
}) {
  if (text === "") return null;
  const lines = text.split("\n").length;
  const body = content ?? (
    <pre
      className={`thin-scroll -mr-3 max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono text-[11.5px] leading-relaxed ${
        error ? "text-danger" : "text-ink-2"
      }`}
    >
      {text}
    </pre>
  );
  if (lines > foldOver) {
    return (
      <Collapsible title={error ? "失败原因" : "结果"} summary={`${lines} 行`}>
        {body}
      </Collapsible>
    );
  }
  return <div className={`${PANEL_BOX} px-3 py-2`}>{body}</div>;
}

/** 一段要摆出来看的原文（browser_eval 的脚本）。 */
function SourceBlock({ label, code }: { label: string; code: string }) {
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-faint">{label}</div>
      <div className={`${PANEL_BOX} overflow-hidden`}>
        <pre className="mono thin-scroll max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] px-3 py-2 text-[11.5px] text-ink-2">
          {code}
        </pre>
      </div>
    </div>
  );
}

/** 结果里的图片（office_render 的渲染图）：点开看大图。 */
function ResultImages({ images }: { images: string[] }) {
  const [zoom, setZoom] = useState("");
  if (images.length === 0) return null;
  return (
    <>
      <div className="flex flex-wrap gap-2">
        {images.map((src, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setZoom(src)}
            className="shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-line"
            title="点开看大图"
            aria-label="预览图片"
          >
            <img src={src} alt="工具结果图片" className="max-h-80 w-auto" loading="lazy" />
          </button>
        ))}
      </div>
      {zoom !== "" && (
        <div
          role="dialog"
          aria-label="图片预览"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setZoom("")}
        >
          <img src={zoom} alt="工具结果图片" className="max-h-full max-w-full rounded-lg" />
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------ 联网搜索 */

function WebSearchBody({ v }: { v: McpCallView }) {
  const parsed = parseWebSearch(v.resultText);
  return (
    <div className="space-y-2">
      <OptionRow options={mcpOptions(v.args, ["max_results"])} />
      {v.resultText === "" ? (
        <p className="text-xs text-faint">（等待结果）</p>
      ) : !parsed.parsed ? (
        <ResultText text={v.resultText} error={v.error !== ""} />
      ) : parsed.empty !== "" ? (
        <div className={`${PANEL_BOX} px-3 py-2 text-xs text-ink-2`}>{parsed.empty}</div>
      ) : (
        <SearchHits parsed={parsed} />
      )}
      <UnknownArgs tool={v.tool} args={v.args} />
    </div>
  );
}

function SearchHits({ parsed }: { parsed: WebSearchResult }) {
  const header = parsed.engine !== "" || parsed.note !== "" || parsed.truncated;
  return (
    <div className={`${PANEL_BOX} overflow-hidden`}>
      {header && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-2 text-[11px] text-faint">
          {parsed.engine !== "" && <span className="rounded-full bg-panel-strong px-2 py-0.5">{parsed.engine}</span>}
          {/* 降级原因要写出来：它解释了「为什么只有短摘要」「为什么可能不全」。 */}
          {parsed.note !== "" && <span className="text-warn">{parsed.note}</span>}
          {parsed.truncated && <span>显示前 {parsed.hits.length} 条</span>}
        </div>
      )}
      <ul className="thin-scroll max-h-80 divide-y divide-line/60 overflow-y-auto">
        {parsed.hits.map((hit, i) => (
          <li key={`${hit.url}-${i}`} className="px-3 py-2">
            <div className="text-[13px] font-medium leading-snug text-ink">{hit.title}</div>
            {(hit.url !== "" || hit.site !== "") && (
              <div className="mt-0.5 flex min-w-0 items-baseline gap-2">
                {hit.url !== "" ? (
                  <a
                    href={hit.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    title={hit.url}
                    className="min-w-0 truncate font-mono text-[11px] text-brand underline decoration-brand/40 underline-offset-2 hover:decoration-brand"
                  >
                    {hit.url}
                  </a>
                ) : (
                  <span className="font-mono text-[11px] text-muted">{hit.site}</span>
                )}
                {hit.site !== "" && hit.url !== "" && (
                  <span className="shrink-0 text-[11px] text-faint">{hit.site}</span>
                )}
                {hit.date !== "" && <span className="shrink-0 text-[11px] text-faint">{hit.date}</span>}
              </div>
            )}
            {hit.snippet !== "" && <p className="mt-1 text-xs leading-relaxed text-ink-2">{hit.snippet}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------ 网页抓取 */

function WebFetchBody({ v }: { v: McpCallView }) {
  const parsed = parseWebFetch(v.resultText);
  const requestedUrl = typeof v.args?.url === "string" ? v.args.url.trim() : "";
  if (v.resultText === "") {
    return (
      <div className="space-y-2">
        <p className="text-xs text-faint">（等待结果）</p>
        <UnknownArgs tool={v.tool} args={v.args} />
      </div>
    );
  }
  if (!parsed.parsed) {
    return (
      <div className="space-y-2">
        <ResultText text={v.resultText} error={v.error !== ""} />
        <UnknownArgs tool={v.tool} args={v.args} />
      </div>
    );
  }
  const showUrl = parsed.url !== "" && parsed.url !== requestedUrl;
  return (
    <div className="space-y-2">
      {(parsed.source !== "" || parsed.note !== "") && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-faint">
          {parsed.source !== "" && <span>{parsed.source}</span>}
          {parsed.note !== "" && <span className="text-warn">{parsed.note}</span>}
        </div>
      )}
      {(parsed.title !== "" || showUrl) && (
        <div className={`${PANEL_BOX} px-3 py-2`}>
          {parsed.title !== "" && <div className="text-[13px] font-medium text-ink">{parsed.title}</div>}
          {/* 地址标题行已经给过一份；只有入参与结果不一致时才在这里补。 */}
          {showUrl && (
            <a
              href={parsed.url}
              target="_blank"
              rel="noreferrer noopener"
              className="min-w-0 truncate font-mono text-[11px] text-brand underline decoration-brand/40 underline-offset-2"
            >
              {parsed.url}
            </a>
          )}
        </div>
      )}
      {parsed.text !== "" && <FetchText parsed={parsed} error={v.error !== ""} />}
      <UnknownArgs tool={v.tool} args={v.args} />
    </div>
  );
}

/** 抓取正文：DeepSeek 那一路是 Markdown（走 `Markdown`），直连抓取是纯文本（走 `<pre>`）。 */
function FetchText({ parsed, error }: { parsed: WebFetchResult; error: boolean }) {
  const lines = parsed.text.split("\n").length;
  const body = parsed.markdown ? (
    <div className="md thin-scroll -mr-3 max-h-80 overflow-y-auto pr-3 text-xs leading-relaxed text-ink-2">
      <Markdown text={parsed.text} />
    </div>
  ) : (
    <pre
      className={`thin-scroll -mr-3 max-h-80 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 font-mono text-[11.5px] leading-relaxed ${
        error ? "text-danger" : "text-ink-2"
      }`}
    >
      {parsed.text}
    </pre>
  );
  if (lines > 8) {
    return (
      <Collapsible title={error ? "失败原因" : "正文"} summary={`${lines} 行`}>
        {body}
      </Collapsible>
    );
  }
  return <div className={`${PANEL_BOX} px-3 py-2`}>{body}</div>;
}

/* ------------------------------------------------------------ 浏览器 */

function BrowserBody({ v }: { v: McpCallView }) {
  const parsed = parseBrowserResult(v.tool, v.resultText);
  const script = browserScript(v.args);
  return (
    <div className="space-y-2">
      {script !== "" && <SourceBlock label="脚本" code={script} />}
      <OptionRow options={mcpOptions(v.args, browserOptionKeys(v.tool))} />
      {v.resultText === "" ? (
        <p className="text-xs text-faint">（等待结果）</p>
      ) : (
        <BrowserResultView parsed={parsed} error={v.error !== ""} />
      )}
      <UnknownArgs tool={v.tool} args={v.args} />
    </div>
  );
}

function BrowserResultView({ parsed, error }: { parsed: BrowserResult; error: boolean }) {
  return (
    <div className="space-y-2">
      {parsed.head.length > 0 && (
        <div className={`${PANEL_BOX} space-y-0.5 px-3 py-2 text-xs text-ink-2`}>
          {parsed.head.map((line, i) => (
            <div key={i} className="break-words">
              {line}
            </div>
          ))}
        </div>
      )}
      {parsed.refsTitle !== "" && (
        <div className={`${PANEL_BOX} overflow-hidden`}>
          <div className="border-b border-line px-3 py-2 text-[11px] text-faint">{parsed.refsTitle}</div>
          {parsed.refs.length === 0 ? (
            <div className="px-3 py-2 text-xs text-faint">（没有可交互元素）</div>
          ) : (
            <ul className="thin-scroll max-h-80 divide-y divide-line/60 overflow-y-auto">
              {parsed.refs.map((r) => (
                <li key={r.ref} className="flex items-baseline gap-2 px-3 py-1.5 text-[11.5px]">
                  <span className="shrink-0 rounded bg-panel-strong px-1.5 font-mono text-ink-2">{r.ref}</span>
                  <span className="shrink-0 font-mono text-faint">{r.role}</span>
                  <span className={`min-w-0 flex-1 truncate ${r.disabled ? "text-faint line-through" : "text-ink-2"}`}>
                    {r.name}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {parsed.body !== "" && <ResultText text={parsed.body} error={error} />}
    </div>
  );
}

/* ------------------------------------------------------------ Office */

function OfficeBody({ v }: { v: McpCallView }) {
  const parsed = parseOfficeResult(v.tool, v.resultText);
  const options = mcpOptions(v.args, officeOptionKeys(v.tool));
  const spec = v.tool === "office_create" ? officeSpec(v.args) : "";
  return (
    <div className="space-y-2">
      <OptionRow options={options} />
      {v.resultText === "" ? (
        <p className="text-xs text-faint">（等待结果）</p>
      ) : parsed.env ? (
        <div className={`${PANEL_BOX} space-y-1 px-3 py-2 text-xs text-ink-2`}>
          {parsed.env.engine !== "" && <div>{parsed.env.engine}</div>}
          {parsed.env.python !== "" && <div>{parsed.env.python}</div>}
          {parsed.env.conclusion !== "" && <div className="font-medium text-ink">{parsed.env.conclusion}</div>}
        </div>
      ) : parsed.lines.length > 0 ? (
        <div className={`${PANEL_BOX} space-y-1 px-3 py-2 text-xs ${v.error !== "" ? "text-danger" : "text-ink-2"}`}>
          {parsed.lines.map((line, i) => (
            <div key={i} className="break-words">
              {line}
            </div>
          ))}
        </div>
      ) : null}
      <ResultImages images={v.images} />
      {spec !== "" && (
        <Collapsible title="生成内容" summary={officeSpecSummary(v.args)}>
          <pre className="mono thin-scroll -mr-3 max-h-60 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] pr-3 text-[11px] text-ink-2">
            {spec}
          </pre>
        </Collapsible>
      )}
      <UnknownArgs tool={v.tool} args={v.args} />
    </div>
  );
}

/* ------------------------------------------------------------ 卡片入口 */

function cardIcon(v: McpCallView, item: Item) {
  const kind = mcpKind(v.server, v.tool);
  if (kind === "web") return <IconGlobe size={13} />;
  if (kind === "browser") return <IconMonitor size={13} />;
  if (kind === "office") {
    return v.tool === "office_render" ? <IconImage size={13} /> : <IconWrench size={13} />;
  }
  return stepIcon(stepKind(item));
}

/**
 * 内置 MCP 工具的专属卡片（联网搜索 / 网页抓取 / 浏览器 / Office）。
 *
 * 步骤名与摘要走 `lib/steps`（`stepTitle` 给「联网搜索」「打开网页」这类动作名，
 * `stepSummary` 给搜索词 / 地址 / ref / 文件名），这里不自己拼文案。
 */
export function McpCard({ item, dense }: { item: Item; dense: boolean }) {
  const v = mcpCallView(item);
  const kind = mcpKind(v.server, v.tool);
  const title = stepTitle(item);
  const summary = stepSummary(item);

  let body: ReactNode;
  if (kind === "web" && v.tool === "web_search") body = <WebSearchBody v={v} />;
  else if (kind === "web") body = <WebFetchBody v={v} />;
  else if (kind === "browser") body = <BrowserBody v={v} />;
  else body = <OfficeBody v={v} />;

  // 右侧附加信息：耗时；office_env 另给结论（这台机器到底能干什么，不必展开）。
  const envLabel =
    v.tool === "office_env"
      ? officeEnvLabel(officeEnvVerdict(parseOfficeResult(v.tool, v.resultText).env?.conclusion ?? ""))
      : "";
  const meta =
    envLabel !== "" ? (
      <span className="shrink-0 text-[10.5px] text-faint">{envLabel}</span>
    ) : v.durationMs !== undefined && v.durationMs > 0 ? (
      <span className="shrink-0 text-[10.5px] text-faint">{formatElapsed(v.durationMs)}</span>
    ) : undefined;

  return (
    <StepShell
      item={item}
      dense={dense}
      icon={cardIcon(v, item)}
      title={title}
      summary={summary}
      meta={meta}
    >
      {body}
    </StepShell>
  );
}

/** 这个 mcpToolCall 有没有专属卡片（没有就走兜底卡片）。 */
export function isBuiltinMcpItem(item: Item): boolean {
  if (item.type !== "mcpToolCall") return false;
  const v = mcpCallView(item);
  return mcpKind(v.server, v.tool) !== "";
}
