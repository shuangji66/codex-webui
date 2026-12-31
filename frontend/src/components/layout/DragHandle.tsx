// 分栏拖动条（对齐 dsh 的 `AppFrame.DragHandle` 与 ccweb 的右侧栏 separator）。
//
// 行为口径（两侧栏共用这一份，别各写一遍）：
//   - **pointer capture + rAF 节流**：拖动时按帧上报 dx，不逐事件 setState；
//   - **按下不动就不上报**：一次误点不会把偏好宽度覆盖成当前渲染宽度；
//   - **拖动基准是按下那一刻的渲染宽度**（不是偏好）：抓一个被视口夹窄的栏不会先跳回去；
//   - **指针丢失（拖出窗口 / 元素重挂）当作松手**：不留半截状态；
//   - 键盘可调（← → 每次 16px，Home/End 到区间两端），双击复位默认宽度；
//   - 8px 命中条跨在分栏线上（外 4px / 内 4px），`touch-action: none` 让触屏拖得动。

import { useCallback, useEffect, useRef, useState } from "react";

export interface DragHandleProps {
  /** 按下时的渲染宽度（px），拖动增量基于它。 */
  baseWidth: number;
  /**
   * 上报新的宽度（已在区间内夹过）。
   * @param width 新宽度（px）
   */
  onDrag: (width: number) => void;
  /** 松手后落盘一次（拖动过程中只改内存值）。 */
  onEnd?: () => void;
  /** 双击复位到默认宽度。 */
  onReset?: () => void;
  /** 键盘 ← → 一次调多少（默认 16px）。 */
  step?: number;
  /** 键盘 Home / End 的边界。 */
  min: number;
  max: number;
  /** 宽度条挂在哪一侧的栏上：左侧栏的线在它右边（往右拖变宽），右侧栏反之。 */
  side: "left" | "right";
  /** 无障碍名称（读屏要能说出这是「调整哪一栏宽度」）。 */
  label: string;
  /** 当前渲染宽度，供 aria-valuenow 播报。 */
  width: number;
  className?: string;
  /** 绝对定位的位置（`left`），由调用方按三栏解算结果给。 */
  style?: React.CSSProperties;
}

/**
 * 分栏拖动条本体。渲染一个 `role="separator"` 的 8px 命中条。
 *
 * 位置由调用方用 `className` 定（绝对定位跨在分栏线上），这里只管交互。
 */
export function DragHandle({
  baseWidth,
  onDrag,
  onEnd,
  onReset,
  step = 16,
  min,
  max,
  side,
  label,
  width,
  className = "",
  style,
}: DragHandleProps) {
  const [dragging, setDragging] = useState(false);
  const capture = useRef<{ el: HTMLDivElement; id: number } | null>(null);
  const origin = useRef(0);
  const latest = useRef(0);
  const moved = useRef(false);
  const frame = useRef<number | null>(null);
  // 回调放 ref：拖动期间父组件每帧重渲染，别让 handler 的身份变化打断捕获。
  const cb = useRef({ baseWidth, onDrag, onEnd });
  cb.current = { baseWidth, onDrag, onEnd };

  const endDrag = useCallback(() => {
    const active = capture.current;
    if (!active) return;
    capture.current = null;
    if (frame.current !== null) {
      window.cancelAnimationFrame(frame.current);
      frame.current = null;
    }
    try {
      if (active.el.hasPointerCapture(active.id)) active.el.releasePointerCapture(active.id);
    } catch {
      // 指针已释放
    }
    setDragging(false);
    cb.current.onEnd?.();
  }, []);

  // 卸载时收尾：别把 rAF 与捕获留给已卸载的元素。
  useEffect(() => endDrag, [endDrag]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || capture.current) return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // 合成事件 / 老内核没有指针捕获：后面的 move 事件仍落在同一元素上。
    }
    capture.current = { el: e.currentTarget, id: e.pointerId };
    origin.current = e.clientX;
    latest.current = e.clientX;
    moved.current = false;
    setDragging(true);
  };

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return;
    // 没有按键还收到 move = 上一次 pointerup 丢了：按松手处理，别留下半截状态。
    if (e.buttons === 0) {
      endDrag();
      return;
    }
    latest.current = e.clientX;
    if (e.clientX !== origin.current) moved.current = true;
    if (!moved.current) return;
    frame.current ??= window.requestAnimationFrame(() => {
      frame.current = null;
      const dx = latest.current - origin.current;
      // 左栏：往右拖变宽；右栏：往左拖变宽。
      cb.current.onDrag(cb.current.baseWidth + (side === "left" ? dx : -dx));
    });
  };

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== e.pointerId) return;
    // 松手这一下补报一次最终位移（rAF 可能还没跑）。
    if (moved.current || e.clientX !== origin.current) {
      const dx = e.clientX - origin.current;
      cb.current.onDrag(cb.current.baseWidth + (side === "left" ? dx : -dx));
    }
    endDrag();
  };

  const onPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id === e.pointerId) endDrag();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const grow = side === "left" ? "ArrowRight" : "ArrowLeft";
    const shrink = side === "left" ? "ArrowLeft" : "ArrowRight";
    if (e.key === grow) {
      e.preventDefault();
      onDrag(Math.min(max, width + step));
    } else if (e.key === shrink) {
      e.preventDefault();
      onDrag(Math.max(min, width - step));
    } else if (e.key === "Home") {
      e.preventDefault();
      onDrag(min);
    } else if (e.key === "End") {
      e.preventDefault();
      onDrag(max);
    }
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      title="拖动调整宽度，双击复位"
      style={style}
      className={`cursor-col-resize touch-none outline-none transition-colors hover:bg-brand/30 focus-visible:bg-brand/30 ${
        dragging ? "bg-brand/30" : ""
      } ${className}`}
    />
  );
}

/**
 * 跟踪某个元素的宽度（rAF 节流的 ResizeObserver）。
 *
 * 对话正文列的宽度跟着**对话区实际宽度**走（窗口缩放、两侧栏拖动都会变），
 * 拿窗口宽度算会在侧栏拖动时算错——所以量容器本身，与 dsh 的 `AppFrame` 同口径。
 *
 * 返回的是**回调 ref**，不是 RefObject：调用方可能首帧还没渲染出目标元素
 * （App 在 `info` 未到时提前 return 了加载页），`useEffect(..., [])` 里读
 * `ref.current` 会拿到 null 并直接退出、之后再也不会观察，宽度就永远停在
 * `chatContentWidth(0)` 的最小值上。用节点做 state 依赖，元素挂载后再开始观察。
 */
export function useElementWidth<T extends HTMLElement>(): [(el: T | null) => void, number] {
  const [node, setNode] = useState<T | null>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    if (!node) return;
    const measure = () => setWidth(node.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    let raf = 0;
    const ro = new ResizeObserver(() => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(measure);
    });
    ro.observe(node);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [node]);

  return [setNode, width];
}
