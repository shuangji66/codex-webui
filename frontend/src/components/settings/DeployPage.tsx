import { useCallback, useEffect, useState } from "react";
import { api, apiGet, apiPost } from "../../lib/api";
import { Button } from "../common/Button";
import {
  Section,
  SettingRow,
  SettingRows,
  SettingsPage,
  StatusPill,
  SETTINGS_INPUT,
} from "../common/Section";
import {
  IconAlert,
  IconCheck,
  IconClose,
  IconDownload,
  IconRefresh,
  IconTrash,
} from "../common/Icons";
import { useAppStore } from "../../store/useAppStore";

// 「设置 → 部署」页：codex CLI 二进制的版本管理与登录状态。
// 与 ccweb DeploySettings 同一套交互口径：
//   - 只在「未安装」或「有新版可用」时顶部给提示块，已是最新时不重复摆状态卡；
//   - 生效版本行用「使用中」徽章，不放灰掉的禁用按钮；
//   - 行内按钮只有「切换」两个字，完整语义放 aria-label；
//   - 不显示安装路径（部署细节）；切换只影响新启动的 app-server。

export interface CodexVersion {
  version: string;
  path: string;
  size: number;
  installed_at: string;
}

export interface CodexJob {
  version: string;
  source: string;
  phase: string;
  downloaded: number;
  total: number;
  error?: string;
}

export interface CodexDeployStatus {
  platform: string;
  dir: string;
  installed: CodexVersion[];
  active: string;
  source: string;
  latest: string;
  update_available: boolean;
  job: CodexJob | null;
  currentBin?: string;
  currentOrigin?: "managed" | "custom" | "system" | "path" | string;
  runningVersion?: string;
  restartNeeded?: boolean;
}

const SOURCE_OPTIONS = [
  { value: "npmmirror", label: "npmmirror（国内镜像）" },
  { value: "tencent", label: "腾讯云镜像" },
  { value: "huawei", label: "华为云镜像" },
  { value: "official", label: "官方 registry.npmjs.org" },
];

export function phaseLabel(phase: string): string {
  switch (phase) {
    case "downloading":
      return "下载中";
    case "extracting":
      return "解包中";
    case "verifying":
      return "校验并试运行";
    case "done":
      return "安装完成";
    case "error":
      return "安装失败";
    case "cancelled":
      return "已取消";
    default:
      return phase;
  }
}

