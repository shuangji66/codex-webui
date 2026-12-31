// 贴底跟随（对齐 ccweb 的 `lib/scrollFollow.ts` 与 dsh 的 `use-scroll-follow`）。
//
// 两件事分开记：
//   - **意图**（`following`）：内容增长时要不要继续贴底；
//   - **归因**：这一次 `scroll` 位移是读者自己滚的，还是内容 / 视口变化（含浏览器
//     clamp）造成的。只按「位置变小了」判上滚会误伤三种情况：内容变短（收起一轮的
//     过程）、输入框聚焦、浏览器自己的 scroll anchoring。
//
// 判据是「相对上一次**确认过的**位置变了」，而不是「方向朝上」：
// `movedByReader = |top - min(observed, floor)| > 0.5`。内容缩短时浏览器把 top 夹到
// 新 floor，`min(observed, floor) === floor === top`，差值 0 → 不算读者移动。

import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

/** 距底在这个容差内就算「在底部」（程序化写入被 clamp 的余地，不是给手势用的）。 */
export const BOTTOM_SLOP = 24;

export interface ScrollMetrics {
  top: number;
  height: number;
  floor: number;
}

export function scrollMetrics(el: HTMLElement): ScrollMetrics {
  const height = el.clientHeight;
  return { top: el.scrollTop, height, floor: Math.max(0, el.scrollHeight - height) };
}

export class ScrollFollow {
  /** 内容增长时要不要继续贴底。 */
  following: boolean;
  /** 上一次确认过的 scrollTop。 */
  private observed = 0;

  constructor(
    following = true,
    private readonly threshold = BOTTOM_SLOP,
  ) {
    this.following = following;
  }

  /** 距底不超过容差（px）就算「在底部」。 */
  nearBottom(metrics: ScrollMetrics): boolean {
    return Math.abs(metrics.floor - metrics.top) <= this.threshold;
  }

  /** 读一次几何并归因（`movedByReader=false` = 这次位移不是读者滚的）。 */
  read(el: HTMLElement): { metrics: ScrollMetrics; movedByReader: boolean } {
    const metrics = scrollMetrics(el);
    const base = Math.min(this.observed, metrics.floor);
    return { metrics, movedByReader: Math.abs(metrics.top - base) > 0.5 };
  }

  /** 结算一次滚动事件：只有读者真的移动了才改意图，并把位置登记成新基准。 */
  sample(metrics: ScrollMetrics, movedByReader: boolean): boolean {
    if (movedByReader) {
      this.observed = metrics.top;
      this.following = this.nearBottom(metrics);
    }
    return this.following;
  }

  /** 把视口钉到内容底部；跟随意图恢复为 true。 */
  pin(el: HTMLElement): ScrollMetrics {
    el.scrollTop = el.scrollHeight;
    const landed = scrollMetrics(el);
    this.observed = landed.top;
    this.following = true;
    return landed;
  }

  /** 即时定位到某个位置，并按落点决定还要不要跟随。 */
  jump(el: HTMLElement, top: number): ScrollMetrics {
    const before = scrollMetrics(el);
    el.scrollTop = Math.max(0, Math.min(before.floor, top));
    const landed = scrollMetrics(el);
    this.observed = landed.top;
    this.following = this.nearBottom(landed);
    return landed;
  }

  /** 放弃跟随（读者往上滚）。 */
  release(): void {
    this.following = false;
  }

  /** 重新跟随（读者自己发消息、点「回到底部」）。 */
  resume(): void {
    this.following = true;
  }

  /** 内容整体替换（换对话）后对齐基准，不改意图。 */
  reset(top = 0): void {
    this.observed = top;
  }
}

/**
 * 掐掉正在进行的惯性（momentum / fling）滚动。
 *
 * 惯性跑在合成器线程上，这期间 JS 写 `scrollTop` 会被丢弃或被随后几帧覆盖——触屏上
 * 「点回到底部」表现为按了没反应 / 跳到底又被惯性拖回去。纯 JS 无法命令合成器停转，
 * 只能把滚动容器瞬间摘成 `overflow-y: hidden` 再改回来（位置不受影响）。
 * 中间的强制布局读取不能省，否则两次赋值被合并、合成器没见过那一帧。
 *
 * 只在用户明确要求跳转时调；贴底跟随每帧都在写 scrollTop，那里绝不能调。
 */
export function withMomentumStopped(el: HTMLElement, write?: () => void): void {
  const style = el.style;
  const before = style.overflowY;
  style.overflowY = "hidden";
  void el.offsetHeight;
  try {
    write?.();
  } finally {
    style.overflowY = before;
  }
}

/**
 * 内容变高时继续贴底跟随（展开折叠块、图片加载完、流式追加都只是高度变化，不改条数）。
 *
 * `shouldFollow` 与 `pin` 放 ref：ResizeObserver 回调可能在本帧绘制前跑，
 * 用 `useLayoutEffect` 同步最新值才不会跟错一帧。
 */
export function useFollowGrowth(
  scroll: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  shouldFollow: () => boolean,
  pin: (el: HTMLElement) => void,
): void {
  const gate = useRef(shouldFollow);
  const write = useRef(pin);
  useLayoutEffect(() => {
    gate.current = shouldFollow;
    write.current = pin;
  });

  useEffect(() => {
    const el = scroll.current;
    const box = content.current;
    if (!el || !box || typeof ResizeObserver === "undefined") return;
    let raf = 0;
    const ro = new ResizeObserver(() => {
      window.cancelAnimationFrame(raf);
      raf = window.requestAnimationFrame(() => {
        if (!gate.current()) return;
        // 已经在底部就不必再写，免得打断正在进行的滚动。
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= 1) return;
        write.current(el);
      });
    });
    ro.observe(box);
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [scroll, content]);
}
