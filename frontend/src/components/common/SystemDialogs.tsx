// 右侧栏的确认弹窗：替代 window.confirm（宿主 iframe 里原生弹窗样式不可控）。
//
// 用法（命令式）：
//     if (!(await askConfirm({ title: "丢弃工作区改动？", message: "…", danger: true }))) return;
// 宿主 <SystemDialogs /> 由 App 挂一次。

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "./Button";

export interface ConfirmOptions {
  title: string;
  message?: ReactNode;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
}

interface Request {
  id: number;
  options: ConfirmOptions;
  resolve: (value: boolean) => void;
}

let enqueue: ((request: Request) => void) | null = null;
let nextId = 1;

/** 弹一个确认框；返回用户是否确认。 */
export function askConfirm(options: ConfirmOptions): Promise<boolean> {
  if (!enqueue) return Promise.resolve(false);
  return new Promise((resolve) => enqueue?.({ id: nextId++, options, resolve }));
}

/** 挂在 App 根节点上；同一时刻只显示队首。 */
export function SystemDialogs() {
  const [queue, setQueue] = useState<Request[]>([]);

  useEffect(() => {
    enqueue = (request) => setQueue((prev) => [...prev, request]);
    return () => {
      enqueue = null;
    };
  }, []);

  const current = queue[0] ?? null;

  const finish = useCallback((result: boolean) => {
    setQueue((prev) => {
      const [head, ...rest] = prev;
      if (!head) return prev;
      head.resolve(result);
      return rest;
    });
  }, []);

  if (!current) return null;
  const { options } = current;
  return createPortal(
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-4"
      onClick={() => finish(false)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={options.title}
        className="w-full max-w-[360px] rounded-2xl border border-line bg-canvas p-4 shadow-soft"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="text-[13.5px] font-semibold text-ink">{options.title}</h3>
        {options.message && (
          <div className="mt-1.5 break-words text-[12px] leading-relaxed text-muted">{options.message}</div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button size="sm" onClick={() => finish(false)}>
            {options.cancelText || "取消"}
          </Button>
          <Button
            size="sm"
            variant={options.danger ? "danger" : "primary"}
            onClick={() => finish(true)}
          >
            {options.confirmText || "确定"}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
