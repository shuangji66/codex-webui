import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useAppStore } from "../../store/useAppStore";
import { apiGet, apiPost, loginAccess, setToken, type Settings, type SettingsPatch } from "../../lib/api";
import {
  LOGIN_TTL_DEFAULT,
  LOGIN_TTL_MAX,
  LOGIN_TTL_MIN,
  LOGIN_TTL_STEP,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  TCP_PORT_DEFAULT,
  TCP_PORT_MAX,
  TCP_PORT_MIN,
  clampLoginTTL,
  passwordIssue,
  validTCPPort,
  type PasswordIssue,
} from "../../lib/access";
import {
  Section,
  SettingRow,
  SettingRows,
  SettingsPage,
  SETTINGS_INPUT,
  SETTINGS_INPUT_INVALID,
  Stepper,
} from "../common/Section";
import { Button } from "../common/Button";
import { Switch } from "../common/Switch";
import { AcceleratePage } from "./AcceleratePage";
import { DirsPane } from "./DirSettingsPage";
import { DeployPage } from "./DeployPage";
import { RuntimesSettings } from "./RuntimesSettings";
import {
  BrandMark,
  IconAlert,
  IconCheck,
  IconClose,
  IconFolder,
  IconGauge,
  IconInfo,
  IconCpu,
  IconLock,
  IconSettings,
  IconSliders,
  IconTerminal,
} from "../common/Icons";
import {
  DANGER_CONFIRM,
  DEFAULT_PRESET_KEY,
  PERMISSION_PRESETS,
  isDangerousPreset,
  type PermissionPresetKey,
} from "../../lib/permissionPresets";
import {
  COLLAPSE_TIMINGS,
  FOLDED_REPLIES,
  PROCESS_VIEWS,
  setCollapseTiming,
  setFoldedReplies,
  setProcessView,
  useCollapseTiming,
  useFoldedReplies,
  useProcessView,
} from "../../lib/viewMode";

// SettingsDrawer 对齐 ccweb 的 SettingsDrawer 形态：
//   - 居中弹窗（桌面 82vh / 宽 900px、圆角 16px），移动端铺满视口；
//   - 顶部标题栏（「设置」+ 关闭按钮）；左列 136px 竖导航，右列滚动内容区；
//   - 打开过的页签保留挂载（hidden），滚动位置与表单状态不丢。

export type SettingsTabKey = "general" | "cli" | "dirs" | "accelerate" | "deploy" | "runtimes" | "access" | "about";

