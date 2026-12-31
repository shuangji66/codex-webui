// 工作区文件树 + 简单预览。树按目录懒加载；预览替换树的显示但保留展开状态。

import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { fsDownloadUrl, rawFileUrl } from "../../lib/api";
import { baseName, dirName } from "../../lib/filePath";
import { formatBytes, previewKind } from "../../lib/git";
import type { FsEntry, FsFile } from "../../lib/fsTypes";
import { copyText } from "../../lib/clipboard";
import { useSidebarStore } from "../../store/useSidebarStore";
import { FileIcon, FolderIcon } from "../common/FileIcon";
import { Menu, type MenuItem } from "../common/Menu";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconMore,
  IconSearch,
  IconRefresh,
} from "../common/Icons";
import { FilePreview } from "./FilePreview";

interface Props {
  cwd: string;
  active: boolean;
}

/** 工作区文件树 + 预览。 */
export function FilesPanel({ cwd, active }: Props) {
  const levels = useSidebarStore((s) => s.levels);
  const loading = useSidebarStore((s) => s.loading);
  const truncated = useSidebarStore((s) => s.truncated);
  const errors = useSidebarStore((s) => s.errors);
  const hidden = useSidebarStore((s) => s.hidden);
  const loadDir = useSidebarStore((s) => s.loadDir);
  const reloadTree = useSidebarStore((s) => s.reloadTree);
  const setHidden = useSidebarStore((s) => s.setHidden);
  const readFile = useSidebarStore((s) => s.readFile);

  const [selected, setSelected] = useState<string | null>(null);
  const [file, setFile] = useState<FsFile | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileError, setFileError] = useState("");
  const [rowMenu, setRowMenu] = useState<{ anchor: HTMLElement; entry: FsEntry } | null>(null);
  const [actionError, setActionError] = useState("");
  const requestSeq = useRef(0);

  const searchFiles = useSidebarStore((s) => s.searchFiles);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FsEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searchError, setSearchError] = useState("");
  const searchSeq = useRef(0);
  const resultsQuery = useRef("");
  const searchInput = useRef<HTMLInputElement | null>(null);
  const [reveal, setReveal] = useState<{ path: string; seq: number } | null>(null);
  const revealSeq = useRef(0);

  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);

  // 文件页顶部搜索：输入防抖 300ms，新查询用 AbortController 取消上一次遍历。
  useEffect(() => {
    if (!active || !cwd) return;
    const needle = query.trim();
    if (!needle) {
      searchSeq.current += 1;
      resultsQuery.current = "";
      setResults(null);
      setSearching(false);
      setSearchTruncated(false);
      setSearchError("");
      return;
    }
    const seq = searchSeq.current + 1;
    searchSeq.current = seq;
    const controller = new AbortController();
    setSearching(true);
    setSearchError("");
    const timer = window.setTimeout(() => {
      void searchFiles(needle, { cwd, signal: controller.signal })
        .then((listing) => {
          if (searchSeq.current !== seq) return;
          resultsQuery.current = needle;
          setResults(listing.entries ?? []);
          setSearchTruncated(Boolean(listing.truncated));
        })
        .catch((reason: unknown) => {
          if (controller.signal.aborted || searchSeq.current !== seq) return;
          setResults([]);
          setSearchError(reason instanceof Error ? reason.message : String(reason));
        })
        .finally(() => {
          if (searchSeq.current === seq) setSearching(false);
        });
    }, 300);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, cwd, query, hidden, searchFiles]);

  useEffect(() => {
    setSelected(null);
    setFile(null);
    setFileError("");
    setActionError("");
    setRowMenu(null);
    setQuery("");
    setResults(null);
    setSearchError("");
    setSearchTruncated(false);
    setReveal(null);
    requestSeq.current += 1;
    searchSeq.current += 1;
  }, [cwd]);

  useEffect(() => {
    if (!actionError) return;
    const timer = window.setTimeout(() => setActionError(""), 4000);
    return () => window.clearTimeout(timer);
  }, [actionError]);

  useEffect(() => {
    if (active && cwd && levels[""] === undefined && !loading[""] && !errors[""]) void loadDir("");
  }, [active, cwd, levels, loading, errors, loadDir]);

  const openPath = useCallback(
    async (path: string) => {
      const seq = requestSeq.current + 1;
      requestSeq.current = seq;
      setSelected(path);
      setFile(null);
      setFileError("");
      setFileLoading(true);
      try {
        const next = await readFile(path, { cwd });
        if (requestSeq.current !== seq) return;
        setFile(next);
      } catch (reason) {
        if (requestSeq.current !== seq) return;
        setFileError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (requestSeq.current === seq) setFileLoading(false);
      }
    },
    [readFile],
  );

  const openFile = (entry: FsEntry) => {
    if (entry.type !== "file") return;
    void openPath(entry.path);
  };

  const back = () => {
    requestSeq.current += 1;
    setSelected(null);
    setFile(null);
    setFileError("");
    setFileLoading(false);
  };

  const absolute = (rel: string) => (rel ? `${cwd.replace(/\/+$/, "")}/${rel}` : cwd);

  const entryMenuItems = (entry: FsEntry): MenuItem[] => {
    const items: MenuItem[] = [];
    if (entry.type === "file") {
      items.push({
        id: "open",
        label: "打开",
        icon: <IconEye size={13} className="text-muted" />,
        onSelect: () => void openPath(entry.path),
      });
      if (previewKind(baseName(entry.path)) === "image" || previewKind(baseName(entry.path)) === "pdf") {
        items.push({
          id: "newtab",
          label: "在新窗口打开",
          icon: <IconEye size={13} className="text-muted" />,
          onSelect: () => window.open(rawFileUrl(cwd, entry.path), "_blank", "noreferrer"),
        });
      }
    }
    if (entry.type === "file" || entry.type === "dir") {
      items.push({
        id: "download",
        label: "下载",
        icon: <IconDownload size={13} className="text-muted" />,
        onSelect: () => window.open(fsDownloadUrl(cwd, entry.path), "_blank", "noreferrer"),
      });
    }
    items.push({
      id: "copy",
      label: entry.type === "dir" ? "复制文件夹路径" : "复制文件路径",
      icon: <IconCopy size={13} className="text-muted" />,
      onSelect: () => {
        void copyText(absolute(entry.path)).then((ok) => {
          if (!ok) setActionError("复制失败");
        });
      },
    });
    return items;
  };

  const openResult = (entry: FsEntry) => {
    if (entry.type === "dir") {
      revealSeq.current += 1;
      setReveal({ path: entry.path, seq: revealSeq.current });
      setQuery("");
      return;
    }
    if (entry.type === "file") void openPath(entry.path);
  };

  const rootEntries = levels[""] ?? [];
  const rootLoading = Boolean(loading[""]);
  const needle = query.trim();
  const showingResults = needle !== "";

  const toggleRowMenu = (anchor: HTMLElement, entry: FsEntry) => {
    setRowMenu((prev) => (prev?.anchor === anchor ? null : { anchor, entry }));
  };
  const openRowContextMenu = (event: MouseEvent, entry: FsEntry) => {
    event.preventDefault();
    event.stopPropagation();
    toggleRowMenu(event.currentTarget as HTMLElement, entry);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!selected && (
        <>
          <div className="flex h-[42px] shrink-0 items-center gap-1 border-b border-line px-2">
            <FolderIcon open size={14} className="ml-1 shrink-0" />
            <div className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink" title={cwd}>
              {cwd}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  setSearchOpen((open) => {
                    if (open) setQuery("");
                    return !open;
                  });
                }}
                className={`rounded-md p-1.5 hover:bg-panel-strong ${searchOpen ? "text-brand" : "text-muted hover:text-ink"}`}
                aria-label={searchOpen ? "关闭搜索" : "搜索工作区文件"}
                aria-pressed={searchOpen}
                title="搜索工作区文件"
              >
                <IconSearch size={14} />
              </button>
              <button
                type="button"
                onClick={() => void setHidden(!hidden)}
                className={`rounded-md p-1.5 hover:bg-panel-strong ${hidden ? "text-brand" : "text-muted hover:text-ink"}`}
                aria-label={hidden ? "不显示隐藏文件" : "显示隐藏文件"}
                aria-pressed={hidden}
                title={hidden ? "不显示隐藏文件" : "显示隐藏文件"}
              >
                {hidden ? <IconEye size={14} /> : <IconEyeOff size={14} />}
              </button>
              <button
                type="button"
                onClick={() => void reloadTree()}
                className="rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink"
                aria-label="刷新文件树"
                title="刷新"
              >
                <IconRefresh size={14} />
              </button>
            </div>
          </div>

          {searchOpen && (
            <div className="flex h-[38px] shrink-0 items-center gap-1.5 border-b border-line px-2">
              <IconSearch size={13} className="shrink-0 text-faint" />
              <input
                ref={searchInput}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setQuery("");
                    setSearchOpen(false);
                  } else if (event.key === "Enter" && results && results.length > 0) {
                    if (resultsQuery.current !== query.trim()) return;
                    openResult(results[0]!);
                  }
                }}
                placeholder="搜索文件名称或路径"
                aria-label="搜索工作区文件"
                className="min-w-0 flex-1 bg-transparent text-[12px] text-ink outline-none placeholder:text-faint"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="shrink-0 rounded p-0.5 text-faint hover:bg-panel-strong hover:text-ink"
                  aria-label="清空搜索"
                  title="清空"
                >
                  <IconClose size={12} />
                </button>
              )}
            </div>
          )}
        </>
      )}

      <div className={selected ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
        {showingResults && (
          <div className="min-h-0 flex-1 overflow-y-auto px-1 py-1 thin-scroll">
            {searchError && (
              <div className="mx-1 mb-1 rounded-lg border border-danger/25 bg-danger/[0.06] px-2 py-1.5 text-[11px] leading-relaxed text-danger">
                {searchError}
              </div>
            )}
            {!searchError && results === null && (
              <p className="px-2 py-3 text-[11.5px] text-faint">正在搜索…</p>
            )}
            {!searchError && results !== null && results.length === 0 && !searching && (
              <p className="px-2 py-3 text-[11.5px] text-faint">没有匹配的文件。</p>
            )}
            {results?.map((entry) => {
              const dir = dirName(entry.path);
              return (
                <button
                  key={entry.path}
                  type="button"
                  onClick={() => openResult(entry)}
                  onContextMenu={entry.type === "other" ? undefined : (e) => openRowContextMenu(e, entry)}
                  title={entry.path}
                  className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-[3px] pl-2 pr-1.5 text-left transition hover:bg-panel-strong"
                >
                  {entry.type === "dir" ? (
                    <FolderIcon size={14} className="shrink-0" />
                  ) : (
                    <FileIcon name={entry.name} size={14} className="shrink-0" />
                  )}
                  <span className="max-w-[70%] shrink-0 truncate text-[12px] text-ink-2">{entry.name}</span>
                  {dir && <span className="min-w-0 flex-1 truncate text-[10.5px] text-faint">{dir}</span>}
                  {entry.type === "file" && entry.size ? (
                    <span className="ml-auto shrink-0 text-[10px] text-faint">{formatBytes(entry.size)}</span>
                  ) : null}
                </button>
              );
            })}
            {searchTruncated && (
              <p className="px-2 py-2 text-[10.5px] text-warn">
                结果过多，仅显示前 {results?.length ?? 0} 条。
              </p>
            )}
          </div>
        )}
        <div className={showingResults ? "hidden" : "min-h-0 flex-1 overflow-y-auto px-1 py-1 thin-scroll"}>
          {errors[""] && (
            <div className="mx-1 mb-1 rounded-lg border border-danger/25 bg-danger/[0.06] px-2 py-1.5 text-[11px] leading-relaxed text-danger">
              {errors[""]}
            </div>
          )}
          {rootLoading && rootEntries.length === 0 && (
            <p className="px-2 py-3 text-[11.5px] text-faint">正在读取目录…</p>
          )}
          {!rootLoading && rootEntries.length === 0 && !errors[""] && (
            <p className="px-2 py-3 text-[11.5px] text-faint">目录为空</p>
          )}
          {rootEntries.map((entry) => (
            <TreeNode
              key={entry.path}
              entry={entry}
              depth={0}
              loading={loading}
              levels={levels}
              errors={errors}
              loadDir={loadDir}
              reveal={reveal}
              onOpenFile={openFile}
              onMenu={(e, entry) => toggleRowMenu(e.currentTarget, entry)}
              onContextMenu={openRowContextMenu}
            />
          ))}
          {truncated[""] && (
            <p className="px-2 py-2 text-[10.5px] text-warn">目录项过多，仅显示前一部分。</p>
          )}
        </div>
      </div>

      <Menu
        open={Boolean(rowMenu)}
        anchor={rowMenu?.anchor ?? null}
        onClose={() => setRowMenu(null)}
        width={200}
        align="end"
        items={rowMenu ? entryMenuItems(rowMenu.entry) : []}
      />

      {actionError && (
        <p className="shrink-0 border-b border-line px-2 py-1 text-[10.5px] text-danger">{actionError}</p>
      )}

      {selected && (
        <FilePreview
          key={selected}
          cwd={cwd}
          path={selected}
          file={file}
          loading={fileLoading}
          error={fileError}
          onBack={back}
        />
      )}
    </div>
  );
}

