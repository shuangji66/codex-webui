import { useEffect, useMemo, useRef, useState } from "react";
import type { SkillInfo, TurnInputItem } from "../../transport/types";
import { useAppStore } from "../../store/useAppStore";
import { apiGet, apiUpload } from "../../lib/api";
import { canPickFnos, fnosInHost, pickFnosFiles } from "../../lib/fnos";
import { modelEfforts, modelsForProvider, normalizeEffort, resolveProviderId } from "../../lib/models";
import {
  DANGER_CONFIRM,
  isDangerousPreset,
  resolveKnobs,
  type PermissionPresetKey,
} from "../../lib/permissionPresets";
import { WorkspacePickerModal } from "../settings/WorkspacePickerModal";
import { Menu, type MenuItem } from "../common/Menu";
import { UsageStats } from "./UsageStats";
import { isProcessItem } from "../../lib/process";
import { ModelMenu } from "./ModelMenu";
import { PermissionMenu } from "./PermissionMenu";
import {
  IconClose,
  IconChevronDown,
  IconFile,
  IconFileText,
  IconFolder,
  IconImage,
  IconPlus,
  IconSend,
  IconSparkles,
  IconStop,
} from "../common/Icons";
import { cleanPath, workspaceIndexOf } from "../../lib/workspaces";
import { baseName } from "../../lib/fsBrowse";
import { useTouchLayout } from "../../lib/touchLayout";
import { resolveKeySubmit, resolveSubmitMode, type SubmitMode } from "../../lib/submission";
import { QueueDock } from "./QueueDock";

