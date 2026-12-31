// 内置 MCP 工具（codexwebui-web / codexwebui-browser / codexwebui-office）的卡片解析（纯函数）。
//
// 为什么需要：mcpToolCall 的兜底卡片把 arguments / result 整段塞进 <pre>——web_search
// 的结果是后端拼好的一段中文文本，标题与链接用等宽字体连成一片、点不开；browser_snapshot
// 的 ref 清单、office_render 的渲染图全埋在 JSON 里。这里按「自己定的入参 schema 与
// 后端拼的固定文案」解析成结构化字段（口径对齐 ccweb 的 lib/webTools / browserTools /
// officeTools），组件只负责画。
//
// **认不出就退回原文**：后端改了措辞时卡片退回可读的纯文本，绝不变空白。
// 后端文案的权威定义在 cmd/codexwebui/mcpweb.go / mcpbrowser.go / mcpoffice.go。
//
// 入参一侧是结构化的（自己定的 schema），不依赖文案；结果一侧按固定开头的中文解析。
import { baseName } from "./filePath";

export type BuiltinMcpKind = "web" | "browser" | "office";

/** 三条内置 MCP 服务的名字（gateway/mcp_builtin.go 的常量）。 */
export const MCP_WEB_SERVER = "codexwebui-web";
export const MCP_BROWSER_SERVER = "codexwebui-browser";
export const MCP_OFFICE_SERVER = "codexwebui-office";

/** 内置工具的短名 → 中文动作（与 ccweb 的 MCP_TOOL_LABELS 同一条口径）。 */
const TOOL_LABELS: Record<string, string> = {
  web_search: "联网搜索",
  web_fetch: "网页抓取",
  browser_open: "打开网页",
  browser_snapshot: "页面快照",
  browser_text: "读取网页正文",
  browser_click: "点击元素",
  browser_type: "填写输入",
  browser_press: "按键",
  browser_screenshot: "网页截图",
  browser_eval: "执行页面脚本",
  browser_status: "浏览器状态",
  browser_close: "关闭浏览器",
  office_create: "生成 Office 文档",
  office_render: "渲染文档预览",
  office_convert: "转换文档格式",
  office_recalculate: "重算表格公式",
  office_env: "检查 Office 环境",
};

/** 服务名 → 种类；不是内置服务时返回空串。 */
export function mcpKind(server: string, tool: string): BuiltinMcpKind | "" {
  switch (server) {
    case MCP_WEB_SERVER:
      return tool === "web_search" || tool === "web_fetch" ? "web" : "";
    case MCP_BROWSER_SERVER:
      return tool.startsWith("browser_") ? "browser" : "";
    case MCP_OFFICE_SERVER:
      return tool.startsWith("office_") ? "office" : "";
    default:
      return "";
  }
}

/** 内置工具的中文动作名；没收录的工具（或第三方服务）返回空串。 */
export function mcpToolLabel(server: string, tool: string): string {
  if (mcpKind(server, tool) === "") return "";
  return TOOL_LABELS[tool] ?? "";
}

/** 是不是有专属卡片的内置工具（注册表按它分派，其余 mcpToolCall 走兜底卡片）。 */
export function isBuiltinMcpTool(server: string, tool: string): boolean {
  return mcpToolLabel(server, tool) !== "";
}

function textOf(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 一行 `key=value` 的调参项（空值 / false / 0 是默认值噪音，不显示）。 */
export interface McpOption {
  key: string;
  value: string;
}

export function mcpOptions(args: Record<string, unknown> | null, keys: readonly string[]): McpOption[] {
  if (!args) return [];
  const out: McpOption[] = [];
  for (const key of keys) {
    const v = args[key];
    if (v === undefined || v === null || v === "" || v === false || v === 0) continue;
    let value: string;
    if (typeof v === "string") value = v.trim();
    else if (typeof v === "boolean" || typeof v === "number") value = String(v);
    else if (Array.isArray(v)) value = v.map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x))).join(",");
    else value = JSON.stringify(v);
    if (value === "") continue;
    out.push({ key, value });
  }
  return out;
}

/* ------------------------------------------------------------ 摘要与标题 */

