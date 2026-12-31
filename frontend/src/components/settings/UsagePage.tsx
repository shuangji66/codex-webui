// 「用量」页（整页视图）：区间选择 + 总量卡片 + 每日柱状图 + 按模型明细。
//
// # 数据从哪来
//
// 全部来自后端 `GET /api/usage`，它读的是 `internal/usagestat` 的账本（定时扫
// codex rollout 累计出来的）。**这一页不做任何本地累计**：口径（输入侧含缓存、
// 按 response_id 去重）已经在后端实现过一遍，前端再算一份必然漂移。
//
// # 时间区间
//
// 预设区间是**自然日**（见 lib/usageRange 的 RANGE_DAYS），起止时刻在这里算成
// 绝对毫秒再发给后端——后端不知道浏览器在哪个时区，也不该猜。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatCacheHit, formatTokens } from "../../lib/usage";
import {
  RANGE_LABELS,
  formatScale,
  groupHoursByLocalDay,
  niceCeil,
  parseLocalInput,
  pickAxisTickIndices,
  rangeWindow,
  toLocalInput,
  type RangeWindow,
  type UsageRange,
} from "../../lib/usageRange";
import { inputOf, totalOf, usageCacheHit, useUsageStore, type UsageTotals } from "../../store/useUsageStore";
import { Button } from "../common/Button";
import { IconRefresh } from "../common/Icons";

/** 一张大数字卡片（hint 说明口径，避免看错「含不含缓存」）。 */
function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "muted" }) {
  return (
    <div className="min-w-0 rounded-xl border border-line bg-panel/40 p-3.5">
      <div className="text-[11.5px] text-muted">{label}</div>
      <div
        className={`mt-1.5 truncate text-[26px] font-semibold leading-tight tabular-nums ${
          tone === "muted" ? "text-muted" : "text-ink"
        }`}
      >
        {value}
      </div>
      {hint && <div className="mt-1.5 text-[11px] leading-relaxed text-faint">{hint}</div>}
    </div>
  );
}

