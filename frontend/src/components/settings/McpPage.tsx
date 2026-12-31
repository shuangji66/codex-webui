// 「MCP 服务器」页：codex 的 MCP server 配置管理（对齐 ccweb 的「设置 → MCP」）。
//
// 真源是 codex 的 config.toml（[mcp_servers.*]），后端通过 app-server 协议读写
// （config/read + config/value/write），本页只做表单与列表。
//
// 三个必须让用户看见的事实：
//   1. 改完**新会话立即生效**（后端写完会调 config/mcpServer/reload，已加载的会话也会
//      按新配置重连）——与 ccweb/claude 的「要重开会话」不同；
//   2. 停用是写 `enabled = false`（codex 原生字段，不会启动连接），启用原样写回；
//   3. 探测会真的去连一次 server：挂起的 server 一次探测最长 60 秒（codex 默认 30 秒
//      握手超时 × 2 次重试），所以按钮上要如实说明、结果按服务记住。
//
// 项目级（<cwd>/.codex/config.toml）**只读展示**：codex 的 config/value/write 拒写
// 项目层，而且未信任的项目层根本不加载（后端会给 disabledReason）。
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { useMcpStore } from "../../store/useMcpStore";
import { runtimeBase } from "../../lib/runtime";
import {
  formatArgs,
  formatPairs,
  parseArgs,
  parsePairs,
  summarize,
  validateDraft,
} from "../../lib/mcpForm";
import { Button } from "../common/Button";
import { Collapsible } from "../common/Collapsible";
import { SearchSettingsCard } from "./SearchSettingsCard";
import { SettingsPage } from "../common/Section";
import { Switch } from "../common/Switch";
import { askConfirm } from "../common/SystemDialogs";
import {
  IconAlert,
  IconCheck,
  IconExternal,
  IconPlus,
  IconRefresh,
  IconTrash,
} from "../common/Icons";
import type { McpServer } from "../../transport/types";

/** 编辑中的表单。name 是标识，编辑已有项时不允许改。 */
interface Draft {
  name: string;
  type: "stdio" | "http";
  enabled: boolean;
  command: string;
  args: string;
  env: string;
  envVars: string;
  cwd: string;
  url: string;
  bearerTokenEnvVar: string;
  headers: string;
  envHeaders: string;
  startupTimeout: string;
  toolTimeout: string;
  enabledTools: string;
  disabledTools: string;
  /** true = 编辑已有项（名字锁定）。 */
  existing: boolean;
}

const EMPTY_DRAFT: Draft = {
  name: "",
  type: "stdio",
  enabled: true,
  command: "",
  args: "",
  env: "",
  envVars: "",
  cwd: "",
  url: "",
  bearerTokenEnvVar: "",
  headers: "",
  envHeaders: "",
  startupTimeout: "",
  toolTimeout: "",
  enabledTools: "",
  disabledTools: "",
  existing: false,
};

function draftOf(s: McpServer): Draft {
  return {
    name: s.name,
    type: s.type === "http" ? "http" : "stdio",
    enabled: s.enabled,
    command: s.command ?? "",
    args: formatArgs(s.args),
    env: formatPairs(s.env),
    envVars: (s.envVars ?? []).join("\n"),
    cwd: s.cwd ?? "",
    url: s.url ?? "",
    bearerTokenEnvVar: s.bearerTokenEnvVar ?? "",
    headers: formatPairs(s.httpHeaders),
    envHeaders: formatPairs(s.envHttpHeaders),
    startupTimeout: s.startupTimeoutSec ? String(s.startupTimeoutSec) : "",
    toolTimeout: s.toolTimeoutSec ? String(s.toolTimeoutSec) : "",
    enabledTools: (s.enabledTools ?? []).join("\n"),
    disabledTools: (s.disabledTools ?? []).join("\n"),
    existing: true,
  };
}

const inputClass =
  "w-full rounded-[10px] border border-line-strong bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-brand/60";

/** 内置服务的简单说明（卡片上不摊命令路径）。 */
const WEB_MCP_NAME = "codexwebui-web";

