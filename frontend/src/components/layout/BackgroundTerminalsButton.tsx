// 页头的「后台命令 N」入口：列出当前会话还在跑的后台终端，可看详情、可终止。
//
// 数据来自 /api/thread/{id}/background（thread/backgroundTerminals/list）——
// 协议没有推送通知，所以菜单开着时按固定间隔刷新（关掉即停，不留空转的定时器）。
//
// 与 ccweb 的「后台操作」入口同构（TopBar 里的第二个 Menu），差别在数据来源：
// ccweb 从消息流 + liveTasks 推导（claude 没有后台任务 API），这里直接问 codex。
// codex 的 ThreadBackgroundTerminal 每条都带 processId，所以「终止」永远有目标，
// 不像 ccweb 还要判「taskId 为空就不给按钮」。

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cleanBackgroundTerminals,
  formatKB,
  listBackgroundTerminals,
  terminateBackgroundTerminal,
  terminalSummary,
  type BackgroundTerminal,
} from "../../lib/backgroundTerminals";
import { Menu, type MenuItem } from "../common/Menu";
import { StateDot } from "../common/StateDot";
import { IconTerminal } from "../common/Icons";

/** 菜单开着时的刷新间隔：后台列表没有推送，只能轮询。 */
const REFRESH_MS = 2500;

export function BackgroundTerminalsButton({ threadId }: { threadId: string | null }) {
  const [items, setItems] = useState<BackgroundTerminal[]>([]);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  // 拉取失败（app-server 未启动等）不刷屏：只在菜单里显示一行。
  const [err, setErr] = useState("");
  const ticket = useRef(0);

  const load = useCallback(async () => {
    if (!threadId) {
      setItems([]);
      return;
    }
    const mine = ++ticket.current;
    try {
      const list = await listBackgroundTerminals(threadId);
      if (mine !== ticket.current) return;
      setItems(list);
      setErr("");
    } catch (e) {
      if (mine !== ticket.current) return;
      setErr((e as Error).message);
    }
  }, [threadId]);

  // 换会话立刻拉一次（否则切过来看不到新会话的后台命令）。
  useEffect(() => {
    setExpanded(null);
    setErr("");
    void load();
    return () => {
      ticket.current += 1;
    };
  }, [load]);

  // 菜单开着时定时刷新（关掉即停）。
  useEffect(() => {
    if (anchor === null) return;
    const poll = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(poll);
  }, [anchor, load]);

  const stop = useCallback(
    async (processId: string) => {
      if (!threadId) return;
      try {
        await terminateBackgroundTerminal(threadId, processId);
        setErr("");
      } catch (e) {
        setErr((e as Error).message);
      }
      // 无论成功失败都重拉一次：列表是权威（成功=消失，失败=还在）。
      void load();
    },
    [threadId, load],
  );

  const stopAll = useCallback(async () => {
    if (!threadId) return;
    try {
      await cleanBackgroundTerminals(threadId);
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    }
    void load();
  }, [threadId, load]);

  const menuItems: MenuItem[] = useMemo(() => {
    const rows: MenuItem[] = items.map((t) => ({
      id: t.processId,
      label: terminalSummary(t),
      // 这个列表里只有还在跑的后台命令：转圈是「进行中」的统一视觉语言。
      icon: <StateDot state="ongoing" size={11} />,
      hint: t.osPid ? `pid ${t.osPid}` : undefined,
      keepOpen: true,
      expanded: expanded === t.processId,
      detail: (
        <div className="space-y-1.5">
          <div className="flex items-baseline gap-2">
            <span className="text-faint">进程</span>
            <span className="ml-auto font-mono">{t.processId}</span>
          </div>
          {t.osPid !== undefined && (
            <div className="flex items-baseline gap-2">
              <span className="text-faint">系统 PID</span>
              <span className="ml-auto font-mono">{t.osPid}</span>
            </div>
          )}
          {t.cwd && (
            <div className="flex items-baseline gap-2">
              <span className="text-faint">目录</span>
              <span className="ml-auto truncate font-mono" title={t.cwd}>
                {t.cwd}
              </span>
            </div>
          )}
          {(t.cpuPercent !== undefined || t.rssKb !== undefined) && (
            <div className="flex items-baseline gap-2">
              <span className="text-faint">占用</span>
              <span className="ml-auto font-mono">
                {t.cpuPercent !== undefined ? `${t.cpuPercent.toFixed(1)}%` : ""}
                {t.cpuPercent !== undefined && t.rssKb !== undefined ? " · " : ""}
                {t.rssKb !== undefined ? formatKB(t.rssKb) : ""}
              </span>
            </div>
          )}
          {t.command && (
            <div>
              <p className="mb-0.5 text-faint">命令</p>
              <pre className="thin-scroll max-h-28 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md bg-cmd px-2 py-1.5 font-mono text-[10.5px] leading-relaxed text-cmd-ink">
                {t.command}
              </pre>
            </div>
          )}
        </div>
      ),
      trailing: {
        label: "终止",
        confirmLabel: "确认终止",
        icon: <StateDot state="fail" size={9} />,
        onSelect: () => void stop(t.processId),
      },
      onSelect: () => setExpanded((cur) => (cur === t.processId ? null : t.processId)),
    }));
    if (err) {
      rows.push({
        id: "__err__",
        label: err,
        disabled: true,
        onSelect: () => {},
      });
    }
    if (items.length > 1) {
      rows.push({
        id: "__clean__",
        label: "终止全部",
        danger: true,
        group: "全部",
        onSelect: () => void stopAll(),
      });
    }
    return rows;
  }, [items, expanded, err, stop, stopAll]);

  // 没有后台终端时整颗按钮不渲染（与 ccweb 一致：跑完即消失，不留空入口）。
  if (items.length === 0) return null;

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          setExpanded(null);
          const el = e.currentTarget;
          setAnchor((prev) => (prev === null ? el : null));
        }}
        className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-brand hover:bg-brand/10 pointer-coarse:px-2 pointer-coarse:py-1.5"
        aria-label={`后台命令 ${items.length} 个进行中`}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        title="后台命令"
      >
        <IconTerminal size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
        <span className="text-[11.5px] font-medium pointer-coarse:text-[12.5px]">{items.length}</span>
      </button>
      <Menu
        open={anchor !== null}
        anchor={anchor}
        items={menuItems}
        onClose={() => {
          setAnchor(null);
          setExpanded(null);
        }}
        width={320}
        align="end"
      />
    </>
  );
}
