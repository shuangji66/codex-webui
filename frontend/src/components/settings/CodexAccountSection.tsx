import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet, apiPost } from "../../lib/api";
import { Button } from "../common/Button";
import { SETTINGS_INPUT, StatusPill } from "../common/Section";
import { IconCheck, IconChevronDown, IconExternal, IconRefresh } from "../common/Icons";

// Codex 账号卡片（「模型」页顶部，与下面的提供商卡片同一种卡片形态）：
// 头部是状态（已登录 / 未登录 + 账号类型），展开后是登录入口或账号信息。
//
// 状态与登录全部走运行中的 app-server（account/read、account/login/start）：
//   - 不走 `codex login` 子进程：运行中的 app-server 不会重新读 auth.json，必须重启才生效；
//   - ChatGPT 账号走设备码（服务器没有浏览器，设备码是唯一可行的网页登录路径）；
//   - API Key 走 account/login/start{type:apiKey}。
// 登录完成后 app-server 会发 account/login/completed，但那条通知没有 threadId，
// manager 会丢弃——所以前端用轮询 login-status 等它完成。

interface LoginStatus {
  loggedIn: boolean;
  accountType?: string;
  email?: string;
  planType?: string;
  workspaceName?: string;
}

interface DeviceLogin {
  loginId: string;
  verificationUrl: string;
  userCode: string;
}

const PLAN_LABELS: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro Lite",
  promax: "Pro Max",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
  unknown: "未知",
};

function planLabel(plan: string): string {
  return PLAN_LABELS[plan] ?? plan;
}

