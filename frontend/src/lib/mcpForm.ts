// MCP 表单与展示的纯函数（「MCP 服务器」页用）。
//
// 单独成模块是为了可测：把「每行一个参数」「KEY=VALUE 的环境变量」「一行摘要」
// 这类容易写错的转换从组件里拿出来，组件只负责渲染与提交（对齐 ccweb 的 mcpForm.ts）。
import type { McpServer } from "../transport/types";

/** 服务名规则与后端一致：它会成为配置里的 key 与工具名前缀 mcp__<name>__<tool>。 */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 环境变量名：与后端 mcpEnvKeyRE 一致。 */
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * HTTP 头名：RFC 7230 的 field-name（token 的全部字符）。
 *
 * 取完整字符集而不是只留字母数字加连字符：X-Tencent-Meeting-Token 这类合法头名
 * 被判成非法，用户就只能在配置文件里手改（ccweb 踩过这个坑）。
 */
const HEADER_KEY_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** 参数输入框：一行一个，忽略空行；顺序原样保留（-y 必须在包名前面）。 */
export function parseArgs(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 参数回填：一行一个，编辑时不会因为空格被拆错。 */
export function formatArgs(args: string[] | undefined): string {
  return (args ?? []).join("\n");
}

/**
 * KEY=VALUE 文本 → 键值表。
 *
 * 返回 invalid 而不是抛错：界面上要能标出「哪几行没看懂」。值里的等号是允许的
 * （token 里常有），所以只按第一个等号切。键名规则分两套：环境变量是合法标识符，
 * 请求头走 HTTP field-name（不含冒号与空白）。
 */
export function parsePairs(
  text: string,
  kind: "env" | "header" = "env",
): { pairs: Record<string, string>; invalid: string[] } {
  const pairs: Record<string, string> = {};
  const invalid: string[] = [];
  const keyRE = kind === "header" ? HEADER_KEY_RE : ENV_KEY_RE;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      invalid.push(line);
      continue;
    }
    const key = line.slice(0, eq).trim();
    if (!keyRE.test(key)) {
      invalid.push(line);
      continue;
    }
    pairs[key] = line.slice(eq + 1).trim();
  }
  return { pairs, invalid };
}

/** 键值表 → 文本（按键名排序，回填结果稳定）。 */
export function formatPairs(map: Record<string, string> | undefined): string {
  if (!map) return "";
  return Object.keys(map)
    .sort()
    .map((k) => `${k}=${map[k]}`)
    .join("\n");
}

/** 一行摘要：`npx -y @playwright/mcp` 或 `https://…/mcp`。 */
export function summarize(s: McpServer): string {
  if (s.type === "stdio") {
    return [s.command, ...(s.args ?? [])].filter(Boolean).join(" ");
  }
  return s.url ?? "";
}

/** 提交前的前端预校验（后端还会再校验一遍）。返回空串表示通过。 */
export function validateDraft(d: {
  name: string;
  type: string;
  command: string;
  url: string;
}): "name" | "command" | "url" | "" {
  if (!NAME_RE.test(d.name.trim())) return "name";
  if (d.type === "stdio") return d.command.trim() ? "" : "command";
  const u = d.url.trim();
  return /^https?:\/\/[^\s]+$/i.test(u) ? "" : "url";
}
