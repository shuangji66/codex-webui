import { useEffect, useState, type ReactNode } from "react";
import { useAppStore } from "../../store/useAppStore";
import { apiGet, apiPost, type Settings } from "../../lib/api";
import {
  Section,
  SettingRow,
  SettingRows,
  SettingsPage,
  SETTINGS_INPUT,
} from "../common/Section";
import { Button } from "../common/Button";
import { DirsPane } from "./DirSettingsPage";
import { DeployPage } from "./DeployPage";
import {
  BrandMark,
  IconClose,
  IconFolder,
  IconInfo,
  IconLock,
  IconSettings,
  IconSliders,
  IconTerminal,
} from "../common/Icons";
import { SANDBOX_MODES, APPROVAL_POLICIES } from "../../transport/types";

// SettingsDrawer 对齐 ccweb 的 SettingsDrawer 形态：
//   - 居中弹窗（桌面 82vh / 宽 900px、圆角 16px），移动端铺满视口；
//   - 顶部标题栏（「设置」+ 关闭按钮）；左列 136px 竖导航，右列滚动内容区；
//   - 打开过的页签保留挂载（hidden），滚动位置与表单状态不丢。

export type SettingsTabKey = "general" | "cli" | "dirs" | "deploy" | "access" | "about";

const NAV_ITEMS: Array<{ key: SettingsTabKey; label: string; icon: ReactNode }> = [
  { key: "general", label: "通用", icon: <IconSettings size={16} /> },
  { key: "cli", label: "CLI", icon: <IconTerminal size={16} /> },
  { key: "dirs", label: "目录", icon: <IconFolder size={16} /> },
  { key: "deploy", label: "部署", icon: <IconSliders size={16} /> },
  { key: "access", label: "访问", icon: <IconLock size={16} /> },
  { key: "about", label: "关于", icon: <IconInfo size={16} /> },
];

