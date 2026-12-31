import type { PendingApproval } from "../transport/types";
import { prettyJSON, str } from "./items";

export interface ApprovalOption {
  label: string;
  hint?: string;
  result: unknown;
  style: "primary" | "normal" | "danger";
  /** 「本会话都允许」这类省掉后续审批的选项：天蓝底，与普通描边区分（对齐 ccweb）。 */
  soft?: boolean;
  /** 归到右侧的「拒绝」组：与允许组隔开，避免误点（对齐 ccweb 把 Deny 靠右的做法）。 */
  deny?: boolean;
}

/**
 * 从 params.availableDecisions 里挑出允许的决策（codex 0.180.0 实测会带，schema 里没写）。
 *
 * 实测那条命令审批给的是 `["accept", {"acceptWithExecpolicyAmendment":{…}}, "cancel"]`
 * ——没有 `acceptForSession`、也没有 `decline`。按它裁剪按钮，界面只留 codex 认的那几个；
 * 老版本 / 字段缺失时返回 null，调用方按「全都给」处理（向后兼容）。
 */
function availableDecisions(pa: PendingApproval): Set<string> | null {
  const raw = pa.params.availableDecisions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out = new Set<string>();
  for (const d of raw) {
    if (typeof d === "string") out.add(d);
    else if (d && typeof d === "object") {
      const keys = Object.keys(d as Record<string, unknown>);
      if (keys.length > 0) out.add(keys[0]);
    }
  }
  return out.size > 0 ? out : null;
}

