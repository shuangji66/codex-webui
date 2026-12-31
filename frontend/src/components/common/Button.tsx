import type { ButtonHTMLAttributes, ReactNode } from "react";

// 统一按钮（对齐 ccweb common/Button 规格：sm = 高 28px、11.5px；md = 高 32px、12px；圆角 9px）。
export function Button({
  variant = "secondary",
  size = "md",
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  children?: ReactNode;
}) {
  const sizes = {
    sm: "h-7 px-2.5 text-[11.5px] rounded-[8px]",
    md: "h-8 px-3 text-[12px] rounded-[9px]",
  };
  const variants = {
    primary: "bg-brand text-on-brand hover:bg-brand-hover disabled:opacity-40",
    secondary:
      "border border-line-strong bg-canvas text-ink hover:bg-panel-strong disabled:opacity-40",
    ghost: "text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40",
    danger: "border border-danger/40 text-danger hover:bg-danger/10 disabled:opacity-40",
  };
  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex items-center justify-center gap-1.5 font-medium transition-colors disabled:cursor-not-allowed ${sizes[size]} ${variants[variant]} ${className}`}
    >
      {children}
    </button>
  );
}