export function SettingsDrawer({
  open,
  onClose,
  initialTab,
}: {
  open: boolean;
  onClose: () => void;
  initialTab?: SettingsTabKey;
}) {
  const [tab, setTab] = useState<SettingsTabKey>(initialTab ?? "general");
  const [visited, setVisited] = useState<Set<SettingsTabKey>>(() => new Set([initialTab ?? "general"]));

  useEffect(() => {
    if (open) setTab(initialTab ?? "general");
  }, [open, initialTab]);

  useEffect(() => {
    setVisited((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [tab]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[1px] md:p-6">
      <div className="flex h-[100dvh] max-h-[100dvh] w-full flex-col overflow-hidden bg-canvas shadow-xl md:h-[82vh] md:max-h-[84vh] md:max-w-[900px] md:rounded-2xl md:border md:border-line">
        {/* 标题栏 */}
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
          <span className="text-[14px] font-semibold text-ink">设置</span>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭设置"
            className="rounded-md p-1.5 text-muted hover:bg-panel-strong hover:text-ink"
          >
            <IconClose size={17} />
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          {/* 左侧竖导航（136px，与 ccweb w-34 一致） */}
          <nav className="thin-scroll flex shrink-0 gap-1 overflow-x-auto border-b border-line bg-panel/50 px-2 py-2 md:w-34 md:flex-col md:border-b-0 md:border-r md:px-2.5 md:py-3">
            {NAV_ITEMS.map((item) => {
              const active = tab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-current={active ? "page" : undefined}
                  onClick={() => setTab(item.key)}
                  className={`flex shrink-0 items-center gap-2 rounded-[10px] px-3 py-2 text-[12.5px] transition ${
                    active
                      ? "bg-canvas font-medium text-ink shadow-sm dark:bg-line-strong"
                      : "text-muted hover:bg-black/[0.04] hover:text-ink dark:hover:bg-white/[0.06]"
                  }`}
                >
                  <span className={active ? "text-brand" : ""}>{item.icon}</span>
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* 右内容区 */}
          <div className="flex min-h-0 flex-1 flex-col">
            <Pane active={tab === "general"} mount={tab === "general" || visited.has("general")}>
              <GeneralPane />
            </Pane>
            <Pane active={tab === "cli"} mount={tab === "cli" || visited.has("cli")}>
              <CliPane />
            </Pane>
            <Pane active={tab === "dirs"} mount={tab === "dirs" || visited.has("dirs")}>
              <DirsPane />
            </Pane>
            <Pane active={tab === "deploy"} mount={tab === "deploy" || visited.has("deploy")}>
              <DeployPage />
            </Pane>
            <Pane active={tab === "access"} mount={tab === "access" || visited.has("access")}>
              <AccessPane />
            </Pane>
            <Pane active={tab === "about"} mount={tab === "about" || visited.has("about")}>
              <AboutPane />
            </Pane>
          </div>
        </div>
      </div>
    </div>
  );
}

const SCROLL = "thin-scroll h-full overflow-y-auto px-4 pb-8 pt-4 md:px-8 md:pb-8 md:pt-6";

function Pane({ active, mount, children }: { active: boolean; mount: boolean; children: ReactNode }) {
  if (!mount) return null;
  return <div className={active ? SCROLL : "hidden"}>{children}</div>;
}

// ---- 通用：主题、字号、默认权限与模型 ----

function GeneralPane() {
  const info = useAppStore((s) => s.info);
  const [st, setSt] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);
  const [theme, setTheme] = useState<string>(() => {
    try {
      return localStorage.getItem("codexwebui-theme") || "system";
    } catch {
      return "light";
    }
  });
  const [fontSize, setFontSize] = useState<number>(() => {
    try {
      return parseInt(localStorage.getItem("codexwebui-font-size") || "15", 10) || 15;
    } catch {
      return 15;
    }
  });

  useEffect(() => {
    apiGet<Settings>("/api/settings").then(setSt).catch(() => {});
  }, []);

  const applyTheme = (pref: string) => {
    setTheme(pref);
    const dark =
      pref === "dark" ||
      (pref === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      localStorage.setItem("codexwebui-theme", pref);
    } catch {
      // ignore
    }
  };

  const applyFont = (n: number) => {
    setFontSize(n);
    document.documentElement.style.setProperty("--chat-font-size", `${n}px`);
    try {
      localStorage.setItem("codexwebui-font-size", String(n));
    } catch {
      // ignore
    }
  };

  const saveServer = async (patch: Partial<Settings>) => {
    if (!st) return;
    const next = { ...st, ...patch };
    setSt(next);
    await apiPost("/api/settings", next);
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  return (
    <SettingsPage title="通用" desc="外观与本应用的新对话默认配置（只影响新对话）。">
      <Section title="外观">
        <SettingRows>
          <SettingRow title="主题" desc="跟随系统或固定浅色/深色。">
            <select value={theme} onChange={(e) => applyTheme(e.target.value)} className={`${SETTINGS_INPUT} h-8`}>
              <option value="system">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </SettingRow>
          <SettingRow title="正文字号" desc="对话正文与代码字号按比例派生。">
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => applyFont(Math.max(12, fontSize - 1))} disabled={fontSize <= 12}>
                −
              </Button>
              <span className="w-12 text-center mono text-[12px]">{fontSize}px</span>
              <Button size="sm" onClick={() => applyFont(Math.min(20, fontSize + 1))} disabled={fontSize >= 20}>
                +
              </Button>
            </div>
          </SettingRow>
        </SettingRows>
      </Section>

      <Section
        title="新对话默认权限与模型"
        desc="只作用于新建会话；进行中的会话在输入框工具条单独切换。"
        actions={saved ? <span className="text-[11px] text-ok">已保存</span> : undefined}
      >
        {st && (
          <SettingRows>
            <SettingRow title="默认沙箱" desc="read-only / workspace-write / danger-full-access。">
              <select
                value={st.defaultSandbox || "workspace-write"}
                onChange={(e) => void saveServer({ defaultSandbox: e.target.value })}
                className={`${SETTINGS_INPUT} h-8`}
              >
                {SANDBOX_MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </SettingRow>
            <SettingRow title="默认审批策略" desc="untrusted / on-request / never。">
              <select
                value={st.defaultApprovalPolicy || "on-request"}
                onChange={(e) => void saveServer({ defaultApprovalPolicy: e.target.value })}
                className={`${SETTINGS_INPUT} h-8`}
              >
                {APPROVAL_POLICIES.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </SettingRow>
            <SettingRow title="默认模型 id" desc="留空用 codex 默认模型（model/list 的默认项）。">
              <input
                defaultValue={st.defaultModel || ""}
                onBlur={(e) => {
                  if (e.target.value !== (st.defaultModel || "")) void saveServer({ defaultModel: e.target.value });
                }}
                placeholder="例如 gpt-6.3-astra"
                className={`${SETTINGS_INPUT} h-8 w-44 mono`}
              />
            </SettingRow>
          </SettingRows>
        )}
      </Section>

      {info?.authRequired && (
        <Section title="登录">
          <Button
            size="sm"
            variant="danger"
            onClick={() => {
              localStorage.removeItem("codexwebui-token");
              window.location.reload();
            }}
          >
            退出当前登录
          </Button>
        </Section>
      )}
    </SettingsPage>
  );
}

// ---- CLI：codex 二进制路径、CODEX_HOME、路径围栏 ----

function CliPane() {
  const [st, setSt] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);
  const [binAtOpen, setBinAtOpen] = useState("");

  useEffect(() => {
    apiGet<Settings>("/api/settings").then((s) => {
      setSt(s);
      setBinAtOpen(s.codexBinary || "");
    }).catch(() => {});
  }, []);

  const save = async () => {
    if (!st) return;
    await apiPost("/api/settings", st);
    // 二进制路径属于进程启动参数：保存后直接重启 app-server 生效。
    const binChanged = binAtOpen !== (st.codexBinary || "");
    if (binChanged) {
      setBinAtOpen(st.codexBinary || "");
      await apiPost("/api/codex/apply-path");
    }
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };

  if (!st) return null;

  return (
    <SettingsPage
      title="CLI"
      desc="codex 二进制的启动方式。使用「部署」页按版本管理时，这里的路径留空即可。"
      status={
        <Button variant="primary" size="sm" onClick={() => void save()}>
          保存
        </Button>
      }
    >
      {saved && <p className="text-[11.5px] text-ok">已保存。已保存。二进制路径变更已自动重启 codex app-server 生效。</p>}
      <Section title="二进制与环境">
        <SettingRows>
          <SettingRow
            title="codex 二进制路径"
            desc="留空 = 优先用「部署」页托管的生效版本，其次 PATH 上的 codex。保存时自动重启 codex app-server。"
          >
            <input
              value={st.codexBinary || ""}
              onChange={(e) => setSt({ ...st, codexBinary: e.target.value })}
              placeholder="留空自动选择（推荐）"
              className={`${SETTINGS_INPUT} h-8 w-64 mono`}
            />
          </SettingRow>
          <SettingRow title="CODEX_HOME" desc="codex 的配置与会话目录；留空继承进程环境。">
            <input
              value={st.codexHome || ""}
              onChange={(e) => setSt({ ...st, codexHome: e.target.value })}
              placeholder="例如 ~/.codex"
              className={`${SETTINGS_INPUT} h-8 w-64 mono`}
            />
          </SettingRow>
          <SettingRow title="默认工作目录 (cwd)" desc="留空 = 当前工作区（「目录」页设置）。">
            <input
              value={st.defaultCwd || ""}
              onChange={(e) => setSt({ ...st, defaultCwd: e.target.value })}
              className={`${SETTINGS_INPUT} h-8 w-64 mono`}
            />
          </SettingRow>
        </SettingRows>
      </Section>

      <Section title="路径围栏" desc="限制文件浏览器与 Git 面板能访问的根目录；会话 cwd 不受这里限制。">
        <textarea
          rows={4}
          value={(st.allowedRoots || []).join("\n")}
          onChange={(e) =>
            setSt({
              ...st,
              allowedRoots: e.target.value
                .split("\n")
                .map((x) => x.trim())
                .filter(Boolean),
            })
          }
          placeholder="每行一个绝对路径；留空不限制"
          className={`${SETTINGS_INPUT} w-full mono`}
        />
      </Section>
    </SettingsPage>
  );
}

function AccessPane() {
  const info = useAppStore((s) => s.info);
  return (
    <SettingsPage title="访问" desc="本服务的网络入口与鉴权规则。">
      <Section title="入口通道">
        <div className="rounded-xl border border-line bg-panel/50 p-3 text-[12px] leading-relaxed text-ink-2 space-y-1.5">
          <div>
            当前通道：
            <span className="font-medium text-ink">
              {info?.channel === "unix" ? "飞牛网关（unix socket）" : "TCP 直连"}
            </span>
          </div>
          <p className="text-[11.5px] text-muted">
            unix 通道由飞牛网关验登录态，本服务免访问密码；TCP 通道若设置访问密码需登录后使用。
          </p>
        </div>
      </Section>
    </SettingsPage>
  );
}

function AboutPane() {
  const info = useAppStore((s) => s.info);
  return (
    <SettingsPage
      title="关于"
      desc="把本地 codex CLI 包成可视化 Web 界面，消息、思考、工具卡片、diff 与审批全部结构化渲染。"
    >
      <div className="flex items-start gap-3">
        <BrandMark size={40} className="shrink-0" />
        <div>
          <h3 className="text-[15px] font-semibold text-ink">codex-webui</h3>
          {info?.version && <p className="text-[11.5px] text-muted">版本 {info.version}</p>}
        </div>
      </div>
      <Section title="参考项目" desc="交互形态与领域模型的参考。">
        <ul className="space-y-2 text-[12px] leading-relaxed text-ink-2">
          <li>
            <span className="font-medium text-ink">ccweb</span> — Web 控制台外壳、设置与目录授权形态
          </li>
          <li>
            <span className="font-medium text-ink">DeepSeek Harness</span> — 权限两维（沙箱 × 审批）与子代理领域模型
          </li>
          <li>
            <span className="font-medium text-ink">OpenAI Codex</span> — codex app-server 协议（JSON-RPC 2.0）
          </li>
        </ul>
      </Section>
    </SettingsPage>
  );
}