export function CodexAccountSection({ onLogin }: { onLogin?: () => void }) {
  const [status, setStatus] = useState<LoginStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [device, setDevice] = useState<DeviceLogin | null>(null);
  const [copied, setCopied] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(true);
  const onLoginRef = useRef(onLogin);
  onLoginRef.current = onLogin;

  const loadStatus = useCallback(async () => {
    try {
      const st = await apiGet<LoginStatus>("/api/codex/login-status");
      setStatus(st);
      return st;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  // 设备码登录：每 2 秒查一次登录状态，成功后收起设备码区块。
  useEffect(() => {
    if (!device) return;
    let alive = true;
    const t = setInterval(() => {
      void apiGet<LoginStatus>("/api/codex/login-status")
        .then((st) => {
          if (!alive || !st.loggedIn) return;
          setStatus(st);
          setDevice(null);
          setMsg("登录成功");
          onLoginRef.current?.();
        })
        .catch(() => {});
    }, 2000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [device]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const loginWithKey = () =>
    run(async () => {
      await apiPost("/api/codex/login-key", { apiKey: apiKey.trim() });
      setApiKey("");
      setDevice(null);
      await loadStatus();
      setMsg("登录成功");
      onLogin?.();
    });

  const startDeviceLogin = () =>
    run(async () => {
      setMsg(null);
      const res = await apiPost<DeviceLogin>("/api/codex/login-device");
      setDevice(res);
      setCopied(false);
    });

  // 取消设备码登录：app-server 侧失败不影响本地收起（登录码作废也无所谓）。
  const cancelDeviceLogin = () =>
    run(async () => {
      const cur = device;
      setDevice(null);
      if (cur) await apiPost("/api/codex/login-cancel", { loginId: cur.loginId });
    });

  const logout = () =>
    run(async () => {
      await apiPost("/api/codex/logout");
      await loadStatus();
      setMsg(null);
    });

  const copyCode = () => {
    if (!device) return;
    void navigator.clipboard?.writeText(device.userCode).then(
      () => setCopied(true),
      () => {},
    );
  };

  const loggedIn = Boolean(status?.loggedIn);

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-canvas">
      <div className="flex items-center gap-2 border-b border-line bg-panel/50 px-3 py-2.5">
        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-ink">
          Codex 账号
        </span>
        {status === null ? null : loggedIn ? (
          <>
            <StatusPill tone="ok" icon={<IconCheck size={10} />}>
              已登录
            </StatusPill>
            {status.accountType === "chatgpt" ? (
              <StatusPill tone="brand">ChatGPT 账号</StatusPill>
            ) : status.accountType === "apiKey" ? (
              <StatusPill tone="muted">API Key</StatusPill>
            ) : status.accountType ? (
              <StatusPill tone="muted">{status.accountType}</StatusPill>
            ) : null}
          </>
        ) : (
          <StatusPill tone="warn">未登录</StatusPill>
        )}
        <button
          type="button"
          onClick={() => void loadStatus()}
          disabled={busy}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink disabled:opacity-40"
          aria-label="刷新登录状态"
          title="刷新登录状态"
        >
          <IconRefresh size={13} />
        </button>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="rounded-md p-1.5 text-muted hover:bg-black/5 hover:text-ink"
          aria-label={expanded ? "收起" : "展开"}
          aria-expanded={expanded}
        >
          <IconChevronDown
            size={14}
            className={expanded ? "rotate-180 transition-transform" : "transition-transform"}
          />
        </button>
      </div>

      {expanded && (
        <div className="space-y-2.5 px-3 py-3">
          {error && (
            <div className="break-all rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-[11.5px] text-danger">
              {error}
              <button type="button" onClick={() => setError(null)} className="ml-3 underline">
                关闭
              </button>
            </div>
          )}

          {loggedIn ? (
            <div className="space-y-2">
              {status?.accountType === "chatgpt" && (
                <div className="space-y-1 text-[11.5px] text-ink-2">
                  {status.email && (
                    <div>
                      邮箱：<span className="mono">{status.email}</span>
                    </div>
                  )}
                  {status.planType && (
                    <div>
                      方案：<span className="font-medium text-ink">{planLabel(status.planType)}</span>
                    </div>
                  )}
                  {status.workspaceName && (
                    <div>
                      工作区：<span className="font-medium text-ink">{status.workspaceName}</span>
                    </div>
                  )}
                </div>
              )}
              <div className="flex items-center gap-2">
                {msg && <span className="text-[11.5px] text-ok">{msg}</span>}
                <Button size="sm" variant="ghost" onClick={() => void logout()} disabled={busy} className="ml-auto">
                  退出登录
                </Button>
              </div>
            </div>
          ) : (
            <>
              <p className="text-[11.5px] leading-relaxed text-muted">
                {status === null
                  ? "查询登录状态中…（也可以直接用下面的方式登录）"
                  : "未登录时无法调用模型（401）。用 ChatGPT 账号（设备码）或 API Key 登录。"}
              </p>

              {device ? (
                <div className="rounded-lg border border-brand/35 bg-brand-soft px-2.5 py-2 space-y-2">
                  <div className="text-[11.5px] text-ink">
                    在浏览器打开下面的地址，输入一次性代码完成登录：
                  </div>
                  <a
                    href={device.verificationUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-[11.5px] font-medium text-brand underline break-all"
                  >
                    {device.verificationUrl}
                    <IconExternal size={12} />
                  </a>
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="mono rounded-md border border-line-strong bg-canvas px-2 py-1 text-[13px] font-semibold tracking-wider text-ink">
                      {device.userCode}
                    </code>
                    <Button size="sm" variant="secondary" onClick={copyCode}>
                      {copied ? "已复制" : "复制代码"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => void cancelDeviceLogin()} disabled={busy}>
                      取消
                    </Button>
                    <span className="text-[11px] text-muted">等待授权中…</span>
                  </div>
                </div>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => void startDeviceLogin()} disabled={busy}>
                  <IconExternal size={12} />
                  ChatGPT 账号登录
                </Button>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="OpenAI API Key（sk-...）"
                  autoComplete="off"
                  className={`${SETTINGS_INPUT} h-8 min-w-[200px] flex-1 mono`}
                />
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy || !apiKey.trim()}
                  onClick={() => void loginWithKey()}
                >
                  {busy ? "登录中…" : "用 API Key 登录"}
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