// Composer 对齐 ccweb 的输入框：
//   - 一张大圆角卡片（bg-canvas + border-line + shadow-soft），顶部文本区，底部工具条；
//   - 工具条：`+` 添加菜单（贴输入卡上方、与它等宽；本地文件/图片 · 从飞牛选择 · 引用
//     工作区文件 · 技能）、权限菜单（沙箱 / 审批 两级，与模型菜单同一套交互）、Plan 开关
//     （逐轮可切）、模型菜单（提供商 + 模型 + 推理等级融合成一级入口）、右端发送/停止圆钮；
//   - **工作区胶囊只在草稿页**（对话一旦建立 cwd 就绑定了，改它没有意义）；
//     Plan 在工具条里，因为它是逐轮的参数（对齐 ccweb 把模式放工具条的做法）。
export function Composer({ centered = false }: { centered?: boolean }) {
  const touch = useTouchLayout();
  const [text, setText] = useState("");
  const [wsPicker, setWsPicker] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [uploading, setUploading] = useState(false);
  const [attachErr, setAttachErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const workspaces = useAppStore((s) => s.workspaces);
  const currentWorkspace = useAppStore((s) => s.currentWorkspace);
  const draftSettings = useAppStore((s) => s.draftSettings);
  const models = useAppStore((s) => s.models);
  const providers = useAppStore((s) => s.providers);
  const byThread = useAppStore((s) => s.byThread);

  const sendMessage = useAppStore((s) => s.sendMessage);
  const queueAction = useAppStore((s) => s.queueAction);
  const busyEnterPref = useAppStore((s) => s.busyEnterPref);
  const interrupt = useAppStore((s) => s.interrupt);
  const updateConvSettings = useAppStore((s) => s.updateConversationSettings);
  const selectModel = useAppStore((s) => s.selectModel);
  const setDraftSetting = useAppStore((s) => s.setDraftSetting);
  const setCurrentWorkspace = useAppStore((s) => s.setCurrentWorkspace);
  const loadWorkspaces = useAppStore((s) => s.loadWorkspaces);
  const busy = useAppStore((s) => s.busy);
  const info = useAppStore((s) => s.info);
  const fnosPickable = canPickFnos({ channel: info?.channel, inHost: fnosInHost() });

  const conv = conversations.find((c) => c.id === activeId) || null;
  const ts = conv?.threadId ? byThread[conv.threadId] : null;
  const snapshot = ts?.snapshot;

  // 已有对话读它自己那份（记录 → thread 报回来的那份），**不是**全局 selected：
  // 后者只决定新建对话用哪一档（在 A 里换一次模型不该让列表里每条都跟着换）。
  const curModel = conv ? conv.model || snapshot?.meta.model || "" : draftSettings.model;
  // provider 是 thread 级：已建 thread 的会话不能换（codex resume 会拒），所以只允许草稿换。
  // 老记录的 modelProvider 可能为空：回落 thread 快照里的那份（thread 自己报的才权威）。
  const curProvider = conv
    ? conv.modelProvider || snapshot?.meta.modelProvider || ""
    : draftSettings.modelProvider || "";
  const providerId = resolveProviderId(curProvider);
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

  // 草稿换提供商后，旧模型 id 在新提供商下无效：清成「还没选模型」。
  //
  // 候选还没加载出来时（models / providers 在 bootstrap 里晚一步回来）不能清：
  // 那会把刚读出来的 settings.selected 当成「无效模型」抹掉。
  useEffect(() => {
    if (conv || !curModel) return;
    if (providerModels.length === 0) return;
    if (providerModels.some((m) => m.id === curModel)) return;
    setDraftSetting("model", "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, providerModels.length]);

  // 推理档位只认模型自己声明的那份（对齐 ccweb 的 effortChoices）：
  // 模型没声明档位就没有「推理等级」这一项，也不编一套 low/medium/high 兜底。
  const efforts = useMemo(
    () => modelEfforts(providerId, curModel, providers?.data, models),
    [providerId, curModel, providers, models],
  );
  // 当前档位若不在候选里（换了模型 / 旧记录）一律回落「默认」（空串 = 不声明）。
  const shownEffort = normalizeEffort(efforts, curEffort);

  const turns = snapshot?.turns ?? [];
  const tokenUsage = snapshot?.tokenUsage;
  // 轮数 / 工具数 / 事件数：只数已加载的 turns（与 ccweb 同口径——这两个数是
  // 「这一页里有什么」的性质，不是会话统量；轮数在 codex 侧是 turns.length）。
  const stats = useMemo(() => {
    let tools = 0;
    let events = 0;
    for (const t of turns) {
      for (const it of t.items) {
        events += 1;
        if (isProcessItem(it)) tools += 1;
      }
    }
    return { turns: turns.length, tools, events };
  }, [turns]);
  const activeTurn = [...turns].reverse().find((t) => t.status === "inProgress");
  const isRunning = activeTurn != null || (snapshot?.status === "active" && turns.length > 0);
  const queue = ts?.queue;
  const queueCount = queue?.items?.length ?? 0;
  const canSteerQueue = isRunning && queueCount > 0 && !text.trim() && attachments.length === 0;
  const primaryMode: SubmitMode = resolveSubmitMode(busyEnterPref, isRunning, false);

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

  const submit = async (modeOverride?: SubmitMode) => {
    const t = text.trim();
    // 空草稿 + Cmd/Ctrl+Enter（强制模式）且队列里有消息：把排队消息全部插话发出去（对齐 dsh）。
    if (!t && attachments.length === 0) {
      if (modeOverride && canSteerQueue) {
        await queueAction("steerAll");
      }
      return;
    }
    const mode: SubmitMode = modeOverride || primaryMode;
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
    // 失败时把草稿与附件放回输入框（对齐 dsh 的草稿保留语义）。
    const prevText = text;
    const prevAtt = attachments;
    setText("");
    setAttachments([]);
    try {
      await sendMessage(t, input.length ? input : undefined, mode);
    } catch {
      setText(prevText);
      setAttachments(prevAtt);
    }
  };

  const onPermission = async (key: PermissionPresetKey) => {
    if (isDangerousPreset(key) && !window.confirm(DANGER_CONFIRM)) return;
    const knobs = resolveKnobs({ key });
    if (conv) {
      await updateConvSettings({ permissionPreset: key, ...knobs });
    } else {
      setDraftSetting("permissionPreset", key);
      setDraftSetting("sandbox", knobs.sandbox);
      setDraftSetting("approvalPolicy", knobs.approvalPolicy);
      setDraftSetting("approvalsReviewer", knobs.approvalsReviewer);
    }
  };
  // 选模型：同时给出提供商与模型（草稿页可换提供商；已建 thread 的会话锁定）。
  // 新模型也支持当前档位就沿用它，否则回到「默认」（不声明推理等级）——与 ccweb 同口径。
  const onModel = async (provId: string, modelId: string) => {
    const nextEfforts = modelEfforts(provId, modelId, providers?.data, models);
    const nextEffort = normalizeEffort(nextEfforts, curEffort);
    await selectModel(provId, modelId, nextEffort);
  };
  const onEffort = async (v: string) => {
    await selectModel(providerId, curModel, v);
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
    <div
      ref={cardRef}
      className="rounded-panel border border-line bg-canvas p-2 shadow-soft transition focus-within:border-brand/40"
    >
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
          const native = e.nativeEvent;
          if (native.altKey || (native.getModifierState && native.getModifierState("AltGraph")) || (native.ctrlKey && native.metaKey)) return;
          const mode = resolveKeySubmit(native, busyEnterPref, isRunning);
          if (mode) {
            e.preventDefault();
            void submit(mode);
          }
        }}
        rows={3}
        placeholder={
          canSteerQueue
            ? "Ctrl/Cmd+Enter 把排队消息全部插话发送…"
            : "给 Codex 发消息，或输入 / 使用命令…"
        }
        className="w-full resize-none bg-transparent px-3 pt-2 pb-1 text-[14px] text-ink placeholder:text-faint outline-none pointer-coarse:text-[16px]"
      />

      {/* 工具条是容器查询的容器（对齐 ccweb）：权限档位与 Plan 的文本按**这一行**的
          实际宽度折叠（不是视口）——侧栏拖宽、右侧栏展开、手机上都跟着可用空间走。
          窄到放不下时只留图标：图标本身跟着当前档位换，是「现在是哪一档」的线索，
          文本折掉后靠 aria-label / title 带上完整文案。 */}
      <div className="@container flex flex-wrap items-center gap-1.5 px-1.5 pb-1">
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
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted transition hover:bg-panel-strong hover:text-ink disabled:opacity-40 pointer-coarse:h-10 pointer-coarse:w-10"
        >
          <IconPlus size={17} className="pointer-coarse:h-[19px] pointer-coarse:w-[19px]" />
        </button>

        {/* 权限模式：4 档预设的一级列表（与 dsh 同一套档位） */}
        <PermissionMenu
          sandbox={curSandbox}
          approval={curApproval}
          reviewer={curReviewer}
          onPick={(k) => void onPermission(k)}
          labelClassName="@max-[460px]:hidden"
        />

        {/* Plan 模式（逐轮开关，在输入框工具条内，对齐 ccweb 把模式放工具条的做法） */}
        <button
          type="button"
          title="Plan 模式（逐轮开关：本轮只规划不执行）"
          aria-label="Plan 模式"
          aria-pressed={planActive}
          onClick={pickPlan}
          className={`flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] font-medium outline-none transition pointer-coarse:h-10 pointer-coarse:text-[12.5px] ${
            planActive
              ? "bg-brand text-on-brand hover:bg-brand-hover"
              : "text-muted hover:bg-panel-strong hover:text-ink"
          }`}
        >
          <IconFileText size={13} className="shrink-0 pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
          <span className="@max-[460px]:hidden">Plan</span>
        </button>

        {/* 模型 + 推理等级（提供商与模型融合，一级入口） */}
        <ModelMenu
          providers={providers?.data}
          models={models}
          providerId={providerId}
          lockProvider={providerLocked}
          curModel={curModel}
          curEffort={shownEffort}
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
              className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-canvas transition hover:opacity-90 pointer-coarse:h-10 pointer-coarse:w-10"
            >
              <IconStop size={13} className="pointer-coarse:h-[15px] pointer-coarse:w-[15px]" />
            </button>
          )}
          <button
            type="button"
            disabled={sendDisabled}
            onClick={() => void submit()}
            aria-label={isRunning && text.trim() ? (primaryMode === "steer" ? "插话发送" : "排队发送") : "发送"}
            title={
              isRunning && text.trim()
                ? primaryMode === "steer"
                  ? `插话发送（Enter，插进当前轮）\nCtrl/Cmd+Enter：排队发送`
                  : `排队发送（Enter，下一轮发送）\nCtrl/Cmd+Enter：插话发送`
                : "发送（Enter）"
            }
            className="flex h-8 w-8 items-center justify-center rounded-full bg-brand text-on-brand transition hover:bg-brand-hover disabled:opacity-40 pointer-coarse:h-10 pointer-coarse:w-10"
          >
            <IconSend size={15} className="pointer-coarse:h-[17px] pointer-coarse:w-[17px]" />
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
      <div className={centered ? "" : "mx-auto w-full min-w-0 max-w-[var(--chat-content-width,820px)]"}>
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

        {queueCount > 0 && <QueueDock queue={queue} running={isRunning} />}

        {card}

        {/* 触屏无物理键盘，Enter 提示没有意义；用量块仍照常显示。
            左半边是操作提示（手机上整格不渲染），右边是轮数 / 累计 / 占用圆环。 */}
        <div className="mt-1.5 flex items-center justify-between gap-2 px-1 text-[10.5px] text-faint">
          {!touch && (
            <span className="hidden min-w-0 flex-1 truncate sm:inline">
              {isRunning
                ? `Enter ${busyEnterPref === "steer" ? "插话发送" : "排队发送"} · Ctrl/Cmd+Enter ${busyEnterPref === "steer" ? "排队" : "插话"}`
                : "Enter 发送 · Shift+Enter 换行"}
            </span>
          )}
          <UsageStats
            usage={tokenUsage}
            sessionStats={conv?.sessionStats}
            turns={stats.turns}
            tools={stats.tools}
            events={stats.events}
          />
        </div>
      </div>

      {/* 浮层：添加菜单（贴输入卡上方、与它等宽，对齐 ccweb / DSH） / 工作区菜单 */}
      <Menu
        open={addAnchor !== null}
        anchor={addAnchor}
        attachTo={cardRef.current}
        items={addItems}
        onClose={() => setAddAnchor(null)}
      />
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
