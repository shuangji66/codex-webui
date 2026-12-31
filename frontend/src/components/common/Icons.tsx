import React from "react";

// 统一内联 SVG 图标集（stroke 1.6、圆角线帽），不用 emoji 字符（避免缺字体环境出方框）。

export interface IconProps {
  size?: number;
  className?: string;
}

function base({ size = 16, className }: IconProps, children: React.ReactNode) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

/** 品牌 Mark：蓝紫渐变云朵 + 白色 >_ 终端符号（官方 codex logo，与 favicon.svg 同源）。 */
export function BrandMark({ size = 25, className }: IconProps) {
  const gid = `codex-brand-${React.useId().replace(/:/g, "")}`;
  return (
    <svg width={size} height={size} viewBox="0 0 250 250" className={className} aria-hidden="true">
      <defs>
        <linearGradient
          id={gid}
          x1="0"
          y1="0"
          x2="1"
          y2="0"
          gradientUnits="userSpaceOnUse"
          gradientTransform="matrix(0,249.335,-249.128,0,125,.332)"
        >
          <stop stopColor="#b1a7ff" />
          <stop offset=".5" stopColor="#7a9dff" />
          <stop offset="1" stopColor="#3941ff" />
        </linearGradient>
      </defs>
      <path fill={`url(#${gid})`} d="m84.3 5.1q3.7-1.5 7.7-2.6 3.9-1 7.9-1.6 4-0.5 8.1-0.6 4 0 8 0.5 20.7 2.4 37.1 17.7 0.1 0.1 0.4 0.3 0.1 0 0.2 0 0 0 0.2 0 0 0 0.1 0 0 0 0.1 0 5.2-1.4 10.7-1.9 5.4-0.4 10.7 0.1 5.5 0.4 10.7 1.9 5.2 1.3 10.1 3.6l0.6 0.4 1.6 0.8q5.2 2.5 9.7 6.1 4.7 3.4 8.6 7.7 3.8 4.3 6.9 9.2 3 4.8 5.2 10.2 4.3 10.5 4.3 22.1 0.2 2.1 0 4.2-0.1 2.2-0.2 4.3-0.3 2.1-0.7 4.3-0.4 2.1-0.9 4.1 0 0.2 0 0.4 0 0.2 0 0.5 0 0.1 0.1 0.4 0.1 0.1 0.3 0.3 12.3 12.6 16.3 30 6 29.7-12.2 53.5l-1.9 2.2q-3 3.5-6.5 6.4-3.4 3.1-7.3 5.5-3.8 2.4-8.1 4.2-4.1 1.9-8.5 3.2-0.3 0-0.4 0.2-0.3 0-0.4 0.1-0.1 0.1-0.3 0.4 0 0.1-0.1 0.3c-2.7 7.7-5.3 14.2-10.2 20.7-12.5 16.5-30.8 25.5-51.5 25.5q-24.6-0.1-43.6-18.1-0.2-0.1-0.4-0.2-0.2-0.1-0.4-0.1-0.2 0-0.3 0-0.3 0-0.4 0c-5.4 1.7-10.9 1.9-16.7 1.9q-3.5 0-7-0.5-3.4-0.4-6.9-1.2-3.3-0.8-6.6-2-3.3-1.2-6.4-2.8-3.3-1.6-6.4-3.6-3-2-5.8-4.3-3-2.3-5.5-5-2.5-2.6-4.6-5.6c-2.2-2.7-4.3-5.4-5.8-8.5q-0.8-1.6-1.6-3.2-0.6-1.7-1.3-3.3-0.7-1.7-1.2-3.4-0.5-1.6-1-3.4-1.1-4-1.6-7.9-0.6-4-0.6-8 0-4 0.6-8 0.4-4 1.4-8 0 0 0-0.1 0-0.1 0-0.1 0.2-0.2 0.2-0.3 0-0.1-0.2-0.1 0-0.2 0-0.3 0-0.1-0.1-0.1 0-0.2 0-0.2-0.1-0.1-0.1-0.1-2.4-2.5-4.6-5.2-2.1-2.7-4-5.4-1.7-3-3.2-6-1.5-3.1-2.6-6.3-0.8-2-1.3-4.1-0.7-2-1.1-4-0.4-2.1-0.7-4.2-0.2-2.2-0.4-4.3-0.2-2.8-0.1-5.6 0-2.8 0.3-5.4 0.1-2.8 0.6-5.6 0.4-2.8 1.1-5.5 7-23.1 26.9-36.3 4.3-2.9 8.2-4.5 4.5-1.9 9-3.2 0.2 0 0.3-0.1 0.1-0.2 0.3-0.3 0.1 0 0.1-0.3 0.1-0.1 0.1-0.2 1-3.1 2.2-6 1-2.9 2.5-5.7 1.5-3 3.2-5.6 1.7-2.7 3.7-5.1 2.5-3.2 5.3-5.9 3-2.8 6.1-5.4 3.2-2.4 6.8-4.4 3.5-2 7.2-3.5zm48.3 146.4c-2.3 0.1-4.4 1-6 2.8-1.5 1.6-2.4 3.7-2.4 5.9 0 2.3 0.9 4.4 2.4 6.2 1.6 1.6 3.7 2.5 6 2.6h50.4c2.4 0.1 4.8-0.6 6.5-2.4 1.7-1.6 2.8-4 2.8-6.4 0-2.4-1.1-4.7-2.8-6.3-1.7-1.8-4.1-2.6-6.5-2.4zm-56.7-64.9c-1.2-1.9-3-3.4-5.3-3.9-2.2-0.5-4.5-0.3-6.5 0.9-2 1.1-3.5 3-4.1 5.2-0.7 2.2-0.4 4.6 0.6 6.5l17.7 30.9-17.5 29.5c-1.2 2-1.6 4.5-1.1 6.8 0.7 2.3 2.1 4.1 4.1 5.3 2 1.2 4.4 1.6 6.7 0.9 2.2-0.5 4.2-1.9 5.4-3.9l20.1-34.1q0.7-0.9 0.9-2.1 0.3-1.1 0.3-2.3 0-1.2-0.3-2.2-0.2-1.2-0.8-2.2z" />
    </svg>
  );
}

