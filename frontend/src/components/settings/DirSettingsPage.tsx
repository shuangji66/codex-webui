import { useCallback, useEffect, useState } from "react";
import { api, apiGet, apiPost } from "../../lib/api";
import { useAppStore } from "../../store/useAppStore";
import { isProtectedDir } from "../../lib/dirs";
import {
  addWorkspaceWithAuth,
  canPickFnos,
  canRevealInFnos,
  fnosInHost,
  pickFnosDir,
  revealInFnos,
} from "../../lib/fnos";

// DirSettingsPage：「目录授权」页。
// 上半部分管「飞牛授权目录」（trim_acl，真源在飞牛：查列表、用户确认添加、撤销）；
// 下半部分管「本应用的工作区」（白名单，用于左侧栏分组与会话 cwd 默认选择）。

interface DirsPayload {
  dirs: string[];
  uid?: number;
  protected?: string[];
  error?: string;
}

export interface WorkspaceEntry {
  path: string;
  name: string;
  last_used: string;
  exists: boolean;
}

export function DirSettingsPage() {
  return (
    <div className="h-full overflow-y-auto px-4 pt-4 pb-8 md:px-8 md:pt-6">
      <DirsPane />
    </div>
  );
}

export function DirsPane() {
  const info = useAppStore((s) => s.info);
  const channel = info?.channel || "tcp";

  const [data, setData] = useState<DirsPayload | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [currentWs, setCurrentWs] = useState("");
  const [pathInput, setPathInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [needClickUrl, setNeedClickUrl] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const d = await apiGet<DirsPayload>("/api/dirs");
      setData(d);
    } catch (e) {
      setData({ dirs: [], error: (e as Error).message });
    }
    try {
      const w = await apiGet<{ data: WorkspaceEntry[]; current: string }>("/api/workspaces");
      setWorkspaces(w.data ?? []);
      setCurrentWs(w.current ?? "");
    } catch {
      // 忽略
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const notify = (kind: "ok" | "err", text: string) => setMessage({ kind, text });

  const handleAddPath = async (rawPath: string) => {
    setBusy(true);
    setNeedClickUrl(null);
    setMessage(null);
    try {
      const res = await addWorkspaceWithAuth(rawPath, (url) => setNeedClickUrl(url));
      if (res.state === "added") {
        notify("ok", `已授权并添加工作区：${res.path}`);
        setPathInput("");
      } else {
        notify("err", res.message || "添加未完成");
      }
    } finally {
      setBusy(false);
      await loadAll();
    }
  };

  const handlePickFnos = async () => {
    setBusy(true);
    setNeedClickUrl(null);
    try {
      const r = await pickFnosDir({ title: "选择要授权的目录", onNeedClick: (url) => setNeedClickUrl(url) });
      if (r.state === "ok") {
        // pickUserFile 本身已完成 ACL 授权，这里加入工作区白名单。
        await handleAddPath(r.path);
      } else if (r.state === "skipped") {
        notify("err", "当前直连端口不在飞牛宿主内，请手动输入绝对路径添加。");
      } else if (r.reason === "message") {
        notify("err", r.message);
      }
    } finally {
      setBusy(false);
      await loadAll();
    }
  };

  const handleRemoveDir = async (dir: string) => {
    if (!window.confirm(`撤销后 Codex 将失去目录「${dir}」的系统读写权限。\n确认撤销？`)) return;
    setBusy(true);
    try {
      const r = await apiPost<DirsPayload>("/api/dirs/remove", { path: dir });
      setData(r);
      if (r.error) notify("err", r.error);
      else notify("ok", `已撤销授权：${dir}`);
    } catch (e) {
      notify("err", (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWs = async (path: string) => {
    if (!window.confirm(`从工作区列表移除「${path}」？（不会删除目录文件，也不会撤销飞牛 ACL）`)) return;
    try {
      await api(`/api/workspaces?path=${encodeURIComponent(path)}`, { method: "DELETE" });
      await loadAll();
    } catch (e) {
      notify("err", (e as Error).message);
    }
  };

  const handleSetCurrent = async (path: string) => {
    try {
      await apiPost("/api/workspaces/current", { path });
      await loadAll();
      // 同步到新建对话默认 cwd。
      useAppStore.getState().setDraftSetting("cwd", path);
      notify("ok", `默认工作区已切到 ${path}`);
    } catch (e) {
      notify("err", (e as Error).message);
    }
  };

  const handleMkdir = async (parent: string) => {
    const name = window.prompt(`在 ${parent} 下新建文件夹（只输入名字）：`);
    if (!name || !name.trim()) return;
    try {
      const r = await apiPost<{ path?: string; error?: string }>("/api/fs/mkdir", { parent, name: name.trim() });
      if (r.path) {
        notify("ok", `已创建文件夹：${r.path}`);
      } else {
        notify("err", r.error || "创建失败");
      }
    } catch (e) {
      notify("err", (e as Error).message);
    }
  };

  const guards = data?.protected ?? [];
  const pickAllowed = canPickFnos({ channel, inHost: fnosInHost() });

  return (
    <div className="mx-auto w-full max-w-2xl space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-semibold text-ink">目录</h3>
          <p className="mt-1 text-[11.5px] text-muted">
            飞牛系统授权（trim_acl）决定应用能否真正读写 NAS 目录；工作区是本应用内的目录白名单。
          </p>
        </div>
        <span className="shrink-0 rounded-full border border-line px-2 py-0.5 text-[10.5px] text-muted">
          {channel === "unix" ? "飞牛网关" : "TCP 直连"}
        </span>
      </div>

      {message && (
        <div
          className={`rounded-lg px-3 py-2 text-xs border ${
            message.kind === "ok"
              ? "border-ok/30 bg-ok/10 text-ok"
              : "border-danger/30 bg-danger/10 text-danger"
          }`}
        >
          {message.text}
        </div>
      )}

      {needClickUrl && (
        <div className="rounded-lg border border-brand bg-brand-soft px-3 py-2 text-xs text-ink">
          浏览器拦截了授权弹窗，请
          <a
            href={needClickUrl}
            target="_blank"
            rel="noreferrer"
            className="text-brand underline ml-1 mr-1"
          >
            点这里打开飞牛授权页
          </a>
          确认（完成后这里会自动刷新）。
        </div>
      )}

      {/* 一、飞牛用户授权目录 */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <div>
            <div className="text-sm font-medium text-ink">飞牛系统授权（trim_acl）</div>
            <div className="text-xs text-muted mt-0.5">
              应用以独立用户身份运行，只有飞牛确认授权的目录，Codex 才能真正读写。
            </div>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="text-xs px-3 py-1.5 rounded-md border border-line text-muted hover:text-ink"
          >
            刷新
          </button>
        </div>

        {data?.error && (
          <div className="rounded-lg border border-yellow-500/30 bg-yellow-500/10 px-3 py-2 text-xs leading-relaxed text-ink">
            <div>{data.error}</div>
            {channel === "unix" && data.error.includes("TRIM_API_TOKEN") && (
              <div className="mt-1 text-[11.5px] text-muted">
                当前已是飞牛网关入口，但后端没有 TRIM_API_TOKEN：请检查安装包的
                <code className="mono"> config/resource </code>
                是否声明了 <code className="mono">"api-scope": ["trim.file.userAccess"]</code>，并由飞牛应用中心重启应用。
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="输入 NAS 绝对路径，例如 /vol1/1000/project"
            className="flex-1 min-w-[220px] text-xs px-3 py-2 rounded-md border border-line bg-canvas text-ink mono"
          />
          <button
            type="button"
            disabled={busy || !pathInput.trim()}
            onClick={() => void handleAddPath(pathInput)}
            className="h-8 rounded-[10px] px-3 text-[12px] font-medium bg-brand text-white hover:bg-brand-hover disabled:opacity-40"
          >
            {busy ? "处理中…" : "授权并添加"}
          </button>
          {pickAllowed && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handlePickFnos()}
              className="text-xs px-3 py-2 rounded-md border border-brand text-brand hover:bg-brand-soft"
            >
              从飞牛选择目录…
            </button>
          )}
          {pathInput.trim() && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleMkdir(pathInput.trim())}
              className="text-xs px-2.5 py-2 rounded-md border border-line text-muted hover:text-ink"
            >
              在此新建子目录
            </button>
          )}
        </div>

        <div className="divide-y divide-line rounded-lg border border-line bg-canvas">
          {(data?.dirs ?? []).map((dir) => {
            const protectedDir = isProtectedDir(dir, guards);
            return (
              <div key={dir} className="px-3 py-2.5 flex items-center justify-between gap-3">
                <span className="text-xs mono text-ink break-all">{dir}</span>
                <div className="flex items-center gap-2 shrink-0">
                  {canRevealInFnos({ path: dir, channel }) && (
                    <button
                      type="button"
                      onClick={() => void revealInFnos(dir)}
                      className="text-xs text-muted hover:text-ink"
                    >
                      在飞牛打开
                    </button>
                  )}
                  {protectedDir ? (
                    <span className="text-[11px] text-faint" title="应用自身运行目录，撤销会导致程序无法读取">
                      系统保护
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRemoveDir(dir)}
                      className="text-xs text-danger hover:underline"
                    >
                      撤销授权
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          {!data?.dirs?.length && (
            <div className="px-3 py-4 text-xs text-faint text-center">暂无飞牛目录授权记录</div>
          )}
        </div>
      </section>

      {/* 二、工作区白名单 */}
      <section className="space-y-2.5">
        <div>
          <div className="text-sm font-medium text-ink">工作区（应用内目录白名单）</div>
          <div className="text-xs text-muted mt-0.5">
            新建对话默认使用「当前工作区」；侧栏按工作区分组显示会话。从工作区移除不会删除文件。
          </div>
        </div>

        <div className="divide-y divide-line rounded-lg border border-line bg-canvas">
          {workspaces.map((w) => (
            <div key={w.path} className="px-3 py-2.5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs font-medium text-ink flex items-center gap-2">
                  {w.name}
                  {w.path === currentWs && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-brand-soft text-brand">当前工作区</span>
                  )}
                  {!w.exists && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-danger/10 text-danger">目录不存在</span>
                  )}
                </div>
                <div className="text-[11px] text-muted mono truncate mt-0.5">{w.path}</div>
              </div>
              <div className="flex items-center gap-3 shrink-0 text-xs">
                {w.path !== currentWs && (
                  <button
                    type="button"
                    onClick={() => void handleSetCurrent(w.path)}
                    className="text-brand hover:underline"
                  >
                    设为当前
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleRemoveWs(w.path)}
                  className="text-muted hover:text-danger"
                >
                  移除
                </button>
              </div>
            </div>
          ))}
          {workspaces.length === 0 && (
            <div className="px-3 py-4 text-xs text-faint text-center">尚未添加工作区</div>
          )}
        </div>
      </section>
    </div>
  );
}

// 添加工作区弹窗（输入框 + 按钮用，输入框支持「选择飞牛目录」和目录浏览）。
export function WorkspacePickerModal({
  onClose,
  onPicked,
}: {
  onClose: () => void;
  onPicked: (path: string) => void;
}) {
  const [path, setPath] = useState(useAppStore.getState().draftSettings.cwd || "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4" onClick={onClose}>
      <div
        className="w-full max-w-md rounded-2xl border border-line bg-panel p-5 space-y-4 shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-ink">选择工作目录</h3>
          <button type="button" onClick={onClose} className="text-muted text-sm">
            ×
          </button>
        </div>
        <input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="输入目录绝对路径（如 /vol1/1000/project）"
          className="w-full text-xs px-3 py-2 rounded-md border border-line bg-canvas text-ink mono"
        />
        {err && <div className="text-xs text-danger">{err}</div>}
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={async () => {
              setBusy(true);
              try {
                const r = await pickFnosDir();
                if (r.state === "ok") {
                  setPath(r.path);
                } else if (r.state === "skipped") {
                  setErr("当前不在飞牛宿主内，请手动输入路径。");
                } else if (r.reason === "message") {
                  setErr(r.message);
                }
              } finally {
                setBusy(false);
              }
            }}
            disabled={busy}
            className="text-xs px-3 py-2 rounded-md border border-line text-ink hover:border-brand"
          >
            从飞牛选择…
          </button>
          <button
            type="button"
            disabled={busy || !path.trim()}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                const res = await addWorkspaceWithAuth(path.trim());
                if (res.state === "added" && res.path) {
                  onPicked(res.path);
                  onClose();
                } else if (res.state !== "cancelled") {
                  setErr(res.message || "添加失败");
                }
              } finally {
                setBusy(false);
              }
            }}
            className="text-xs px-4 py-2 rounded-md bg-brand text-white disabled:opacity-40"
          >
            {busy ? "处理中…" : "使用此目录"}
          </button>
        </div>
      </div>
    </div>
  );
}

