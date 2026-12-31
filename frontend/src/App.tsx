import { useEffect, useState } from "react";
import { useAppStore } from "./store/useAppStore";
import { LeftSidebar } from "./components/layout/LeftSidebar";
import { TopBar } from "./components/layout/TopBar";
import { MessageList } from "./components/chat/MessageList";
import { PendingDock } from "./components/chat/PendingDock";
import { Composer } from "./components/chat/Composer";
import { RightSidebar } from "./components/right/RightSidebar";
import { LoginGate } from "./components/settings/LoginGate";
import { SettingsDrawer, type SettingsTabKey } from "./components/settings/SettingsDrawer";
import { DirSettingsPage } from "./components/settings/DirSettingsPage";
import { HooksPage, SkillsPage } from "./components/settings/FeaturePages";
import { UsagePage } from "./components/settings/UsagePage";
import { HistoryPage } from "./components/settings/HistoryPage";
import { McpPage } from "./components/settings/McpPage";
import { ModelsPage } from "./components/settings/ModelsPage";
import { BrandMark } from "./components/common/Icons";
import { SystemDialogs } from "./components/common/SystemDialogs";
import { apiGet } from "./lib/api";
import { useSidebarCollapsed, setSidebarCollapsed } from "./lib/sidebarCollapsed";
import {
  DOCK_MIN,
  RIGHTBAR_DEFAULT,
  RIGHTBAR_MAX,
  RIGHTBAR_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  chatContentWidth,
  computeColumns,
} from "./lib/columns";
import { setLeftWidth, setRightWidth, useLeftWidth, useRightWidth } from "./lib/panelWidths";
import { DragHandle, useElementWidth } from "./components/layout/DragHandle";