export const IconPlus = (p: IconProps) => base(p, <path d="M12 5v14M5 12h14" />);
export const IconSearch = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-3.5-3.5" />
    </>
  ));
export const IconPanel = (p: IconProps) =>
  base(p, (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </>
  ));
export const IconClose = (p: IconProps) => base(p, <path d="M6 6l12 12M18 6L6 18" />);
export const IconSettings = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </>
  ));
export const IconFolder = (p: IconProps) =>
  base(p, <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />);
export const IconChevronRight = (p: IconProps) => base(p, <path d="M9 6l6 6-6 6" />);
export const IconChevronLeft = (p: IconProps) => base(p, <path d="M15 6l-6 6 6 6" />);
export const IconChevronDown = (p: IconProps) => base(p, <path d="M6 9l6 6 6-6" />);
/** 四角星：模型菜单触发器与模型/推理档位项的图标（对齐 ccweb 的 IconSpark）。 */
export const IconSpark = (p: IconProps) =>
  base(p, (
    <path d="M12 3.5c.5 4.2 2.3 6 6.5 6.5-4.2.5-6 2.3-6.5 6.5-.5-4.2-2.3-6-6.5-6.5 4.2-.5 6-2.3 6.5-6.5z" />
  ));
export const IconShield = (p: IconProps) =>
  base(p, (
    <>
      <path d="M12 3.5L19 6v5.4c0 4.3-3 7.2-7 9.1-4-1.9-7-4.8-7-9.1V6z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ));
export const IconEye = (p: IconProps) =>
  base(p, (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.6" />
    </>
  ));
export const IconFile = (p: IconProps) =>
  base(p, (
    <>
      <path d="M6 3.5h7l5 5V20a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 5 20V5a1.5 1.5 0 0 1 1-1.5z" />
      <path d="M13 3.5V9h5" />
    </>
  ));
export const IconFileText = (p: IconProps) =>
  base(p, (
    <>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5M9 13h6M9 17h4" />
    </>
  ));
export const IconImage = (p: IconProps) =>
  base(p, (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.5" />
      <path d="m5 17 5-5 4 4 2-2 3 3" />
    </>
  ));
/** 联网搜索 / 网页抓取：地球（对齐 ccweb 的 IconGlobe）。 */
export const IconGlobe = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.2 2.4 3.3 5.2 3.3 8.5S14.2 18.1 12 20.5C9.8 18.1 8.7 15.3 8.7 12S9.8 5.9 12 3.5z" />
    </>
  ));
