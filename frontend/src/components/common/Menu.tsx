import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconChevronRight, IconStop } from "./Icons";

// 统一的浮层原语：Portal 渲染、视口内定位、点外部 / Esc 关闭（对齐 ccweb 的 common/Menu）。
//
// 为什么不用原生 <select>：宿主主题令牌（深浅色、陶色强调、圆角阴影）只对自绘浮层生效，
// 原生控件由操作系统画，和页面脱节。输入框工具条的模型 / 权限 / 添加菜单都用这一套。

/** 所有浮层共用的面板外观（菜单、下拉选择）。 */
export const POPUP_PANEL = "fixed z-[80] rounded-xl border border-line bg-canvas p-1 shadow-soft";

const VIEWPORT_MARGIN = 8;
/** 浮层高度上限：80vh 与 560px 取小。 */
export function panelMaxHeight(): number {
  return Math.min(Math.round(window.innerHeight * 0.8), 560);
}
/** 向上/向下展开时都要留的最小高度，免得贴边时被压成一条缝。 */
const MIN_PANEL_HEIGHT = 120;

/** 贴住输入卡展开时与它的缝隙（对齐 ccweb / DSH 的 `calc(100% + 4px)`）。 */
const ATTACH_GAP = 4;
/** 贴附面板的高度上限：通用上限的一半（不把整块对话区盖掉）。 */
const ATTACH_MAX_HEIGHT_RATIO = 0.5;
/** 贴附面板顶部至少给表头留出的空间（表头 h-14 = 56px + 8px 间隙）。 */
const ATTACH_TOP_MARGIN = 64;

export interface AnchoredPanelPosition {
  left: number;
  /** 实际使用的宽度（已按视口收窄）。 */
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  placement: "above" | "below";
}

/**
 * 贴住某个元素展开（输入框的添加菜单）：宽度与它一致、左右边缘对齐、默认朝上长。
 *
 * 与 anchoredPanelPosition 的区别是**不按触发按钮定位**：按 `+` 按钮定位时面板底边只到
 * 按钮上沿，会把输入框正文盖住；这里整块贴在输入卡上方，与它等宽（对齐 ccweb / DSH）。
 */
export function attachedPanelPosition(rect: DOMRect, preferredHeight: number): AnchoredPanelPosition {
  const width = Math.max(160, Math.min(rect.width, window.innerWidth - VIEWPORT_MARGIN * 2));
  const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.left), maxLeft);

  const height = Math.min(preferredHeight, Math.round(panelMaxHeight() * ATTACH_MAX_HEIGHT_RATIO));
  const spaceAbove = rect.top - ATTACH_GAP - ATTACH_TOP_MARGIN;
  const spaceBelow = window.innerHeight - rect.bottom - ATTACH_GAP - VIEWPORT_MARGIN;
  // 默认朝上（不盖住输入卡）；只有上面确实塞不下、下面更宽裕时才翻到下面。
  const above = spaceAbove >= MIN_PANEL_HEIGHT || spaceAbove >= spaceBelow;
  const maxHeight = Math.max(MIN_PANEL_HEIGHT, Math.min(height, above ? spaceAbove : spaceBelow));

  return above
    ? { left, width, bottom: window.innerHeight - rect.top + ATTACH_GAP, maxHeight, placement: "above" }
    : { left, width, top: rect.bottom + ATTACH_GAP, maxHeight, placement: "below" };
}

/** 贴在某个元素上展开的浮层位置：跟随它的尺寸与滚动（添加菜单用）。 */
export function useAttachedPanel(
  target: HTMLElement | null,
  open: boolean,
  preferredHeight: number,
): AnchoredPanelPosition | null {
  const [pos, setPos] = useState<AnchoredPanelPosition | null>(null);

  const update = useCallback(() => {
    if (!target) return;
    setPos(attachedPanelPosition(target.getBoundingClientRect(), preferredHeight));
  }, [target, preferredHeight]);

  useLayoutEffect(() => {
    if (!open || !target) {
      setPos(null);
      return;
    }
    update();
  }, [open, target, update]);

  useEffect(() => {
    if (!open || !target) return;
    window.addEventListener("resize", update);
    // 捕获阶段：输入卡自己在滚动容器里（新对话页），列表滚动时也要跟着走。
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, target, update]);

  return pos;
}

