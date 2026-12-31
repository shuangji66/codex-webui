// 「设置 → 运行时」：内置托管 / 内置可选两个页签，注册制管理。
//
// ## 注册制结构（对齐 ccweb）
//
// 内置项通过 `BUILTIN_REGISTRY`（id → 标题、描述、删除确认文案的描述符）注册，
// 页面遍历描述符渲染统一的 `RuntimeRow`；新增内置运行时在注册表加一项即可，
// 描述符上带 `optional: true` 的进「内置可选」页签（gh / glab / 五项连接器 CLI）。
//
// **自定义添加暂不做**：ccweb 那套「模型下载 + runtime_register 落位」需要配套的
// MCP 工具与审批链路，codex-webui 目前没有内置 MCP 服务。
//
// **不托管命令沙箱依赖（bubblewrap）**：codex 自己的沙箱用它 vendor 树里自带的
// bwrap（见 codexbin），面板不再装一份。
//
// ## 数据与权限边界
//
// 全部走统一门面：`GET /api/runtimes/registry` 拉快照，
// `POST /api/runtimes/builtin/{action}` 触发 install / cancel / check / update / prune，
// `DELETE /api/runtimes/builtin?id=…` 删除。能力差异靠后端 `can_*` 能力位表达
// （libs 无独立更新线），按钮显隐据此决定。
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { useRuntimeRegistryStore } from "../../store/useRuntimeRegistryStore";
import { askConfirm } from "../common/SystemDialogs";
import { Button } from "../common/Button";
import { IconAlert, IconCheck, IconDownload, IconRefresh, IconTrash } from "../common/Icons";
import { SettingsPage } from "../common/Section";
import type { BuiltinRuntimeId, BuiltinRuntimeItem } from "../../transport/types";

/** 两个页签：基础内置 / 可选内置。 */
type RuntimeTab = "builtin" | "optional";

