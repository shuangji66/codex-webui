// WorkspacePickerModal：「选择工作目录」弹窗（对齐 ccweb 的 WorkspaceDialog）。
//
// 结构：顶部路径输入 + 「前往」→ 中间目录列表（点击进入，含「上一级」）→
// 底部「已授权目录」快捷跳转 + 「从飞牛选择」「新建文件夹」「显示隐藏目录」+「使用此目录」。
//
// 与 ccweb 的差别（按本应用实际情况）：
//   - 工作区是「本应用白名单」，添加走 addWorkspaceWithAuth（能写就直接登记，写不进才走飞牛授权）；
//   - 「已授权目录」= 飞牛授权列表 ∪ 已登记工作区，只做跳转，不放删除入口；
//   - 默认起点由后端给（当前工作区 → 设置里的 defaultCwd），不写死根目录。
import { useEffect, useMemo, useRef, useState } from "react";
import { apiGet } from "../../lib/api";
import { useAppStore } from "../../store/useAppStore";
import { baseName, browseDirs, mkdirUnder, parentDir, type BrowseResult } from "../../lib/fsBrowse";
import { addWorkspaceWithAuth, canPickFnos, fnosInHost, pickFnosDir } from "../../lib/fnos";
import { Button } from "../common/Button";
import { IconFolder, IconFolderPlus, IconSearch } from "../common/Icons";

interface WorkspaceEntry {
  path: string;
  name: string;
}

