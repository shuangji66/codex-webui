import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { APPROVAL_POLICIES, SANDBOX_MODES } from "../../transport/types";
import { anchoredPanelPosition, useDismiss, type AnchoredPanelPosition } from "../common/Menu";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconEye,
  IconShield,
} from "../common/Icons";

// 权限菜单（对齐 ModelMenu 的两级结构）：一级只有「沙箱」「审批」两行（值 + 右箭头），
// 点进去分别是三档列表。
//
// 为什么不合成一档九项：沙箱与审批是**两个独立的维度**（design.md §4），
// 合成九项会把两个正交的选择压成一长串；分开选与模型 / 推理等级同一套交互。
// 触发器显示「沙箱档位」（图标随档位变，危险档红色），审批值跟在后面（与模型菜单的
// 「模型名 + 推理档位」同一口径）。

type Pane = "root" | "sandbox" | "approval";

export function PermissionMenu({
  sandbox,
  approval,
  onPickSandbox,
  onPickApproval,
}: {
  sandbox: string;
  approval: string;
  onPickSandbox: (v: string) => void;
  onPickApproval: (v: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pane, setPane] = useState<Pane>("root");
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<AnchoredPanelPosition | null>(null);

  const sandboxLabel = SANDBOX_MODES.find((m) => m.value === sandbox)?.label || sandbox || "沙箱";
  const approvalLabel = APPROVAL_POLICIES.find((m) => m.value === approval)?.label || approval || "默认";
  const danger = sandbox === "danger-full-access";

  const close = () => {
    setOpen(false);
    setPane("root");
  };

  const reposition = () => {
    if (!anchorRef.current) return;
    setPos(anchoredPanelPosition(anchorRef.current, 240, 320, "start"));
  };
  useEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    reposition();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  useDismiss(open, menuRef, anchorRef.current, close, () => {
    // Esc 先从二级页退回一级，再按一次才关闭。
    if (pane === "root") return false;
    setPane("root");
    return true;
  });

  const header = (title: string) => (
    <div className="flex items-center gap-1 px-1 pb-1">
      <button
        type="button"
        onClick={() => setPane("root")}
        className="rounded-md p-1 text-muted hover:bg-panel-strong hover:text-ink"
        aria-label="返回"
      >
        <IconChevronLeft size={14} />
      </button>
      <span className="text-[10.5px] font-medium text-muted">{title}</span>
    </div>
  );

  const optionRow = (
    key: string,
    label: string,
    hint: string | undefined,
    active: boolean,
    icon: React.ReactNode,
    dangerOpt: boolean,
    onPick: () => void,
  ) => (
    <button
      key={key}
      type="button"
      role="menuitemradio"
      aria-checked={active}
      onClick={() => {
        if (!active) onPick();
        close();
      }}
      className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-panel-strong ${
        active ? "bg-panel-strong" : ""
      } ${dangerOpt ? "text-danger" : "text-ink-2"}`}
    >
      <span className={dangerOpt ? "shrink-0 text-danger" : "shrink-0 text-muted"}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12px]">{label}</span>
        {hint && <span className="block truncate text-[10px] text-faint">{hint}</span>}
      </span>
      {active && <IconCheck size={13} className="shrink-0 text-brand" />}
    </button>
  );

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => {
          if (open) {
            close();
            return;
          }
          setPane("root");
          setOpen(true);
        }}
        aria-label={`权限模式：沙箱 ${sandboxLabel}，审批 ${approvalLabel}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`沙箱 ${sandboxLabel} · 审批 ${approvalLabel}`}
        className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] outline-none transition hover:bg-panel-strong ${
          danger ? "text-danger" : "text-muted hover:text-ink"
        }`}
      >
        {sandboxIcon(sandbox)}
        <span className="max-w-[9rem] truncate">{sandboxLabel}</span>
        <span className="shrink-0 text-[10.5px] text-faint">{approvalLabel}</span>
        <IconChevronDown
          size={11}
          className={`shrink-0 opacity-60 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              aria-label="权限模式"
              style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight }}
              className="fixed z-[80] overflow-y-auto rounded-xl border border-line bg-canvas p-1 shadow-soft thin-scroll"
            >
              {pane === "root" && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setPane("sandbox")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-panel-strong"
                  >
                    <span className="shrink-0 text-[11.5px] text-muted">沙箱</span>
                    <span
                      className={`min-w-0 flex-1 truncate text-right text-[12px] font-medium ${
                        danger ? "text-danger" : "text-ink"
                      }`}
                    >
                      {sandboxLabel}
                    </span>
                    <IconChevronRight size={13} className="shrink-0 text-faint" />
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => setPane("approval")}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-panel-strong"
                  >
                    <span className="shrink-0 text-[11.5px] text-muted">审批</span>
                    <span className="min-w-0 flex-1 truncate text-right text-[12px] font-medium text-ink">
                      {approvalLabel}
                    </span>
                    <IconChevronRight size={13} className="shrink-0 text-faint" />
                  </button>
                </>
              )}

              {pane === "sandbox" && (
                <>
                  {header("沙箱")}
                  {SANDBOX_MODES.map((s) =>
                    optionRow(
                      s.value,
                      s.label,
                      s.hint,
                      s.value === sandbox,
                      sandboxIcon(s.value),
                      s.value === "danger-full-access",
                      () => onPickSandbox(s.value),
                    ),
                  )}
                </>
              )}

              {pane === "approval" && (
                <>
                  {header("审批")}
                  {APPROVAL_POLICIES.map((p) =>
                    optionRow(
                      p.value,
                      p.label,
                      p.hint,
                      p.value === approval,
                      <IconShield size={13} />,
                      false,
                      () => onPickApproval(p.value),
                    ),
                  )}
                </>
              )}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** 沙箱档位的图标：只读=眼睛、工作区可写=盾牌、完全访问=警示三角（危险档）。 */
function sandboxIcon(sandbox: string) {
  if (sandbox === "danger-full-access") return <IconAlert size={13} className="shrink-0" />;
  if (sandbox === "read-only") return <IconEye size={13} className="shrink-0" />;
  return <IconShield size={13} className="shrink-0" />;
}
