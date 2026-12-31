# codex-webui

把本地 `codex` CLI 包装成可视化 Web 控制台（单用户、自托管、多设备浏览器访问）。

**状态：初版代码已实现（协议层 + Web 控制台骨架）。**
见 [docs/design.md](docs/design.md)、[docs/tech-selection.md](docs/tech-selection.md) 与 [AGENTS.md](AGENTS.md)。

## 构建与运行

```bash
make                    # 前端构建 + 嵌入 + 编译单二进制 bin/codex-webui
make test               # 后端 go test + 前端 vitest / tsc

./bin/codex-webui -addr 127.0.0.1:8787   # -addr = 调试通道（只绑回环、免访问密码）
# 若 codex 不在 PATH，可用环境变量或 -codex-bin 指定：
CODEX_BINARY=/path/to/codex ./bin/codex-webui -addr 127.0.0.1:8787

# 飞牛网关模式：子路径与 socket 路径从环境变量获取（CODEXWEBUI_BASEURL 或通用的 BASEURL）
CODEXWEBUI_BASEURL=/app/CodexWebUI CODEXWEBUI_SOCK=/path/to/app.sock \
  ./bin/codex-webui -addr 127.0.0.1:8787
```

### 当前已实现

- **协议层**（`backend/internal/appserver`）：`codex app-server` stdio JSON-RPC 2.0 客户端，initialize 握手、请求/响应配对、通知与服务端请求分发、`-32001` 过载指数退避重试；`-32001` 与断线错误分类。
- **线程管理**（`thread` / `manager` / `history` / `conversation`）：
  - 单 app-server 多 thread；订阅/退订、空闲回收（30 分钟）；
  - 19 种 ThreadItem 累积与流式 delta（agentMessage / reasoning / commandExecution / plan）；
  - 4 类审批挂起与回包（命令审批含 execpolicy amendment、文件修改、权限升档路径/网络形状、`requestUserInput` 问答）；
  - 本地 `conversation id ↔ thread id` 映射表（草稿会话首次发送才 `thread/start`，不留空 thread）；
  - 历史走 `thread/list`（过滤子代理 thread）+ `thread/turns/list`（不扫盘）。
- **Web 控制台**（`gateway` + `frontend`）：
  - 单二进制 + `go:embed` 内嵌前端；WebSocket 订阅广播（按 thread topic，多浏览器实时同步）；
  - 左侧栏会话列表（按工作区分组）、右侧栏（文件 / Git / 本轮 diff / PTY 终端）；
  - 权限两维（`sandbox` × `approvalPolicy`）直接暴露、审批人选择、模型与推理档位按 `model/list` 渲染、Plan 模式开关；
  - 模型目录 / 提供商 / MCP 状态 / Skills / Hooks 页面与设置页；
  - 路径围栏（`AllowedRoots` + `EvalSymlinks`）；
  - **三条入口（对齐 ccweb）**：
    - unix socket（飞牛网关反代，前缀注入 `<base href>`，免密，可信 `X-Trim-Userid`）；
    - **端口访问**（`设置 → 访问`）：默认关闭，开启后须用访问密码登录（PBKDF2 摘要落盘，
      登录换会话令牌、会话表落盘重启不踢人，登录失败按来源限流），**只监听 IPv4**，
      开关/端口（1025–65535，默认 3141）/密码/登录有效期（12–72h，默认 24）可运行期改，
      保存时先真的 bind 一次再落盘；
    - **调试通道**（`-addr`，默认关闭）：只绑回环、免访问密码，本机排障与前端联调用；
  - **飞牛目录授权**：`trimapi` 经 apiscope socket 查询/撤销 `trim.file.userAccess`（token 现读，应用自身目录防撤保护），
    工作区白名单（`workspaces.json`）与可写探测（`POST /api/fs/access`），前端宿主桥接 + 独立 Web 路由授权（`/callback` 回调页 + state 校验），
    「目录授权」页与输入框旁目录选择器。详见 [docs/fnos-packaging.md](docs/fnos-packaging.md)。

技术栈：后端 Go 1.27（零外部依赖）+ 前端 React 19、TypeScript 7.1、Vite 8、Tailwind CSS v4、zustand 5、`@trimjs/web-app`。

### 未做 / 未验证（需要登录 codex 后联调）

- 登录后的真实模型调用、真实审批回调与子代理交互（当前环境未 `codex login`，协议层到 401 重试为止已验证）。
- 子代理 9 个 collab 工具的精细交互面板、时间线、自动化任务、IM BOT、插件市场安装 UI。


## 许可

Apache-2.0，见 [LICENSE](LICENSE)。

## 参考源码

`refs/` 下是两份浅克隆，只在本机对照，**不进仓库**（见 `.gitignore`）：

| 目录 | 来源 | 钉住的 commit | 用途 |
|---|---|---|---|
| `refs/deepseek-harness/` | https://github.com/deepseek-ai/deepseek-harness.git | `c66d0951` | 领域模型参考：权限两维（沙箱模式 × 审批策略）、沙箱升档、子代理、审批 seam |
| `refs/claudecode-webui/` | https://github.com/shuangji66/claudecode-webui.git | `22367e6` | 外壳参考：Web 控制台形态、多设备同步、鉴权、右侧栏、设置页 |

两者都是 `--depth 1 --single-branch` 的浅克隆，需要更新时自己 `git -C refs/<name> pull --depth 1`。

## 设计口径

- **协议层自己写**：`codex app-server`（JSON-RPC 2.0 over stdio）的客户端，schema 由 `codex app-server generate-json-schema` / `generate-ts` 按版本生成。
- **领域模型参考 DSH**：沙箱三档（`read-only` / `workspace-write` / `danger-full-access`）、审批策略、升档审批、子代理（thread + `parentThreadId`）。
- **外壳参考 ccweb**：单 Go 二进制 + 内嵌前端、WebSocket 多设备同步、路径围栏、右侧栏（文件 / Git / 终端）、设置页。
- **不搬协议耦合的部分**：ccweb 的工具卡、审批卡、子代理补丁都是 claude stream-json 专属，codex 侧按 19 种 ThreadItem 重画。
