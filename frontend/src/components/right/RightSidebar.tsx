import { useCallback, useEffect, useState } from "react";
import { useAppStore } from "../../store/useAppStore";
import { apiGet, type FileEntry, type GitStatusResp } from "../../lib/api";
import { TerminalPanel } from "./TerminalPanel";

// RightSidebar：文件 / Git / 本轮改动 / 终端 四个标签。
export function RightSidebar() {
  const rightTab = useAppStore((s) => s.rightTab);
  const setRightTab = useAppStore((s) => s.setRightTab);
  const toggleRight = useAppStore((s) => s.toggleRight);
  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const byThread = useAppStore((s) => s.byThread);

  const currentWorkspace = useAppStore((s) => s.currentWorkspace);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const snap = conv?.threadId ? byThread[conv.threadId]?.snapshot : null;
  // 新对话页还没有会话，右栏跟着当前工作区走（与输入框上方的工作区胶囊同一份）。
  const cwd = snap?.meta.cwd || conv?.cwd || currentWorkspace;

  return (
    <div className="h-full flex flex-col bg-panel">
      <div className="flex items-center justify-between border-b border-line px-2 py-2">
        <div className="flex items-center gap-1">
          {(
            [
              ["files", "文件"],
              ["git", "Git"],
              ["changes", "本轮"],
              ["terminal", "终端"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setRightTab(key)}
              className={`text-xs px-2.5 py-1 rounded-md ${
                rightTab === key ? "bg-canvas text-ink font-medium shadow-sm" : "text-muted hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => toggleRight(false)}
          className="text-xs text-faint hover:text-ink px-1.5"
          title="收起右侧面板"
        >
          ×
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-hidden">
        {rightTab === "files" && <FilesTab initialPath={cwd} />}
        {rightTab === "git" && <GitTab cwd={cwd} />}
        {rightTab === "changes" && <ChangesTab />}
        {rightTab === "terminal" && <TerminalPanel cwd={cwd} />}
      </div>
    </div>
  );
}

function FilesTab({ initialPath }: { initialPath: string }) {
  const [path, setPath] = useState(initialPath);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [preview, setPreview] = useState<{ path: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (p: string) => {
    try {
      setError(null);
      const res = await apiGet<{ path: string; entries: FileEntry[] }>(
        `/api/fs?op=list&path=${encodeURIComponent(p)}`,
      );
      setPath(res.path);
      setEntries(res.entries);
      setPreview(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    setPath(initialPath);
    if (initialPath) void load(initialPath);
  }, [initialPath, load]);

  // 若初次未传 cwd，退到当前工作目录
  useEffect(() => {
    if (!initialPath) void load("");
  }, [initialPath, load]);

  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-2 py-2 border-b border-line flex items-center gap-1">
        <button
          type="button"
          className="text-xs px-2 py-1 rounded border border-line hover:bg-panel-strong"
          onClick={() => {
            const parent = path.replace(/\/[^/]+$/, "") || "/";
            void load(parent);
          }}
        >
          上级
        </button>
        <span className="text-[11px] text-faint truncate flex-1 text-right" title={path} dir="rtl">
          {path}
        </span>
      </div>
      {error && <div className="text-xs text-danger px-3 py-2">{error}</div>}

      <div className="flex-1 overflow-y-auto">
        {entries.map((e) => (
          <div
            key={e.path}
            className="px-3 py-1.5 text-xs flex items-center justify-between cursor-pointer hover:bg-panel-strong"
            onClick={async () => {
              if (e.isDir) {
                await load(e.path);
              } else {
                try {
                  const res = await apiGet<{ path: string; content: string }>(
                    `/api/fs?op=read&path=${encodeURIComponent(e.path)}`,
                  );
                  setPreview(res);
                } catch (err) {
                  setError((err as Error).message);
                }
              }
            }}
          >
            <span className="truncate">
              {e.isDir ? "[目录] " : ""}
              {e.name}
            </span>
            <span className="text-faint text-[10px] ml-2">{e.isDir ? "" : fmtSize(e.size)}</span>
          </div>
        ))}
      </div>

      {preview && (
        <div className="border-t border-line max-h-[45%] flex flex-col">
          <div className="px-3 py-1.5 flex items-center justify-between text-xs border-b border-line">
            <span className="truncate mono text-muted">{preview.path}</span>
            <button type="button" onClick={() => setPreview(null)} className="text-faint hover:text-ink">
              关闭
            </button>
          </div>
          <pre className="mono text-[11px] overflow-auto p-3 m-0 text-ink-2 flex-1">{preview.content}</pre>
        </div>
      )}
    </div>
  );
}

function GitTab({ cwd }: { cwd: string }) {
  const [st, setSt] = useState<GitStatusResp | null>(null);
  const [diff, setDiff] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const res = await apiGet<GitStatusResp>(`/api/git?op=status&cwd=${encodeURIComponent(cwd)}`);
      setSt(res);
    } catch (e) {
      setSt({ isRepo: false, error: (e as Error).message });
    }
  }, [cwd]);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 5000);
    return () => clearInterval(t);
  }, [refresh]);

  if (!st) return <div className="p-3 text-xs text-muted">加载中…</div>;
  if (!st.isRepo || !st.status) {
    return <div className="p-3 text-xs text-muted">{st.error || "当前目录不是 Git 仓库"}</div>;
  }
  const s = st.status;
  return (
    <div className="h-full flex flex-col overflow-hidden">
      <div className="px-3 py-2 flex items-center justify-between text-xs border-b border-line">
        <span>
          分支：<span className="font-medium text-ink">{s.branch}</span>
        </span>
        <button type="button" onClick={() => void refresh()} className="text-brand">
          刷新
        </button>
      </div>
      <div className="flex-1 overflow-y-auto p-2 space-y-0.5">
        {s.files.length === 0 && <div className="text-xs text-faint p-2">工作区干净</div>}
        {s.files.map((f) => (
          <div
            key={f.path}
            className="flex items-center gap-2 px-2 py-1 rounded hover:bg-panel-strong cursor-pointer text-xs"
            onClick={async () => {
              const res = await apiGet<{ diff: string }>(
                `/api/git?op=diff&cwd=${encodeURIComponent(cwd)}&file=${encodeURIComponent(f.path)}`,
              );
              setDiff(res.diff);
            }}
          >
            <span className="mono text-muted w-6 shrink-0">{f.status}</span>
            <span className="truncate text-ink">{f.path}</span>
          </div>
        ))}
      </div>
      {diff !== null && (
        <div className="border-t border-line max-h-[45%] flex flex-col">
          <div className="flex items-center justify-between px-3 py-1.5 text-xs">
            <span className="text-muted">Diff</span>
            <button type="button" onClick={() => setDiff(null)} className="text-faint">
              关闭
            </button>
          </div>
          <pre className="mono text-[11px] overflow-auto p-3 m-0 text-ink-2 flex-1">{diff || "(无 diff)"}</pre>
        </div>
      )}
    </div>
  );
}

function ChangesTab() {
  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const byThread = useAppStore((s) => s.byThread);
  const conv = conversations.find((c) => c.id === activeId);
  const snap = conv?.threadId ? byThread[conv.threadId]?.snapshot : null;
  return (
    <div className="h-full overflow-y-auto p-3">
      <div className="text-xs font-medium text-ink mb-2">本轮累计 Diff</div>
      <pre className="mono text-[11px] text-ink-2 whitespace-pre-wrap break-all m-0">
        {snap?.diff || "本轮暂无改动"}
      </pre>
    </div>
  );
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / (1024 * 1024)).toFixed(1)}M`;
}