export function DeployPage() {
  const [status, setStatus] = useState<CodexDeployStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [versions, setVersions] = useState<string[]>([]);
  const [picked, setPicked] = useState("");
  const [checking, setChecking] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [loginInfo, setLoginInfo] = useState<{ loggedIn: boolean; output: string } | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginMsg, setLoginMsg] = useState<string | null>(null);
  const loadConversations = useAppStore((s) => s.loadConversations);

  const loadStatus = useCallback(async () => {
    try {
      const st = await apiGet<CodexDeployStatus>("/api/codex/status");
      setStatus(st);
      setError(null);
      return st;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, []);

  // 任务进行中轮询状态；完成后自动停。
  useEffect(() => {
    void loadStatus();
    const t = setInterval(() => {
      void loadStatus();
    }, 1500);
    return () => clearInterval(t);
  }, [loadStatus]);

  useEffect(() => {
    void apiGet<{ loggedIn: boolean; output: string }>("/api/codex/login-status")
      .then(setLoginInfo)
      .catch(() => {});
  }, [status?.job?.phase, status?.runningVersion]);

  const busy =
    !!status?.job &&
    (status.job.phase === "downloading" ||
      status.job.phase === "extracting" ||
      status.job.phase === "verifying");

  const check = async () => {
    setChecking(true);
    try {
      const res = await apiPost<{ latest: string; versions: string[] }>("/api/codex/check");
      setVersions(res.versions || []);
      if (!picked) setPicked(res.latest);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setChecking(false);
    }
  };

  const install = async (version: string) => {
    if (!version) return;
    try {
      await apiPost("/api/codex/install", { version, source: status?.source });
      await loadStatus();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const [switching, setSwitching] = useState(false);
  const setActive = async (version: string) => {
    setSwitching(true);
    setError(null);
    try {
      await apiPost("/api/codex/active", { version });
      await loadStatus();
      await loadConversations();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSwitching(false);
    }
  };

  const setSource = async (source: string) => {
    await apiPost("/api/codex/source", { source });
    setVersions([]);
    setPicked("");
    await loadStatus();
  };

  const removeVersion = async (v: CodexVersion) => {
    if (!window.confirm(`删除 codex ${v.version}？该版本目录会被移除，不影响工作区文件与历史会话。`)) return;
    try {
      await api(`/api/codex/version?version=${encodeURIComponent(v.version)}`, { method: "DELETE" });
      await loadStatus();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const restartServer = async () => {
    if (!window.confirm("重启 codex app-server 以应用新的二进制版本？当前进行中的轮次会中断，已有对话历史不受影响。"))
      return;
    setRestarting(true);
    try {
      const res = await apiPost<{ ok: boolean }>("/api/codex/restart");
      if (res.ok) {
        // 重启会清空后端内存里的实时 turns，重新拉列表。
        await loadConversations();
        await loadStatus();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRestarting(false);
    }
  };

  const loginWithKey = async () => {
    setLoginBusy(true);
    setLoginMsg(null);
    try {
      await apiPost("/api/codex/login-key", { apiKey });
      setApiKey("");
      setLoginMsg("登录成功");
      await loadStatus();
      const info = await apiGet<{ loggedIn: boolean; output: string }>("/api/codex/login-status");
      setLoginInfo(info);
    } catch (e) {
      setLoginMsg((e as Error).message);
    } finally {
      setLoginBusy(false);
    }
  };

  const installed = status?.installed ?? [];
  const active = status?.active ?? "";
  const latest = status?.latest ?? "";
  const outdated = Boolean(status?.update_available && latest && active);
  const latestInstalled = Boolean(latest) && installed.some((v) => v.version === latest);

  const candidates = versions.length > 0 ? versions : latest ? [latest] : [];
  const installVersion = picked || candidates[0] || "";
  const pickedInstalled = installed.some((v) => v.version === installVersion);

  const job = status?.job ?? null;
  const pct =
    job && job.total > 0 ? Math.min(100, Math.round((job.downloaded / job.total) * 100)) : 0;

  return (
    <SettingsPage
      title="部署"
      desc="codex 二进制按版本安装在本机；点「切换」会自动重启 codex 服务，让它立即使用所选版本。"
    >
      {error && (
        <div className="rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[11.5px] text-danger">
          {error}
          <button type="button" onClick={() => setError(null)} className="ml-3 underline">
            关闭
          </button>
        </div>
      )}

      {/* 状态提示块：只在需要行动时出现 */}
      {status && installed.length === 0 && !busy && status.currentOrigin !== "managed" && (
        <div className="flex items-start gap-2.5 rounded-xl border border-warn/40 bg-warn/[0.07] px-3 py-2.5">
          <span className="mt-0.5 text-warn">
            <IconAlert size={14} />
          </span>
          <div className="min-w-0 text-[11.5px] leading-relaxed text-ink">
            <div className="font-medium">尚未安装托管的 codex 版本</div>
            <div className="mt-0.5 text-muted">
              {status.currentOrigin === "path" || !status.currentBin
                ? "当前将尝试从 PATH 查找 codex（可能未安装）。选一个下载源，在下面安装最新版。"
                : "当前使用自定义指定的 codex 路径；如想改用版本管理，可安装后切换并清除自定义路径。"}
            </div>
          </div>
        </div>
      )}

      {outdated && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-brand/35 bg-brand-soft px-3 py-2.5">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand/15 text-brand">
            <IconDownload size={14} />
          </span>
          <span className="min-w-0 flex-1 text-[11.5px] leading-relaxed text-ink">
            有可用的新版本 {latest}，当前使用 {active}。
          </span>
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() => void (latestInstalled ? setActive(latest) : install(latest))}
          >
            {latestInstalled ? `切换到 ${latest}` : `更新到 ${latest}`}
          </Button>
        </div>
      )}

      {/* 当前运行状态 */}
      <Section title="运行状态" desc="当前 codex 服务进程实际使用的二进制版本与账号登录状态。">
        <div className="rounded-xl border border-line bg-panel/50 px-3 py-2.5 text-[12px] space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="shrink-0 whitespace-nowrap text-muted">运行版本</span>
            {status?.runningVersion ? (
              <StatusPill tone="brand">托管 {status.runningVersion}</StatusPill>
            ) : status?.currentBin ? (
              <StatusPill tone="muted">{status.currentOrigin === "custom" ? "自定义路径" : "非托管版本"}</StatusPill>
            ) : (
              <StatusPill tone="warn">服务未运行</StatusPill>
            )}
            {status?.restartNeeded && status?.runningVersion && (
              <span className="text-[11px] text-warn">与选定版本不一致，点「重启服务」切换</span>
            )}
            <div className="ml-auto">
              <Button size="sm" variant="secondary" onClick={() => void restartServer()} disabled={restarting || switching}>
                <IconRefresh size={12} />
                {restarting ? "重启中…" : "重启服务"}
              </Button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="shrink-0 whitespace-nowrap text-muted">登录状态</span>
            {loginInfo ? (
              <>
                <span className={`font-medium ${loginInfo.loggedIn ? "text-ok" : "text-warn"}`}>
                  {loginInfo.loggedIn ? "已登录" : "未登录"}
                </span>
                {!loginInfo.loggedIn && (
                  <span className="text-[11px] text-muted">可在下方输入 API Key 登录</span>
                )}
              </>
            ) : (
              <span className="text-[11px] text-faint">查询中…</span>
            )}
            <div className="ml-auto">
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void apiGet<{ loggedIn: boolean; output: string }>("/api/codex/login-status")
                    .then(setLoginInfo)
                    .catch(() => {})
                }
              >
                刷新
              </Button>
            </div>
          </div>
          {status?.currentBin && (
            <div className="mono text-[10.5px] text-faint break-all">{status.currentBin}</div>
          )}
        </div>
      </Section>

      {/* 已安装版本 */}
      <Section
        title="已安装版本"
        desc="点「切换」会重启 codex 服务并立即使用该版本；当前未在跑的旧版本可以删除。"
      >
        {installed.length === 0 ? (
          <p className="rounded-lg border border-dashed border-line-strong px-3 py-5 text-center text-[11.5px] text-faint">
            暂无已安装的托管版本
          </p>
        ) : (
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {installed.map((v) => {
              const isActive = v.version === active;
              return (
                <li key={v.version} className="flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2">
                  <span className={`font-mono text-[12px] ${isActive ? "font-medium text-ink" : "text-ink-2"}`}>
                    {v.version}
                  </span>
                  {v.version === status?.runningVersion ? (
                    <StatusPill tone="ok" icon={<IconCheck size={10} />}>
                      运行中
                    </StatusPill>
                  ) : isActive ? (
                    <StatusPill tone="warn">已选定，重启后生效</StatusPill>
                  ) : (
                    v.version === latest && <StatusPill tone="muted">最新</StatusPill>
                  )}
                  <span className="ml-auto shrink-0 font-mono text-[10.5px] text-faint">
                    {formatBytes(v.size)}
                  </span>
                  {(v.version !== status?.runningVersion) && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy || switching}
                        aria-label="切换到此版本"
                        onClick={() => void setActive(v.version)}
                      >
                        {switching ? "切换中…" : "切换"}
                      </Button>
                      <button
                        type="button"
                        aria-label={`删除 ${v.version}`}
                        title="删除该版本"
                        disabled={busy}
                        onClick={() => void removeVersion(v)}
                        className="rounded-md p-1 text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-40"
                      >
                        <IconTrash size={13} />
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      {/* 安装与更新 */}
      <Section title="安装与更新" desc="从 npm 平台包下载（含 codex-code-mode-host、rg 等完整运行时），校验 sha512 后安装。">
        <div className="space-y-3">
          <SettingRows>
            <SettingRow title="下载源" desc="各源发布的是同一个平台包，完整性按官方 sha512 校验。">
              <select
                value={status?.source || "npmmirror"}
                onChange={(e) => void setSource(e.target.value)}
                className={`${SETTINGS_INPUT} h-8`}
              >
                {SOURCE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </SettingRow>

            <SettingRow title="安装版本" desc="默认拉取最新正式版；也可以「检查更新」后从历史版本里挑。">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="secondary" onClick={() => void check()} disabled={checking || busy}>
                  <IconRefresh size={12} />
                  {checking ? "查询中…" : "检查更新"}
                </Button>
                <select
                  value={installVersion}
                  onChange={(e) => setPicked(e.target.value)}
                  className={`${SETTINGS_INPUT} h-8 font-mono`}
                >
                  {candidates.length === 0 && <option value="">先检查更新</option>}
                  {candidates.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy || !installVersion || pickedInstalled}
                  onClick={() => void install(installVersion)}
                >
                  <IconDownload size={12} />
                  {pickedInstalled ? "已安装" : "安装"}
                </Button>
              </div>
            </SettingRow>
          </SettingRows>

          {job && (
            <div className="rounded-xl border border-line bg-panel/50 px-3 py-2.5 space-y-2">
              <div className="flex items-center justify-between text-[11.5px]">
                <span className="text-ink">
                  {job.version} · {phaseLabel(job.phase)}
                </span>
                <div className="flex items-center gap-2">
                  {job.phase === "done" && (
                    <StatusPill tone="ok" icon={<IconCheck size={10} />}>
                      完成
                    </StatusPill>
                  )}
                  {busy && (
                    <Button size="sm" variant="ghost" onClick={() => void apiPost("/api/codex/cancel")}>
                      <IconClose size={11} /> 取消
                    </Button>
                  )}
                  {!busy && (
                    <button
                      type="button"
                      onClick={async () => {
                        await apiPost("/api/codex/job/clear");
                        await loadStatus();
                      }}
                      className="text-muted hover:text-ink"
                    >
                      清除记录
                    </button>
                  )}
                </div>
              </div>
              {job.phase === "downloading" && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-panel-strong">
                  <div className="h-full bg-brand transition-all" style={{ width: `${pct}%` }} />
                </div>
              )}
              {job.phase === "downloading" && (
                <div className="text-[10.5px] text-muted mono">
                  {formatBytes(job.downloaded)} {job.total > 0 ? `/ ${formatBytes(job.total)} (${pct}%)` : ""}
                </div>
              )}
              {job.error && <div className="text-[11px] text-danger break-all">{job.error}</div>}
            </div>
          )}
        </div>
      </Section>

      {/* 登录 */}
      <Section
        title="Codex 登录"
        desc="未登录时无法真正调用模型（401）。可用 API Key 登录，或在服务器上手动执行 codex login。"
      >
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder="OpenAI API Key（sk-...）"
              className={`${SETTINGS_INPUT} flex-1 min-w-[200px] mono`}
            />
            <Button
              variant="primary"
              size="md"
              disabled={loginBusy || !apiKey.trim()}
              onClick={() => void loginWithKey()}
            >
              {loginBusy ? "登录中…" : "用 API Key 登录"}
            </Button>
          </div>
          {loginMsg && (
            <div className={`text-[11.5px] ${loginMsg === "登录成功" ? "text-ok" : "text-danger"}`}>
              {loginMsg}
            </div>
          )}
        </div>
      </Section>
    </SettingsPage>
  );
}

function formatBytes(n: number): string {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
