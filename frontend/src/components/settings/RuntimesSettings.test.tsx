// 「设置 → 运行时」页：守的是「内置项清单与后端 runtimereg 一致」、
// 「RuntimeRow 的状态文案正确」与「libs 无独立更新线时不显示更新按钮」。
//
// 这里不用 SSR 渲染整页：zustand 的 useSyncExternalStore 在服务端只读初始值，
// 页面级的快照注入测不出来（前端单测环境没有 jsdom / testing-library）。
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILTIN_REGISTRY, RuntimeRow, builtinWarnings, type RuntimeRowProps } from "./RuntimesSettings";
import { useRuntimeRegistryStore } from "../../store/useRuntimeRegistryStore";
import type { BuiltinRuntimeId, BuiltinRuntimeItem } from "../../transport/types";

const IDS: BuiltinRuntimeId[] = [
  "node",
  "python",
  "libs",
  "browser",
  "office",
  "fonts",
  "gh",
  "glab",
  "lark-cli",
  "dws",
  "wecom-cli",
];

function row(patch: Partial<RuntimeRowProps> = {}): RuntimeRowProps {
  return {
    id: "node",
    title: "Node.js",
    description: "Node 运行时",
    version: "24.24.0",
    installed: true,
    installLabel: "重新安装",
    onInstall: () => {},
    onCancel: () => {},
    job: { phase: "done", note: "", error: "", running: false },
    ...patch,
  };
}

describe("RuntimesSettings 内置注册表", () => {
  it("注册表 id 与后端 runtimereg 一致（不含 sandbox，共 11 项）", () => {
    expect(BUILTIN_REGISTRY.map((d) => d.id)).toEqual(IDS);
    expect(BUILTIN_REGISTRY.filter((d) => d.optional).map((d) => d.id)).toEqual([
      "gh",
      "glab",
      "lark-cli",
      "dws",
      "wecom-cli",
    ]);
  });

  it("基础页签 6 项、可选页签 5 项，没有「自定义添加」", () => {
    const basic = BUILTIN_REGISTRY.filter((d) => !d.optional);
    const optional = BUILTIN_REGISTRY.filter((d) => d.optional);
    expect(basic.map((d) => d.id)).toEqual(["node", "python", "libs", "browser", "office", "fonts"]);
    expect(optional).toHaveLength(5);
    expect(basic.map((d) => d.title)).not.toContain("自定义添加");
  });

  it("注册表里没有沙箱项（bubblewrap 由 codex 自带）", () => {
    expect(BUILTIN_REGISTRY.some((d) => d.id === ("sandbox" as unknown as BuiltinRuntimeId))).toBe(false);
    expect(BUILTIN_REGISTRY.every((d) => !d.title.includes("沙箱"))).toBe(true);
  });
});

