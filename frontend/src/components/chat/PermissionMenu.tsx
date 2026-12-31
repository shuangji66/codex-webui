import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { anchoredPanelPosition, useDismiss, type AnchoredPanelPosition } from "../common/Menu";
import { PERMISSION_PRESETS, presetOfKnobs, type PermissionPreset, type PermissionPresetKey } from "../../lib/permissionPresets";
import {
  IconAlert,
  IconCheck,
  IconChevronDown,
  IconEye,
  IconShield,
  IconSparkles,
} from "../common/Icons";

// 权限菜单：4 档预设的一级列表（与 dsh 的 permission-presets 同一套档位与命名）。
//
// 为什么从「沙箱 × 审批 两级菜单」降成一维 4 档：三个维度（sandbox / approvalPolicy /
// approvalsReviewer）是正交的，但用户的心智是「能干什么」。两级菜单要求用户先理解
// 两个旋钮再自己配出想要的组合——而官方自己也是把三维打包成预设（Read Only / Ask for
// approval / Approve for me / Full Access）来给的。
//
// 底层仍然按三维分别下发（见 lib/permissionPresets.resolveKnobs），协议层没有新字段。
// 三维对不上任何预设（旧会话 / 手改配置）时，触发器显示「自定义」，菜单里不勾任何一项。

export function PermissionMenu({
  sandbox,
  approval,
  reviewer,
  onPick,
  labelClassName = "",
}: {
  sandbox: string;
  approval: string;
  reviewer?: string;
  onPick: (key: PermissionPresetKey) => void;
  /** 档位名字的额外类：调用方按容器宽度折叠它（窄时只留图标，对齐 ccweb）。 */
  labelClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<AnchoredPanelPosition | null>(null);

  const current = presetOfKnobs({ sandbox, approvalPolicy: approval, approvalsReviewer: reviewer });
  const label = current?.label || "自定义";
  const danger = current?.key === "danger-full-access";

  const close = () => setOpen(false);

  const reposition = () => {
    if (!anchorRef.current) return;
    setPos(anchoredPanelPosition(anchorRef.current, 260, 320, "start"));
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

  useDismiss(open, menuRef, anchorRef.current, close, () => false);

  const optionRow = (p: PermissionPreset) => {
    const active = current?.key === p.key;
    const dangerOpt = p.key === "danger-full-access";
    return (
      <button
        key={p.key}
        type="button"
        role="menuitemradio"
        aria-checked={active}
        onClick={() => {
          if (!active) onPick(p.key);
          close();
        }}
        className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left hover:bg-panel-strong ${
          active ? "bg-panel-strong" : ""
        } ${dangerOpt ? "text-danger" : "text-ink-2"}`}
      >
        <span className={dangerOpt ? "shrink-0 text-danger" : "shrink-0 text-muted"}>
          {presetIcon(p.key)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px]">{p.label}</span>
          <span className="block truncate text-[10px] text-faint">{p.hint}</span>
        </span>
        {active && <IconCheck size={13} className="shrink-0 text-brand" />}
      </button>
    );
  };

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={`权限模式：${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`权限模式：${label}${current ? `（沙箱 ${current.sandbox} · 审批 ${current.approvalPolicy}）` : ""}`}
        className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] outline-none transition hover:bg-panel-strong pointer-coarse:h-10 pointer-coarse:text-[12.5px] ${
          danger ? "text-danger" : "text-muted hover:text-ink"
        }`}
      >
        {presetIcon(current?.key)}
        <span className={`max-w-[9rem] truncate ${labelClassName}`}>{label}</span>
        <IconChevronDown
          size={11}
          className={`shrink-0 opacity-60 transition-transform pointer-coarse:h-[13px] pointer-coarse:w-[13px] ${open ? "rotate-180" : ""}`}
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
              <div className="px-2.5 pb-1 pt-1 text-[10.5px] font-medium text-muted">权限模式</div>
              {PERMISSION_PRESETS.map(optionRow)}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** 档位图标：仅可查看=眼睛、工作区内修改=盾牌、自动=星、完全权限=警示三角（危险档）。 */
function presetIcon(key: PermissionPresetKey | undefined) {
  if (key === "danger-full-access") return <IconAlert size={13} className="shrink-0" />;
  if (key === "read-only") return <IconEye size={13} className="shrink-0" />;
  if (key === "auto") return <IconSparkles size={13} className="shrink-0" />;
  return <IconShield size={13} className="shrink-0" />;
}
