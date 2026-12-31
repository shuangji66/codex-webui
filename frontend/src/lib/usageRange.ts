// 用量页的区间与数字格式化：**纯函数**，所有时间换算出这一处（对齐 ccweb 的 lib/usageRange）。
//
// 一条总原则：后端账本按 **UTC 整点** 存（`internal/usagestat` 的 TimeBucket），
// 而界面上的「今日 / 近 3 天 / 近 7 天 / 近 30 天」是**浏览器所在时区的自然日**。
// 所以「今天 00:00」这个时刻只能在这里算——后端不知道用户在哪个时区，也不该猜。

export type UsageRange = "today" | "3d" | "7d" | "30d" | "all" | "custom";

/**
 * `today` / `3d` / `7d` / `30d` 的语义是**自然日**，不是「最近 N×24 小时」。
 */
export const RANGE_DAYS: Record<Exclude<UsageRange, "custom" | "all">, number> = {
  today: 1,
  "3d": 3,
  "7d": 7,
  "30d": 30,
};

/** 后端允许的最长查询区间（天），与 gateway/usage_api.go 的 400 天一致。 */
export const MAX_RANGE_DAYS = 400;

/** 一个查询区间：半开区间 [from, to)，单位毫秒。 */
export interface RangeWindow {
  from: number;
  to: number;
}

/** 把某个时刻所在自然日的 0 点算出来（本地时区，按年月日重新构造，避开夏令时）。 */
export function startOfLocalDay(at: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 往某个本地日加 n 天（按日历加，不是加 86400000 毫秒）。 */
export function addLocalDays(at: number, n: number): number {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/**
 * 把预设区间折成 [from, to) 绝对时刻。
 *
 * `all` 用 `earliest`（账本里最早那一天）：不知道最早是哪天时退回 30 天，免得
 * 把 1970 到今天当成查询区间（那会被后端按「最长 400 天」拒掉）。
 */
export function rangeWindow(range: UsageRange, now: number, earliest?: string): RangeWindow {
  if (range === "custom") {
    return { from: startOfLocalDay(now), to: addLocalDays(startOfLocalDay(now), 1) };
  }
  if (range === "all") {
    const start = earliestDayToLocalMs(earliest) ?? addLocalDays(startOfLocalDay(now), -30);
    // 左端夹到后端的区间上限之内（否则「全部」会直接 400）。
    const floor = addLocalDays(startOfLocalDay(now), -(MAX_RANGE_DAYS - 1));
    return { from: Math.max(start, floor), to: now };
  }
  const days = RANGE_DAYS[range];
  const todayStart = startOfLocalDay(now);
  return { from: addLocalDays(todayStart, -(days - 1)), to: now };
}

/** 后端给的 `earliest`（`20060102`，UTC 日）→ 本地时刻。 */
export function earliestDayToLocalMs(earliest: string | undefined): number | undefined {
  if (!earliest || !/^\d{8}$/.test(earliest)) return undefined;
  const y = Number(earliest.slice(0, 4));
  const m = Number(earliest.slice(4, 6));
  const d = Number(earliest.slice(6, 8));
  const utc = Date.UTC(y, m - 1, d);
  return Number.isFinite(utc) ? utc : undefined;
}

/** `datetime-local` 输入值（本地墙上时间）→ 绝对毫秒；解析不出来返回 undefined。 */
export function parseLocalInput(value: string): number | undefined {
  if (!value) return undefined;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

/** 绝对毫秒 → `datetime-local` 输入值（本地墙上时间，精确到分钟）。 */
export function toLocalInput(ms: number): string {
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 预设区间的中文标签（与界面顺序一致）。 */
export const RANGE_LABELS: { value: UsageRange; zh: string }[] = [
  { value: "today", zh: "今日" },
  { value: "3d", zh: "3 天" },
  { value: "7d", zh: "7 天" },
  { value: "30d", zh: "30 天" },
  { value: "all", zh: "全部" },
  { value: "custom", zh: "自定义" },
];

/** 图表刻度用的数字写法：**保留一位小数**（与 formatTokens 的取舍不同）。 */
export function formatScale(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const units: [number, string][] = [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, suffix] of units) {
    if (n >= size) {
      const v = n / size;
      const text = Number.isInteger(v) ? String(v) : v.toFixed(1);
      return `${text}${suffix}`;
    }
  }
  return String(Math.round(n));
}

/**
 * 按**本地时区**把小时键（`20260101T02`，UTC）切成日桶。
 *
 * 后端给的是 UTC 小时字符串，直接按字符串前 8 位分组会得到 UTC 日——东八区用户
 * 看到的「今日」会从早上 8 点开始。这里按小时还原成时刻再取本地日期。
 */
export function groupHoursByLocalDay(
  hours: { hour: string; model?: string; usage: { in: number; cr: number; cw: number; out: number; think?: number; req: number } }[],
): { day: string; input: number; output: number; total: number }[] {
  const byDay = new Map<string, { input: number; output: number }>();
  for (const h of hours) {
    const at = utcHourToMs(h.hour);
    if (at === undefined) continue;
    const key = localDayKey(at);
    const cur = byDay.get(key) ?? { input: 0, output: 0 };
    cur.input += h.usage.in + h.usage.cr + h.usage.cw;
    cur.output += h.usage.out;
    byDay.set(key, cur);
  }
  return [...byDay.entries()]
    .map(([day, v]) => ({ day, ...v, total: v.input + v.output }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

/** 后端的小时键（`20260101T02`）→ 毫秒（UTC 整点）。 */
export function utcHourToMs(key: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})T?(\d{2})$/.exec(key);
  if (!m) return undefined;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]));
  return Number.isFinite(ms) ? ms : undefined;
}

/** 本地日键 `2026-03-01`。 */
export function localDayKey(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 把最大值抬到一个好看的刻度顶点（1 / 1.2 / 1.5 / 2 / 2.5 / 3 / 4 / 5 / 6 / 8 十档）。 */
export function niceCeil(v: number): number {
  if (!(v > 0)) return 0;
  const exp = Math.floor(Math.log10(v));
  const base = Math.pow(10, exp);
  const frac = v / base;
  const steps = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const step = steps.find((s) => frac <= s * (1 + 1e-9)) ?? 10;
  return step * base;
}

/** 挑横轴上要标日期的下标（均匀铺满整段，含首尾）。 */
export function pickAxisTickIndices(count: number, viewportWidth: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const width = viewportWidth > 0 ? viewportWidth : 320;
  const maxLabels = Math.max(2, Math.min(count, Math.min(12, Math.floor(width / 56))));
  if (maxLabels === 2) return [0, count - 1];
  const ticks: number[] = [];
  for (let k = 0; k < maxLabels; k++) {
    const idx = Math.round((k * (count - 1)) / (maxLabels - 1));
    if (ticks[ticks.length - 1] !== idx) ticks.push(idx);
  }
  return ticks;
}