export function WorkspacePickerModal({
  onClose,
  onPicked,
}: {
  onClose: () => void;
  onPicked: (path: string) => void;
}) {
  const info = useAppStore((s) => s.info);
  const channel = info?.channel || "tcp";

  const [path, setPath] = useState("");
  const [listing, setListing] = useState<BrowseResult | null>(null);
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [needClickUrl, setNeedClickUrl] = useState<string | null>(null);
  const [shortcuts, setShortcuts] = useState<WorkspaceEntry[]>([]);

  // 请求序号：连点几个目录时先发的请求可能后回来，把列表覆盖成用户已经离开的那个目录。
  const seqRef = useRef(0);

  const load = async (p: string, showHidden = hidden) => {
    const seq = ++seqRef.current;
    setLoading(true);
    setErr(null);
    try {
      const r = await browseDirs(p, showHidden);
      if (seq !== seqRef.current) return;
      setListing(r);
      setPath(r.path);
    } catch (e) {
      if (seq !== seqRef.current) return;
      setErr((e as Error).message);
      setPath(p);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  };

  // 打开时：列起点目录 + 现查「已授权目录」（用户可能在别处改过授权）。
  useEffect(() => {
    void load(useAppStore.getState().draftSettings.cwd || "", false);
    void (async () => {
      const out: WorkspaceEntry[] = [];
      const seen = new Set<string>();
      const add = (p: string, name: string) => {
        if (!p || seen.has(p)) return;
        seen.add(p);
        out.push({ path: p, name });
      };
      try {
        const w = await apiGet<{ data?: { path: string; name?: string }[] }>("/api/workspaces");
        for (const e of w.data ?? []) add(e.path, e.name || baseName(e.path));
      } catch {
        // 忽略：快捷跳转只是便利，失败不阻塞浏览
      }
      try {
        const d = await apiGet<{ dirs?: string[] }>("/api/dirs");
        for (const p of d.dirs ?? []) add(p, baseName(p));
      } catch {
        // 同上
      }
      setShortcuts(out);
    })();
    // 只在打开时初始化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const target = (path.trim() || listing?.path || "").trim();
  const pickAllowed = canPickFnos({ channel, inHost: fnosInHost() });
  const parent = listing?.parent && listing.parent !== listing.path ? listing.parent : parentDir(target);

  const toggleHidden = (v: boolean) => {
    setHidden(v);
    void load(listing?.path || path, v);
  };

  const submit = async () => {
    if (!target) return;
    setBusy(true);
    setErr(null);
    setNeedClickUrl(null);
    try {
      const res = await addWorkspaceWithAuth(target, (url) => setNeedClickUrl(url));
      if (res.state === "added") {
        onPicked(target);
        onClose();
      } else if (res.state !== "cancelled") {
        setErr(res.message || "添加工作区失败");
      }
    } finally {
      setBusy(false);
    }
  };

  const pickFnos = async () => {
    setBusy(true);
    setErr(null);
    setNeedClickUrl(null);
    try {
      const r = await pickFnosDir({
        title: "选择工作目录",
        okText: "选择",
        onNeedClick: (url) => setNeedClickUrl(url),
      });
      if (r.state === "ok") {
        // 挑完只是进入该目录，真正登记由用户点「使用此目录」。
        await load(r.path);
      } else if (r.state === "skipped") {
        setErr(
          r.reason === "bridge"
            ? "飞牛宿主连接不可用，请稍后重试，或在上方浏览目录后点「使用此目录」。"
            : "当前不在飞牛宿主中，无法打开飞牛目录选择器；可在上方浏览目录后点「使用此目录」。",
        );
      } else if (r.reason === "message") {
        setErr(`飞牛目录选择失败：${r.message}`);
      }
    } finally {
      setBusy(false);
    }
  };

  const mkdir = async () => {
    const parentPath = (listing?.path || target).trim();
    if (!parentPath) return;
    const name = window.prompt(`在 ${parentPath} 下新建文件夹（只输入名字）：`);
    if (!name || !name.trim()) return;
    setErr(null);
    setLoading(true);
    try {
      const created = await mkdirUnder(parentPath, name.trim());
      await load(created);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const shortcutNames = useMemo(() => new Set(shortcuts.map((s) => s.path)), [shortcuts]);
  const disabled = busy || loading;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 px-4" onClick={onClose}>
      <div
        className="flex max-h-[80vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between px-4 pt-4 pb-2">
          <h3 className="text-sm font-semibold text-ink">选择工作目录</h3>
          <button type="button" onClick={onClose} className="px-1 text-muted hover:text-ink" aria-label="关闭">
            ×
          </button>
        </div>

        {/* 路径输入 + 前往 */}
        <div className="shrink-0 px-4 pb-2">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void load(path);
            }}
            className="flex items-center gap-2"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-line-strong bg-canvas px-2.5 py-1.5 focus-within:border-brand/60">
              <IconFolder size={14} className="shrink-0 text-muted" />
              <input
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="/path/to/workspace"
                spellCheck={false}
                aria-label="目录路径"
                className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-ink outline-none placeholder:text-faint"
              />
            </div>
            <Button type="submit" variant="secondary" size="sm" disabled={loading}>
              <IconSearch size={13} />
              前往
            </Button>
          </form>
          {err && (
            <p className="mt-2 rounded-lg bg-danger/10 px-2.5 py-1.5 text-[11px] text-danger">{err}</p>
          )}
          {needClickUrl && (
            <p className="mt-2 text-[11px] leading-relaxed text-muted">
              已生成飞牛授权页，但浏览器拦下了新窗口：
              <a
                href={needClickUrl}
                target="_blank"
                rel="noreferrer"
                className="mx-1 font-medium text-brand underline underline-offset-2"
              >
                点这里打开飞牛授权页
              </a>
              ，确认后会自动继续。
            </p>
          )}
        </div>

        {/* 目录列表 */}
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 py-2">
          {parent && (
            <button
              type="button"
              onClick={() => void load(parent)}
              className="side-row mb-0.5 text-muted"
              title={parent}
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-panel-strong text-[13px]">
                ..
              </span>
              <span className="text-[12px]">上一级</span>
            </button>
          )}
          {loading && !listing && (
            <p className="px-3 py-6 text-center text-[12px] text-muted">正在读取目录…</p>
          )}
          {listing && listing.entries.length === 0 && !loading && (
            <p className="px-3 py-8 text-center text-[12px] text-muted">这个目录下没有子目录。</p>
          )}
          {listing?.entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              onClick={() => void load(entry.path)}
              className="side-row text-ink-2"
              title={entry.path}
            >
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
                <IconFolder size={15} />
              </span>
              <span className="truncate text-[12.5px]">{entry.name}</span>
              {shortcutNames.has(entry.path) && (
                <span className="ml-auto shrink-0 text-[10px] text-faint">已授权</span>
              )}
            </button>
          ))}
        </div>

        {/* 已授权目录（只做跳转） */}
        {shortcuts.length > 0 && (
          <div className="shrink-0 border-t border-line px-4 py-2">
            <p className="mb-1 text-[10px] text-faint">已授权目录</p>
            <div className="thin-scroll -mr-4 flex max-h-24 flex-wrap gap-1.5 overflow-y-auto pr-4">
              {shortcuts.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => void load(item.path)}
                  className={`max-w-[12rem] truncate rounded-full border px-2 py-0.5 text-[10px] ${
                    item.path === target
                      ? "border-brand/40 bg-brand-soft text-brand"
                      : "border-line text-muted hover:bg-panel-strong"
                  }`}
                  title={item.path}
                  aria-label={`进入 ${item.path}`}
                >
                  {item.name}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* 底部操作 */}
        <div className="shrink-0 space-y-2 border-t border-line px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            {pickAllowed && (
              <Button variant="secondary" size="sm" disabled={disabled} onClick={() => void pickFnos()}>
                <IconFolder size={13} />
                从飞牛选择…
              </Button>
            )}
            <Button variant="secondary" size="sm" disabled={disabled || !target} onClick={() => void mkdir()}>
              <IconFolderPlus size={13} />
              新建文件夹
            </Button>
            <label className="ml-auto flex items-center gap-1.5 text-[11px] text-muted">
              <input
                type="checkbox"
                checked={hidden}
                onChange={(e) => toggleHidden(e.target.checked)}
                className="accent-[var(--c-brand)]"
              />
              显示隐藏目录
            </label>
          </div>
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>
              取消
            </Button>
            <Button variant="primary" disabled={!target || disabled} onClick={() => void submit()}>
              {busy ? "处理中…" : "使用此目录"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