describe("RuntimeRow 状态文案", () => {
  it("已安装显示「已安装」+ 占用 + 重新安装按钮", () => {
    const html = renderToStaticMarkup(
      <RuntimeRow {...row({ size: 100 << 20, details: ["实测 v24.24.0"] })} />,
    );
    expect(html).toContain("已安装");
    expect(html).toContain("占用 100 MB");
    expect(html).toContain("实测 v24.24.0");
    expect(html).toContain("重新安装");
    expect(html).not.toContain("更新到");
  });

  it("只剩旧版本时显示「需要更新」与旧版本号", () => {
    const html = renderToStaticMarkup(
      <RuntimeRow
        {...row({ installed: false, outdated: "24.23.0", installLabel: "更新", details: ["旧版本 24.23.0"] })}
      />,
    );
    expect(html).toContain("需要更新");
    expect(html).toContain("旧版本 24.23.0");
    expect(html).toContain("更新");
  });

  it("有在线更新时按钮显示「更新到 X」", () => {
    const html = renderToStaticMarkup(
      <RuntimeRow {...row({ outdated: "24.25.0", installLabel: "更新到 24.25.0", details: ["最新 24.25.0"] })} />,
    );
    expect(html).toContain("需要更新");
    expect(html).toContain("最新 24.25.0");
    expect(html).toContain("更新到 24.25.0");
  });

  it("未安装显示「未安装」+ 安装按钮", () => {
    const html = renderToStaticMarkup(<RuntimeRow {...row({ installed: false, installLabel: "安装" })} />);
    expect(html).toContain("未安装");
    expect(html).toContain("安装");
  });

  it("安装中只把那一行换成「取消」并显示阶段与进度文案", () => {
    const html = renderToStaticMarkup(
      <RuntimeRow
        {...row({
          installed: false,
          job: { phase: "downloading", note: "正在下载 Node.js 24.24.0", error: "", running: true },
          progressPercent: 40,
        })}
      />,
    );
    expect(html).toContain("取消");
    expect(html).toContain("正在下载");
    expect(html).toContain("正在下载 Node.js 24.24.0");
    expect(html).toContain("40%");
    expect(html).not.toContain("重新安装");
  });

  it("can_cancel=false 时取消按钮禁用", () => {
    const html = renderToStaticMarkup(
      <RuntimeRow
        {...row({
          installed: false,
          cancelDisabled: true,
          job: { phase: "downloading", note: "", error: "", running: true },
        })}
      />,
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>取消<\/button>/);
  });

  it("平台不支持时安装按钮禁用", () => {
    const html = renderToStaticMarkup(<RuntimeRow {...row({ disabled: true })} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*重新安装<\/button>/);
  });

  it("安装失败只报错在自己的那一行", () => {
    const html = renderToStaticMarkup(
      <RuntimeRow
        {...row({
          installed: false,
          job: { phase: "error", note: "", error: "runtimebin: 安装 Python 库失败: 连不上镜像", running: false },
        })}
      />,
    );
    expect(html).toContain("连不上镜像");
  });

  it("加载中显示「读取中…」且不摆按钮", () => {
    const html = renderToStaticMarkup(<RuntimeRow {...row({ loading: true })} />);
    expect(html).toContain("读取中…");
    expect(html).not.toContain("重新安装");
  });
});

describe("builtinWarnings 事实标记", () => {
  const item = (patch: Partial<BuiltinRuntimeItem>): BuiltinRuntimeItem => ({
    id: "libs",
    version: "Python 3.14.11",
    installed: true,
    size_bytes: 0,
    update_available: false,
    job: { phase: "done", note: "", error: "", running: false },
    can_install: true,
    can_cancel: true,
    can_update: false,
    can_check: false,
    can_prune: false,
    can_remove: true,
    ...patch,
  });

  it("未安装项不提示残留的 check_error", () => {
    expect(builtinWarnings(item({ installed: false, check_error: "timeout" }))).toEqual([]);
  });

  it("已安装项展示检查更新失败原因", () => {
    expect(builtinWarnings(item({ check_error: "timeout" }))).toEqual(["检查更新失败：timeout"]);
  });

  it("flags 映射成可读文案", () => {
    expect(builtinWarnings(item({ flags: ["need_python"] }))).toEqual(["先装 Python 解释器，再装库：库装在它的 venv 里。"]);
    expect(builtinWarnings(item({ flags: ["need_node"] }))[0]).toContain("缺少 node");
    expect(builtinWarnings(item({ flags: ["need_npm"] }))[0]).toContain("缺少 npm");
    expect(builtinWarnings(item({ flags: ["unsupported_engine"] }))[0]).toContain("没有预编译的 LibreOffice 引擎");
    expect(builtinWarnings(item({ flags: ["backend_unavailable"] }))[0]).toContain("引擎起不来");
    expect(builtinWarnings(item({ flags: ["testing"] }))).toEqual(["内核自检中…"]);
    expect(builtinWarnings(item({ flags: ["kernel_broken:Chromium 无头内核 161.0.8219.4"] }))[0]).toContain("起不来");
    expect(builtinWarnings(item({ flags: ["font_missing_warn"] }))[0]).toContain("方块");
  });
});

describe("useRuntimeRegistryStore", () => {
  it("初始状态为空快照、无错误、未检查中", () => {
    const st = useRuntimeRegistryStore.getState();
    expect(st.snapshot).toBeNull();
    expect(st.error).toBeNull();
    expect(st.checking).toBe(false);
    expect(st.busyIds).toEqual({});
  });

  it("clearError 清掉错误横幅", () => {
    useRuntimeRegistryStore.setState({ error: "boom" });
    useRuntimeRegistryStore.getState().clearError();
    expect(useRuntimeRegistryStore.getState().error).toBeNull();
  });
});
