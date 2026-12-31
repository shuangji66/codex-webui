import type { PendingApproval } from "../transport/types";
import { prettyJSON, str } from "./items";

export interface ApprovalOption {
  label: string;
  hint?: string;
  result: unknown;
  style: "primary" | "normal" | "danger";
}

/** 按审批 method 给出可点选项（后端只负责透传 result 回包）。 */
export function approvalOptions(pa: PendingApproval): ApprovalOption[] {
  switch (pa.method) {
    case "item/commandExecution/requestApproval": {
      const opts: ApprovalOption[] = [
        { label: "允许一次", result: { decision: "accept" }, style: "primary" },
        { label: "本会话都允许", hint: "后续同类命令不再询问", result: { decision: "acceptForSession" }, style: "normal" },
      ];
      if (pa.params.proposedExecpolicyAmendment) {
        opts.push({
          label: "永久允许规则",
          hint: "写入 execpolicy，未来匹配命令免审",
          result: {
            decision: {
              acceptWithExecpolicyAmendment: {
                execpolicy_amendment: pa.params.proposedExecpolicyAmendment,
              },
            },
          },
          style: "normal",
        });
      }
      opts.push(
        { label: "拒绝", hint: "命令不执行，继续对话", result: { decision: "decline" }, style: "normal" },
        { label: "拒绝并中断", hint: "终止本轮", result: { decision: "cancel" }, style: "danger" },
      );
      return opts;
    }

    case "item/fileChange/requestApproval":
      return [
        { label: "允许修改", result: { decision: "accept" }, style: "primary" },
        { label: "本会话都允许", result: { decision: "acceptForSession" }, style: "normal" },
        { label: "拒绝", result: { decision: "decline" }, style: "normal" },
        { label: "拒绝并中断", result: { decision: "cancel" }, style: "danger" },
      ];

    case "item/permissions/requestApproval":
      // 权限升档：把模型请求的 permissions 原样授予（scope: turn 只本轮）。
      return [
        {
          label: "本轮允许",
          result: { permissions: pa.params.permissions ?? {}, scope: "turn" },
          style: "primary",
        },
        {
          label: "本会话允许",
          result: { permissions: pa.params.permissions ?? {}, scope: "session" },
          style: "normal",
        },
        {
          label: "拒绝",
          // 空权限 = 不授予任何额外权限（codex 按空 GrantedPermissionProfile 继续）。
          result: { permissions: {}, scope: "turn" },
          style: "danger",
        },
      ];

    default:
      return [];
  }
}

/** 审批卡片的展示文本（标题 + 详情行 + 附加代码块）。 */
export interface ApprovalView {
  kindLabel: string;
  title: string;
  detail: Array<{ label: string; value: string }>;
  body: string;
}

export function approvalView(pa: PendingApproval): ApprovalView {
  const p = pa.params;
  switch (pa.method) {
    case "item/commandExecution/requestApproval": {
      const network = p.networkApprovalContext as { host?: string; protocol?: string } | null | undefined;
      return {
        kindLabel: "命令审批",
        title: str(p.command) || "(未给出命令)",
        detail: [
          ...(str(p.cwd) ? [{ label: "目录", value: str(p.cwd) }] : []),
          ...(str(p.reason) ? [{ label: "原因", value: str(p.reason) }] : []),
          ...(str(p.kind) && p.kind !== "command" ? [{ label: "类型", value: str(p.kind) }] : []),
          ...(network
            ? [{ label: "网络", value: `${network.protocol || ""}://${network.host || ""}` }]
            : []),
        ],
        body: "",
      };
    }

    case "item/fileChange/requestApproval":
      return {
        kindLabel: "文件修改审批",
        title: "请求修改文件",
        detail: [
          ...(str(p.grantRoot) ? [{ label: "写入根目录", value: str(p.grantRoot) }] : []),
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
          ...(str(p.cwd) ? [{ label: "目录", value: str(p.cwd) }] : []),
          ...(str(p.reason) ? [{ label: "原因", value: str(p.reason) }] : []),
          ...fsEntries.map((e) => ({ label: e.access, value: e.path })),
          ...(perms?.network?.enabled ? [{ label: "网络", value: "请求开启网络访问" }] : []),
        ],
        body: prettyJSON(p.permissions),
      };
    }

    default:
      return {
        kindLabel: pa.method,
        title: "请求处理",
        detail: [],
        body: prettyJSON(p),
      };
  }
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
        const po = p as { path?: string; pattern?: string; value?: unknown };
        pathStr = str(po.path) || str(po.pattern) || prettyJSON(po.value);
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
