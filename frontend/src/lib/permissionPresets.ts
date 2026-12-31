// 权限预设：把 sandbox × approvalPolicy × approvalsReviewer 三维打包成 4 档（对齐 dsh 的
// permission-presets 做法）。
//
// 为什么降维：三个维度是正交的，但用户的心智是「能干什么」而不是「哪个旋钮拧到哪」。
// 菜单里摆 4 个能直接说清的档位，比「沙箱 3 档 + 审批 3 档」的两级菜单少一层理解成本；
// 底层仍然按三维分别下发（turn/start 的 sandboxPolicy / approvalPolicy / approvalsReviewer），
// 所以协议层不需要任何新字段。
//
// 命名与 dsh 对齐：仅可查看 / 工作区内修改 / 自动 / 完全权限（dsh 的中文标签逐字相同，
// 只有「自动」在 dsh 里带 EXP 徽章，因为它那边是实验插件；codex 的 auto_review 是内置
// 审批者，不需要实验标记）。
//
// 不含「自定义」档：那档只是「读 config.toml 里生效的权限档案」，本质是没选预设时
// 的派生态，不是一个可选动作。用户真要自定义，去 config.toml 改 default_permissions。

export type PermissionPresetKey = "read-only" | "workspace-write" | "auto" | "danger-full-access";

export interface PermissionPreset {
  /** 稳定的档位 id（同时是本地存储里的值）。 */
  key: PermissionPresetKey;
  label: string;
  hint: string;
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "on-request" | "never";
  approvalsReviewer: "user" | "auto_review";
}

/** 4 档预设表（顺序即菜单顺序）。 */
export const PERMISSION_PRESETS: readonly PermissionPreset[] = [
  {
    key: "read-only",
    label: "仅可查看",
    hint: "只能读文件；改文件或联网都要审批",
    sandbox: "read-only",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  },
  {
    key: "workspace-write",
    label: "工作区内修改",
    hint: "工作区内可写可跑命令；越界或联网才审批",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  },
  {
    key: "auto",
    label: "自动",
    hint: "同工作区内修改，越界请求交给自动审查判定",
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    approvalsReviewer: "auto_review",
  },
  {
    key: "danger-full-access",
    label: "完全权限",
    hint: "不受沙箱限制、不弹审批，慎用",
    sandbox: "danger-full-access",
    approvalPolicy: "never",
    approvalsReviewer: "user",
  },
] as const;

/** 默认档位（新会话与设置页默认值都从它来）。 */
export const DEFAULT_PRESET_KEY: PermissionPresetKey = "workspace-write";

/** 危险档：切到它要二次确认（与 dsh 的 requiresConfirmation 同一语义）。 */
export function isDangerousPreset(key: PermissionPresetKey): boolean {
  return key === "danger-full-access";
}

/** 切到完全权限档时的确认文案（与 dsh 的确认弹窗同一口径）。 */
export const DANGER_CONFIRM =
  "开启完全权限后，模型发出的所有命令都会直接执行，包括危险操作，不会向你请求确认。\n请谨慎开启，确保你清楚可能带来的后果。";

export interface PermissionKnobs {
  sandbox?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
}

/**
 * 按三维的实际值反推当前档位；三维对不上任何预设时回 null（旧数据 / 手改配置）。
 *
 * 空字段按默认值补齐：旧会话记录里没有 approvalsReviewer（那时界面还没暴露这一维），
 * 这时应该按 user 算，否则「工作区内修改」永远匹配不上。
 */
export function presetOfKnobs(k: PermissionKnobs): PermissionPreset | null {
  const sandbox = k.sandbox || "";
  const approval = k.approvalPolicy || "";
  const reviewer = k.approvalsReviewer || "user";
  if (!sandbox || !approval) return null;
  for (const p of PERMISSION_PRESETS) {
    if (p.sandbox === sandbox && p.approvalPolicy === approval && p.approvalsReviewer === reviewer) {
      return p;
    }
  }
  return null;
}

/** 按 key 取预设；未知 key 回 null。 */
export function presetByKey(key: string | undefined): PermissionPreset | null {
  if (!key) return null;
  return PERMISSION_PRESETS.find((p) => p.key === key) || null;
}

/**
 * 解析要下发的三维值：有 key 用 key，没有（或 key 认不出）就用三维本身。
 *
 * 返回的字段永远齐全（不会留空串）：空串发给 codex 会被当成枚举值报错
 * （approvalPolicy 的 `unknown variant \`\`` 坑，见 AGENTS.md 坑 1）。
 */
export function resolveKnobs(input: {
  key?: string;
  sandbox?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
}): { sandbox: string; approvalPolicy: string; approvalsReviewer: string } {
  const byKey = presetByKey(input.key);
  if (byKey) {
    return {
      sandbox: byKey.sandbox,
      approvalPolicy: byKey.approvalPolicy,
      approvalsReviewer: byKey.approvalsReviewer,
    };
  }
  return {
    sandbox: input.sandbox || "workspace-write",
    approvalPolicy: input.approvalPolicy || "on-request",
    approvalsReviewer: input.approvalsReviewer || "user",
  };
}

/** 当前档位的中文标签；三维对不上预设时给「自定义」。 */
export function presetLabel(k: PermissionKnobs): string {
  return presetOfKnobs(k)?.label || "自定义";
}