const NAV_ITEMS: Array<{ key: SettingsTabKey; label: string; icon: ReactNode }> = [
  { key: "general", label: "通用", icon: <IconSettings size={16} /> },
  { key: "cli", label: "CLI", icon: <IconTerminal size={16} /> },
  { key: "dirs", label: "目录", icon: <IconFolder size={16} /> },
  { key: "accelerate", label: "加速", icon: <IconGauge size={16} /> },
  { key: "deploy", label: "部署", icon: <IconSliders size={16} /> },
  { key: "runtimes", label: "运行时", icon: <IconCpu size={16} /> },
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[1px] md:p-6"
      // 点弹窗外部（遮罩本身）关闭（对齐 ccweb 的 Dialog closeOnBackdrop）。
      // 用 `e.target === e.currentTarget` 判「点在遮罩上」：面板是它唯一的子节点，
      // 点在面板内不会命中；挂到 body 的 Portal（菜单等）冒泡上来时 target 也不是它。
      // 用 mousedown 而不是 click：在面板里拖选文字、松手落在遮罩上不该关掉弹窗。
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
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
            <Pane active={tab === "accelerate"} mount={tab === "accelerate" || visited.has("accelerate")}>
              <AcceleratePage />
            </Pane>
            <Pane active={tab === "deploy"} mount={tab === "deploy" || visited.has("deploy")}>
              <DeployPage />
            </Pane>
            <Pane active={tab === "runtimes"} mount={tab === "runtimes" || visited.has("runtimes")}>
              <RuntimesSettings />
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

  const saveServer = async (patch: SettingsPatch) => {
    if (!st) return;
    // 只发改动的那几个字段（后端是局部更新）：整份回发会把「端口访问」那几项
    // 也一起带上，触发一次多余的监听调整。
    setSt({ ...st, ...patch });
    await apiPost("/api/settings", patch);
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

      <ProcessDisplaySection />

      <Section
        title="新对话默认权限与模型"
        desc="只作用于新建会话；进行中的会话在输入框工具条单独切换。"
        actions={saved ? <span className="text-[11px] text-ok">已保存</span> : undefined}
      >
        {st && (
          <SettingRows>
            <SettingRow title="默认权限档位" desc="仅可查看 / 工作区内修改 / 自动 / 完全权限。">
              <select
                value={st.defaultPermissionPreset || DEFAULT_PRESET_KEY}
                onChange={(e) => {
                  const key = e.target.value;
                  if (isDangerousPreset(key as PermissionPresetKey) && !window.confirm(DANGER_CONFIRM)) return;
                  void saveServer({ defaultPermissionPreset: key });
                }}
                className={`${SETTINGS_INPUT} h-8`}
              >
                {PERMISSION_PRESETS.map((p) => (
                  <option key={p.key} value={p.key}>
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
        <Section title="登录" desc="注销会同时吊销服务端会话，下次进入需重新输入访问密码。">
          <Button size="sm" variant="danger" onClick={() => void useAppStore.getState().logout()}>
            退出当前登录
          </Button>
        </Section>
      )}
    </SettingsPage>
  );
}

/**
 * 过程展示：思考过程与工具调用在对话里显示多少、什么时候收起。
 *
 * 这三项只存本设备（localStorage，见 lib/viewMode）——手机要挤、桌面可以宽松，
 * 和主题同理；改完立刻生效，不必保存到后端。
 */
function ProcessDisplaySection() {
  const view = useProcessView();
  const timing = useCollapseTiming();
  const replies = useFoldedReplies();

  const viewHint =
    view === "concise"
      ? "连续的过程折成一行摘要（已读取文件并执行了命令），点开才看每一步。"
      : view === "standard"
        ? "不分组：每一步各占一行，工具操作折成一行，点开看正文。"
        : "每一步都是完整卡片，命令、diff 与输出直接铺在对话里。";
  const timingHint =
    timing === "onComplete"
      ? "一轮跑完就把这一轮的过程收进开头一行，只留正文输出。"
      : "一轮跑完后过程仍然展开，等你发出下一条消息再收起来。";
  const repliesHint =
    replies === "all"
      ? "阶段回复与最终答案都保留，只收起过程。"
      : "被折叠的轮次只留最后一条回答，阶段回复随过程一起收起。";

  return (
    <Section title="过程展示" desc="思考过程与工具调用显示多少、什么时候收起。只作用于本机浏览器。">
      <SettingRows>
        <SettingRow title="展示档位" desc={viewHint}>
          <select
            value={view}
            onChange={(e) => setProcessView(e.target.value as typeof view)}
            className={`${SETTINGS_INPUT} h-8`}
          >
            {PROCESS_VIEWS.map((v) => (
              <option key={v} value={v}>
                {v === "concise" ? "简洁" : v === "standard" ? "标准" : "详细"}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow title="收起时机" desc={timingHint}>
          <select
            value={timing}
            onChange={(e) => setCollapseTiming(e.target.value as typeof timing)}
            className={`${SETTINGS_INPUT} h-8`}
          >
            {COLLAPSE_TIMINGS.map((t) => (
              <option key={t} value={t}>
                {t === "onComplete" ? "完成时收起" : "下次发送时收起"}
              </option>
            ))}
          </select>
        </SettingRow>
        <SettingRow title="收起后的回复" desc={repliesHint}>
          <select
            value={replies}
            onChange={(e) => setFoldedReplies(e.target.value as typeof replies)}
            className={`${SETTINGS_INPUT} h-8`}
          >
            {FOLDED_REPLIES.map((f) => (
              <option key={f} value={f}>
                {f === "all" ? "全部回复" : "仅最终回答"}
              </option>
            ))}
          </select>
        </SettingRow>
      </SettingRows>
    </Section>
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
    // 只发 CLI 页管的字段（局部更新）：整份回发会连「端口访问」一起带上。
    await apiPost("/api/settings", {
      codexBinary: st.codexBinary || "",
      codexHome: st.codexHome || "",
      defaultCwd: st.defaultCwd || "",
      allowedRoots: st.allowedRoots || [],
    });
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
  const loadInfo = useAppStore((s) => s.loadInfo);
  const saveSettings = useAppStore((s) => s.saveSettings);

  const [st, setSt] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [enabled, setEnabled] = useState(false);
  const [port, setPort] = useState(String(TCP_PORT_DEFAULT));
  const [ttl, setTTL] = useState(LOGIN_TTL_DEFAULT);
  const [pwd, setPwd] = useState("");

  const load = useCallback(async () => {
    try {
      const s = await apiGet<Settings>("/api/settings");
      setSt(s);
      setEnabled(Boolean(s.tcpEnabled));
      setPort(String(s.tcpPort ?? TCP_PORT_DEFAULT));
      setTTL(clampLoginTTL(s.loginTtlHours ?? LOGIN_TTL_DEFAULT));
    } catch {
      // 读不到设置：页面照常显示入口通道，保存会报错
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const passwordSet = Boolean(st?.tcpPasswordSet);
  const portValid = validTCPPort(port);
  const issue = pwd ? passwordIssue(pwd) : null;
  const pwdValid = pwd === "" || issue === null;
  const hasPassword = passwordSet || (pwd !== "" && issue === null);
  const dirty =
    st !== null &&
    (enabled !== Boolean(st.tcpEnabled) ||
      Number(port) !== (st.tcpPort ?? TCP_PORT_DEFAULT) ||
      ttl !== clampLoginTTL(st.loginTtlHours ?? LOGIN_TTL_DEFAULT) ||
      pwd !== "");
  const canSave = !saving && portValid && pwdValid && (!enabled || hasPassword) && dirty;

  const issueText = (v: PasswordIssue) => {
    switch (v) {
      case "short":
        return `密码至少 ${PASSWORD_MIN_LENGTH} 位`;
      case "long":
        return `密码最长 ${PASSWORD_MAX_LENGTH} 位`;
      case "control":
        return "密码不能包含控制字符";
      case "letter":
        return "密码需要包含字母";
      case "digit":
        return "密码需要包含数字";
      default:
        return "至少 8 位，需同时包含字母与数字。";
    }
  };

  const save = async () => {
    setSaveError(null);
    setNotice(null);
    setSaving(true);
    const turningOff = Boolean(st?.tcpEnabled) && !enabled;
    const patch: SettingsPatch = { tcpEnabled: enabled, tcpPort: Number(port) };
    if (ttl !== clampLoginTTL(st?.loginTtlHours ?? LOGIN_TTL_DEFAULT)) patch.loginTtlHours = ttl;
    if (pwd !== "") patch.tcpPassword = pwd;
    try {
      const next = await saveSettings(patch);
      setSt(next);
      setPwd("");
      await loadInfo();
      if (turningOff) {
        setNotice("端口访问已关闭，TCP 连接会随之断开；unix socket（网关）入口不受影响。");
      }
      // 正在用 TCP 访问时改密码：旧会话立刻失效，用刚输入的密码换一个新令牌，
      // 否则下一个请求就 401、看起来像「保存把自己锁在门外」。
      if (pwd !== "" && info?.channel === "tcp") {
        try {
          setToken(await loginAccess(pwd));
        } catch {
          setNotice("密码已更新，请刷新页面重新登录。");
        }
      }
    } catch (e) {
      // 端口被占用 / 权限不足等错误由后端在落盘前返回，这里就地显示。
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingsPage
      title="访问"
      desc="本机的 unix socket 入口免密；这里的开关只决定是否额外开一个 TCP 端口，以及登录它的方式。"
    >
      {info?.channel === "debug" && (
        <div className="flex items-start gap-2 rounded-xl border border-warn/35 bg-warn/[0.07] px-3 py-2 text-[11px] leading-relaxed text-warn">
          <IconAlert size={13} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1">
            调试模式：当前是通过本机回环地址 {info.debugAddr ?? ""} 访问的，不收访问密码。去掉 -addr 即恢复。
          </span>
        </div>
      )}

      <Section title="入口通道">
        <div className="space-y-1.5 rounded-xl border border-line bg-panel/50 p-3 text-[12px] leading-relaxed text-ink-2">
          <div>
            当前通道：
            <span className="font-medium text-ink">
              {info?.channel === "unix"
                ? "飞牛网关（unix socket）"
                : info?.channel === "debug"
                  ? "调试通道（本机回环）"
                  : "TCP 直连"}
            </span>
          </div>
          <p className="text-[11.5px] text-muted">
            unix 通道由飞牛网关验登录态，本服务免访问密码；TCP 通道若设置访问密码需登录后使用。
          </p>
        </div>
      </Section>

      <Section title="端口访问">
        <SettingRows>
          <SettingRow
            title="启用端口访问"
            desc={
              !enabled ? (
                "端口访问已关闭。"
              ) : info?.tcpListening ? (
                <span className="text-ok">监听中：端口 {info.tcpPort}</span>
              ) : (
                <span className="text-danger">当前没有在监听 TCP 端口。</span>
              )
            }
          >
            <Switch
              checked={enabled}
              onChange={(v) => {
                setEnabled(v);
                setSaveError(null);
              }}
              label="启用端口访问"
            />
          </SettingRow>

          <SettingRow
            stacked
            title="端口"
            desc={`TCP 通道监听的端口（${TCP_PORT_MIN}–${TCP_PORT_MAX}），只监听 IPv4。保存时后端会真的 bind 一次，被占用就报错、不落盘。`}
          >
            <input
              value={port}
              onChange={(e) => {
                setPort(e.target.value.replace(/[^\d]/g, ""));
                setSaveError(null);
              }}
              inputMode="numeric"
              spellCheck={false}
              aria-label="TCP 端口"
              className={`w-28 font-mono ${SETTINGS_INPUT} ${portValid ? "" : SETTINGS_INPUT_INVALID}`}
            />
            {!portValid && (
              <p className="mt-1 text-[11px] text-danger">
                端口必须在 {TCP_PORT_MIN}–{TCP_PORT_MAX} 之间
              </p>
            )}
            {info?.tcpError && (
              <p className="mt-1 break-words text-[11px] leading-relaxed text-danger">
                最近一次监听失败：{info.tcpError}
              </p>
            )}
          </SettingRow>

          <SettingRow
            title="登录有效期"
            desc={`登录一次可以保持多久（${LOGIN_TTL_MIN}–${LOGIN_TTL_MAX} 小时，默认 24）。会话表在服务端落盘，重启进程不会踢人。`}
          >
            <Stepper
              value={ttl}
              min={LOGIN_TTL_MIN}
              max={LOGIN_TTL_MAX}
              step={LOGIN_TTL_STEP}
              onChange={(next) => {
                setTTL(clampLoginTTL(next));
                setSaveError(null);
              }}
              decreaseLabel="缩短登录有效期"
              increaseLabel="延长登录有效期"
              format={(v) => `${v} 小时`}
            />
          </SettingRow>
        </SettingRows>
      </Section>

      <Section
        title="访问密码"
        desc="端口访问开启后，用这一个密码登录（无用户名）。服务端只存摘要，任何接口都不回传明文。"
      >
        <input
          id="codexwebui-tcp-password"
          type="text"
          value={pwd}
          onChange={(e) => {
            setPwd(e.target.value);
            setSaveError(null);
          }}
          aria-label="访问密码"
          placeholder={passwordSet ? "已设置（留空不修改）" : "设置访问密码"}
          className={`w-full font-mono ${SETTINGS_INPUT}`}
        />
        <p className={`mt-1.5 text-[11px] leading-relaxed ${pwd !== "" && issue ? "text-danger" : "text-muted"}`}>
          {pwd !== "" && issue ? issueText(issue) : issueText(null)}
        </p>
        {enabled && !hasPassword && (
          <p className="mt-1 text-[11px] text-danger">开启端口访问前必须先设置访问密码。</p>
        )}
      </Section>

      <div className="flex items-center gap-3 border-t border-line pt-4">
        <Button variant="primary" onClick={() => void save()} disabled={!canSave} className="ml-auto">
          <IconCheck size={14} />
          保存访问设置
        </Button>
      </div>
      {saveError && (
        <p className="break-words rounded-lg bg-danger/[0.07] px-3 py-2 text-[11px] leading-relaxed text-danger">
          {saveError}
        </p>
      )}
      {notice && (
        <p className="rounded-lg bg-brand-soft px-3 py-2 text-[11px] leading-relaxed text-ink-2">{notice}</p>
      )}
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