/** 按审批 method 给出可点选项（后端只负责透传 result 回包）。 */
export function approvalOptions(pa: PendingApproval): ApprovalOption[] {
  const allowed = availableDecisions(pa);
  const keep = (decision: string) => !allowed || allowed.has(decision);
  switch (pa.method) {
    case "item/commandExecution/requestApproval": {
      const opts: ApprovalOption[] = [];
      if (keep("accept")) {
        opts.push({ label: "允许一次", result: { decision: "accept" }, style: "primary" });
      }
      if (keep("acceptForSession")) {
        opts.push({
          label: "本会话都允许",
          hint: "后续同类命令不再询问",
          result: { decision: "acceptForSession" },
          style: "normal",
          soft: true,
        });
      }
      // **刻意不提供 `acceptWithExecpolicyAmendment`（「永久允许规则」）**：
      // 它把 `prefix_rule(pattern=[...], decision="allow")` 写进 `$CODEX_HOME/rules/default.rules`，
      // 之后的命令永久免审。0.180.0 实测：规则按命令段前缀匹配（`touch /etc/a` 批准后
      // `touch /etc/b` 仍弹审批），但**复合命令只取第一段**——`git pull && npm test` 批准后
      // `git pull origin main` 直接放行、后面的 `npm test` 段不再校验。审批的意义在于
      // 「每次由人看一眼」，落一条永久规则和它自相矛盾（ccweb 也是同样的取舍：
      // 只接 setMode，不渲染 addRules 的「始终允许」）。
      // 要少弹审批就改权限档位（4 档预设），那是显式、可预期的配置。
      //
      // 拒绝一律回 `decline`（命令不执行、模型继续本轮）——不给「拒绝并中断」：
      // `cancel` 会连本轮一起中断，用户只想拒掉这一条命令。codex 0.180.0 实测 `decline`
      // 即使不在 params.availableDecisions 里也被接受（命令标 declined、turn 照常跑完）。
      opts.push({ label: "拒绝", hint: "命令不执行，继续对话", result: { decision: "decline" }, style: "normal", deny: true });
      return opts;
    }

    case "item/fileChange/requestApproval": {
      const opts: ApprovalOption[] = [];
      if (keep("accept")) opts.push({ label: "允许修改", result: { decision: "accept" }, style: "primary" });
      if (keep("acceptForSession")) {
        opts.push({ label: "本会话都允许", result: { decision: "acceptForSession" }, style: "normal", soft: true });
      }
      // 同上：拒绝回 `decline`（文件不写、模型继续），不给「拒绝并中断」。
      opts.push({ label: "拒绝", result: { decision: "decline" }, style: "normal", deny: true });
      return opts;
    }

    case "item/permissions/requestApproval": {
      // 权限升档：把模型请求的 permissions 原样授予（scope: turn 只本轮）。
      // 这个 method 的 availableDecisions（若带）是 grant-turn / grant-session / deny 一类，
      // 字段名与命令审批不同——只在**明确带了这个字段**时才裁，认不出就不裁（别把按钮裁没了）。
      const out: ApprovalOption[] = [
        {
          label: "本轮允许",
          result: { permissions: pa.params.permissions ?? {}, scope: "turn" },
          style: "primary",
        },
        {
          label: "本会话允许",
          result: { permissions: pa.params.permissions ?? {}, scope: "session" },
          style: "normal",
          soft: true,
        },
        {
          label: "拒绝",
          // 空权限 = 不授予任何额外权限（codex 按空 GrantedPermissionProfile 继续）。
          result: { permissions: {}, scope: "turn" },
          style: "danger",
          deny: true,
        },
      ];
      return out;
    }

    case "mcpServer/elicitation/request": {
      // MCP elicitation 有两种典型场景：
      // 1. MCP 工具审批弹窗（message = "Allow the ... MCP server to run tool ...?"）：
      //    requestedSchema 没有 properties（空表单），回 {action:"accept", content:{}} 即允许执行。
      // 2. 真正的表单征询（带字段）：只提供「拒绝 / 取消」（不给「允许」以免回空表单缺必填字段被模型误读）。
      const schema = (pa.params.requestedSchema ?? {}) as { properties?: Record<string, unknown> };
      const hasFields = schema.properties != null && Object.keys(schema.properties).length > 0;
      const out: ApprovalOption[] = [];
      if (!hasFields && pa.params.mode !== "url") {
        out.push({ label: "允许", result: { action: "accept", content: {} }, style: "primary" });
      }
      out.push(
        { label: "拒绝", result: { action: "decline" }, style: "normal", deny: true },
        { label: "取消", result: { action: "cancel" }, style: "danger", deny: true },
      );
      return out;
    }

    case "item/tool/requestUserInput":
      // 正常路径走 AskPanel（按题目渲染）。只有题目解析不出来（老版本 / 载荷坏了）才
      // 回落到审批卡，这时至少给一条收尾的路：空 answers = 模型按自己的判断继续。
      return [
        { label: "不回答", hint: "回空答案，模型按自己的判断继续", result: { answers: {} }, style: "normal", deny: true },
      ];

    default:
      return [];
  }
}

/** 审批卡片的展示文本（标题 + 命令块 + 详情行 + 附加代码块）。 */
export interface ApprovalView {
  kindLabel: string;
  title: string;
  /** 需要按终端配色单独展示的命令（commandExecution 才有）。 */
  command?: string;
  detail: Array<{ label: string; value: string; mono?: boolean }>;
  body: string;
}