/** 内置浏览器：显示器（对齐 ccweb 的 IconMonitor）。 */
export const IconMonitor = (p: IconProps) =>
  base(p, (
    <>
      <rect x="3" y="4" width="18" height="13" rx="2.5" />
      <path d="M8 21h8M12 17v4" />
    </>
  ));
/** Office 工具：扳手（对齐 ccweb 的 IconWrench）。 */
export const IconWrench = (p: IconProps) =>
  base(
    p,
    <path d="M14.7 6.3a4.5 4.5 0 0 0-5.9 5.8L3 17.9V21h3.1l5.8-5.8a4.5 4.5 0 0 0 5.8-5.9l-2.8 2.8-2.8-2.8z" />,
  );
export const IconDots = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </>
  ));
export const IconCpu = (p: IconProps) =>
  base(p, (
    <>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <rect x="9.5" y="9.5" width="5" height="5" />
      <path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />
    </>
  ));
export const IconServer = (p: IconProps) =>
  base(p, (
    <>
      <rect x="3" y="4" width="18" height="6" rx="2" />
      <rect x="3" y="14" width="18" height="6" rx="2" />
      <path d="M7 7h.01M7 17h.01" />
    </>
  ));
export const IconSparkles = (p: IconProps) =>
  base(p, (
    <>
      <path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3z" />
      <path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15z" />
    </>
  ));
export const IconHook = (p: IconProps) =>
  base(p, <path d="M9 4v10a5 5 0 0 0 10 0v-1a2.5 2.5 0 0 0-5 0" />);
export const IconPlug = (p: IconProps) =>
  base(p, (
    <>
      <path d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7zM12 16v5" />
    </>
  ));
export const IconDownload = (p: IconProps) =>
  base(p, <path d="M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />);
export const IconRefresh = (p: IconProps) =>
  base(p, <path d="M20 11a8 8 0 1 0-2 5.3M20 5v6h-6" />);
export const IconCheck = (p: IconProps) => base(p, <path d="M5 12.5l4.5 4.5L19 7" />);
export const IconAlert = (p: IconProps) =>
  base(p, (
    <>
      <path d="M10.3 4.4L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.4a2 2 0 0 0-3.4 0z" />
      <path d="M12 9v4M12 17h.01" />
    </>
  ));
export const IconTrash = (p: IconProps) =>
  base(p, <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />);
export const IconTerminal = (p: IconProps) =>
  base(p, (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M7 9l3 3-3 3M13 15h4" />
    </>
  ));
export const IconGit = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="6" cy="18" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <path d="M6 8.5v7M18 8.5V12a4 4 0 0 1-4 4H8.5" />
    </>
  ));
export const IconLock = (p: IconProps) =>
  base(p, (
    <>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </>
  ));
export const IconInfo = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </>
  ));
/** 加速：仪表盘（与 ccweb 的 IconGauge 同一图形）。 */
export const IconGauge = (p: IconProps) =>
  base(p, (
    <>
      <path d="M4.5 17a8.5 8.5 0 1 1 15 0" />
      <path d="m12 13 3.5-4" />
      <circle cx="12" cy="13" r="1.2" fill="currentColor" stroke="none" />
    </>
  ));
export const IconSliders = (p: IconProps) =>
  base(p, <path d="M4 6h16M4 12h16M4 18h16M9 4v4M15 10v4M7 16v4" />);
export const IconSend = (p: IconProps) =>
  base(p, <path d="M12 19V5m0 0l-6 6m6-6l6 6" />);