/** 字节数 → 人读的量级。 */
function humanSize(bytes: number): string {
  if (bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/** 安装阶段的文案（后端给字符串，前端映射；认不出的原样显示）。 */
function phaseLabel(phase: string): string {
  switch (phase) {
    case "downloading":
      return "正在下载";
    case "extracting":
      return "正在解包";
    case "installing":
      return "正在安装";
    case "error":
      return "安装失败";
    case "cancelled":
      return "已取消";
    case "done":
      return "已安装";
    default:
      return "";
  }
}

/** 进度百分比；总长未知时返回 null（画不定长条）。 */
function percentOf(done?: number, total?: number): number | null {
  if (!(total && total > 0)) return null;
  return Math.max(0, Math.min(100, Math.round(((done ?? 0) / total) * 100)));
}

/** 统一行属性（所有内置项共用这张卡）。 */
export interface RuntimeRowProps {
  id: string;
  title: string;
  description: string;
  version: string;
  installed: boolean;
  outdated?: string;
  size?: number;
  details?: string[];
  warnings?: string[];
  job?: RuntimeJobLike;
  errorText?: string | null;
  progressPercent?: number | null;
  loading?: boolean;
  installLabel?: string;
  onInstall?: () => void;
  onCancel?: () => void;
  disabled?: boolean;
  cancelDisabled?: boolean;
  actions?: ReactNode;
}

interface RuntimeJobLike {
  phase: string;
  note: string;
  error: string;
  running: boolean;
}

export function RuntimeRow({
  id,
  title,
  description,
  version,
  installed,
  outdated,
  size = 0,
  details = [],
  warnings = [],
  job,
  errorText,
  progressPercent = null,
  loading = false,
  onInstall,
  onCancel,
  installLabel,
  disabled = false,
  cancelDisabled = false,
  actions,
}: RuntimeRowProps) {
  const running = job?.running ?? false;
  const failed = !running && job?.phase === "error" && Boolean(job.error);
  const err = failed ? job?.error : errorText;
  const meta = [installed && size > 0 ? `占用 ${humanSize(size)}` : "", ...details]
    .filter(Boolean)
    .join(" · ");
  const showMainButton = !loading && (running || Boolean(installLabel && onInstall));

  return (
    <div data-runtime={id} className="rounded-lg border border-line bg-panel/40 px-2.5 py-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-[12px] font-medium text-ink">{title}</span>
          {version && <span className="font-mono text-[11px] text-muted">{version}</span>}
        </div>
        {/* 状态 + 全部按钮收在同一组里整体换行，宽度不够时一起下移，不拆散 */}
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
          <span className="flex items-center gap-1 text-[11px]">
            {loading ? (
              <span className="text-faint">读取中…</span>
            ) : running && job?.phase !== "done" ? (
              <span className="text-faint">{phaseLabel(job?.phase ?? "") || "正在安装"}</span>
            ) : outdated ? (
              <>
                <IconAlert size={12} className="text-warn" />
                <span className="text-warn">需要更新</span>
              </>
            ) : installed ? (
              <>
                <IconCheck size={12} className="text-brand" />
                <span className="text-muted">已安装</span>
              </>
            ) : (
              <span className="text-faint">未安装</span>
            )}
          </span>
          {showMainButton && (
            <Button
              size="sm"
              variant={installed && !outdated ? "ghost" : "secondary"}
              disabled={running ? cancelDisabled : disabled}
              onClick={running ? onCancel : onInstall}
            >
              {running ? (
                "取消"
              ) : (
                <>
                  <IconDownload size={12} />
                  {installLabel}
                </>
              )}
            </Button>
          )}
          {!loading && actions ? <span className="flex items-center gap-1">{actions}</span> : null}
        </div>
      </div>
      <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{description}</p>
      {meta && <div className="mt-0.5 w-full break-words text-[10px] text-faint">{meta}</div>}
      {warnings.map((w, i) => (
        <div key={i} className="mt-1 flex items-start gap-1 text-[10.5px] leading-relaxed text-warn">
          <IconAlert size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{w}</span>
        </div>
      ))}
      {running && (job?.note || progressPercent != null) && (
        <div className="mt-1.5">
          <div className="h-1 w-full overflow-hidden rounded-full bg-panel-strong">
            <div
              className="h-full rounded-full bg-brand/60 transition-[width] duration-300"
              style={{ width: progressPercent != null ? `${progressPercent}%` : "35%" }}
            />
          </div>
          {job?.note && (
            <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-muted">
              <span className="min-w-0 truncate" title={job.note}>
                {job.note}
              </span>
              {progressPercent != null && <span className="shrink-0 font-mono">{progressPercent}%</span>}
            </div>
          )}
        </div>
      )}
      {err && <div className="mt-1 break-words text-[11px] leading-relaxed text-danger">{err}</div>}
    </div>
  );
}

/* ---------------------------------------------------------------- 内置注册表 */

interface BuiltinDescriptor {
  id: BuiltinRuntimeId;
  title: string;
  description: string;
  removeConfirm: (item: BuiltinRuntimeItem) => { title: string; message: string };
  /**
   * 可选运行时（gh / glab / lark-cli / dws / wecom-cli）：不在基本功能链上，
   * 页面把它们归到「内置可选」页签，与基础运行时分开。
   */
  optional?: boolean;
}

/**
 * 内置托管运行时注册表：新增一项只在这里追加描述符（后端 runtimereg.order 同步加 id）。
 *
 * 顺序即界面展示顺序；`libs` 紧跟 `python`（它装在 Python 的 venv 里），
 * `fonts` 紧跟 `office`（两者共用 Office 任务锁）。
 */
export const BUILTIN_REGISTRY: BuiltinDescriptor[] = [
  {
    id: "node",
    title: "Node.js",
    description: "内置浏览器与内置 Office 引擎共用的 Node.js 运行时（不回退系统 PATH）。",
    removeConfirm: (item) => ({
      title: "删除 Node.js 运行时？",
      message: `会删掉托管的 Node.js（约 ${humanSize(item.size_bytes)}）。\n\n内置浏览器与内置 Office 都会立刻不可用，直到重新安装。`,
    }),
  },
  {
    id: "python",
    title: "Python",
    description: "托管 Python 解释器与 uv；Python 库装在它的 venv 里。",
    removeConfirm: (item) => ({
      title: "删除 Python 运行时？",
      message: `会删掉托管的 Python 解释器、uv 与 Python 库所在的 venv（约 ${humanSize(item.size_bytes)}）。\n\n模型将不能再生成 Office 文档，直到重新安装。`,
    }),
  },
  {
    id: "libs",
    title: "Python 库（docx/xlsx/pptx）",
    description: "模型生成 docx / xlsx / pptx 用的 python-docx · openpyxl · python-pptx。",
    removeConfirm: () => ({
      title: "删除 Python 库？",
      message: "会删掉模型生成文档用的 Python 库所在的 venv。\n\n模型将不能再生成 Office 文档，直到重新安装。",
    }),
  },
  {
    id: "browser",
    title: "内置浏览器（Playwright）",
    description: "让模型用真实浏览器打开页面：JS 渲染、登录态、点击翻页、截图确认布局。",
    removeConfirm: () => ({
      title: "删除浏览器运行时？",
      message:
        "会删掉已下载的 Playwright 与浏览器内核（约 300MB）。\n\n已经打开浏览器的会话会失效，重开对话后需要重新安装。",
    }),
  },
  {
    id: "office",
    title: "内置 Office 引擎（LibreOffice）",
    description: "让模型渲染、转换与重算 Office 文档的 LibreOffice 引擎。",
    removeConfirm: (item) => ({
      title: "删除 Office 引擎运行时？",
      message: `会删掉已下载的 LibreOffice 引擎（约 ${humanSize(item.size_bytes)}）。\n\n内置的渲染 / 转格式 / 重算公式会从 MCP 列表里消失；已经开着的对话要重开才会跟上。中文字体单独管理，不受影响。`,
    }),
  },
  {
    id: "fonts",
    title: "中文字体（Noto Serif / Sans CJK SC）",
    description: "中文文档渲染用的 Noto Serif / Sans CJK SC 字体。",
    removeConfirm: (item) => ({
      title: "删除中文字体？",
      message: `会删掉已下载的 Noto Serif / Sans CJK 中文字体（约 ${humanSize(item.size_bytes)}）。\n\n中文文档会整页显示成方块（□），直到重新安装。`,
    }),
  },
  {
    id: "gh",
    optional: true,
    title: "GitHub CLI（gh）（可选）",
    description:
      "GitHub 变更请求（PR）跟踪与查询依赖的命令行工具，建议通过「设置 → 加速」配置 HTTP 代理下载。",
    removeConfirm: () => ({
      title: "删除托管的 GitHub CLI？",
      message: "会删掉本应用托管的 gh 二进制；已保存的登录凭据保留，重新安装后无需重新登录。",
    }),
  },
  {
    id: "glab",
    optional: true,
    title: "GitLab CLI（glab）（可选）",
    description:
      "GitLab 合并请求（MR）跟踪与查询依赖的命令行工具，建议通过「设置 → 加速」配置 HTTP 代理下载。",
    removeConfirm: () => ({
      title: "删除托管的 GitLab CLI？",
      message: "会删掉本应用托管的 glab 二进制；已保存的登录凭据保留，重新安装后无需重新登录。",
    }),
  },
  {
    id: "lark-cli",
    optional: true,
    title: "飞书 CLI（lark-cli）（可选）",
    description: "飞书官方命令行工具，覆盖文档、多维表格、电子表格、消息、日历、邮件、审批等。",
    removeConfirm: () => ({
      title: "删除托管的飞书 CLI？",
      message: "会删掉本应用托管的 lark-cli 二进制；已保存的应用配置与登录凭据保留，重新安装后无需重新登录。",
    }),
  },
  {
    id: "dws",
    optional: true,
    title: "钉钉 CLI（dws）（可选）",
    description: "钉钉官方 Workspace CLI，覆盖日程、待办、群聊、通讯录、文档、钉盘、知识库、审批等。",
    removeConfirm: () => ({
      title: "删除托管的钉钉 CLI？",
      message: "会删掉本应用托管的 dws 二进制；已保存的登录凭据保留，重新安装后无需重新登录。",
    }),
  },
  {
    id: "wecom-cli",
    optional: true,
    title: "企业微信 CLI（wecom-cli）（可选）",
    description: "企业微信官方命令行工具，覆盖消息、通讯录、日程、会议、待办、邮件、微盘、文档与表格等。",
    removeConfirm: () => ({
      title: "删除托管的企业微信 CLI？",
      message: "会删掉本应用托管的 wecom-cli 二进制；已保存的授权凭据保留，重新安装后无需重新扫码。",
    }),
  },
];

/** 内置项 flags → 本地化警告文案。 */
export function builtinWarnings(item: BuiltinRuntimeItem): string[] {
  const out: string[] = [];
  // 未安装的运行时不做更新检查：历史遗留的 check_error 也不在行上提示。
  if (item.installed && item.check_error) out.push(`检查更新失败：${item.check_error}`);
  for (const f of item.flags ?? []) {
    if (f === "need_python") {
      out.push("先装 Python 解释器，再装库：库装在它的 venv 里。");
    } else if (f === "need_node") {
      out.push("缺少 node：这一运行时依赖托管 Node.js，先在 Node.js 那一行安装。");
    } else if (f === "need_npm") {
      out.push("缺少 npm：托管 Node.js 自带 npm，请先安装 Node.js。");
    } else if (f === "unsupported_engine") {
      out.push("当前平台没有预编译的 LibreOffice 引擎（只提供 Linux x64 / arm64 glibc 构建）。");
    } else if (f === "backend_unavailable") {
      out.push("引擎起不来：运行时文件都在，但这台机器缺依赖的系统库，或 CPU / glibc 不匹配。");
    } else if (f === "testing") {
      out.push("内核自检中…");
    } else if (f.startsWith("kernel_broken:")) {
      const label = f.slice("kernel_broken:".length);
      out.push(`${label} 起不来（内核文件在但启动失败）`);
    } else if (f === "font_missing_warn") {
      out.push("中文文档会整页显示成方块（□）。");
    }
  }
  return out;
}

function deleteButton(label: string, onClick: () => void, disabled: boolean) {
  return (
    <Button size="sm" variant="ghost" disabled={disabled} onClick={onClick}>
      <IconTrash size={12} />
      {label}
    </Button>
  );
}

export function RuntimesSettings() {
  const [tab, setTab] = useState<RuntimeTab>("builtin");
  const snap = useRuntimeRegistryStore((s) => s.snapshot);
  const error = useRuntimeRegistryStore((s) => s.error);
  const checking = useRuntimeRegistryStore((s) => s.checking);
  const busyIds = useRuntimeRegistryStore((s) => s.busyIds);
  const load = useRuntimeRegistryStore((s) => s.load);
  const runBuiltin = useRuntimeRegistryStore((s) => s.runBuiltin);
  const removeBuiltin = useRuntimeRegistryStore((s) => s.removeBuiltin);
  const checkAll = useRuntimeRegistryStore((s) => s.checkAll);

  useEffect(() => {
    void load();
  }, [load]);

  const byId = Object.fromEntries((snap?.builtin ?? []).map((b) => [b.id, b])) as Partial<
    Record<BuiltinRuntimeId, BuiltinRuntimeItem>
  >;
  const supported = snap?.supported ?? false;

  const builtinRows: RuntimeRowProps[] = BUILTIN_REGISTRY.map((desc) => {
    const item = byId[desc.id];
    if (!item) {
      return {
        id: desc.id,
        title: desc.title,
        description: desc.description,
        version: "",
        installed: false,
        loading: !snap,
        onInstall: () => {},
      };
    }
    const updateLabel =
      item.update_available && item.latest && item.can_update
        ? `更新到 ${item.latest}`
        : !item.installed && item.outdated
          ? "更新"
          : item.installed
            ? "重新安装"
            : "安装";

    const details: string[] = [];
    if (item.update_available && item.latest && item.can_update) {
      details.push(`最新 ${item.latest}`);
    }
    if (!item.installed && item.outdated) {
      details.push(`旧版本 ${item.outdated}`);
    }
    for (const n of item.notes ?? []) details.push(n);
    const stale = item.stale_versions ?? [];
    if (item.installed && stale.length > 0) {
      details.push(`旧版本 ${stale.join("、")} 仍占磁盘`);
    }

    const actions: ReactNode[] = [];
    if (item.can_prune && stale.length > 0) {
      actions.push(
        <Button
          key="prune"
          size="sm"
          variant="ghost"
          disabled={item.job?.running || busyIds[`${item.id}:prune`]}
          onClick={() => void runBuiltin(item.id, "prune")}
        >
          <IconTrash size={12} />
          {`清理旧版本（${stale.length}）`}
        </Button>,
      );
    }
    if (item.can_remove) {
      actions.push(
        <span key="remove">
          {deleteButton(
            "删除",
            () => {
              void (async () => {
                const opts = desc.removeConfirm(item);
                const ok = await askConfirm({ ...opts, confirmText: "删除", danger: true });
                if (ok) await removeBuiltin(item.id);
              })();
            },
            item.job?.running ||
              Boolean(busyIds[`${item.id}:remove`]) ||
              (item.id === "fonts" && Boolean(byId.office?.job?.running)),
          )}
        </span>,
      );
    }

    return {
      id: item.id,
      title: desc.title,
      description: desc.description,
      version: item.version,
      installed: item.installed,
      outdated: item.update_available && item.latest && item.can_update ? item.latest : !item.installed ? item.outdated : "",
      size: item.size_bytes,
      details,
      warnings: builtinWarnings(item),
      job: item.job,
      errorText: null, // 接口报错统一由页面顶部横幅展示
      progressPercent: percentOf(item.job?.progress, item.job?.total),
      loading: !snap,
      installLabel: updateLabel,
      onInstall: () => {
        const action = item.update_available && item.latest && item.can_update ? "update" : "install";
        void runBuiltin(item.id, action);
      },
      onCancel: () => void runBuiltin(item.id, "cancel"),
      disabled: !supported || !item.can_install || Object.entries(busyIds).some(([k, v]) => v && k.startsWith(`${item.id}:`)),
      cancelDisabled: !item.can_cancel || Boolean(busyIds[`${item.id}:cancel`]),
      actions: actions.length > 0 ? <>{actions}</> : undefined,
    };
  });

  const optionalIds = new Set<string>(BUILTIN_REGISTRY.filter((d) => d.optional).map((d) => d.id));
  const basicRows = builtinRows.filter((r) => !optionalIds.has(r.id));
  const optionalRows = builtinRows.filter((r) => optionalIds.has(r.id));

  const hasAnyRunning = (snap?.builtin ?? []).some((b) => b.job?.running);

  const tabs = [
    ["builtin", "内置托管", basicRows.length],
    ["optional", "内置可选", optionalRows.length],
  ] as const;

  return (
    <SettingsPage
      title="运行时"
      desc="内置托管运行时在本页统一安装与管理（不托管命令沙箱依赖：codex 自带 bwrap）。"
      status={
        <Button
          size="sm"
          variant="secondary"
          disabled={checking || !snap || hasAnyRunning}
          onClick={() => void checkAll()}
        >
          <IconRefresh size={13} />
          {checking ? "检查中…" : "检查更新"}
        </Button>
      }
    >
      {error && (
        <div className="mb-3 flex flex-wrap items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11.5px] text-danger">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <Button size="sm" variant="ghost" onClick={() => useRuntimeRegistryStore.getState().clearError()}>
            关闭
          </Button>
        </div>
      )}

      {snap && !snap.supported && (
        <div className="mb-3 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11.5px] text-warn">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">
            当前平台没有预编译的运行时（目前只提供 Linux x64 / arm64 的构建）。
          </span>
        </div>
      )}

      <div>
        <div role="tablist" aria-label="运行时" className="flex items-end gap-5 border-b border-line">
          {tabs.map(([key, label, count]) => {
            const active = tab === key;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(key)}
                className={`relative -mb-px shrink-0 border-b-2 pb-2 pt-1.5 text-[13px] transition ${
                  active ? "border-ink font-medium text-ink" : "border-transparent text-muted hover:text-ink"
                }`}
              >
                {label}
                {count > 0 && <span className="ml-1.5 text-[11px] font-normal text-faint">{count}</span>}
              </button>
            );
          })}
        </div>

        <div className="pt-4">
          {tab === "builtin" && (
            <div className="space-y-1.5">
              {basicRows.map((row) => (
                <RuntimeRow key={row.id} {...row} />
              ))}
            </div>
          )}

          {tab === "optional" && (
            <div className="space-y-2">
              <p className="text-[11px] leading-relaxed text-muted">
                按需安装的托管命令行工具，不装不影响对话、文件与 Office 功能。
              </p>
              <div className="space-y-1.5">
                {optionalRows.map((row) => (
                  <RuntimeRow key={row.id} {...row} />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </SettingsPage>
  );
}