/**
 * 计算浮层位置：贴触发元素展开，夹在视口内；向下放不下就翻到上方。
 * 向上展开用 bottom 锚定底边（不按估算高度往上顶），否则内容变高时会整体上移。
 */
export function anchoredPanelPosition(
  anchor: HTMLElement,
  width: number,
  preferredHeight: number,
  align: "start" | "end" = "start",
  offset = 4,
): AnchoredPanelPosition {
  const rect = anchor.getBoundingClientRect();
  const w = Math.max(120, Math.min(width, window.innerWidth - VIEWPORT_MARGIN * 2));
  const rawLeft = align === "end" ? rect.right - w : rect.left;
  const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - w - VIEWPORT_MARGIN);
  const left = Math.min(Math.max(VIEWPORT_MARGIN, rawLeft), maxLeft);

  const spaceBelow = window.innerHeight - rect.bottom - offset - VIEWPORT_MARGIN;
  const spaceAbove = rect.top - offset - VIEWPORT_MARGIN;
  const height = Math.min(preferredHeight, panelMaxHeight());
  const below = spaceBelow >= height || spaceAbove < spaceBelow;
  const maxHeight = Math.max(MIN_PANEL_HEIGHT, Math.min(height, below ? spaceBelow : spaceAbove));

  return below
    ? { left, width: w, top: rect.bottom + offset, maxHeight, placement: "below" }
    : { left, width: w, bottom: window.innerHeight - rect.top + offset, maxHeight, placement: "above" };
}

/** 浮层在打开期间跟随触发元素（滚动 / 缩放时重新定位）。 */
export function useAnchoredPanel(
  anchor: HTMLElement | null,
  open: boolean,
  width: number,
  preferredHeight: number,
  align: "start" | "end" = "start",
  offset = 4,
): AnchoredPanelPosition | null {
  const [pos, setPos] = useState<AnchoredPanelPosition | null>(null);

  const update = useCallback(() => {
    if (!anchor) return;
    setPos(anchoredPanelPosition(anchor, width, preferredHeight, align, offset));
  }, [anchor, width, preferredHeight, align, offset]);

  useLayoutEffect(() => {
    if (!open || !anchor) {
      setPos(null);
      return;
    }
    update();
  }, [open, anchor, update]);

  useEffect(() => {
    if (!open || !anchor) return;
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, anchor, update]);

  return pos;
}

/**
 * 点浮层外部或按 Esc 关闭；触发元素自身不算外部（否则点击会被「关了又开」）。
 * onEscape 返回 true 表示这次 Esc 已被内部处理（例如二级菜单退回一级），不再关闭浮层。
 */
export function useDismiss(
  open: boolean,
  layer: React.RefObject<HTMLElement | null>,
  anchor: HTMLElement | null,
  onClose: () => void,
  onEscape?: () => boolean,
): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (layer.current?.contains(target)) return;
      if (anchor?.contains(target)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      if (onEscape?.()) return;
      onClose();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, layer, anchor, onClose, onEscape]);
}

