import type { ReactNode } from "react";

// 设置页骨架与控件（尺寸口径对齐 ccweb settings/Section.tsx）：
//   - 页头：15px 半粗标题 + 11.5px 说明 + 右侧页级动作，内容列 max-w-2xl；
//   - Section：13px 标题 + 11px 说明；
//   - SettingRow：左标题(13px)/说明(11.5px)，右控件，py-4 底边线分隔；
//   - 控件高 32px（h-8）、圆角 10px。

export function SettingsPage({
  title,
  desc,
  status,
  children,
}: {
  title?: string;
  desc?: ReactNode;
  status?: ReactNode;
  children: ReactNode;
}) {
  const hasHeader = Boolean(title || desc || status);
  return (
    <div className="mx-auto w-full max-w-2xl">
      {hasHeader && (
        <header className="mb-5 flex flex-wrap items-start gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1">
            {title && <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h3>}
            {desc && <p className="mt-1 text-[11.5px] leading-relaxed text-muted">{desc}</p>}
          </div>
          {status && <div className="flex shrink-0 items-center gap-2 pt-0.5">{status}</div>}
        </header>
      )}
      <div className="space-y-6">{children}</div>
    </div>
  );
}

export function Section({
  title,
  desc,
  actions,
  children,
}: {
  title: string;
  desc?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section>
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h4 className="text-[13px] font-medium tracking-[-0.005em] text-ink">{title}</h4>
          {desc && <p className="mt-0.5 text-[11px] leading-relaxed text-muted">{desc}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center">{actions}</div>}
      </div>
      <div className="mt-3">{children}</div>
    </section>
  );
}

export function SettingRow({
  title,
  desc,
  stacked = false,
  children,
}: {
  title: string;
  desc?: ReactNode;
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`flex gap-4 border-b border-line py-4 last:border-b-0 ${
        stacked ? "flex-col" : "items-center"
      }`}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium text-ink">{title}</div>
        {desc && <div className="mt-0.5 text-[11.5px] leading-relaxed text-muted">{desc}</div>}
      </div>
      <div className={stacked ? "min-w-0" : "flex shrink-0 items-center"}>{children}</div>
    </div>
  );
}

export function SettingRows({ children }: { children: ReactNode }) {
  return <div className="mt-1 border-t border-line">{children}</div>;
}

export const SETTINGS_INPUT =
  "rounded-[10px] border border-line-strong bg-canvas px-2.5 py-1.5 text-[12px] text-ink outline-none transition placeholder:text-faint focus:border-brand/60";

/** 出错态覆盖：与 `SETTINGS_INPUT` 一起用，边框换成警示色。 */
export const SETTINGS_INPUT_INVALID = "border-danger/60 focus:border-danger";

/** 步进器（数字 + 上下键）：登录有效期这类离散档位用它，比下拉少一次点击。 */
export function Stepper({
  value,
  min,
  max,
  step,
  onChange,
  decreaseLabel,
  increaseLabel,
  format,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (next: number) => void;
  decreaseLabel: string;
  increaseLabel: string;
  format?: (v: number) => string;
}) {
  return (
    <div className="inline-flex items-center gap-1">
      <button
        type="button"
        aria-label={decreaseLabel}
        disabled={value <= min}
        onClick={() => onChange(Math.max(min, value - step))}
        className="h-8 w-8 rounded-[9px] border border-line-strong bg-canvas text-[13px] text-ink transition hover:bg-panel-strong disabled:cursor-not-allowed disabled:opacity-40"
      >
        −
      </button>
      <span className="w-16 text-center text-[12px] tabular-nums text-ink">
        {format ? format(value) : value}
      </span>
      <button
        type="button"
        aria-label={increaseLabel}
        disabled={value >= max}
        onClick={() => onChange(Math.min(max, value + step))}
        className="h-8 w-8 rounded-[9px] border border-line-strong bg-canvas text-[13px] text-ink transition hover:bg-panel-strong disabled:cursor-not-allowed disabled:opacity-40"
      >
        +
      </button>
    </div>
  );
}

export function StatusPill({
  tone,
  icon,
  children,
}: {
  tone: "ok" | "warn" | "muted" | "brand";
  icon?: ReactNode;
  children: ReactNode;
}) {
  const cls =
    tone === "ok"
      ? "bg-ok/10 text-ok"
      : tone === "warn"
        ? "bg-warn/10 text-warn"
        : tone === "brand"
          ? "bg-brand-soft text-brand"
          : "border border-line text-muted";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] ${cls}`}>
      {icon}
      {children}
    </span>
  );
}
