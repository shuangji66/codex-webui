// 文件预览：图片 / PDF / Markdown 源码 / 纯文本（带行号 + 自动换行）。

import { useMemo, useState } from "react";
import { rawFileUrl } from "../../lib/api";
import { formatBytes, previewKind } from "../../lib/git";
import { baseName, dirName } from "../../lib/filePath";
import type { FsFile } from "../../lib/fsTypes";
import { FileIcon } from "../common/FileIcon";
import { IconChevronLeft, IconExternal } from "../common/Icons";
import { WrapToggle } from "../common/WrapToggle";
import { setPreviewWrap, usePreviewWrap } from "../../lib/previewWrap";

const MAX_PREVIEW_LINES = 3000;

export function FilePreview({
  cwd,
  path,
  file,
  loading,
  error,
  onBack,
}: {
  cwd: string;
  path: string;
  file: FsFile | null;
  loading: boolean;
  error: string;
  onBack?: () => void;
}) {
  const name = baseName(path);
  const dir = dirName(path);
  const kind = previewKind(name);
  const rawUrl = rawFileUrl(cwd, path);
  const rawAllowed = kind === "image" || kind === "pdf";
  const wrap = usePreviewWrap();
  const [showSource, setShowSource] = useState(false);

  const lines = useMemo(() => {
    if (!file || file.binary) return [];
    return file.content.split("\n");
  }, [file]);
  const shown = lines.slice(0, MAX_PREVIEW_LINES);
  const textLike = kind === "text" || kind === "markdown" || kind === "html";
  const renderable = kind === "markdown" || kind === "html";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-start gap-1 border-b border-line px-2 py-1.5">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="mt-0.5 rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
            aria-label="返回"
            title="返回"
          >
            <IconChevronLeft size={15} />
          </button>
        )}
        <div className="min-w-0 flex-1">
          <p
            className="flex min-w-0 items-center gap-1.5 truncate text-[11.5px] font-medium text-ink"
            title={path}
          >
            <FileIcon name={name} size={13} className="shrink-0" />
            <span className="truncate">{name}</span>
          </p>
          <p className="mt-0.5 flex items-center gap-1.5 truncate text-[9.5px] text-faint">
            {dir && <span className="truncate">{dir}</span>}
            {file && <span className="shrink-0">{formatBytes(file.size)}</span>}
            {file?.truncated && <span className="shrink-0 text-warn">已截断</span>}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {textLike && file && !file.binary && <WrapToggle wrap={wrap} onToggle={() => setPreviewWrap(!wrap)} />}
          {renderable && (
            <button
              type="button"
              onClick={() => setShowSource((v) => !v)}
              className={`rounded-md px-1.5 py-1 text-[10.5px] hover:bg-panel-strong ${
                showSource ? "text-brand" : "text-muted hover:text-ink"
              }`}
              title={showSource ? "渲染视图" : "源码视图"}
            >
              {showSource ? "渲染" : "源码"}
            </button>
          )}
          {rawAllowed && (
            <a
              href={rawUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink"
              title="在新窗口打开"
              aria-label="在新窗口打开"
            >
              <IconExternal size={14} />
            </a>
          )}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto bg-canvas">
        {loading && <p className="px-3 py-3 text-[11.5px] text-faint">读取中…</p>}
        {error && (
          <div className="m-3 rounded-lg border border-danger/25 bg-danger/[0.06] px-2.5 py-2 text-[11.5px] leading-relaxed text-danger">
            {error}
          </div>
        )}
        {!loading && !error && file && (
          <>
            {kind === "image" && (
              <div className="flex items-center justify-center p-3">
                <img src={rawUrl} alt={name} className="max-w-full" />
              </div>
            )}
            {kind === "pdf" && (
              <iframe src={rawUrl} title={name} className="h-full min-h-[420px] w-full border-0" />
            )}
            {textLike && file.binary && (
              <div className="flex flex-col items-center gap-2 px-5 py-10 text-center">
                <p className="text-[12px] font-medium text-ink">二进制文件</p>
                <p className="text-[11px] text-muted">{formatBytes(file.size)}，无法以文本预览。</p>
              </div>
            )}
            {textLike && !file.binary && renderable && !showSource && (
              <div className="p-3 text-[12px] leading-relaxed text-ink-2 whitespace-pre-wrap break-words">
                {file.content}
              </div>
            )}
            {textLike && !file.binary && (!renderable || showSource) && (
              <div
                className={`py-1 font-mono text-[11px] leading-[1.55] ${
                  wrap ? "" : "min-w-max"
                }`}
              >
                {shown.map((line, i) => (
                  <div key={i} className="flex">
                    <span className="w-10 shrink-0 select-none pr-2 text-right text-[9.5px] text-faint">
                      {i + 1}
                    </span>
                    <span
                      className={`pr-3 text-ink-2 ${
                        wrap ? "min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"
                      }`}
                    >
                      {line || " "}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {lines.length > MAX_PREVIEW_LINES && (
              <p className="px-3 py-2 text-[10.5px] text-warn">
                文件过大，仅显示前 {MAX_PREVIEW_LINES} 行。
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