export interface MenuItem {
  id: string;
  label: ReactNode;
  /** 标题下面的第二行小字（说明 / 副标题）。 */
  meta?: ReactNode;
  icon?: ReactNode;
  /** 右侧灰色小字（快捷键、别名等）。 */
  hint?: ReactNode;
  /**
   * 点这一项**不关菜单**（就地切换 `expanded`，展开 `detail`）。
   *
   * 后台终端的列表就是这种：点一下在原地下钻看详情，菜单关掉再点开就看不到刚才那条了。
   */
  keepOpen?: boolean;
  /** 与 `keepOpen` 配套的展开态；有 `detail` 时行尾会画一颗方向箭头。 */
  expanded?: boolean;
  /** 展开后渲染在这一行下面的详情块（`keepOpen` 的菜单项用）。 */
  detail?: ReactNode;
  /** 分组标题：只在同组第一项前渲染一次。 */
  group?: string;
  /** 单选项的选中态（role=menuitemradio + 右侧对勾）。 */
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /**
   * 行尾的一颗独立图标按钮（例如「终止」一个后台终端）。
   * 它在主按钮之外，所以不会顺带触发 `onSelect`，也不关菜单。
   */
  trailing?: {
    label: string;
    icon: ReactNode;
    /**
     * 二次确认的文案：设了之后第一下只把行尾那颗按钮换成它，第二下才真正执行。
     *
     * 确认态**就地**换按钮，不另开弹窗：浮层里再叠一层确认框要处理焦点、层级与
     * 点外部关闭，而「终止一个后台命令」这种动作只需要多一次点击的缓冲。
     */
    confirmLabel?: string;
    onSelect: () => void;
  };
  onSelect: () => void;
}

/** 菜单的估算高度（决定展开方向与 maxHeight）。 */
export function menuHeight(items: Pick<MenuItem, "group" | "meta">[]): number {
  // 与渲染出来的实际行高对齐：条目 py-1.5 + 11.5px 文本 = 32px，分组标题 26px。
  // 估小了会把本来放得下的菜单压出一条滚动条（实测 8 项带 3 个分组：317 → 342）。
  const ITEM_H = 32;
  const ITEM_META_H = 44;
  const GROUP_H = 26;
  const rows = items.reduce(
    (h, item, i) => h + (item.meta ? ITEM_META_H : ITEM_H) + (item.group && item.group !== items[i - 1]?.group ? GROUP_H : 0),
    0,
  );
  return rows + 8;
}

/**
 * 统一下拉菜单（Portal 渲染、点外部 / Esc 关闭）。
 *
 * anchor 为空时不渲染——调用方维护 anchor 即可（点击触发按钮时 setAnchor(e.currentTarget)）。
 */
