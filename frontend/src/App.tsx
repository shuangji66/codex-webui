import { useEffect, useState } from "react";
import { useAppStore } from "./store/useAppStore";
import { LeftSidebar } from "./components/layout/LeftSidebar";
import { TopBar } from "./components/layout/TopBar";
import { MessageList } from "./components/chat/MessageList";
import { Composer } from "./components/chat/Composer";
import { RightSidebar } from "./components/right/RightSidebar";
import { LoginGate } from "./components/settings/LoginGate";
import { SettingsDrawer, type SettingsTabKey } from "./components/settings/SettingsDrawer";
import { DirSettingsPage } from "./components/settings/DirSettingsPage";
import {
  HooksPage,
  McpPage,
  ModelsPage,
  ProvidersPage,
  SkillsPage,
} from "./components/settings/FeaturePages";
import { BrandMark, IconFolder, IconSparkles, IconTerminal } from "./components/common/Icons";
import { apiGet } from "./lib/api";
import { useSidebarCollapsed, setSidebarCollapsed } from "./lib/sidebarCollapsed";

export function App() {
  const needsLogin = useAppStore((s) => s.needsLogin);
  const info = useAppStore((s) => s.info);
  const bootstrap = useAppStore((s) => s.bootstrap);
  const view = useAppStore((s) => s.view);
  const sidebarCollapsed = useSidebarCollapsed();

  const [mobileSidebar, setMobileSidebar] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey>("general");
  // 没有托管 codex 且 PATH 也没有时提示一次（可去部署页一键安装）。
  const [showDeployHint, setShowDeployHint] = useState(false);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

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

  return (
    <div className="no-pulse flex h-full overflow-hidden bg-canvas text-ink">
      {/* 桌面左侧栏（280px，可收起成 64px 图标栏） */}
      <div className="hidden h-full md:block">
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
          <div className="relative z-10 h-full">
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
      <main className="relative flex min-w-0 flex-1 flex-col">
        <TopBar onOpenMobileSidebar={() => setMobileSidebar(true)} />
        <ErrorBanner />
        {showDeployHint && <DeployHintBanner onOpen={() => openSettings("deploy")} onClose={() => setShowDeployHint(false)} />}

        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            {view === "chat" && <ChatView />}
            {view === "models" && (
              <FeaturePageShell>
                <ModelsPage />
              </FeaturePageShell>
            )}
            {view === "providers" && (
              <FeaturePageShell>
                <ProvidersPage />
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
            {view === "dirs" && <DirSettingsPage />}
          </div>
          <RightSidebarDesktop />
        </div>
      </main>

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        initialTab={settingsTab}
      />
    </div>
  );
}

function FeaturePageShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full overflow-y-auto px-4 pb-8 pt-4 md:px-8 md:pt-6">{children}</div>
  );
}

function RightSidebarDesktop() {
  const rightOpen = useAppStore((s) => s.rightOpen);
  const view = useAppStore((s) => s.view);
  if (!rightOpen || view !== "chat") return null;
  return (
    <div className="hidden h-full w-[380px] shrink-0 border-l border-line bg-panel lg:block">
      <RightSidebar />
    </div>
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
        className="rounded-[8px] bg-brand px-2.5 py-1 text-[11px] font-medium text-white hover:bg-brand-hover"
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

  const conv = conversations.find((c) => c.id === activeId) || null;
  const ts = conv?.threadId ? byThread[conv.threadId] : null;
  const snapshot = ts?.snapshot ?? null;

  if (!conv) return <NewChatView />;

  return (
    <>
      {snapshot ? (
        <MessageList
          snapshot={snapshot}
          pending={ts?.pending ?? []}
          onResolve={resolveApproval}
        />
      ) : (
        <div className="flex-1" />
      )}
      <Composer />
    </>
  );
}

// 新对话页（对齐 ccweb / dsh）：整页垂直居中，品牌 + 标题 + 建议卡片 + 居中的输入框。
function NewChatView() {
  const sendMessage = useAppStore((s) => s.sendMessage);
  const cards = [
    {
      title: "审查当前仓库",
      prompt: "帮我检查一下当前 git 状态，并总结最近的改动。",
      icon: <IconTerminal size={15} />,
    },
    {
      title: "解释代码结构",
      prompt: "请介绍一下这个仓库的目录结构和主要模块。",
      icon: <IconFolder size={15} />,
    },
    {
      title: "规划一个改动",
      prompt: "请先只读代码，给我一份实现新功能的详细计划。",
      icon: <IconSparkles size={15} />,
    },
  ];
  return (
    <div className="thin-scroll flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-6 pt-6 md:px-6">
      <div className="mx-auto my-auto w-full max-w-3xl">
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <div className="flex items-center justify-center gap-2.5">
            <BrandMark size={34} />
            <span className="text-[21px] font-semibold tracking-tight text-ink">
              今天想让 Codex 做什么？
            </span>
            {/* 与左侧图标等宽的空位：让标题本身落在中轴上（对齐 ccweb 的做法） */}
            <span aria-hidden="true" className="w-[34px] shrink-0" />
          </div>
        </div>

        <div className="mb-4 grid w-full gap-3 sm:grid-cols-3">
          {cards.map((c) => (
            <button
              key={c.title}
              type="button"
              onClick={() => void sendMessage(c.prompt)}
              className="rounded-card border border-line bg-panel/60 p-3.5 text-left transition hover:border-brand/40 hover:bg-panel"
            >
              <div className="mb-1.5 flex items-center gap-1.5 text-brand">{c.icon}</div>
              <div className="text-[13px] font-medium text-ink">{c.title}</div>
              <div className="mt-1 text-[11.5px] leading-relaxed text-muted">{c.prompt}</div>
            </button>
          ))}
        </div>

        <Composer centered />
      </div>
    </div>
  );
}
