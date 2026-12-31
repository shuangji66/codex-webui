// 用量展示的格式化与派生：**纯函数**，口径唯一。
//
// 口径（与后端 `thread/tokenusage.go`、`internal/usagestat` 一致）：
//   - 上下文占用 = 最近一次请求的输入侧（`last.inputTokens`；codex 的 input 已含
//     cached 与 cacheWrite，**不是**三者相加）。压缩后 codex 只报 totalTokens，
//     后端已折算进 `contextTokens`，前端不再算；
//   - 缓存命中率 = `cacheHitRate`（后端算的 cached / inputTokens）；
//   - 会话累计 = `total.totalTokens`（codex 自己的累计值）；
//   - 未命中缓存 = `last.inputTokens - last.cachedInputTokens - last.cacheWriteInputTokens`。
//
// 这些数都来自 `thread/tokenUsage/updated` 的已结算请求（后端归约、Snapshot 下发），
// 前端只负责格式化——再算一遍必然和后端漂移。

import type { TokenUsage, TokenUsageBreakdown } from "../transport/types";

/** 2 的幂次窗口的整齐写法：`1048576` → `1M`、`262144` → `256K`（与 ccweb 同口径）。 */
export function binaryTokenText(n: number): string | undefined {
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) return undefined;
  // 1000 制除得整 → 本来就是十进制整齐值，优先按十进制（256000 → 256K，不是 250K）。
  if (n % 1_000 === 0) return undefined;
  if (n >= 1024 * 1024 && n % (1024 * 1024) === 0) {
    const m = n / (1024 * 1024);
    if (m < 1000) return `${m}M`;
  }
  if (n >= 1024 && n % 1024 === 0) {
    const k = n / 1024;
    if (k < 1000) return `${k}K`;
  }
  return undefined;
}

/**
 * 12.4K / 1.2M / 1.2B 这种紧凑写法。
 *
 * 先看是不是 2 的幂次整齐值（1024 制），否则按 1000 进位——token 计数本来就是
 * 十进制（厂商说的「1M 上下文」= 1,000,000 token）。
 */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  const binary = binaryTokenText(n);
  if (binary) return binary;
  if (n < 1_000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
}

/**
 * 缓存命中率的显示文案：≥99% 保留一位小数，否则取整。
 *
 * 高命中率区间整数没有分辨力（99.2% 与 99.9% 都显示成 99%/100%），低区间小数
 * 只是噪音。正好 100% 写 100%，不写 100.0%。
 */
export function formatCacheHit(rate: number): string {
  const pct = rate * 100;
  if (pct < 99) return `${Math.round(pct)}%`;
  const one = pct.toFixed(1);
  return one === "100.0" ? "100%" : `${one}%`;
}

/** 上下文占窗口的百分比（0..100 的整数）；缺窗口或窗口为 0 时返回 undefined。 */
export function contextPercent(context: number, window: number | undefined | null): number | undefined {
  if (!window || window <= 0 || context <= 0) return undefined;
  return Math.min(100, Math.round((context / window) * 100));
}

/** 未命中缓存的输入侧 = input - cached - cacheWrite（夹到 0，防上游报数不齐）。 */
export function uncachedInput(b: TokenUsageBreakdown | undefined): number {
  if (!b) return 0;
  return Math.max(0, (b.inputTokens ?? 0) - (b.cachedInputTokens ?? 0) - (b.cacheWriteInputTokens ?? 0));
}

/** 会话累计（输入侧 + 输出），取 codex 的 total。 */
export function sessionTotal(u: TokenUsage | undefined): number {
  return u?.total?.totalTokens ?? 0;
}

/**
 * 整会话生成速度（tok/s）：decodeTokens ÷ decodeMs（口径对齐 dsh 的 sessionStats）。
 *
 * 分母只算 decode（首 token → 消息完成），不含首字延迟——所以它不是「墙钟速度」，
 * 而是模型实际吐字速度。数据来自 host 侧量到的 `sessionStats`（落在会话记录里，
 * 重启 / 换设备都还在）；没有样本时返回 undefined（不显示 0）。
 */
export function throughput(s: { decodeMs?: number; decodeTokens?: number } | undefined): number | undefined {
  if (!s?.decodeMs || s.decodeMs <= 0 || !s.decodeTokens || s.decodeTokens <= 0) return undefined;
  return s.decodeTokens / (s.decodeMs / 1000);
}

/** 速度的显示文本：≥10 取整，<10 留一位小数（对齐 dsh / ccweb）。 */
export function formatSpeed(tps: number): string {
  const clamped = Number.isFinite(tps) ? Math.max(0, tps) : 0;
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
}

/**
 * 本轮 / 会话的「N 轮 · N 次工具 · N 条事件」。
 *
 * 工具数 = 非正文/非用户的过程项（`isProcessItem` 那个集合）；事件数 = item 总数。
 * 只数已加载的 turns（与 ccweb 同口径：这两个数是「这一页里有什么」的性质）。
 */
export function formatCounts(turns: number, tools: number, events: number): string {
  const parts: string[] = [];
  if (turns > 0) parts.push(`${turns} 轮`);
  if (tools > 0) parts.push(`${tools} 次工具`);
  if (events > 0) parts.push(`${events} 条事件`);
  return parts.join(" · ");
}
