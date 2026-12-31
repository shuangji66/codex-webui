// 三栏宽度解算（对齐 dsh 的 `ui-layout/columns.ts` 与 ccweb 的 `RightSidebar.clampWidth`）。
//
// 三栏（左侧栏 / 对话区 / 右侧栏）的宽度只有这一份口径：
//   - 左栏拖动区间 264–420（默认 280），收起成 64px 图标栏；
//   - 右栏拖动区间 300–680，且不超过视口 70%、也不把对话区挤到 420 以下；
//   - 空间不够时**右栏先收窄、再整个让位**（右栏是可选面板，对话区不能被挤成一条缝）；
//   - 视口小于 280 + 420 + 300 时右栏不参与停靠（`DOCK_MIN`，与 ccweb 同一口径）。
//
// 纯函数：拖动、窗口缩放、单测都走这一份，不在组件里各算各的。

/** 左栏拖动下限。 */
export const SIDEBAR_MIN = 264;
/** 左栏拖动上限。 */
export const SIDEBAR_MAX = 420;
/** 左栏默认宽度。 */
export const SIDEBAR_DEFAULT = 280;
/** 左栏收起后的图标栏宽度（与 `LeftSidebar` 收起态的 w-16 一致）。 */
export const SIDEBAR_COLLAPSED = 64;

/** 右栏拖动下限。 */
export const RIGHTBAR_MIN = 300;
/** 右栏拖动上限。 */
export const RIGHTBAR_MAX = 680;
/** 右栏默认宽度。 */
export const RIGHTBAR_DEFAULT = 380;
/** 右栏最多占视口的比例。 */
export const RIGHTBAR_MAX_RATIO = 0.7;

/** 对话区的最小可用宽度：两侧栏再宽也不能把它挤没了。 */
export const CENTER_MIN = 420;

/** 低于这个视口宽度右栏不再停靠（左 280 + 中 420 + 右 300）。 */
export const DOCK_MIN = SIDEBAR_DEFAULT + CENTER_MIN + RIGHTBAR_MIN;

/** 对话正文列的最小宽度（dsh 的 `--dsh-chat-content-width-min` 同口径）。 */
export const CHAT_CONTENT_MIN = 680;
/** 对话正文列的最大宽度。 */
export const CHAT_CONTENT_MAX = 880;
/** 正文列占对话区宽度的比例（dsh：`clamp(680px, column * 0.64, 880px)`）。 */
export const CHAT_CONTENT_RATIO = 0.64;

/** 把宽度夹进区间（`min > max` 时以 `min` 为准，不返回一个越界的数）。 */
export function clampWidth(px: number, min: number, max: number): number {
  const hi = Math.max(min, max);
  return Math.round(Math.min(Math.max(px, min), hi));
}

/** 三栏解算结果（px）。 */
export interface Columns {
  sidebar: number;
  center: number;
  rightbar: number;
}

/**
 * 解算三栏宽度。
 *
 * @param viewport 可用视口宽度（px）。
 * @param sidebar 左栏偏好宽度；`0` = 收起成图标栏。
 * @param rightbar 右栏偏好宽度；`0` = 关闭。
 */
export function computeColumns(viewport: number, sidebar: number, rightbar: number): Columns {
  const v = Math.max(0, Math.round(viewport));
  const s = sidebar <= 0 ? SIDEBAR_COLLAPSED : clampWidth(sidebar, SIDEBAR_MIN, SIDEBAR_MAX);
  // 右栏先看「对话区留够 CENTER_MIN 之后还剩多少」，剩不下就整个让位。
  const available = v - s - CENTER_MIN;
  const r =
    rightbar <= 0 || available < RIGHTBAR_MIN
      ? 0
      : Math.min(available, clampWidth(rightbar, RIGHTBAR_MIN, v * RIGHTBAR_MAX_RATIO));
  return { sidebar: s, center: Math.max(0, v - s - r), rightbar: r };
}

/**
 * 对话正文列宽度：跟着对话区宽度走（消息区与输入框共用同一份，中轴才对得齐）。
 *
 * 还没量到列宽（首帧）时返回最小值：`w-full max-w-[…]` 由容器自己兜底，不会溢出。
 */
export function chatContentWidth(columnWidth: number): number {
  if (!(columnWidth > 0)) return CHAT_CONTENT_MIN;
  return Math.round(
    Math.min(CHAT_CONTENT_MAX, Math.max(CHAT_CONTENT_MIN, columnWidth * CHAT_CONTENT_RATIO)),
  );
}
