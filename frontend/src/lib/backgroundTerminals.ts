// 后台终端（codex unified exec 会话）的前端模型。
//
// codex 的模型跑命令走 exec_command：超时后命令转入后台，模型之后用 write_stdin
// 继续轮询 / 输入。协议层（实验性）给了三个方法：
//
//   - thread/backgroundTerminals/list      → {data: [ThreadBackgroundTerminal]}
//   - thread/backgroundTerminals/terminate → 终止一个（按 processId）
//   - thread/backgroundTerminals/clean     → 全部终止
//
// 网关把它们暴露成 /api/thread/{id}/background[/terminate|/clean]。
// **没有推送通知**：列表只能在打开面板时拉 + 定时刷新（与 ccweb 的后台操作一样）。

import { apiGet, apiPost } from "./api";

export interface BackgroundTerminal {
  /** 协议里的 processId（write_stdin 的会话 id）。 */
  processId: string;
  /** 对应的 commandExecution item id。 */
  itemId: string;
  command: string;
  cwd: string;
  osPid?: number;
  cpuPercent?: number;
  rssKb?: number;
}

interface ListResp {
  data?: BackgroundTerminal[];
  nextCursor?: string | null;
}

export async function listBackgroundTerminals(threadId: string): Promise<BackgroundTerminal[]> {
  const res = await apiGet<ListResp>(`/api/thread/${encodeURIComponent(threadId)}/background`);
  return res.data ?? [];
}

export async function terminateBackgroundTerminal(threadId: string, processId: string): Promise<void> {
  await apiPost(`/api/thread/${encodeURIComponent(threadId)}/background/terminate`, { processId });
}

export async function cleanBackgroundTerminals(threadId: string): Promise<void> {
  await apiPost(`/api/thread/${encodeURIComponent(threadId)}/background/clean`);
}

/** 毫秒 → 「1 分 20 秒」/「8 秒」（命令耗时与运行时间共用）。 */
export function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total} 秒`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}

/** 内存（KB）→ 「1.2 MB」。 */
export function formatKB(kb: number): string {
  if (!Number.isFinite(kb) || kb < 0) return "";
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * 一条后台终端的一行摘要：命令首行（过长截断）。
 * 空命令（协议偶尔缺）回落到 processId。
 */
export function terminalSummary(t: BackgroundTerminal): string {
  const line = (t.command || "").split("\n").find((l) => l.trim()) ?? "";
  return line.trim() || t.processId;
}