/** 一日的「上下对开」柱：中间一条水平时间轴，轴上方是输入、下方是输出。 */
function MirrorBars({
  input,
  output,
  maxIn,
  maxOut,
  onEnter,
  onLeave,
}: {
  input: number;
  output: number;
  maxIn: number;
  maxOut: number;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const pct = (v: number, max: number) => (max > 0 && v > 0 ? Math.max(2, (v / max) * 100) : 0);
  const hoverProps = { onPointerEnter: onEnter, onPointerLeave: onLeave };
  return (
    <div className="pointer-events-none flex h-full w-full flex-col">
      <div className="flex min-h-0 flex-1 items-end">
        <div
          {...hoverProps}
          className="pointer-events-auto w-full rounded-t-[2px] bg-brand"
          style={{ height: `${pct(input, maxIn)}%` }}
        />
      </div>
      <div className="my-[1px] h-px w-full shrink-0 bg-line-strong" />
      <div className="flex min-h-0 flex-1 items-start">
        <div
          {...hoverProps}
          className="pointer-events-auto w-full rounded-b-[2px] bg-brand/35"
          style={{ height: `${pct(output, maxOut)}%` }}
        />
      </div>
    </div>
  );
}

/** 纵轴：左侧一列刻度，中间一条 0 线，上输入、下输出。 */
function AxisColumn({ topIn, topOut }: { topIn: number; topOut: number }) {
  const label = (text: string, style: { top?: string; bottom?: string }) => (
    <span className="absolute right-1 -translate-y-1/2 leading-none" style={style}>
      {text}
    </span>
  );
  return (
    <div className="relative w-11 shrink-0 text-[10px] tabular-nums text-faint">
      <div className="absolute inset-x-0 top-0 h-1/2">
        <span className="absolute right-1 top-0 text-[10px] leading-none tabular-nums">{formatScale(topIn)}</span>
        {label(formatScale(topIn / 2), { top: "50%" })}
      </div>
      <div className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
      <div className="absolute inset-x-0 top-1/2 h-1/2">
        {label(formatScale(topOut / 2), { top: "50%" })}
        {label(formatScale(topOut), { top: "100%" })}
      </div>
    </div>
  );
}

const BAR_GAP_PX = 6;
const BAR_MIN_PX = 10;

/** 每日用量柱图 + 横轴日期（放在同一个滚动容器里，由浏览器原生一起滚动）。 */
function DailyChart({
  days,
  maxIn,
  maxOut,
}: {
  days: { day: string; input: number; output: number }[];
  maxIn: number;
  maxOut: number;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const [clientWidth, setClientWidth] = useState(0);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () => setClientWidth(el.clientWidth);
    sync();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(sync);
      ro.observe(el);
    }
    return () => ro?.disconnect();
  }, [days.length]);

  const minTrackWidth = days.length * BAR_MIN_PX + Math.max(0, days.length - 1) * BAR_GAP_PX;
  const trackWidth = Math.max(minTrackWidth, clientWidth);
  const colPitch =
    days.length > 0
      ? (trackWidth - (days.length - 1) * BAR_GAP_PX) / days.length + BAR_GAP_PX
      : BAR_MIN_PX + BAR_GAP_PX;
  const ticks = pickAxisTickIndices(days.length, clientWidth);

  return (
    <div className="relative flex items-start gap-2">
      <div className="shrink-0">
        <div className="flex h-64">
          <AxisColumn topIn={maxIn} topOut={maxOut} />
        </div>
        <div className="mt-1 h-4" />
      </div>
      <div ref={scrollerRef} className="thin-scroll min-w-0 flex-1 overflow-x-auto overscroll-x-contain">
        <div style={{ width: trackWidth, minWidth: "100%" }}>
          <div className="flex h-64 items-stretch gap-1.5">
            {days.map((d, i) => (
              <div key={d.day} className="flex h-full min-w-[10px] flex-1 flex-col justify-end">
                <MirrorBars
                  input={d.input}
                  output={d.output}
                  maxIn={maxIn}
                  maxOut={maxOut}
                  onEnter={() => setHoverDay(i)}
                  onLeave={() => setHoverDay((cur) => (cur === i ? null : cur))}
                />
              </div>
            ))}
          </div>
          <div className="relative mt-1 h-4 text-[10.5px] text-faint" data-testid="usage-x-axis-track">
            {ticks.map((i) => (
              <span
                key={days[i]!.day}
                className="absolute top-0 whitespace-nowrap tabular-nums"
                style={
                  i === 0
                    ? { left: 0 }
                    : i === days.length - 1
                      ? { right: 0 }
                      : { left: i * colPitch + (colPitch - BAR_GAP_PX) / 2, transform: "translateX(-50%)" }
                }
              >
                {days[i]!.day.slice(5)}
              </span>
            ))}
          </div>
        </div>
      </div>
      {hoverDay !== null && days[hoverDay] && (
        <div
          className="pointer-events-none absolute top-1/2 z-20 -translate-y-1/2 whitespace-nowrap rounded-md bg-ink px-2 py-1.5 text-[10.5px] leading-snug text-canvas shadow-soft"
          style={{
            left: `calc(52px + (100% - 52px) * ${(hoverDay + 0.5) / Math.max(1, days.length)})`,
            transform: "translate(-50%, -50%)",
          }}
        >
          <div className="font-medium">{days[hoverDay]!.day}</div>
          <div className="tabular-nums">输入 {formatTokens(days[hoverDay]!.input)}</div>
          <div className="tabular-nums">输出 {formatTokens(days[hoverDay]!.output)}</div>
        </div>
      )}
    </div>
  );
}

/** 按模型的明细行：模型名 · 输入 · 输出 · 缓存命中 · 请求数。 */
function ModelRow({ model, usage, share }: { model: string; usage: UsageTotals; share: number }) {
  const hit = usageCacheHit(usage);
  return (
    <div className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0">
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] text-ink">{model || "未标注"}</div>
        <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-line/60">
          <div className="h-full rounded-full bg-brand/60" style={{ width: `${Math.min(100, share * 100)}%` }} />
        </div>
      </div>
      <div className="shrink-0 text-right text-[11.5px] tabular-nums text-ink-2">
        {formatTokens(inputOf(usage))}
        <span className="text-faint"> / </span>
        {formatTokens(usage.out)}
      </div>
      <div className="w-14 shrink-0 text-right text-[11.5px] tabular-nums text-faint">
        {hit === undefined ? "—" : formatCacheHit(hit)}
      </div>
      <div className="w-16 shrink-0 text-right text-[11.5px] tabular-nums text-faint">
        {formatTokens(usage.req)}
      </div>
    </div>
  );
}