const BUILTIN_CARDS: Array<{ name: string; title: string; desc: string }> = [
  {
    name: "codexwebui-browser",
    title: "内置浏览器（codexwebui-browser）",
    desc: "让模型用真实浏览器（Playwright / Chromium）打开网页、点击翻页、填写表单、截图查看布局。搜索或网页抓取遇到动态页面（JS 渲染）时用它兜底；运行时未安装时去「设置 → 运行时」安装浏览器。",
  },
  {
    name: "codexwebui-office",
    title: "内置 Office（codexwebui-office）",
    desc: "生成、读取、渲染、转换与重算 Office 文档（Word / Excel / PowerPoint）。引擎未安装时去「设置 → 运行时」安装 Office。",
  },
];

const AUTH_LABEL: Record<string, string> = {
  oAuth: "已授权",
  notLoggedIn: "需要授权",
};

export function McpPage() {
  const data = useMcpStore((s) => s.data);
  const runtime = useMcpStore((s) => s.runtime);
  const probes = useMcpStore((s) => s.probes);
  const error = useMcpStore((s) => s.error);
  const busy = useMcpStore((s) => s.busy);
  const probing = useMcpStore((s) => s.probing);
  const authing = useMcpStore((s) => s.authing);
  const load = useMcpStore((s) => s.load);
  const save = useMcpStore((s) => s.save);
  const remove = useMcpStore((s) => s.remove);
  const setEnabled = useMcpStore((s) => s.setEnabled);
  const probe = useMcpStore((s) => s.probe);
  const loadRuntime = useMcpStore((s) => s.loadRuntime);
  const startAuth = useMcpStore((s) => s.startAuth);
  const pollAuth = useMcpStore((s) => s.pollAuth);
  const logout = useMcpStore((s) => s.logout);
  const setError = useMcpStore((s) => s.setError);

  const workspaces = useAppStore((s) => s.workspaces);
  const conversations = useAppStore((s) => s.conversations);
  const activeConversationId = useAppStore((s) => s.activeConversationId);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [tab, setTab] = useState<"builtin" | "added">("builtin");
  /** 项目级配置按所选工作区展示（不跟当前对话走）。 */
  const [projectCwd, setProjectCwd] = useState("");
  const picked = useRef(false);
  const authPoll = useRef<ReturnType<typeof setInterval> | null>(null);

  // 当前活跃会话的 threadId：有它才能拿到运行态（mcpServerStatus/list 必须带 threadId）。
  const activeConv = conversations.find((c) => c.id === activeConversationId);
  const activeThread = activeConv?.threadId ?? "";

  useEffect(() => {
    if (picked.current && workspaces.some((w) => w.path === projectCwd)) return;
    setProjectCwd(workspaces[0]?.path ?? "");
  }, [workspaces, projectCwd]);

  useEffect(() => {
    void load(projectCwd || undefined);
  }, [projectCwd, load]);

  // 切到有已加载 thread 的对话时顺手拉一次运行态（很快：thread 已连接时 0.05 秒）。
  useEffect(() => {
    void loadRuntime(activeThread);
  }, [activeThread, loadRuntime]);

  useEffect(() => {
    return () => {
      if (authPoll.current) clearInterval(authPoll.current);
    };
  }, []);

  const servers = data?.servers ?? [];
  const projectServers = data?.project ?? [];

  const submit = async () => {
    if (!draft) return;
    const bad = validateDraft(draft);
    if (bad === "name") {
      setError("服务名只能用字母、数字、点、下划线与短横线，且不能以符号开头");
      return;
    }
    if (bad === "command") {
      setError("stdio 类型必须填命令，例如 npx");
      return;
    }
    if (bad === "url") {
      setError("http 类型必须填 http(s) 地址");
      return;
    }
    const env = parsePairs(draft.env, "env");
    const headers = parsePairs(draft.headers, "header");
    if (env.invalid.length > 0 || headers.invalid.length > 0) {
      setError(`这些行不是合法的 KEY=VALUE：${[...env.invalid, ...headers.invalid].join("、")}`);
      return;
    }
    const numOrUndef = (v: string) => {
      const n = Number(v.trim());
      return v.trim() && Number.isFinite(n) && n > 0 ? n : undefined;
    };
    const server: McpServer = {
      name: draft.name.trim(),
      type: draft.type,
      enabled: draft.enabled,
      ...(draft.type === "stdio"
        ? {
            command: draft.command.trim(),
            args: parseArgs(draft.args),
            env: env.pairs,
            envVars: draft.envVars
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean),
            cwd: draft.cwd.trim(),
          }
        : {
            url: draft.url.trim(),
            bearerTokenEnvVar: draft.bearerTokenEnvVar.trim(),
            httpHeaders: headers.pairs,
            envHttpHeaders: parsePairs(draft.envHeaders, "header").pairs,
          }),
      startupTimeoutSec: numOrUndef(draft.startupTimeout),
      toolTimeoutSec: numOrUndef(draft.toolTimeout),
      enabledTools: draft.enabledTools
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
      disabledTools: draft.disabledTools
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    };
    if (await save(server)) setDraft(null);
  };

  const confirmRemove = async (srv: McpServer) => {
    const ok = await askConfirm({
      title: `删除 MCP 服务「${srv.name}」？`,
      message: `会从 codex 的 config.toml 里删掉这条配置，无法撤销。`,
      danger: true,
      confirmText: "删除",
    });
    if (ok) await remove(srv.name);
  };

  /** 发起 OAuth：先同步占一个新窗口（弹窗拦截只看点击那一刻的用户手势）。 */
  const beginAuth = async (name: string, win: Window | null) => {
    const callbackUrl = `${window.location.origin}${runtimeBase()}/api/mcp/oauth/callback`;
    const url = await startAuth(name, callbackUrl);
    if (!url) {
      win?.close();
      return;
    }
    if (win && !win.closed) {
      try {
        win.location.replace(url);
        win.opener = null;
      } catch {
        win.close();
      }
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
    // 授权在另一个窗口完成（可能落在另一台设备上）：轮询 auth/status 直到有结果。
    // 只轮询这一次授权，不是常驻（页面关闭即停）。
    if (authPoll.current) clearInterval(authPoll.current);
    const startedAt = Date.now();
    authPoll.current = setInterval(() => {
      void (async () => {
        const st = await pollAuth("");
        if (!st) return;
        if (!st.pending) {
          if (authPoll.current) clearInterval(authPoll.current);
          authPoll.current = null;
          if (st.success) {
            await load();
            if (activeThread) await loadRuntime(activeThread);
          } else if (st.error) {
            setError(`授权失败：${st.error}`);
          }
          return;
        }
        if (Date.now() - startedAt > 320_000) {
          if (authPoll.current) clearInterval(authPoll.current);
          authPoll.current = null;
        }
      })();
    }, 2000);
  };

  const rows = (list: McpServer[], readonly: boolean) =>
    list.map((srv) => {
      const res = probes[srv.name];
      const rt = runtime[srv.name];
      const authLabel = AUTH_LABEL[rt?.authStatus ?? ""] ?? "";
      const needsAuth = rt?.authStatus === "notLoggedIn";
      const isHttp = srv.type === "http";
      return (
        <div key={srv.name} className="rounded-xl border border-line bg-canvas p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[12.5px] font-medium text-ink">{srv.name}</span>
            {srv.builtin ? (
              <span className="rounded-full bg-brand/10 px-1.5 py-0.5 text-[10px] text-brand">内置</span>
            ) : (
              <span className="rounded-full bg-panel-strong px-1.5 py-0.5 text-[10px] text-muted">
                {srv.type}
              </span>
            )}
            {!srv.enabled && (
              <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] text-warn dark:bg-amber-950/30">
                已停用
              </span>
            )}
            {rt?.runtimeStatus && (
              <span className="rounded-full bg-panel-strong px-1.5 py-0.5 text-[10px] text-muted">
                {runtimeLabel(rt.runtimeStatus)}
              </span>
            )}
            {authLabel && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                  needsAuth ? "bg-amber-50 text-warn dark:bg-amber-950/30" : "bg-panel-strong text-muted"
                }`}
              >
                {authLabel}
              </span>
            )}
            {!readonly && (
              <span className="ml-auto flex items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || probing === srv.name}
                  onClick={() => void probe(srv.name)}
                >
                  <IconRefresh size={12} />
                  {probing === srv.name ? "探测中…" : "探测"}
                </Button>
                {isHttp && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || authing === srv.name || !srv.enabled}
                    onClick={() => {
                      const win = window.open("about:blank", "_blank");
                      void beginAuth(srv.name, win);
                    }}
                  >
                    <IconExternal size={12} />
                    {authing === srv.name ? "授权中…" : "授权"}
                  </Button>
                )}
                {isHttp && rt?.authStatus === "oAuth" && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || authing === srv.name}
                    onClick={() => void logout(srv.name)}
                  >
                    登出
                  </Button>
                )}
                {/* 内置服务（本应用自己维护的浏览器 / Office）只留探测与启停：
                    配置由后端每次启动写回，改完下次启动又变回去、删掉下次启动又长出来。
                    想临时关掉用「停用」（写 enabled=false，重启后保持）。 */}
                {!srv.builtin && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setDraft(draftOf(srv))}
                  >
                    编辑
                  </Button>
                )}
                {!srv.builtin && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void confirmRemove(srv)}
                  >
                    <IconTrash size={12} />
                  </Button>
                )}
              </span>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[11px] text-muted">
              {summarize(srv)}
            </span>
            {!readonly && (
              <Switch
                checked={srv.enabled}
                disabled={busy}
                label={srv.enabled ? `停用 ${srv.name}` : `启用 ${srv.name}`}
                onChange={(next) => void setEnabled(srv.name, next)}
              />
            )}
          </div>

          {res && (
            <div
              className={`mt-1.5 flex items-start gap-1 text-[11px] ${
                res.ok ? "text-muted" : "text-danger"
              }`}
            >
              {res.ok ? (
                <IconCheck size={12} className="mt-0.5 shrink-0" />
              ) : (
                <IconAlert size={12} className="mt-0.5 shrink-0" />
              )}
              <span className="min-w-0 break-words">
                {res.ok
                  ? `连接正常${res.tools && res.tools.length > 0 ? ` · ${res.tools.length} 个工具` : ""}`
                  : res.error || res.tools_error || "探测失败"}
              </span>
            </div>
          )}

          {srv.enabled === false && (
            <div className="mt-1 text-[10.5px] text-faint">
              停用期间 codex 不连接它（config 里 enabled = false），启用后原样写回。
            </div>
          )}
          {rt?.toolsError && (
            <div className="mt-1 break-words text-[10.5px] text-danger">{rt.toolsError}</div>
          )}
        </div>
      );
    });

  const userServers = servers.filter((srv) => !srv.builtin);
  const builtinSrv = (name: string) => servers.find((srv) => srv.name === name);

  // 内置折叠卡共用的探测结果摘要。
  const probeResultLine = (name: string) => {
    const res = probes[name];
    if (!res) return null;
    return (
      <p className={`mt-2 flex items-start gap-1 text-[11px] ${res.ok ? "text-muted" : "text-danger"}`}>
        {res.ok ? <IconCheck size={12} className="mt-0.5 shrink-0" /> : <IconAlert size={12} className="mt-0.5 shrink-0" />}
        <span className="min-w-0 break-words">
          {res.ok
            ? `连接正常${res.tools && res.tools.length > 0 ? ` · ${res.tools.length} 个工具` : ""}`
            : res.error || res.tools_error || "探测失败"}
        </span>
      </p>
    );
  };

  const webSrv = builtinSrv(WEB_MCP_NAME);

  return (
    <SettingsPage
      title="MCP"
      desc="内置工具开箱即用；用户添加的 MCP 服务改完新会话立即生效（已加载的会话会按新配置重连）。"
      status={
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() => setDraft({ ...EMPTY_DRAFT })}
        >
          <IconPlus size={13} />
          添加
        </Button>
      }
    >
      <div role="tablist" aria-label="MCP" className="flex items-end gap-5 border-b border-line">
        {(
          [
            ["builtin", "内置 MCP"],
            ["added", "已添加 MCP"],
          ] as const
        ).map(([key, label]) => {
          const active = tab === key;
          const count = key === "added" ? userServers.length + projectServers.length : 0;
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

      {error && (
        <div className="break-all rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {tab === "builtin" ? (
        <div className="space-y-3">
          <div>
            <SearchSettingsCard
              enabled={webSrv ? webSrv.enabled : true}
              busy={busy}
              onToggleEnabled={(next) => void setEnabled(WEB_MCP_NAME, next)}
            />
          </div>
          {BUILTIN_CARDS.map((card) => {
            const srv = builtinSrv(card.name);
            const on = srv ? srv.enabled : true;
            return (
              <Collapsible
                key={card.name}
                title={card.title}
                summary={!on ? "已停用" : "已启用"}
                tone="muted"
                actions={
                  <span onClick={(e) => e.stopPropagation()}>
                    <Switch
                      checked={on}
                      disabled={busy}
                      label={`启用 ${card.name}`}
                      onChange={(next) => void setEnabled(card.name, next)}
                    />
                  </span>
                }
              >
                <div className="space-y-2">
                  <p className="text-[11.5px] leading-relaxed text-muted">{card.desc}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || !on || probing === card.name}
                      onClick={() => void probe(card.name)}
                    >
                      <IconRefresh size={12} />
                      {probing === card.name ? "探测中…" : "探测工具"}
                    </Button>
                    <span className="text-[11px] text-faint">
                      模型侧工具前缀：mcp__{card.name}__
                    </span>
                  </div>
                  {probeResultLine(card.name)}
                </div>
              </Collapsible>
            );
          })}
        </div>
      ) : (
        <>
          <section>
            <div className="mb-1.5 flex items-center gap-2">
              <h3 className="text-[12px] font-medium text-ink">用户级（全局）</h3>
              <span className="text-[11px] text-faint">{userServers.length} 条</span>
            </div>
            <div className="space-y-2">
              {rows(userServers, false)}
              {userServers.length === 0 && (
                <p className="text-[11.5px] text-faint">
                  还没有自己添加的 MCP 服务。点右上角「添加」加一条（或 `codex mcp add` 添加）。
                </p>
              )}
            </div>
          </section>

          <section>
            <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <h3 className="shrink-0 text-[12px] font-medium text-ink">项目级（只读）</h3>
              {workspaces.length > 0 && (
                <select
                  aria-label="工作区"
                  value={projectCwd}
                  onChange={(e) => {
                    picked.current = true;
                    setProjectCwd(e.target.value);
                  }}
                  className="min-w-0 rounded-md border border-line-strong bg-canvas px-2 py-1 text-[11.5px] text-ink outline-none focus:border-brand/60"
                >
                  {workspaces.map((w) => (
                    <option key={w.path} value={w.path}>
                      {w.name || w.path}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {data?.projectDisabledReason && (
              <div className="mb-1.5 rounded-lg bg-amber-50 px-2 py-1.5 text-[10.5px] text-warn dark:bg-amber-950/20">
                该项目尚未信任，项目级配置未加载。
              </div>
            )}
            <div className="space-y-2">
              {rows(projectServers, true)}
              {projectServers.length === 0 && (
                <p className="text-[11.5px] text-faint">这个工作区没有项目级 MCP 配置。</p>
              )}
            </div>
          </section>
        </>
      )}

      {draft && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4"
          onClick={() => setDraft(null)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-canvas shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div className="text-[13px] font-semibold text-ink">
                {draft.existing ? "编辑 MCP 服务" : "添加 MCP 服务"}
              </div>
              <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                关闭
              </Button>
            </div>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
              <label className="block">
                <span className="mb-1 block text-[11.5px] text-muted">名称</span>
                <input
                  className={inputClass}
                  value={draft.name}
                  disabled={draft.existing}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  placeholder="github"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <span className="mb-1 block text-[11.5px] text-muted">传输</span>
                  <select
                    className={inputClass}
                    value={draft.type}
                    onChange={(e) =>
                      setDraft({ ...draft, type: e.target.value === "http" ? "http" : "stdio" })
                    }
                  >
                    <option value="stdio">stdio</option>
                    <option value="http">http</option>
                  </select>
                </div>
                <div className="flex items-end gap-2 pb-1.5">
                  <Switch
                    checked={draft.enabled}
                    label="启用"
                    onChange={(next) => setDraft({ ...draft, enabled: next })}
                  />
                  <span className="text-[11.5px] text-muted">启用</span>
                </div>
              </div>

              {draft.type === "stdio" ? (
                <>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">命令</span>
                    <input
                      className={inputClass}
                      value={draft.command}
                      onChange={(e) => setDraft({ ...draft, command: e.target.value })}
                      placeholder="npx"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">参数（一行一个）</span>
                    <textarea
                      className={`${inputClass} h-20 resize-y font-mono`}
                      value={draft.args}
                      onChange={(e) => setDraft({ ...draft, args: e.target.value })}
                      placeholder={"-y\n@modelcontextprotocol/server-github"}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      环境变量（KEY=VALUE，一行一个）
                    </span>
                    <textarea
                      className={`${inputClass} h-16 resize-y font-mono`}
                      value={draft.env}
                      onChange={(e) => setDraft({ ...draft, env: e.target.value })}
                      placeholder="GITHUB_TOKEN=ghp_..."
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      透传环境变量名（一行一个，从父进程继承）
                    </span>
                    <textarea
                      className={`${inputClass} h-14 resize-y font-mono`}
                      value={draft.envVars}
                      onChange={(e) => setDraft({ ...draft, envVars: e.target.value })}
                      placeholder="HOME"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">工作目录（可选）</span>
                    <input
                      className={inputClass}
                      value={draft.cwd}
                      onChange={(e) => setDraft({ ...draft, cwd: e.target.value })}
                      placeholder="/path/to/dir"
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">地址</span>
                    <input
                      className={inputClass}
                      value={draft.url}
                      onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                      placeholder="https://example.com/mcp"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      令牌环境变量名（只填变量名，不填密钥）
                    </span>
                    <input
                      className={inputClass}
                      value={draft.bearerTokenEnvVar}
                      onChange={(e) => setDraft({ ...draft, bearerTokenEnvVar: e.target.value })}
                      placeholder="MY_MCP_TOKEN"
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      请求头（KEY=VALUE，一行一个）
                    </span>
                    <textarea
                      className={`${inputClass} h-16 resize-y font-mono`}
                      value={draft.headers}
                      onChange={(e) => setDraft({ ...draft, headers: e.target.value })}
                      placeholder="X-Api-Key=..."
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      请求头来自环境变量（头名=变量名，一行一个）
                    </span>
                    <textarea
                      className={`${inputClass} h-14 resize-y font-mono`}
                      value={draft.envHeaders}
                      onChange={(e) => setDraft({ ...draft, envHeaders: e.target.value })}
                      placeholder="X-Token=MY_TOKEN"
                    />
                  </label>
                </>
              )}

              <details className="rounded-lg border border-line px-2.5 py-2">
                <summary className="cursor-pointer text-[11.5px] text-muted">高级</summary>
                <div className="mt-2 space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <label className="block">
                      <span className="mb-1 block text-[11.5px] text-muted">启动超时（秒）</span>
                      <input
                        className={inputClass}
                        value={draft.startupTimeout}
                        onChange={(e) => setDraft({ ...draft, startupTimeout: e.target.value })}
                        placeholder="30"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-[11.5px] text-muted">工具超时（秒）</span>
                      <input
                        className={inputClass}
                        value={draft.toolTimeout}
                        onChange={(e) => setDraft({ ...draft, toolTimeout: e.target.value })}
                        placeholder="60"
                      />
                    </label>
                  </div>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      只启用这些工具（一行一个，留空 = 全部）
                    </span>
                    <textarea
                      className={`${inputClass} h-14 resize-y font-mono`}
                      value={draft.enabledTools}
                      onChange={(e) => setDraft({ ...draft, enabledTools: e.target.value })}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-[11.5px] text-muted">
                      禁用这些工具（一行一个）
                    </span>
                    <textarea
                      className={`${inputClass} h-14 resize-y font-mono`}
                      value={draft.disabledTools}
                      onChange={(e) => setDraft({ ...draft, disabledTools: e.target.value })}
                    />
                  </label>
                </div>
              </details>

              <p className="text-[10.5px] leading-relaxed text-faint">
                凭据（环境变量、请求头、URL 里的密钥）在列表里显示为 redacted；保存时原样回传表示沿用旧值。
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
              <Button variant="ghost" onClick={() => setDraft(null)}>
                取消
              </Button>
              <Button variant="primary" disabled={busy} onClick={() => void submit()}>
                保存
              </Button>
            </div>
          </div>
        </div>
      )}
    </SettingsPage>
  );
}

/** 运行态的中文标签（认不出的原样显示）。 */
function runtimeLabel(status: string): string {
  switch (status) {
    case "connected":
      return "已连接";
    case "notStarted":
      return "未启动";
    case "starting":
      return "启动中";
    case "failed":
      return "连接失败";
    case "disabled":
      return "已停用";
    case "authenticationRequired":
      return "需要授权";
    case "cancelled":
      return "已取消";
    default:
      return status;
  }
}
