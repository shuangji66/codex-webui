// 页头的「子智能体 N」入口：列出当前会话的子代理，点一行在右侧栏打开它的对话。
//
// 数据从消息流里收集（见 lib/subagents，纯函数便于单测）。

import { useMemo, useState } from "react";
import type { Item } from "../../transport/types";
import { SUBAGENT_STATUS_TEXT, subagentEntries } from "../../lib/subagents";
import { useAppStore } from "../../store/useAppStore";
import { Menu, type MenuItem } from "../common/Menu";
import { StateDot, type StateDotState } from "../common/StateDot";
import { IconSpark } from "../common/Icons";

const STATUS_DOT: Record<string, StateDotState> = {
  pendingInit: "off",
  running: "ongoing",
  completed: "done",
  interrupted: "brand",
  errored: "fail",
  shutdown: "off",
  notFound: "fail",
};

export function SubagentButton({ items }: { items: Item[] }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const showSubagent = useAppStore((s) => s.showSubagent);
  const entries = useMemo(() => subagentEntries(items), [items]);

  if (entries.length === 0) return null;

  const menuItems: MenuItem[] = entries.map((e) => ({
    id: e.threadId,
    label: e.label || `${e.threadId.slice(0, 8)}…`,
    meta: [SUBAGENT_STATUS_TEXT[e.status] || e.status, e.model].filter(Boolean).join(" · "),
    icon: (
      <StateDot
        state={STATUS_DOT[e.status] ?? "off"}
        size={STATUS_DOT[e.status] === "ongoing" ? 11 : 8}
      />
    ),
    onSelect: () => showSubagent(e.threadId, e.label || "子代理"),
  }));

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          const el = e.currentTarget;
          setAnchor((prev) => (prev === null ? el : null));
        }}
        className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-muted hover:bg-black/5 hover:text-ink pointer-coarse:px-2 pointer-coarse:py-1.5"
        aria-label={`子智能体 ${entries.length} 个`}
        aria-haspopup="menu"
        aria-expanded={anchor !== null}
        title="子智能体"
      >
        <IconSpark size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
        <span className="text-[11.5px] font-medium pointer-coarse:text-[12.5px]">{entries.length}</span>
      </button>
      <Menu
        open={anchor !== null}
        anchor={anchor}
        items={menuItems}
        onClose={() => setAnchor(null)}
        width={320}
        align="end"
      />
    </>
  );
}