export function App() {
  const needsLogin = useAppStore((s) => s.needsLogin);
  const info = useAppStore((s) => s.info);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const view = useAppStore((s) => s.view);
  const sidebarCollapsed = useSidebarCollapsed();
  const rightOpen = useAppStore((s) => s.rightOpen);
  const leftWidth = useLeftWidth();
  const rightWidth = useRightWidth();
  const [viewport, setViewport] = useState(() => window.innerWidth);

  const [mobileSidebar, setMobileSidebar] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>("general");
  // 没有托管 codex 且 PATH 也没有时提示一次（可去部署页一键安装）。
  const [showDeployHint, setShowDeployHint] = useState(false);
  // 浮层态的右侧栏要独占整个视口，抽屉打开时顺手关掉左侧栏抽屉。
  useEffect(() => {
    if (rightOpen && viewport < DOCK_MIN) setMobileSidebar(false);
  }, [rightOpen, viewport]);
  // 对话区实际宽度由容器自己量（窄屏时左栏是抽屉、宽度不由 columns 决定），
  // 量出来再按 dsh 的比例算出正文列宽，消息区与输入框共用这一份。
  // **必须在提前 return 之前调**：hook 数量在登录态 / 加载态之间必须一致。
  const [centerRef, centerWidth] = useElementWidth<HTMLDivElement>();

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // 视口宽度是响应式的：窗口缩小时右栏要自己跟着变窄 / 让位，不能等用户拖一下才被夹住。
  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 检查 codex 部署状态：未安装任何版本时给顶部引导横幅（只在首次挂载查一次）。
  useEffect(() => {
    if (!info || needsLogin) return;
    apiGet<{ installed?: unknown[]; currentBin?: string }>("/api/codex/status")
      .then((st) => {
        if ((!st.installed || st.installed.length === 0) && !st.currentBin) {
          setShowDeployHint(true);
        }
      })
      .catch(() => {});
  }, [info?.appServer, needsLogin]);

  const openSettings = (tab: SettingsTabKey = "general") => {
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  if (needsLogin) return <LoginGate />;
  if (!info) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas text-sm text-muted">
        正在连接后端…
      </div>
    );
  }

  const columns = computeColumns(viewport, sidebarCollapsed ? 0 : leftWidth, rightOpen && view === "chat" ? rightWidth : 0);
  const chatWidth = chatContentWidth(centerWidth);

  return (
    <div className="no-pulse relative flex h-full overflow-hidden bg-canvas text-ink">
      {/* 桌面左侧栏：宽度由用户拖动决定（264–420，默认 280），可收起成 64px 图标栏 */}
      <div className="hidden h-full shrink-0 md:block" style={{ width: columns.sidebar }}>
        <LeftSidebar
          collapsed={sidebarCollapsed}
          onToggleCollapse={() => setSidebarCollapsed(!sidebarCollapsed)}
          onOpenSettings={openSettings}
        />
      </div>

      {/* 移动端侧栏抽屉 */}
      {mobileSidebar && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <button
            type="button"
            aria-label="关闭侧栏"
            className="absolute inset-0 h-full w-full bg-black/40"
            onClick={() => setMobileSidebar(false)}
          />
          <div className="relative z-10 h-full w-[86vw] max-w-[330px] shadow-2xl">
            <LeftSidebar
              onCloseMobile={() => setMobileSidebar(false)}
              onOpenSettings={(tab) => {
                setMobileSidebar(false);
                openSettings(tab ?? "general");
              }}
            />
          </div>
        </div>
      )}

      {/* 主区 */}
      <main ref={centerRef} className="relative flex min-w-0 flex-1 flex-col">
        <TopBar
          onOpenMobileSidebar={() => {
            setMobileSidebar(true);
            if (rightOpen) useAppStore.getState().toggleRight(false);
          }}
        />
        <ErrorBanner />
        {showDeployHint && <DeployHintBanner onOpen={() => openSettings("deploy")} onClose={() => setShowDeployHint(false)} />}

        <div
          className="flex min-h-0 flex-1"
          style={{ "--chat-content-width": `${chatWidth}px` } as React.CSSProperties}
        >
          <div className="flex min-w-0 flex-1 flex-col">
            {view === "chat" && <ChatView />}
            {view === "models" && (
              <FeaturePageShell>
                <ModelsPage />
              </FeaturePageShell>
            )}
            {view === "mcp" && (
              <FeaturePageShell>
                <McpPage />
              </FeaturePageShell>
            )}
            {view === "skills" && (
              <FeaturePageShell>
                <SkillsPage />
              </FeaturePageShell>
            )}
            {view === "hooks" && (
              <FeaturePageShell>
                <HooksPage />
              </FeaturePageShell>
            )}
            {view === "usage" && (
              <FeaturePageShell>
                <UsagePage />
              </FeaturePageShell>
            )}
            {view === "history" && (
              <FeaturePageShell>
                <HistoryPage />
              </FeaturePageShell>
            )}
            {view === "dirs" && <DirSettingsPage />}
          </div>
        </div>
      </main>

      {/* 右侧栏：视口够宽时停靠在 main 右侧（整高，不被 TopBar 压住）；
          窄于 DOCK_MIN 时按 ccweb 改为全屏抽屉浮层，否则移动端点顶栏的开关打开了也看不到面板。
          显隐只看 `columns.rightbar`（停靠态）或 `rightOpen`（浮层态），不再叠 `lg:block`：
          CSS 断点与 DOCK_MIN 差 24px，会在 1000–1023px 之间留下一条没有面板的孤立拖动条。 */}
      {viewport >= DOCK_MIN ? (
        <RightSidebarDesktop width={columns.rightbar} />
      ) : (
        rightOpen && view === "chat" && (
          <RightSidebarOverlay viewport={viewport} onClose={() => useAppStore.getState().toggleRight(false)} />
        )
      )}

      {/* 两条分栏拖动条：跨在分栏线上（外 4px / 内 4px），绝对定位在根容器上，
          与 dsh 的 DragHandle 同一做法——侧栏自己 overflow-hidden，线画在里面会被裁掉。 */}
      {!sidebarCollapsed && viewport >= 768 && (
        <DragHandle
          side="left"
          className="absolute inset-y-0 z-30 hidden w-2 -translate-x-1/2 md:block"
          style={{ left: columns.sidebar }}
          width={columns.sidebar}
          baseWidth={columns.sidebar}
          min={SIDEBAR_MIN}
          max={SIDEBAR_MAX}
          label="调整左侧栏宽度"
          onDrag={(px) => setLeftWidth(px)}
          onReset={() => setLeftWidth(SIDEBAR_DEFAULT)}
        />
      )}
      {columns.rightbar > 0 && (
        <DragHandle
          side="right"
          className="absolute inset-y-0 z-30 w-2 -translate-x-1/2"
          style={{ left: viewport - columns.rightbar }}
          width={columns.rightbar}
          baseWidth={columns.rightbar}
          min={RIGHTBAR_MIN}
          max={RIGHTBAR_MAX}
          label="调整右侧栏宽度"
          onDrag={(px) => setRightWidth(px)}
          onReset={() => setRightWidth(RIGHTBAR_DEFAULT)}
        />
      )}

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        initialTab={settingsTab}
      />
      <SystemDialogs />
    </div>
  );
}

function FeaturePageShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full overflow-y-auto px-4 pb-8 pt-4 md:px-8 md:pt-6">{children}</div>
  );
}