export function Menu({
  open,
  anchor,
  items,
  onClose,
  width = 200,
  align = "start",
  attachTo = null,
}: {
  open: boolean;
  anchor: HTMLElement | null;
  items: MenuItem[];
  onClose: () => void;
  width?: number;
  align?: "start" | "end";
  /**
   * 贴在这个元素上展开（输入卡）：宽度与它一致、左右对齐、朝上长，不盖住它。
   * 设了它 `width` / `align` 不再参与定位（触发按钮只负责开合与「点外部」判定）。
   */
  attachTo?: HTMLElement | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  /**
   * 首选高度：有可展开的详情（`MenuItem.detail`）时不能再用折叠态的估算封顶——
   * 详情块的真实高度只有渲染后才知道，按 30px/行估出来的值被 MIN_PANEL_HEIGHT
   * 抬到 120px 后，点开一行只能在那条窄缝里滚动。面板本身没有固定高度，
   * 放宽到通用上限不会留空白。
   */
  const height = items.some((it) => it.detail !== undefined)
    ? Math.max(menuHeight(items), panelMaxHeight())
    : menuHeight(items);
  // 正在等第二下确认的那一行（`trailing.confirmLabel` 的行尾按钮）。
  const [confirming, setConfirming] = useState<string | null>(null);
  // 两个定位 hook 都调用（hook 不能条件调用），没在用的那个收到 open=false 只返回 null。
  const attached = useAttachedPanel(attachTo, open && attachTo !== null, height);
  const anchored = useAnchoredPanel(anchor, open && attachTo === null, width, height, align);
  const pos = attachTo === null ? anchored : attached;
  useDismiss(open, ref, anchor, onClose);

  // 条目清空或触发元素被卸载（anchor 脱离 DOM）时按已关闭处理，避免空框/错位。
  const stale = open && (items.length === 0 || (anchor !== null && !anchor.isConnected));
  useEffect(() => {
    if (stale) onClose();
  }, [stale, onClose]);

  // 菜单一关就复位确认态；那一行自己消失了（任务跑完）也要复位。
  useEffect(() => {
    if (!open) setConfirming(null);
  }, [open]);
  useEffect(() => {
    if (confirming !== null && !items.some((item) => item.id === confirming)) setConfirming(null);
  }, [confirming, items]);

  if (!open || stale || !pos) return null;
  return createPortal(
    <div
      ref={ref}
      role="menu"
      style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight }}
      className={`${POPUP_PANEL} overflow-y-auto thin-scroll`}
    >
      {items.map((item, index) => (
        <Fragment key={item.id}>
          {item.group && item.group !== items[index - 1]?.group && (
            <div className="px-2.5 pb-0.5 pt-1.5 text-[10px] text-faint">{item.group}</div>
          )}
          <div className="relative">
            <button
              type="button"
              role={item.checked === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={item.checked}
              aria-expanded={item.detail === undefined ? undefined : Boolean(item.expanded)}
              disabled={item.disabled}
              onClick={() => {
                // `keepOpen` 的项就地展开详情：关掉菜单再点开就看不到刚才那条了。
                if (!item.keepOpen) onClose();
                item.onSelect();
              }}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] disabled:opacity-40 ${
                // 行尾有按钮时给主按钮留位置；确认态那颗更宽（图标 + 两三个字）。
                item.trailing ? (confirming === item.id ? "pr-[86px]" : "pr-7") : ""
              } ${
                item.danger ? "text-danger hover:bg-danger/[0.06]" : "text-ink hover:bg-panel-strong"
              }`}
            >
              {item.icon}
              {item.meta === undefined ? (
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
              ) : (
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{item.label}</span>
                  <span className="block truncate text-[10px] text-faint">{item.meta}</span>
                </span>
              )}
              {item.hint && (
                <span
                  className="max-w-[42%] shrink-0 truncate pl-2 font-mono text-[10px] text-faint"
                  title={typeof item.hint === "string" ? item.hint : undefined}
                >
                  {item.hint}
                </span>
              )}
              {item.checked && <IconCheck size={13} className="shrink-0 text-brand" />}
              {/* 方向箭头是「这一行能展开」的唯一可见提示。 */}
              {item.detail !== undefined && (
                <IconChevronRight
                  size={12}
                  className={`shrink-0 text-faint transition-transform ${item.expanded ? "rotate-90" : ""}`}
                />
              )}
            </button>
            {item.trailing && (
              <button
                type="button"
                role="menuitem"
                aria-label={confirming === item.id ? item.trailing.confirmLabel : item.trailing.label}
                title={confirming === item.id ? item.trailing.confirmLabel : item.trailing.label}
                onClick={(e) => {
                  e.stopPropagation();
                  // 带二次确认的：第一下只换成确认按钮，第二下才执行。
                  if (item.trailing?.confirmLabel && confirming !== item.id) {
                    setConfirming(item.id);
                    return;
                  }
                  setConfirming(null);
                  item.trailing?.onSelect();
                }}
                className={
                  confirming === item.id
                    ? "absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-1 rounded-md bg-danger px-1.5 py-1 text-[10.5px] font-medium text-white hover:brightness-95"
                    : "absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-faint hover:bg-black/5 hover:text-ink"
                }
              >
                {confirming === item.id ? (
                  <>
                    <IconStop size={11} />
                    {item.trailing.confirmLabel}
                  </>
                ) : (
                  item.trailing.icon
                )}
              </button>
            )}
          </div>
          {/* 详情块不在 `relative` 那一层里：行尾按钮是 absolute top-1/2 定位的，
              塞进同一个相对容器会让它掉到展开块的正中间。 */}
          {item.detail !== undefined && item.expanded && (
            <div className="mb-1 rounded-lg bg-panel-strong/60 px-2.5 py-2 text-[10.5px] leading-relaxed text-ink-2">
              {item.detail}
            </div>
          )}
        </Fragment>
      ))}
    </div>,
    document.body,
  );
}
