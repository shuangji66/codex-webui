import { useEffect, useMemo, useRef, useState } from "react";
import type { SkillInfo, TurnInputItem } from "../../transport/types";
import { APPROVAL_POLICIES, SANDBOX_MODES } from "../../transport/types";
import { useAppStore } from "../../store/useAppStore";
import { apiGet, apiUpload } from "../../lib/api";
import { canPickFnos, fnosInHost, pickFnosFiles } from "../../lib/fnos";
import { modelsForProvider, resolveProviderId } from "../../lib/models";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import { Menu, type MenuItem } from "../common/Menu";
import { ModelMenu } from "./ModelMenu";
import {
  IconAlert,
  IconChevronDown,
  IconClose,
  IconEye,
  IconFile,
  IconFileText,
  IconFolder,
  IconImage,
  IconLock,
  IconPlus,
  IconSend,
  IconShield,
  IconSparkles,
  IconStop,
} from "../common/Icons";
import { cleanPath, workspaceIndexOf } from "../../lib/workspaces";
import { baseName } from "../../lib/fsBrowse";

// Composer 对齐 ccweb 的输入框：
//   - 一张大圆角卡片（bg-canvas + border-line + shadow-soft），顶部文本区，底部工具条；
//   - 工具条：`+` 添加菜单（本地文件/图片 · 从飞牛选择 · 引用工作区文件 · 技能）、权限模式
//     菜单（沙箱 × 审批合一档，带图标）、Plan 开关（逐轮可切）、模型菜单（提供商 + 模型 +
//     推理等级融合成一级入口）、右端品牌色发送/停止圆钮；
//   - **工作区胶囊只在草稿页**（对话一旦建立 cwd 就绑定了，改它没有意义）；
//     Plan 在工具条里，因为它是逐轮的参数（对齐 ccweb 把模式放工具条的做法）。
export function Composer({ centered = false }: { centered?: boolean }) {
  const [text, setText] = useState("");
  const [wsPicker, setWsPicker] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachErr, setAttachErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const draftSettings = useAppStore((s) => s.draftSettings);
  const models = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const byThread = useAppStore((s) => s.byThread);

  const sendMessage = useAppStore((s) => s.sendMessage);
  const interrupt = useAppStore((s) => s.interrupt);
  const updateConvSettings = useAppStore((s) => s.updateConversationSettings);
  const setDraftSetting = useAppStore((s) => s.setDraftSetting);
  const setCurrentWorkspace = useAppStore((s) => s.setCurrentWorkspace);
  const loadWorkspaces = useAppStore((s) => s.loadWorkspaces);
  const busy = useAppStore((s) => s.busy);
  const info = useAppStore((s) => s.info);
  const fnosPickable = canPickFnos({ channel: info?.channel, inHost: fnosInHost() });

  const conv = conversations.find((c) => c.id === activeId) || null;
  const ts = conv?.threadId ? byThread[conv.threadId] : null;
  const snapshot = ts?.snapshot;

  const curModel = conv ? conv.model || "" : draftSettings.model;
  // provider 是 thread 级：已建 thread 的会话不能换（codex resume 会拒），所以只允许草稿换。
  const curProvider = conv ? conv.modelProvider || "" : draftSettings.modelProvider || "";
  const providerId = resolveProviderId(curProvider, providers?.defaultProviderId);
  const providerLocked = Boolean(conv?.threadId);
  const curSandbox =
    snapshot?.meta.sandbox || (conv ? conv.sandbox || "" : draftSettings.sandbox) || "workspace-write";
  // 审批策略同沙箱：thread 快照里的值最权威（codex 可能调整默认值），其次会话记录，最后草稿。
  const curApproval =
    snapshot?.meta.approvalPolicy ||
    (conv ? conv.approvalPolicy || "" : draftSettings.approvalPolicy) ||
    "on-request";
  const curEffort = conv ? conv.effort || "" : draftSettings.effort;
  const curReviewer = snapshot?.meta.approvalsReviewer || conv?.approvalsReviewer || "user";

  // 可选模型：内置 OpenAI 用模型目录，自定义提供商用手填的 id 列表。
  const providerModels = useMemo(
    () => modelsForProvider(providerId, providers?.data, models),
    [providerId, providers, models],
  );

  // 草稿换提供商后，旧模型 id 在新提供商下无效：清成「默认模型」。
  useEffect(() => {
    if (conv || !curModel) return;
    if (providerModels.some((m) => m.id === curModel)) return;
    setDraftSetting("model", "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, providerModels.length]);

  const currentModelInfo = useMemo(
    () => models.find((m) => m.id === curModel || m.model === curModel) || null,
    [models, curModel],
  );

  const efforts = useMemo(() => {
    const fromModel = currentModelInfo?.supportedReasoningEfforts?.map((e) => e.reasoningEffort) ?? [];
    const all = fromModel.length ? fromModel : ["low", "medium", "high"];
    if (curEffort && !all.includes(curEffort)) all.push(curEffort);
    return all;
  }, [currentModelInfo, curEffort]);

  const turns = snapshot?.turns ?? [];
  const activeTurn = [...turns].reverse().find((t) => t.status === "inProgress");
  const isRunning = activeTurn != null || (snapshot?.status === "active" && turns.length > 0);

  // 当前工作目录（对话绑定的 cwd 优先，草稿页用当前工作区）
  const curCwd = cleanPath(snapshot?.meta.cwd || conv?.cwd || currentWorkspace);
  const curWs = workspaces[workspaceIndexOf(curCwd, workspaces)] || null;
  const wsLabel = curWs?.name || (curCwd ? baseName(curCwd) : "");

  // 技能候选（`+ → 技能`）：按当前工作区现取一次（与技能中心同一份 skills/list 口径）。
  useEffect(() => {
    let alive = true;
    apiGet<{ data?: SkillInfo[] }>(`/api/skills?cwd=${encodeURIComponent(curCwd)}`)
      .then((r) => {
        if (alive) setSkills((r.data ?? []).filter((s) => s.enabled));
      })
      .catch(() => {
        // 拉不到技能不影响发消息
      });
    return () => {
      alive = false;
    };
  }, [curCwd]);

  const submit = async () => {
    const t = text.trim();
    if (!t && attachments.length === 0) return;
    const input: TurnInputItem[] = attachments.map((a) => {
      switch (a.kind) {
        case "image":
          return { type: "localImage", path: a.path } as const;
        case "skill":
          return { type: "skill", name: a.name, path: a.path } as const;
        default:
          return { type: "mention", name: a.name, path: a.path } as const;
      }
    });
    setText("");
    setAttachments([]);
    await sendMessage(t, input.length ? input : undefined);
  };

  const onSandbox = async (v: string) => {
    if (conv) await updateConvSettings({ sandbox: v });
    else setDraftSetting("sandbox", v);
  };
  const onApproval = async (v: string) => {
    if (conv) await updateConvSettings({ approvalPolicy: v });
    else setDraftSetting("approvalPolicy", v);
  };
  const onModel = async (provId: string, modelId: string) => {
    if (conv) {
      // 已建 thread 的会话 provider 锁定：只改模型，不碰 provider。
      await updateConvSettings({ model: modelId });
      return;
    }
    if (provId !== providerId) setDraftSetting("modelProvider", provId);
    setDraftSetting("model", modelId);
  };
  const onEffort = async (v: string) => {
    if (conv) await updateConvSettings({ effort: v });
    else setDraftSetting("effort", v);
  };

  // Plan 是**逐轮**的：草稿页与已有会话都看 draftSettings.planMode（后端每轮按它发
  // collaborationMode，关掉时显式发 default，避免沿用上一轮）。
  const planActive = draftSettings.planMode;
  const pickPlan = () => setDraftSetting("planMode", !planActive);

  const pickWorkspace = async (path: string) => {
    await setCurrentWorkspace(path);
  };

  // 弹窗选完目录（弹窗里已经 POST /api/workspaces 登记并设为 current）。
  const pickWorkspaceFromModal = async (path: string) => {
    await loadWorkspaces();
    await pickWorkspace(path);
  };

  // 上传本地文件/图片：先落盘到服务器（codex 的输入项只认路径），再把路径挂到待发送。
  const onPickFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttachErr(null);
    setUploading(true);
    try {
      const next: PendingAttachment[] = [];
      for (const f of Array.from(files)) {
        const res = await apiUpload(`/api/attachments/upload?name=${encodeURIComponent(f.name)}`, f);
        next.push({ path: res.path, name: res.name || f.name, kind: isImageFile(f) ? "image" : "file" });
      }
      setAttachments((prev) => [...prev, ...next]);
    } catch (e) {
      setAttachErr((e as Error).message);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  // 「从飞牛选择」：拿到服务器上的绝对路径，直接当输入项用（不必再上传一份字节）。
  const pickFromFnos = async () => {
    setAttachErr(null);
    const picked = await pickFnosFiles({
      title: "选择文件",
      okText: "选择",
      onNeedClick: (url) => setAttachErr(`浏览器拦下了新窗口，请先打开授权页：${url}`),
    });
    if (picked.state === "skipped") {
      setAttachErr(
        picked.reason === "bridge"
          ? "飞牛宿主连接不可用，请稍后重试，或改用「本地文件/图片」。"
          : "当前不在飞牛宿主中，无法打开飞牛文件选择器；可以用「本地文件/图片」。",
      );
      return;
    }
    if (picked.state === "denied") {
      if (picked.reason === "message") setAttachErr(`飞牛文件选择失败：${picked.message}`);
      return;
    }
    setAttachments((prev) => [
      ...prev,
      ...picked.paths.map((p) => ({
        path: p,
        name: baseName(p),
        kind: /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(p) ? ("image" as const) : ("file" as const),
      })),
    ]);
  };

  const sendDisabled = busy || uploading || (!text.trim() && attachments.length === 0);

  // ---- 浮层：`+` 添加菜单 ----
  const [addAnchor, setAddAnchor] = useState<HTMLElement | null>(null);
  const addItems: MenuItem[] = [
    {
      id: "local",
      group: "添加",
      label: "本地文件/图片",
      meta: "上传到服务器后作为本轮输入",
      icon: <IconFile size={13} className="shrink-0 text-muted" />,
      onSelect: () => fileRef.current?.click(),
    },
    ...(fnosPickable
      ? [
          {
            id: "fnos",
            label: "从飞牛选择",
            meta: "直接引用 NAS 上的路径（不必上传）",
            icon: <IconFolder size={13} className="shrink-0 text-muted" />,
            onSelect: () => void pickFromFnos(),
          } as MenuItem,
        ]
      : []),
    {
      id: "mention",
      label: "引用工作区文件",
      meta: "在正文里写 @ 路径",
      icon: <IconFolder size={13} className="shrink-0 text-muted" />,
      onSelect: () => {
        taRef.current?.focus();
        setText((v) => `${v}${v && !v.endsWith(" ") ? " " : ""}@`);
      },
    },
    ...skills.map((sk) => ({
      id: `skill:${sk.name}`,
      group: "技能",
      label: sk.name,
      meta: sk.description,
      icon: <IconSparkles size={13} className="shrink-0 text-muted" />,
      onSelect: () => {
        // 技能作为本轮的结构化输入项（turn/start 的 skill 项），不是正文里的文本：
        // 这样 codex 会真的把该技能注入本轮（实测 0.180.0 的 SkillUserInput）。
        setAttachments((prev) =>
          prev.some((a) => a.kind === "skill" && a.name === sk.name)
            ? prev
            : [...prev, { path: sk.path, name: sk.name, kind: "skill" }],
        );
      },
    })),
  ];

  // ---- 浮层：权限模式（沙箱 × 审批 合一档，带图标） ----
  const [permAnchor, setPermAnchor] = useState<HTMLElement | null>(null);
  const permKey = `${curSandbox}|${curApproval}`;
  const permItems: MenuItem[] = SANDBOX_MODES.flatMap((s) =>
    APPROVAL_POLICIES.map((p) => ({
      id: `${s.value}|${p.value}`,
      group: s.label,
      label: `${s.label} · ${p.label}`,
      meta: p.hint,
      icon: permIcon(s.value, p.value),
      checked: permKey === `${s.value}|${p.value}`,
      danger: s.value === "danger-full-access",
      onSelect: () => {
        void onSandbox(s.value);
        void onApproval(p.value);
      },
    })),
  );

  // ---- 浮层：工作区菜单（仅草稿页） ----
  const [wsAnchor, setWsAnchor] = useState<HTMLElement | null>(null);
  const wsItems: MenuItem[] = [
    ...workspaces.map((w) => ({
      id: w.path,
      label: w.name || baseName(w.path),
      icon: <IconFolder size={13} className="shrink-0 text-muted" />,
      checked: cleanPath(w.path) === curCwd,
      onSelect: () => void pickWorkspace(w.path),
    })),
    {
      id: "__add",
      group: "管理",
      label: "添加工作区…",
      icon: <IconFolder size={13} className="shrink-0 text-muted" />,
      onSelect: () => setWsPicker(true),
    },
  ];

  // 输入框卡片本体（新对话页与对话页共用）。
  const card = (
    <div className="rounded-panel border border-line bg-canvas p-2 shadow-soft transition focus-within:border-brand/40">
      {attachments.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5 px-1 pt-1">
          {attachments.map((a) => (
            <span
              key={a.path}
              className="flex max-w-[14rem] items-center gap-1.5 rounded-lg border border-line bg-panel/60 px-1.5 py-1"
            >
              {a.kind === "image" ? (
                <IconImage size={14} className="shrink-0 text-muted" />
              ) : a.kind === "skill" ? (
                <IconSparkles size={14} className="shrink-0 text-brand" />
              ) : (
                <IconFile size={14} className="shrink-0 text-muted" />
              )}
              <span className="min-w-0 truncate text-[10.5px] text-ink">{a.name}</span>
              <button
                type="button"
                onClick={() => setAttachments((prev) => prev.filter((x) => x.path !== a.path))}
                aria-label={`移除 ${a.name}`}
                className="rounded p-0.5 text-faint hover:text-danger"
              >
                <IconClose size={11} />
              </button>
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={taRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void submit();
          }
        }}
        rows={3}
        placeholder="给 Codex 发消息，或输入 / 使用命令…"
        className="w-full resize-none bg-transparent px-3 pt-2 pb-1 text-[14px] text-ink placeholder:text-faint outline-none"
      />

      <div className="flex flex-wrap items-center gap-1.5 px-1.5 pb-1">
        {/* `+` 添加菜单（工具条最左一颗圆钮，对齐 ccweb） */}
        <button
          type="button"
          onClick={(e) => {
            const el = e.currentTarget;
            setAddAnchor((prev) => (prev === el ? null : el));
          }}
          disabled={uploading}
          aria-label="添加"
          aria-haspopup="menu"
          aria-expanded={addAnchor !== null}
          title="添加文件、图片或技能"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted transition hover:bg-panel-strong hover:text-ink disabled:opacity-40"
        >
          <IconPlus size={17} />
        </button>

        {/* 权限模式：沙箱 × 审批合一档（图标随档位变，危险档红色） */}
        <button
          type="button"
          onClick={(e) => {
            const el = e.currentTarget;
            setPermAnchor((prev) => (prev === el ? null : el));
          }}
          aria-label={`权限模式 ${sandboxShort(curSandbox)} · ${approvalShort(curApproval)}`}
          aria-haspopup="menu"
          aria-expanded={permAnchor !== null}
          title="权限模式（沙箱 × 审批）"
          className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] outline-none transition hover:bg-panel-strong ${
            curSandbox === "danger-full-access" ? "text-danger" : "text-muted hover:text-ink"
          }`}
        >
          {permIcon(curSandbox, curApproval)}
          <span className="max-w-[9rem] truncate">{sandboxShort(curSandbox)}</span>
          <IconChevronDown size={11} className="shrink-0 opacity-60" />
        </button>

        {/* Plan 模式（逐轮开关，在输入框工具条内，对齐 ccweb 把模式放工具条的做法） */}
        <button
          type="button"
          title="Plan 模式（逐轮开关：本轮只规划不执行）"
          aria-label="Plan 模式"
          aria-pressed={planActive}
          onClick={pickPlan}
          className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] font-medium outline-none transition ${
            planActive
              ? "bg-brand text-on-brand hover:bg-brand-hover"
              : "text-muted hover:bg-panel-strong hover:text-ink"
          }`}
        >
          <IconFileText size={13} className="shrink-0" />
          Plan
        </button>

        {/* 模型 + 推理等级（提供商与模型融合，一级入口） */}
        <ModelMenu
          providers={providers?.data}
          models={models}
          providerId={providerId}
          lockProvider={providerLocked}
          curModel={curModel}
          curEffort={curEffort}
          efforts={efforts}
          onPickModel={(pid, mid) => void onModel(pid, mid)}
          onPickEffort={(v) => void onEffort(v)}
        />

        <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
          {isRunning && (
            <button
              type="button"
              onClick={() => void interrupt()}
              aria-label="中断本轮"
              title="中断本轮"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-canvas transition hover:opacity-90"
            >
              <IconStop size={13} />
            </button>
          )}
          <button
            type="button"
            disabled={sendDisabled}
            onClick={() => void submit()}
            aria-label="发送"
            title="发送（Enter）"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-brand text-on-brand transition hover:bg-brand-hover disabled:opacity-40"
          >
            <IconSend size={15} />
          </button>
        </div>
      </div>

      {attachErr && <p className="px-1.5 pb-1 text-[10.5px] text-danger">{attachErr}</p>}
      {uploading && <p className="px-1.5 pb-1 text-[10.5px] text-muted">正在上传附件…</p>}
      {/* 隐藏的本地文件选择器：不设 accept，任何文件都能选中 */}
      <input
        ref={fileRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void onPickFiles(e.target.files)}
      />
    </div>
  );

  return (
    <div className={centered ? "shrink-0" : "shrink-0 px-3 pb-4 pt-2 md:px-6"}>
      <div className={centered ? "" : "mx-auto max-w-3xl"}>
        {/* 输入框上方：工作区胶囊（**仅草稿页**；对话一旦建立 cwd 就绑定了） */}
        {!conv && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={(e) => {
                const el = e.currentTarget;
                setWsAnchor((prev) => (prev === el ? null : el));
              }}
              title={curCwd || "选择工作区"}
              aria-label="工作区"
              aria-haspopup="menu"
              aria-expanded={wsAnchor !== null}
              className="flex max-w-full items-center gap-1.5 rounded-full bg-panel-strong/70 px-2.5 py-1 text-[11.5px] text-ink-2 transition hover:bg-panel-strong"
            >
              <IconFolder size={13} className="shrink-0 text-muted" />
              <span className="max-w-[12rem] truncate">{wsLabel || "选择工作区"}</span>
              <IconChevronDown size={12} className="shrink-0 text-faint" />
            </button>
          </div>
        )}

        {card}

        <div className="mt-1.5 flex items-center justify-between px-1 text-[10.5px] text-faint">
          <span className="truncate">
            沙箱 {sandboxShort(curSandbox)} · 审批 {approvalShort(curApproval)}
            {curReviewer !== "user" ? " · 自动审查" : ""}
          </span>
          <span className="mono shrink-0">
            {(() => {
              const tu = snapshot?.tokenUsage?.tokenUsage;
              if (!tu?.total?.totalTokens) return "Enter 发送 · Shift+Enter 换行";
              return `tokens ${tu.total.totalTokens.toLocaleString()}`;
            })()}
          </span>
        </div>
      </div>

      {/* 浮层：添加菜单 / 权限模式菜单 / 工作区菜单 */}
      <Menu open={addAnchor !== null} anchor={addAnchor} items={addItems} onClose={() => setAddAnchor(null)} width={264} />
      <Menu open={permAnchor !== null} anchor={permAnchor} items={permItems} onClose={() => setPermAnchor(null)} width={264} />
      <Menu open={wsAnchor !== null} anchor={wsAnchor} items={wsItems} onClose={() => setWsAnchor(null)} width={248} />

      {wsPicker && (
        <WorkspacePickerModal
          onClose={() => setWsPicker(false)}
          onPicked={(p) => {
            void pickWorkspaceFromModal(p);
          }}
        />
      )}
    </div>
  );
}

interface PendingAttachment {
  path: string;
  name: string;
  kind: "image" | "file" | "skill";
}

/** 图片按 MIME / 扩展名判断（决定发 localImage 还是 mention）。 */
function isImageFile(f: File): boolean {
  if (f.type.startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i.test(f.name);
}

/** 权限档位的图标（对齐 ccweb 的 permissionModeIcon）：同一档位用同一枚形状。 */
function permIcon(sandbox: string, approval: string) {
  if (sandbox === "danger-full-access") return <IconAlert size={13} className="shrink-0" />;
  if (sandbox === "read-only") return <IconEye size={13} className="shrink-0" />;
  if (approval === "never") return <IconLock size={13} className="shrink-0" />;
  return <IconShield size={13} className="shrink-0" />;
}

function sandboxShort(s: string): string {
  return SANDBOX_MODES.find((m) => m.value === s)?.label || s;
}

function approvalShort(s: string): string {
  return APPROVAL_POLICIES.find((m) => m.value === s)?.label || s || "默认";
}