function RightSidebarDesktop({ width }: { width: number }) {
  const rightOpen = useAppStore((s) => s.rightOpen);
  const view = useAppStore((s) => s.view);
  if (!rightOpen || view !== "chat" || width <= 0) return null;
  return (
    <div className="hidden h-full shrink-0 md:block" style={{ width }}>
      <RightSidebar />
    </div>
  );
}

/** 窄屏右侧栏浮层（对齐 ccweb 的 RightSidebarDock 浮层态）：
 *  手机 (<768px) 全屏抽屉；平板 / 窄窗口 (768–DOCK_MIN) 460px 右侧抽屉 + 遮罩。 */
function RightSidebarOverlay({ viewport, onClose }: { viewport: number; onClose: () => void }) {
  const phone = viewport < 768;
  return (
    <>
      {!phone && (
        <button
          type="button"
          aria-label="关闭右侧栏"
          className="fixed inset-0 z-40 h-full w-full bg-black/35"
          onClick={onClose}
        />
      )}
      <div
        className={
          phone
            ? "fixed inset-0 z-50 h-[100dvh] w-full bg-canvas"
            : "fixed inset-y-0 right-0 z-50 h-[100dvh] w-full max-w-[460px] bg-canvas shadow-2xl"
        }
      >
        <RightSidebar onClose={onClose} />
      </div>
    </>
  );
}

function ErrorBanner() {
  const error = useAppStore((s) => s.errorBanner);
  const clear = useAppStore((s) => s.clearError);
  if (!error) return null;
  return (
    <div className="mx-4 mt-2 flex items-center justify-between rounded-xl border border-danger/30 bg-danger/10 px-3 py-2 text-[11.5px] text-danger">
      <span className="break-all">{error}</span>
      <button type="button" onClick={clear} className="ml-3 shrink-0 underline">
        关闭
      </button>
    </div>
  );
}

function DeployHintBanner({ onOpen, onClose }: { onOpen: () => void; onClose: () => void }) {
  return (
    <div className="mx-4 mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-brand/30 bg-brand-soft px-3 py-2 text-[11.5px] text-ink">
      <span className="flex-1">还没检测到 codex CLI 二进制：可在「设置 → 部署」一键安装最新版本。</span>
      <button
        type="button"
        onClick={onOpen}
        className="rounded-[8px] bg-brand px-2.5 py-1 text-[11px] font-medium text-on-brand hover:bg-brand-hover"
      >
        去部署
      </button>
      <button type="button" onClick={onClose} className="px-1.5 text-muted hover:text-ink">
        暂不
      </button>
    </div>
  );
}

// 只有「新对话页」（草稿态：没有当前会话）用居中布局；一旦落到一条真实会话上，
// 一律走贴底的消息流布局（对齐 ccweb：居中页只属于还没开始的那张页）。
function ChatView() {
  const activeId = useAppStore((s) => s.activeConversationId);
  const conversations = useAppStore((s) => s.conversations);
  const byThread = useAppStore((s) => s.byThread);
  const resolveApproval = useAppStore((s) => s.resolveApproval);
  const showSubagent = useAppStore((s) => s.showSubagent);

  const conv = conversations.find((c) => c.id === activeId) || null;
  const ts = conv?.threadId ? byThread[conv.threadId] : null;
  const snapshot = ts?.snapshot ?? null;

  if (!conv) return <NewChatView />;

  return (
    <>
      {snapshot ? (
        <MessageList snapshot={snapshot} echoes={ts?.echoes} />
      ) : (
        <div className="flex-1" />
      )}
      {/* 审批 / 提问浮层挂在输入框上方（覆盖消息区，不占布局高度）：消息区是滚动容器，
          卡片挂在文档流末尾时往上翻历史就看不见，而审批是阻塞的。 */}
      <div className="relative shrink-0">
        <PendingDock
          pending={ts?.pending ?? []}
          onResolve={resolveApproval}
          onOpenSubagent={showSubagent}
        />
        <Composer />
      </div>
    </>
  );
}

// 新对话页（对齐 ccweb / dsh）：整页垂直居中，品牌 + 标题 + 居中的输入框。
// 输入框宽度与对话正文列共用 `--chat-content-width`，落地成真实会话后中轴不跳。
function NewChatView() {
  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-6 pt-6 md:px-6">
      <div className="mx-auto my-auto w-full min-w-0 max-w-[var(--chat-content-width,820px)]">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <div className="flex items-center justify-center gap-2.5">
            <BrandMark size={34} />
            <span className="text-[21px] font-semibold tracking-tight text-ink">
              无界智联万象
            </span>
            {/* 与左侧图标等宽的空位：让标题本身落在中轴上（对齐 ccweb 的做法） */}
            <span aria-hidden="true" className="w-[34px] shrink-0" />
          </div>
        </div>

        <Composer centered />
      </div>
    </div>
  );
}