/** 日期时间输入（datetime-local，本地墙上时间）。 */
function DateTimeInput({
  value,
  onChange,
  ariaLabel,
}: {
  value: string;
  onChange: (v: string) => void;
  ariaLabel: string;
}) {
  return (
    <input
      type="datetime-local"
      value={value}
      aria-label={ariaLabel}
      onChange={(e) => onChange(e.target.value)}
      className="h-8 rounded-[9px] border border-line-strong bg-canvas px-2 text-[11.5px] text-ink outline-none focus:border-brand"
    />
  );
}

export function UsagePage() {
  const data = useUsageStore((s) => s.data);
  const settings = useUsageStore((s) => s.settings);
  const loading = useUsageStore((s) => s.loading);
  const error = useUsageStore((s) => s.error);
  const load = useUsageStore((s) => s.load);
  const loadSettings = useUsageStore((s) => s.loadSettings);
  const setEnabled = useUsageStore((s) => s.setEnabled);
  const rescan = useUsageStore((s) => s.rescan);
  const waitForScan = useUsageStore((s) => s.waitForScan);

  const [range, setRange] = useState<UsageRange>("7d");
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(rangeWindow("3d", Date.now()).from));
  const [customTo, setCustomTo] = useState(() => toLocalInput(Date.now()));

  const window: RangeWindow = useMemo(() => {
    if (range === "custom") {
      const from = parseLocalInput(customFrom);
      const to = parseLocalInput(customTo);
      if (from !== undefined && to !== undefined && to > from) return { from, to };
      return rangeWindow("7d", Date.now());
    }
    return rangeWindow(range, Date.now(), data?.earliest);
  }, [range, customFrom, customTo, data?.earliest]);

  const { from, to } = window;
  useEffect(() => {
    void load({ from, to, groupHour: true });
  }, [from, to, load]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const refresh = useCallback(() => {
    void load({ from, to, groupHour: true });
  }, [load, from, to]);

  const enabled = settings?.enabled ?? false;

  /** 顶栏「刷新」：先让后端扫一轮，等它跑完，再重查用量。 */
  const onRefresh = useCallback(async () => {
    if (!enabled) {
      refresh();
      return;
    }
    await rescan();
    await waitForScan();
    refresh();
  }, [enabled, refresh, rescan, waitForScan]);

  /** 开启统计：打开开关 → 后台会立刻扫一轮 → 等它跑完 → 重查。 */
  const onEnable = useCallback(async () => {
    if (!(await setEnabled(true))) return;
    await waitForScan();
    refresh();
  }, [setEnabled, waitForScan, refresh]);

  const total = data?.total;
  const input = inputOf(total);
  const output = total?.out ?? 0;
  const grand = totalOf(total);
  const hit = total ? usageCacheHit(total) : undefined;
  const requests = total?.req ?? 0;
  const models = data?.models ?? [];
  const days = useMemo(() => groupHoursByLocalDay(data?.hours ?? []), [data?.hours]);
  const maxIn = useMemo(() => niceCeil(days.reduce((m, d) => Math.max(m, d.input), 0)), [days]);
  const maxOut = useMemo(() => niceCeil(days.reduce((m, d) => Math.max(m, d.output), 0)), [days]);
  const modelTotal = useMemo(() => models.reduce((s, m) => s + totalOf(m.usage), 0), [models]);

  const scannedAt = data?.scan?.at ? new Date(data.scan.at) : undefined;
  const hasData = grand > 0 || models.length > 0;

  return (
    <div className="mx-auto w-full max-w-3xl">
      <header className="mb-5 flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">用量</h3>
          <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
            统计 codex 的 rollout 里每一条请求的 token（按 UTC 小时 × 模型累计）。
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-0.5">
          {scannedAt && (
            <span className="hidden shrink-0 text-[11px] text-faint sm:inline">
              上次统计 {scannedAt.toLocaleTimeString(undefined, { hour12: false })}
            </span>
          )}
          {settings && (
            <Button size="sm" variant={enabled ? "secondary" : "primary"} onClick={() => void (enabled ? setEnabled(false) : onEnable())}>
              {enabled ? "关闭统计" : "开启统计"}
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => void onRefresh()} disabled={loading}>
            <IconRefresh size={13} />
            刷新
          </Button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1">
          {RANGE_LABELS.map((r) => (
            <button
              key={r.value}
              type="button"
              onClick={() => setRange(r.value)}
              className={`rounded-lg px-2.5 py-1.5 text-[12px] transition ${
                range === r.value ? "bg-panel-strong font-medium text-ink" : "text-muted hover:bg-panel/60 hover:text-ink"
              }`}
            >
              {r.zh}
            </button>
          ))}
        </div>
        {range === "custom" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <DateTimeInput value={customFrom} onChange={setCustomFrom} ariaLabel="开始时间" />
            <span className="text-[12px] text-faint">→</span>
            <DateTimeInput value={customTo} onChange={setCustomTo} ariaLabel="结束时间" />
          </div>
        )}
      </div>

      {settings && !enabled && (
        <div className="mt-3 rounded-xl border border-line bg-panel/60 px-3.5 py-2.5 text-[12px] text-muted">
          还没有开启用量统计，开启后会定期扫描本机 codex 的 rollout 记录。
        </div>
      )}
      {error && (
        <div className="mt-3 rounded-xl border border-danger/30 bg-danger/5 px-3.5 py-2.5 text-[12px] text-danger">
          {error}
        </div>
      )}

      <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        <Stat
          label="输入 + 输出"
          value={hasData ? formatTokens(grand) : "—"}
          hint={
            hasData
              ? [
                  `${formatTokens(input)} 输入 / ${formatTokens(output)} 输出`,
                  total?.think ? `思考 ${formatTokens(total.think)}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : undefined
          }
        />
        <Stat label="请求数" value={hasData ? formatTokens(requests) : "—"} hint="按 response_id 去重" />
        <Stat
          label="缓存命中率"
          value={hit === undefined ? "—" : formatCacheHit(hit)}
          hint={total ? `${formatTokens(total.cr)} 命中 / ${formatTokens(input)} 输入` : undefined}
          tone={hit === undefined ? "muted" : undefined}
        />
      </div>

      <section className="mt-3 rounded-xl border border-line">
        <header className="flex items-center justify-between border-b border-line px-3 py-2.5">
          <h2 className="text-[12.5px] font-semibold text-ink">每日用量</h2>
          <div className="flex items-center gap-2 text-[10.5px] text-faint">
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-brand" />
              输入
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="h-2 w-2 rounded-sm bg-brand/35" />
              输出
            </span>
          </div>
        </header>
        <div className="px-3 pb-2.5 pt-3">
          {days.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-faint">
              {loading ? "正在加载…" : "这个区间没有用量"}
            </div>
          ) : (
            <DailyChart days={days} maxIn={maxIn} maxOut={maxOut} />
          )}
        </div>
      </section>

      <section className="mt-3 rounded-xl border border-line">
        <header className="flex items-center justify-between border-b border-line px-3 py-2.5">
          <h2 className="text-[12.5px] font-semibold text-ink">按模型</h2>
          <div className="flex gap-3 text-[10.5px] text-faint">
            <span className="w-16 text-right">输入 / 输出</span>
            <span className="w-14 text-right">缓存命中</span>
            <span className="w-16 text-right">请求数</span>
          </div>
        </header>
        {models.length === 0 ? (
          <div className="py-8 text-center text-[12px] text-faint">这个区间没有用量</div>
        ) : (
          <div>
            {models.map((m) => (
              <ModelRow key={m.model} model={m.model} usage={m.usage} share={modelTotal > 0 ? totalOf(m.usage) / modelTotal : 0} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