interface TreeNodeProps {
  entry: FsEntry;
  depth: number;
  levels: Record<string, FsEntry[]>;
  loading: Record<string, boolean>;
  errors: Record<string, string>;
  loadDir: (path: string, force?: boolean) => Promise<void>;
  reveal: { path: string; seq: number } | null;
  onOpenFile: (entry: FsEntry) => void;
  onMenu: (event: MouseEvent<HTMLButtonElement>, entry: FsEntry) => void;
  onContextMenu: (event: MouseEvent<HTMLElement>, entry: FsEntry) => void;
}

function TreeNode({
  entry,
  depth,
  levels,
  loading,
  errors,
  loadDir,
  reveal,
  onOpenFile,
  onMenu,
  onContextMenu,
}: TreeNodeProps) {
  const [open, setOpen] = useState(false);
  const children = levels[entry.path];
  const isLoading = Boolean(loading[entry.path]);
  const error = errors[entry.path];
  const rowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    if (children === undefined && !isLoading && !error) void loadDir(entry.path);
  }, [open, children, isLoading, error, entry.path, loadDir]);

  useEffect(() => {
    if (!reveal) return;
    if (reveal.path === entry.path || reveal.path.startsWith(entry.path + "/")) setOpen(true);
  }, [reveal, entry.path]);

  useEffect(() => {
    if (!reveal || reveal.path !== entry.path) return;
    const timer = window.setTimeout(() => rowRef.current?.scrollIntoView({ block: "center" }), 16);
    return () => window.clearTimeout(timer);
  }, [reveal, entry.path, children]);

  const isDir = entry.type === "dir";
  const disabled = entry.type === "other";

  return (
    <>
      <div
        className="group/entry flex items-center"
        ref={rowRef}
        onContextMenu={disabled ? undefined : (e) => onContextMenu(e, entry)}
      >
        <button
          type="button"
          onClick={() => {
            if (isDir) setOpen((v) => !v);
            else if (entry.type === "file") onOpenFile(entry);
          }}
          disabled={disabled}
          title={entry.path}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-md py-[3px] pr-1.5 text-left text-ink-2 transition hover:bg-panel-strong disabled:cursor-not-allowed disabled:opacity-40"
          style={{ paddingLeft: 4 + depth * 13 }}
        >
          <span className="flex w-3.5 shrink-0 items-center justify-center text-faint">
            {isDir ? (
              open ? (
                <IconChevronDown size={12} />
              ) : (
                <IconChevronRight size={12} />
              )
            ) : null}
          </span>
          {isDir ? (
            <FolderIcon open={open} size={14} className="shrink-0" />
          ) : (
            <FileIcon name={entry.name} size={14} className="shrink-0" />
          )}
          <span className="min-w-0 flex-1 truncate text-[12px]">{entry.name}</span>
          {isDir && isLoading && <span className="shrink-0 text-[10px] text-faint">…</span>}
          {entry.type === "file" && entry.size !== undefined && (
            <span className="shrink-0 text-[10px] text-faint">{formatBytes(entry.size)}</span>
          )}
          {disabled && <span className="shrink-0 text-[9.5px] text-faint">链接</span>}
        </button>
        {!disabled && (
          <button
            type="button"
            onClick={(e) => onMenu(e, entry)}
            className="mr-0.5 rounded p-0.5 text-muted opacity-100 transition hover:bg-panel-strong hover:text-ink"
            aria-label={`更多操作 ${entry.name}`}
            aria-haspopup="menu"
            title="更多"
          >
            <IconMore size={13} />
          </button>
        )}
      </div>
      {isDir && open && (
        <div>
          {children?.map((child) => (
            <TreeNode
              key={child.path}
              entry={child}
              depth={depth + 1}
              levels={levels}
              loading={loading}
              errors={errors}
              loadDir={loadDir}
              reveal={reveal}
              onOpenFile={onOpenFile}
              onMenu={onMenu}
              onContextMenu={onContextMenu}
            />
          ))}
          {children === undefined && isLoading && (
            <p className="py-1 text-[10.5px] text-faint" style={{ paddingLeft: 22 + depth * 13 }}>
              读取中…
            </p>
          )}
          {children?.length === 0 && (
            <p className="py-1 text-[10.5px] text-faint" style={{ paddingLeft: 22 + depth * 13 }}>
              空目录
            </p>
          )}
          {error && (
            <p className="py-1 pr-2 text-[10.5px] leading-relaxed text-danger" style={{ paddingLeft: 22 + depth * 13 }}>
              {error}
            </p>
          )}
        </div>
      )}
    </>
  );
}