export function approvalView(pa: PendingApproval): ApprovalView {
  const p = pa.params;
  switch (pa.method) {
    case "item/commandExecution/requestApproval": {
      const network = p.networkApprovalContext as { host?: string; protocol?: string } | null | undefined;
      const command = str(p.command);
      const kind = str(p.kind);
      const amendments = Array.isArray(p.proposedNetworkPolicyAmendments)
        ? (p.proposedNetworkPolicyAmendments as Array<{ action?: string; host?: string }>)
        : [];
      // `proposedExecpolicyAmendment`（codex 提议的永久规则前缀）不再展示：对应的
      // 「永久允许规则」按钮已移除（见 approvalOptions 的说明），只留一行没有按钮可点的
      // 「建议规则」会让人找不到应用入口。
      return {
        kindLabel:
          kind === "writeStdin"
            ? "终端输入审批"
            : kind === "humanCommand"
              ? "人工确认"
              : "命令执行审批",
        title: command || "(未给出命令)",
        command,
        detail: [
          ...(str(p.cwd) ? [{ label: "目录", value: str(p.cwd), mono: true }] : []),
          ...(str(p.reason) ? [{ label: "原因", value: str(p.reason) }] : []),
          ...(network
            ? [{ label: "网络", value: `${network.protocol || ""}://${network.host || ""}`, mono: true }]
            : []),
          ...amendments.map((a) => ({
            label: "网络规则",
            value: `${str(a.action)} ${str(a.host)}`,
            mono: true,
          })),
        ],
        body: "",
      };
    }

    case "item/fileChange/requestApproval":
      return {
        kindLabel: "文件修改审批",
        title: "请求修改文件",
        detail: [
          ...(str(p.grantRoot) ? [{ label: "写入根目录", value: str(p.grantRoot), mono: true }] : []),
          ...(str(p.reason) ? [{ label: "原因", value: str(p.reason) }] : []),
        ],
        body: "",
      };

    case "item/permissions/requestApproval": {
      const perms = p.permissions as { fileSystem?: unknown; network?: { enabled?: boolean } } | undefined;
      const fsEntries = extractFSEntries(perms?.fileSystem);
      return {
        kindLabel: "权限升档",
        title: "请求提升沙箱权限",
        detail: [
          ...(str(p.cwd) ? [{ label: "目录", value: str(p.cwd), mono: true }] : []),
          ...(str(p.reason) ? [{ label: "原因", value: str(p.reason) }] : []),
          ...fsEntries.map((e) => ({ label: e.access, value: e.path, mono: true })),
          ...(perms?.network?.enabled ? [{ label: "网络", value: "请求开启网络访问" }] : []),
        ],
        body: prettyJSON(p.permissions),
      };
    }

    case "mcpServer/elicitation/request": {
      const mode = str(p.mode);
      const server = str(p.serverName);
      return {
        kindLabel: "MCP 征询",
        title: server ? `${server} 请求输入` : "MCP 服务请求输入",
        detail: [
          ...(str(p.message) ? [{ label: "说明", value: str(p.message) }] : []),
          ...(mode ? [{ label: "模式", value: mode }] : []),
          ...(str(p.url) ? [{ label: "链接", value: str(p.url), mono: true }] : []),
        ],
        body: "",
      };
    }

    case "item/tool/requestUserInput":
      // 只会在题目解析失败时走到这里（正常路径是 AskPanel）。
      return {
        kindLabel: "模型提问（无法解析）",
        title: "模型发来了一条提问，但载荷结构解析不出来",
        detail: [],
        body: prettyJSON(p),
      };

    default:
      return {
        kindLabel: pa.method,
        title: "请求处理",
        detail: [],
        body: prettyJSON(p),
      };
  }
}

/** 模型提问（requestUserInput）的 method 名：走独立的提问卡，不走审批卡。 */
export const ASK_METHOD = "item/tool/requestUserInput";

export function isAskRequest(pa: PendingApproval): boolean {
  return pa.method === ASK_METHOD;
}

function extractFSEntries(fs: unknown): Array<{ access: string; path: string }> {
  if (!fs || typeof fs !== "object") return [];
  const obj = fs as { entries?: unknown[]; read?: string[]; write?: string[] };
  const out: Array<{ access: string; path: string }> = [];
  if (Array.isArray(obj.entries)) {
    for (const e of obj.entries) {
      if (!e || typeof e !== "object") continue;
      const o = e as { access?: string; path?: unknown };
      const p = o.path;
      let pathStr = "";
      if (p && typeof p === "object") {
        const po = p as { path?: string; pattern?: string; value?: unknown; kind?: string };
        pathStr =
          str(po.path) ||
          str(po.pattern) ||
          (str(po.kind) ? `(${str(po.kind)})` : "") ||
          prettyJSON(po.value);
      } else {
        pathStr = str(p);
      }
      out.push({ access: str(o.access), path: pathStr });
    }
  }
  if (Array.isArray(obj.read)) out.push(...obj.read.map((p) => ({ access: "read", path: p })));
  if (Array.isArray(obj.write)) out.push(...obj.write.map((p) => ({ access: "write", path: p })));
  return out;
}
