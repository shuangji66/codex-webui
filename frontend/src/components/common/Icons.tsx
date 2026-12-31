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

/** 品牌 Mark：陶土色圆角方框 + 白色 >_ 终端符号（codex 命令行意象）。 */
export function BrandMark({ size = 25, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect x="1" y="1" width="30" height="30" rx="8" fill="#d97757" />
      <path
        d="M9 11.5l5 4.5-5 4.5M16.5 20.5H23"
        fill="none"
        stroke="#fff"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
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
