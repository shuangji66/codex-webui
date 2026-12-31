import { useEffect, useState } from "react";
import { apiPost } from "../../lib/api";

export function rpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  return apiPost<T>("/api/rpc", { method, params });
}

// 通用 RPC 白名单页面组件（MCP / Skills / Hooks）。
export function McpPage() {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      // mcpServerStatus/list 会真的去连 MCP server，可能较慢——异步拉，不阻塞首屏。
      const res = await rpc<{ data?: unknown[] }>("mcpServerStatus/list", { limit: 50 });
      setData(res as Record<string, unknown>);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const servers = (data?.data as Array<Record<string, unknown>>) || [];

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-[15px] font-semibold text-ink">MCP 服务器</h2>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="text-xs px-3 py-1.5 rounded bg-brand text-on-brand disabled:opacity-50"
        >
          {loading ? "连接检查中（较慢）…" : "刷新并连接"}
        </button>
      </div>
      {loading && (
        <div className="text-xs text-muted mb-3">
          mcpServerStatus/list 会真实连接每个 server（实测十几秒），后台处理中…
        </div>
      )}
      {error && <div className="text-xs text-danger mb-3">{error}</div>}
      <div className="space-y-2">
        {servers.map((s) => {
          const tools = (s.tools ?? {}) as Record<string, unknown>;
          const toolNames = Object.keys(tools);
          return (
            <div key={String(s.name)} className="rounded-xl border border-line bg-panel p-4">
              <div className="flex items-center justify-between">
                <span className="font-medium text-ink text-sm">{String(s.name)}</span>
                <span className="text-xs text-muted">{String(s.runtimeStatus || s.authStatus || "")}</span>
              </div>
              <div className="text-xs text-muted mt-1">
                工具数：{toolNames.length}
                {toolNames.length > 0 && `：${toolNames.slice(0, 8).join(", ")}${toolNames.length > 8 ? "…" : ""}`}
              </div>
              {s.toolsError != null && (
                <div className="text-xs text-danger mt-1">{String(s.toolsError)}</div>
              )}
            </div>
          );
        })}
        {!servers.length && !loading && (
          <div className="text-sm text-muted">未配置 MCP 服务器（codex mcp add 添加）。</div>
        )}
      </div>
    </div>
  );
}

export function SkillsPage() {
  const [loading, setLoading] = useState(false);
  const [entries, setEntries] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await rpc<{ data?: Array<Record<string, unknown>> }>("skills/list", {});
      setEntries(res.data ?? []);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const toggle = async (skill: Record<string, unknown>, cwd: string, enabled: boolean) => {
    try {
      await rpc("skills/config/write", { enabled, name: skill.name, path: skill.path });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
    void cwd;
  };

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-[15px] font-semibold text-ink">技能 (Skills)</h2>
        <button
          type="button"
          onClick={() => void load()}
          className="text-xs px-3 py-1.5 rounded bg-brand text-on-brand"
        >
          {loading ? "加载中…" : "刷新"}
        </button>
      </div>
      {error && <div className="text-xs text-danger mb-3">{error}</div>}
      <div className="space-y-4">
        {entries.map((group) => {
          const cwd = String(group.cwd || "");
          const skills = (group.skills as Array<Record<string, unknown>>) || [];
          return (
            <div key={cwd} className="space-y-2">
              <div className="text-xs text-faint mono">{cwd}</div>
              {skills.map((sk, i) => {
                const enabled = sk.enabled !== false;
                return (
                  <div
                    key={`${String(sk.path)}-${i}`}
                    className="rounded-xl border border-line bg-panel p-3.5 flex items-start justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-ink">
                        {String(sk.name)}
                        <span className="ml-2 text-[11px] text-faint font-normal">
                          {String(sk.scope || "")}
                        </span>
                      </div>
                      <div className="text-xs text-muted mt-1">{String(sk.description || "")}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void toggle(sk, cwd, !enabled)}
                      className={`text-xs px-2.5 py-1 rounded-md border shrink-0 ${
                        enabled ? "border-ok text-ok" : "border-line text-muted"
                      }`}
                    >
                      {enabled ? "已启用" : "已禁用"}
                    </button>
                  </div>
                );
              })}
            </div>
          );
        })}
        {!entries.length && !loading && <div className="text-sm text-muted">暂无技能数据</div>}
      </div>
    </div>
  );
}

export function HooksPage() {
  const [data, setData] = useState<Array<Record<string, unknown>>>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    rpc<{ data?: Array<Record<string, unknown>> }>("hooks/list", {})
      .then((res) => setData(res.data ?? []))
      .catch((e) => setError((e as Error).message));
  }, []);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4">
      <h2 className="text-lg font-semibold text-ink mb-4">Hooks</h2>
      {error && <div className="text-xs text-danger mb-3">{error}</div>}
      {data.map((entry, i) => {
        const hooks = (entry.hooks as Array<Record<string, unknown>>) || [];
        const warnings = (entry.warnings as unknown[]) || [];
        const errors = (entry.errors as unknown[]) || [];
        return (
          <div key={i} className="mb-4">
            <div className="text-xs text-faint mono mb-2">{String(entry.cwd)}</div>
            {hooks.map((h, j) => (
              <div key={j} className="rounded-xl border border-line bg-panel p-3 mb-2 text-xs">
                <div className="font-medium text-ink">
                  {String(h.eventName || "")}{" "}
                  <span className="text-muted font-normal">({String(h.trustStatus || h.source || "")})</span>
                </div>
                <div className="text-muted mt-1 mono">{JSON.stringify(h)}</div>
              </div>
            ))}
            {warnings.map((w, k) => (
              <div key={`w${k}`} className="text-xs text-yellow-600 mb-1">
                警告：{String(w)}
              </div>
            ))}
            {errors.map((w, k) => (
              <div key={`e${k}`} className="text-xs text-danger mb-1">
                错误：{String(w)}
              </div>
            ))}
            {!hooks.length && <div className="text-sm text-muted">未配置 Hook</div>}
          </div>
        );
      })}
    </div>
  );
}