export const IconStop = (p: IconProps) =>
  base(p, <rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none" />);
export const IconExternal = (p: IconProps) =>
  base(p, <path d="M14 4h6v6M20 4l-9 9M18 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6" />);
export const IconFolderPlus = (p: IconProps) =>
  base(p, (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
      <path d="M12 10v6M9 13h6" />
    </>
  ));
export const IconChevronUp = (p: IconProps) => base(p, <path d="M6 14.5l6-6 6 6" />);
/** 置顶：图钉（对齐 ccweb 的 IconPin）。 */
export const IconPin = (p: IconProps) =>
  base(p, (
    <>
      <path d="M9 4h6l-1 6 3 3v1H7v-1l3-3-1-6z" />
      <path d="M12 14v6" />
    </>
  ));
/** 归档：带盖的收纳盒（对齐 ccweb 的 IconArchive）。 */
export const IconArchive = (p: IconProps) =>
  base(p, (
    <>
      <rect x="3" y="4" width="18" height="4" rx="1.5" />
      <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4" />
    </>
  ));
/** 全部对话（含已归档）：带回转箭头的表盘（对齐 ccweb 的 IconHistory）。 */
export const IconHistory = (p: IconProps) =>
  base(p, (
    <>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5" />
      <path d="M3.5 4v4.5H8" />
      <path d="M12 8v4.5l3 2" />
    </>
  ));
export const IconClock = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ));
export const IconGitBranch = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="6" cy="5" r="2.2" />
      <circle cx="6" cy="19" r="2.2" />
      <circle cx="18" cy="7" r="2.2" />
      <path d="M6 7.2v9.6M18 9.2c0 3.2-3 4.3-6 4.8" />
    </>
  ));
export const IconPencil = (p: IconProps) =>
  base(p, (
    <>
      <path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z" />
      <path d="m13.5 6.5 3 3" />
    </>
  ));
/** 名称 / 文字排序：一个字母 T（对齐 ccweb 的 IconType）。 */
export const IconType = (p: IconProps) =>
  base(p, <path d="M4 6h16M12 6v13M8 19h8" />);

/** 更多（三点，横排）。 */
export const IconMore = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="5.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
    </>
  ));
export const IconMinus = (p: IconProps) => base(p, <path d="M5 12h14" />);
export const IconCopy = (p: IconProps) =>
  base(p, (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M15 5.5A1.5 1.5 0 0 0 13.5 4H5.5A1.5 1.5 0 0 0 4 5.5v8A1.5 1.5 0 0 0 5.5 15" />
    </>
  ));
export const IconEyeOff = (p: IconProps) =>
  base(p, (
    <>
      <path d="M3 3l18 18" />
      <path d="M10.6 6.2A9.7 9.7 0 0 1 12 6c5 0 9 4.5 9 6 0 .5-.6 1.6-1.6 2.7M6.4 8.1C4.6 9.4 3.5 11 3 12c1 1.5 5 6 9 6 1.3 0 2.6-.3 3.8-.9" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </>
  ));
/** 自动换行（折返箭头）。 */
export const IconWrap = (p: IconProps) =>
  base(p, (
    <>
      <path d="M4 7h12a4 4 0 0 1 0 8H7" />
      <path d="M9 12l-2.5 3L9 18" />
    </>
  ));
/** 提交：一个圆点（与 ccweb 的 IconGitCommit 同形）。 */
export const IconGitCommit = (p: IconProps) =>
  base(p, (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M3 12h5.8M15.2 12H21" />
    </>
  ));
/** 拉取（向下箭头入托盘）。 */
export const IconGitPull = (p: IconProps) =>
  base(p, (
    <>
      <path d="M12 3v11" />
      <path d="M8 10.5l4 4 4-4" />
      <path d="M4 19h16" />
    </>
  ));
/** 推送（向上箭头出托盘）。 */
export const IconGitPush = (p: IconProps) =>
  base(p, (
    <>
      <path d="M12 14V3" />
      <path d="M8 6.5l4-4 4 4" />
      <path d="M4 19h16" />
    </>
  ));
export const IconClear = (p: IconProps) =>
  base(p, (
    <>
      <path d="M4 7h16" />
      <path d="M9 7V4h6v3" />
      <path d="M6 7l1 13h10l1-13" />
    </>
  ));
export const IconPaste = (p: IconProps) =>
  base(p, (
    <>
      <rect x="6" y="4" width="12" height="17" rx="2" />
      <path d="M9 4V2.8h6V4" />
    </>
  ));
/** 对话气泡：模型提问卡的头部图标（对齐 ccweb 的 IconChat）。 */
export const IconChat = (p: IconProps) =>
  base(p, (
    <>
      <path d="M20 12a7.5 7.5 0 0 1-11 6.6L4 20l1.4-4.4A7.5 7.5 0 1 1 20 12z" />
      <path d="M8.5 11h7M8.5 14h4.5" />
    </>
  ));