/** 这一步作用在什么上（步骤行摘要）：搜索词 / 地址 / ref / 文件名。 */
export function mcpToolSummary(server: string, tool: string, args: Record<string, unknown> | null): string {
  const a = args ?? {};
  const kind = mcpKind(server, tool);
  if (kind === "web") {
    if (tool === "web_fetch") return textOf(a.url);
    return textOf(a.query);
  }
  if (kind === "browser") {
    switch (tool) {
      case "browser_open":
        return browserTargetText(textOf(a.url));
      case "browser_text":
        return textOf(a.selector);
      case "browser_click":
      case "browser_type": {
        const parts: string[] = [];
        for (const key of ["ref", "selector", "text"]) {
          const val = textOf(a[key]);
          if (val !== "") parts.push(`${key} ${val}`);
        }
        return parts.join(" · ");
      }
      case "browser_press":
        return textOf(a.key);
      case "browser_screenshot": {
        const p = textOf(a.path);
        return p ? baseName(p) : "";
      }
      default:
        return "";
    }
  }
  if (kind === "office") {
    const p = textOf(a.path);
    return p ? baseName(p) : "";
  }
  return "";
}

/** 地址：http(s) 原样，file:// 或裸路径只留文件名（界面不展示文件系统路径）。 */
function browserTargetText(raw: string): string {
  if (raw === "") return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^file:\/\//i.test(raw) || raw.startsWith("/") || raw.startsWith("./") || raw.startsWith("../")) {
    return baseName(raw.replace(/^file:\/\//i, ""));
  }
  return raw;
}

/** 渲染出来的图有几张（office_render 结果头 `已渲染 N 张图`）。 */
export function officeRenderedCount(text: string): number {
  const m = /已渲染 (\d+) 张图/.exec(text ?? "");
  return m ? Number(m[1]) : 0;
}

/** 标题：在动作名上补产物类型 / 目标格式 / 渲染张数（对齐 ccweb 的 officeTitle）。 */
export function mcpToolTitle(server: string, tool: string, args: Record<string, unknown> | null, text: string): string {
  const base = mcpToolLabel(server, tool);
  if (base === "") return "";
  const a = args ?? {};
  if (tool === "office_create") {
    const kind = textOf(a.kind);
    return kind !== "" ? `${base} ${kind}` : base;
  }
  if (tool === "office_convert") {
    const format = textOf(a.format);
    return format !== "" ? `${base} → ${format}` : base;
  }
  if (tool === "office_render") {
    const n = officeRenderedCount(text);
    return n > 0 ? `${base} · ${n} 张` : base;
  }
  return base;
}

/* ------------------------------------------------------------ 路径脱敏 */

/**
 * 把文本里的绝对路径换回文件名（界面禁止展示文件系统路径，AGENTS.md 的 UI 硬规矩）。
 *
 * 只替换「独立出现」的路径：前面紧挨着字母 / 数字 / `:` / `/` 的（URL 里的 `/`）不动，
 * 所以 `https://a/b` 原样保留，而 `已生成 docx：/vol1/.../report.docx` 只剩 report.docx。
 * `file://` 地址是本地文件路径，一样只留文件名。网页正文与搜索结果**不走这里**
 * （那是用户要看的内容，不是我们的路径展示）。
 */
export function stripAbsPaths(s: string): string {
  if (!s) return "";
  return s
    .replace(/file:\/\/[^\s"'`<>()[\]（），。；;、]+/gi, (m) => baseName(m.replace(/^file:\/\//i, "")))
    .replace(/(?<![A-Za-z0-9_.:/])\/[^\s"'`<>()[\]（），。；;、]+/g, (m) => baseName(m));
}

/* ------------------------------------------------------------ web_search */

export interface SearchHit {
  title: string;
  url: string;
  site: string;
  date: string;
  snippet: string;
}

export interface WebSearchResult {
  /** 认不认得这段文本（`查询：…，共 N 条结果` 或 `没有找到结果（查询：…）`）。 */
  parsed: boolean;
  query: string;
  total: number;
  engine: string;
  /** 降级原因（为什么不是别的引擎）；空串表示没降级。 */
  note: string;
  hits: SearchHit[];
  /** 一条都没搜到时的说明。 */
  empty: string;
  /** 被截断了（后端按 maxSearchText 截断，hits 少于 total）。 */
  truncated: boolean;
}

const EMPTY_SEARCH: WebSearchResult = {
  parsed: false,
  query: "",
  total: 0,
  engine: "",
  note: "",
  hits: [],
  empty: "",
  truncated: false,
};

/**
 * 解析 `formatSearchResults` 的输出（mcpweb.go）：
 *
 *     查询：今日新闻，共 9 条结果（来源：Bing）
 *     说明：DeepSeek 调用失败（…）
 *
 *     1. 标题
 *        https://…
 *        站点：example.com
 *        日期：…
 *        摘要：…
 *
 * 逐行推进，不做整段正则（摘要里可能带换行、链接里带 `&`）。认不出标题行就整条判为未解析，
 * 卡片退回原文。
 */
export function parseWebSearch(result: string | undefined): WebSearchResult {
  const text = (result ?? "").trim();
  if (text === "") return EMPTY_SEARCH;

  const lines = text.split("\n");
  const none = /^没有找到结果（查询：(.*)）/.exec(lines[0] ?? "");
  if (none) {
    return { ...EMPTY_SEARCH, parsed: true, query: (none[1] ?? "").trim(), empty: text };
  }

  const head = /^查询：(.*)，共 (\d+) 条结果(?:（来源：(.*)）)?\s*$/.exec(lines[0] ?? "");
  if (!head) return EMPTY_SEARCH;

  const out: WebSearchResult = {
    parsed: true,
    query: (head[1] ?? "").trim(),
    total: Number(head[2] ?? 0),
    engine: (head[3] ?? "").trim(),
    note: "",
    hits: [],
    empty: "",
    truncated: false,
  };

  let current: SearchHit | null = null;
  for (const raw of lines.slice(1)) {
    const line = raw.trimEnd();
    const entry = /^\s*(\d+)\.\s*(.*)$/.exec(line);
    if (entry) {
      if (current) out.hits.push(current);
      current = { title: (entry[2] ?? "").trim(), url: "", site: "", date: "", snippet: "" };
      continue;
    }
    if (!current) {
      // 标题行下面、第一条结果之前：只可能是 `说明：…`（降级原因）。
      const note = /^说明：(.*)$/.exec(line.trim());
      if (note) out.note = (note[1] ?? "").trim();
      continue;
    }
    const field = /^\s*(地址|站点|日期|摘要)：(.*)$/.exec(line);
    if (!field) continue;
    const value = (field[2] ?? "").trim();
    switch (field[1]) {
      case "地址":
        current.url = value;
        break;
      case "站点":
        current.site = value;
        break;
      case "日期":
        current.date = value;
        break;
      case "摘要":
        current.snippet = value;
        break;
    }
  }
  if (current) out.hits.push(current);

  // 链接：后端在标题下一行写裸 URL（缩进）。上面那个循环只认 `字段：`，这里按位置补。
  let idx = -1;
  for (const raw of lines.slice(1)) {
    const entry = /^\s*(\d+)\.\s*/.exec(raw);
    if (entry) {
      idx = Number(entry[1]) - 1;
      continue;
    }
    const hit = out.hits[idx];
    if (!hit || hit.url !== "") continue;
    const candidate = raw.trim();
    if (/^https?:\/\//i.test(candidate)) hit.url = candidate;
  }

  out.truncated = out.hits.length < out.total;
  return out;
}

/* ------------------------------------------------------------ web_fetch */

export interface WebFetchResult {
  parsed: boolean;
  /** 正文来自哪一路：`直连抓取…` 或空串（DeepSeek 那一路的纯 Markdown）。 */
  source: string;
  note: string;
  title: string;
  url: string;
  text: string;
  /** 正文是不是 Markdown（DeepSeek 那一路是，直连抓取是静态 HTML 转出的纯文本）。 */
  markdown: boolean;
}

/**
 * 解析 `web_fetch` 的结果（mcpweb.go）：
 *   - 直连抓取（`formatFetched`）：`来源：…` / 可选 `说明：…` / `标题：…` / `地址：…` + 空行 + 正文；
 *   - DeepSeek `/fetch`（`search.FetchDetailed` 已解开信封）：整段就是 Markdown 正文；
 *   - 旧转录里未解开的 JSON 信封：`{"content":…,"title":…,"url":…}`。
 */
export function parseWebFetch(result: string | undefined): WebFetchResult {
  const text = (result ?? "").trim();
  if (text === "") return { parsed: false, source: "", note: "", title: "", url: "", text: "", markdown: false };

  const env = unwrapFetchEnvelope(text);
  if (env) {
    return {
      parsed: true,
      source: "DeepSeek",
      note: env.truncated ? "上游已截断，原页面更长" : "",
      title: env.title,
      url: env.url,
      text: env.content.trim(),
      markdown: true,
    };
  }

  if (text.startsWith("来源：")) {
    const lines = text.split("\n");
    const out: WebFetchResult = { parsed: true, source: "", note: "", title: "", url: "", text: "", markdown: false };
    const source = /^来源：(.*)$/.exec(lines[0] ?? "");
    if (source) out.source = (source[1] ?? "").trim();
    let i = 1;
    for (; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (line.trim() === "") {
        i += 1;
        break;
      }
      const note = /^说明：(.*)$/.exec(line);
      if (note) {
        out.note = (note[1] ?? "").trim();
        continue;
      }
      const title = /^标题：(.*)$/.exec(line);
      if (title) {
        out.title = (title[1] ?? "").trim();
        continue;
      }
      const url = /^地址：(.*)$/.exec(line);
      if (url) {
        out.url = (url[1] ?? "").trim();
        continue;
      }
      break;
    }
    out.text = lines.slice(i).join("\n").trim();
    return out;
  }

  const first = text.split("\n")[0] ?? "";
  const titleMatch = /^\*\*标题\*\*:\s*(.*)$/.exec(first);
  return {
    parsed: true,
    source: /^\*\*标题\*\*:/.test(text) ? "DeepSeek" : "",
    note: "",
    title: titleMatch ? (titleMatch[1] ?? "").trim() : "",
    url: "",
    text,
    markdown: true,
  };
}

interface FetchEnvelope {
  content: string;
  title: string;
  url: string;
  truncated: boolean;
}

function unwrapFetchEnvelope(text: string): FetchEnvelope | null {
  if (!text.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).content === "string") {
      const rec = parsed as Record<string, unknown>;
      return {
        content: rec.content as string,
        title: typeof rec.title === "string" ? rec.title : "",
        url: typeof rec.url === "string" ? rec.url : "",
        truncated: rec.truncated === true,
      };
    }
  } catch {
    // 截断 / 坏的 JSON：当作普通 Markdown 处理。
  }
  return null;
}

/* ------------------------------------------------------------ 浏览器 */

export interface BrowserRef {
  ref: string;
  role: string;
  name: string;
  disabled: boolean;
}

export interface BrowserResult {
  /** 空行之前的那几行（已打开 / 标题 / HTTP 状态 / 页面地址…）。 */
  head: string[];
  refsTitle: string;
  refs: BrowserRef[];
  /** 正文（browser_text 的页面正文 / browser_eval 的返回值 / 无元素时的提示）。 */
  body: string;
}

/**
 * 解析 `formatBrowserResult`（mcpbrowser.go）的输出。
 *
 * 形状由后端固定：
 *   - open：`已打开：<url>` / `标题：…` / `HTTP 状态：…` + 空行 + `可交互元素 N 个…：` + 每行 `  <ref>  <role>[/<type>]  <name>[  （禁用）]`；
 *   - snapshot：`当前页面：<url>（<title>）` + 空行 + 同上；
 *   - text：`页面：<url>（<title>）` + 空行 + 正文；
 *   - screenshot：`截图已保存：<path>（N KB）。…`（路径只留文件名）；
 *   - eval：纯返回值（整段当正文）。
 */
export function parseBrowserResult(tool: string, text: string | undefined): BrowserResult {
  const empty: BrowserResult = { head: [], refsTitle: "", refs: [], body: "" };
  const raw = (text ?? "").trim();
  if (raw === "") return empty;

  if (tool === "browser_screenshot") {
    const m = /截图已保存：(.+?)（(\d+) KB）/.exec(raw);
    if (m) {
      const size = m[2] ?? "0";
      return { ...empty, head: [`已保存截图 ${baseName(m[1] ?? "")}（${size} KB）`] };
    }
    return { ...empty, head: [stripAbsPaths(raw.split("\n")[0] ?? "")] };
  }
  if (tool === "browser_eval") {
    return { ...empty, body: raw };
  }

  const lines = raw.split("\n");
  const blank = lines.findIndex((l) => l.trim() === "");
  const headEnd = blank >= 0 ? blank : lines.length;
  const head = lines
    .slice(0, headEnd)
    .map((l) => stripAbsPaths(l.trim()))
    .filter(Boolean);
  const rest = lines.slice(blank >= 0 ? blank + 1 : headEnd).map((l) => l.trimEnd());

  const refsTitleIdx = rest.findIndex((l) => /^可交互元素 \d+ 个/.test(l.trim()));
  if (refsTitleIdx >= 0) {
    const refs: BrowserRef[] = [];
    for (const line of rest.slice(refsTitleIdx + 1)) {
      const ref = parseBrowserRef(line);
      if (ref) refs.push(ref);
    }
    return { head, refsTitle: (rest[refsTitleIdx] ?? "").trim(), refs, body: "" };
  }
  return { head, refsTitle: "", refs: [], body: rest.join("\n").trim() };
}

function parseBrowserRef(line: string): BrowserRef | null {
  if (!/^\s{2}\S/.test(line)) return null;
  const parts = line.trim().split(/\s{2,}/);
  if (parts.length < 2) return null;
  let rest = parts.slice(2);
  let disabled = false;
  if (rest[rest.length - 1] === "（禁用）") {
    disabled = true;
    rest = rest.slice(0, -1);
  }
  return {
    ref: parts[0] ?? "",
    role: parts[1] ?? "",
    name: rest.join("  "),
    disabled,
  };
}

/* ------------------------------------------------------------ Office */

export interface OfficeEnv {
  engine: string;
  python: string;
  conclusion: string;
}

export type OfficeEnvVerdict = "ready" | "create-only" | "view-only" | "none" | "unknown";

export interface OfficeResult {
  /** 面向读者的结果行（绝对路径已换成文件名）。 */
  lines: string[];
  /** `office_env` 的三段状态；其它工具为 null。 */
  env: OfficeEnv | null;
}

/** `office_env` 的结论 → 一句话判定（卡片标题行的状态胶囊）。 */
export function officeEnvVerdict(conclusion: string): OfficeEnvVerdict {
  if (conclusion.includes("生成 + 查看 + 转格式都能做")) return "ready";
  if (conclusion.includes("能生成文档，但看不了效果")) return "create-only";
  if (conclusion.includes("能看 / 转已有文档，但生成不了新文档")) return "view-only";
  if (conclusion.includes("Office 能力全都没有装")) return "none";
  return "unknown";
}

const ENV_VERDICT_LABEL: Record<OfficeEnvVerdict, string> = {
  ready: "全部可用",
  "create-only": "只能生成",
  "view-only": "只能看 / 转",
  none: "都没有装",
  unknown: "",
};

export function officeEnvLabel(verdict: OfficeEnvVerdict): string {
  return ENV_VERDICT_LABEL[verdict];
}

/**
 * 解析 Office 工具的结果（mcpoffice.go）。
 *
 * 路径一律只留文件名（UI 硬规矩）；「下一步该做什么」的提示行（调 office_render / 用 shell
 * 复制临时文件）是给模型的，不进卡片正文。
 */
export function parseOfficeResult(tool: string, text: string | undefined): OfficeResult {
  const raw = (text ?? "").trim();
  if (raw === "") return { lines: [], env: null };
  const lines = raw
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");

  if (tool === "office_env") {
    const env: OfficeEnv = { engine: "", python: "", conclusion: "" };
    for (const l of lines) {
      const t = l.trim();
      if (t.startsWith("引擎：")) env.engine = plain(t.slice("引擎：".length));
      else if (t.startsWith("Python 库：")) env.python = plain(t.slice("Python 库：".length));
      else if (t.startsWith("结论：")) env.conclusion = plain(t.slice("结论：".length));
    }
    if (env.engine !== "" || env.python !== "" || env.conclusion !== "") return { lines: [], env };
  }

  const out: string[] = [];
  for (const l of lines) {
    const t = l.trim();
    // 「下一步该做什么」的提示行是写给模型的（调 office_render / 用 shell 复制临时
    // 文件 / 不要 pip install），不进卡片正文。
    if (t.startsWith("**调 office_render")) continue;
    if (t.startsWith("**这是临时文件**")) continue;
    if (t.startsWith("用 shell 复制")) continue;
    if (t === "**输入文件没有被修改。**") continue;
    out.push(plain(stripAbsPaths(t)));
  }
  return { lines: out, env: null };
}

/** 去掉后端文案里的 `**` 粗体标记（卡片自己决定样式）。 */
function plain(s: string): string {
  return s.replace(/\*\*/g, "");
}

/* ------------------------------------------------------------ 入参键表 */

/** 每个工具进 `key=value` 调参行的键（目标字段已在标题行 / 摘要上，不重复）。 */
const BROWSER_OPTION_KEYS: Record<string, readonly string[]> = {
  browser_open: ["wait_until", "timeout_ms"],
  browser_snapshot: ["max_refs"],
  browser_text: ["max_chars"],
  browser_click: ["timeout_ms"],
  browser_type: ["clear", "submit"],
  browser_press: [],
  browser_screenshot: ["full_page"],
  browser_eval: ["max_chars"],
  browser_status: [],
  browser_close: [],
};

const OFFICE_OPTION_KEYS: Record<string, readonly string[]> = {
  office_create: [],
  office_render: ["pages", "sheet", "range", "dpi"],
  office_convert: ["sheet"],
  office_recalculate: [],
  office_env: [],
};

export function browserOptionKeys(tool: string): readonly string[] {
  return BROWSER_OPTION_KEYS[tool] ?? [];
}

export function officeOptionKeys(tool: string): readonly string[] {
  return OFFICE_OPTION_KEYS[tool] ?? [];
}

/** `office_create` 的内容 spec（不含 path；path 已进了摘要）。 */
export function officeSpec(args: Record<string, unknown> | null): string {
  if (!args) return "";
  const spec: Record<string, unknown> = {};
  for (const key of ["title", "author", "blocks", "sheets", "slides"]) {
    const v = args[key];
    if (v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)) spec[key] = v;
  }
  if (Object.keys(spec).length === 0) return "";
  try {
    return JSON.stringify(spec, null, 2);
  } catch {
    return "";
  }
}

/** `office_create` 内容 spec 的一句话摘要（折叠块标题右侧）。 */
export function officeSpecSummary(args: Record<string, unknown> | null): string {
  if (!args) return "";
  const parts: string[] = [];
  const blocks = args.blocks;
  if (Array.isArray(blocks) && blocks.length > 0) parts.push(`blocks ${blocks.length}`);
  const sheets = args.sheets;
  if (Array.isArray(sheets) && sheets.length > 0) parts.push(`sheets ${sheets.length}`);
  const slides = args.slides;
  if (Array.isArray(slides) && slides.length > 0) parts.push(`slides ${slides.length}`);
  return parts.join(" · ");
}

/** 各工具的 schema 键（`unknownArgs` 的判据；后端加了字段而这边没跟上时的兜底）。 */
const KNOWN_ARG_KEYS: Record<string, readonly string[]> = {
  web_search: ["query", "max_results"],
  web_fetch: ["url"],
  browser_open: ["url", "wait_until", "timeout_ms"],
  browser_snapshot: ["max_refs"],
  browser_text: ["selector", "max_chars"],
  browser_click: ["ref", "selector", "text", "timeout_ms"],
  browser_type: ["ref", "selector", "text", "clear", "submit"],
  browser_press: ["key"],
  browser_screenshot: ["path", "full_page"],
  browser_eval: ["script", "max_chars"],
  browser_status: [],
  browser_close: [],
  office_create: ["kind", "path", "title", "author", "blocks", "sheets", "slides"],
  office_render: ["path", "pages", "sheet", "range", "dpi"],
  office_convert: ["path", "format", "sheet"],
  office_recalculate: ["path", "format"],
  office_env: [],
};

/** schema 之外的入参（JSON 文本；没有时是空串）。不丢掉、也不假装没有。 */
export function unknownArgs(tool: string, args: Record<string, unknown> | null): string {
  if (!args) return "";
  const known = new Set(KNOWN_ARG_KEYS[tool] ?? []);
  const rest: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(args)) {
    if (known.has(key)) continue;
    if (value === undefined || value === null || value === "" || value === false || value === 0) continue;
    rest[key] = value;
    count += 1;
  }
  if (count === 0) return "";
  try {
    return JSON.stringify(rest, null, 2) ?? "";
  } catch {
    return "";
  }
}

/** `browser_eval` 的脚本（要单独成块展示的原文）。 */
export function browserScript(args: Record<string, unknown> | null): string {
  return textOf(args?.script);
}

