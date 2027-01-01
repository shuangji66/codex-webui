# codex-webui

把本地 `codex` CLI 包装成可视化 Web 控制台：**单个 Go 二进制**（前端 `go:embed` 打进二进制），
后端常驻**一个** `codex app-server` 子进程（多 thread 共享，stdio JSON-RPC 2.0），
主对话区结构化渲染 19 种 ThreadItem、审批卡、diff 与 Plan 产物，右侧栏提供文件 / Git / PTY 终端。

## 文档索引

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | **开发约定与坑库**（分层硬规矩、踩过的坑、双通道约定、UI 硬规矩） |
| [docs/design.md](docs/design.md) | 调研阶段的设计稿（**历史归档**；协议调研与实测结论） |
| [docs/tech-selection.md](docs/tech-selection.md) | 技术选型与实测数据（历史记录，现状以 AGENTS.md 为准） |
| [docs/fnos-packaging.md](docs/fnos-packaging.md) | 飞牛 fnOS 打包、目录授权与部署约定 |
| [docs/review.md](docs/review.md) | 2027-01-02 初步代码审查记录（已修问题与遗留观察） |

## 构建与运行

```bash
make                    # 前端构建 + 嵌入 + 编译单二进制 bin/codex-webui
make test               # 后端 go test + 前端 vitest / tsc
make test-backend       # 仅 go test ./...
make release            # -s -w 发布构建

./bin/codex-webui -addr 127.0.0.1:8787      # 调试通道：只绑回环、免访问密码（开发联调）
CODEX_BINARY=/path/to/codex ./bin/codex-webui -addr 127.0.0.1:8787

# 飞牛网关模式：子路径与 socket 路径从环境变量获取（CODEXWEBUI_BASEURL 或 BASEURL）
CODEXWEBUI_BASEURL=/app/CodexWebUI CODEXWEBUI_SOCK=/path/to/app.sock \
  ./bin/codex-webui -addr 127.0.0.1:8787
```

不传 `-addr` 时进程**不开任何 TCP 入口**（只有 unix socket，如果设了 `-sock`）；
端口访问要在「设置 → 访问」里开启（默认关闭，须先设访问密码）。

技术栈：后端 Go 1.27（零外部依赖）+ 前端 React 19、TypeScript 7.1、Vite 8、Tailwind CSS v4、zustand 5、`@trimjs/web-app`。

## 当前已实现

- **协议与线程层**（`appserver` / `thread` / `manager` / `history` / `conversation`）
  - `codex app-server` stdio JSON-RPC 2.0 客户端：initialize 握手、请求/响应配对、通知与服务端请求分发、`-32001` 指数退避重试；
  - 单 app-server 多 thread：订阅/退订、空闲回收（30 分钟）、`thread/start|resume|delete|archive|name/set`、历史分页（`thread/list` + `thread/turns/list`，过滤子代理）；
  - 19 种 ThreadItem 累积与流式 delta；4 类审批挂起与回包（命令 / 文件修改 / 权限升档 / 问答与 MCP elicitation）；子代理审批归父 thread；
  - 本地 `conversation id ↔ thread id` 映射（草稿首次发送才建 thread）；会话置顶/归档/重命名/删除；
  - 用量投影（上下文占用 / 缓存命中）、host 侧 decode 统计（tok/s）。
- **会话控制**
  - 4 档权限预设（仅可查看 / 工作区内修改 / 自动 / 完全权限），模型 / 提供商 / 推理档位对齐 `model/list` 与自定义模型目录；
  - Plan 模式逐轮显式开关；插话（`turn/steer`，带 `clientUserMessageId` 乐观回显）与本地排队消息队列（落盘、重启后暂停）；
  - 附件上传（图片 / 文件 / 技能 / mention）；后台终端（unified exec）查看与终止。
- **Web 控制台**（`gateway` + `frontend`）
  - 单二进制 + `go:embed` 内嵌前端；WebSocket 按 thread topic 广播，多设备实时同步；
  - 对话渲染：消息 / 工具卡 / 审批卡 / diff / Plan / 子代理 / MCP 工具专属卡片 / 用量底栏 / 历史记录页 / 用量统计页；
  - 右侧栏：文件树 / 预览 / 文本编辑 / 下载打包、Git 面板（状态 / diff / 历史 / 分支 / stage / commit / pull / push / sync）、内置 PTY 终端；
  - MCP 管理页（配置读写 / 启停 / 探测 / 运行态 / OAuth）与 3 条内置 MCP（浏览器、Office、联网搜索 + 抓取）；
  - 「设置」：模型与提供商、部署（托管 codex 版本下载与热切换）、运行时（11 项托管：Node/Python/库/浏览器/Office/字体/5 个可选 CLI）、访问、加速（代理与 npm 镜像）、联网搜索、目录授权、用量统计；
  - 路径围栏（`AllowedRoots` + 工作区白名单 + 符号链接解析）；inline 预览类型白名单；抓取 SSRF 拦截。
- **三条入口（鉴权按通道判定）**
  - `unix` socket（飞牛网关反代，前缀注入 `<base href>`，免密，可信 `X-Trim-Userid`）；
  - `tcp` 端口访问（`设置 → 访问`）：默认关闭，开启后须用访问密码登录（PBKDF2 摘要落盘、会话令牌落盘、失败限流、只监听 IPv4），保存时先 bind 校验、落盘成功后才开始服务；
  - `debug` 调试通道（`-addr`，只绑回环、Host 必须回环、免访问密码）。
- **飞牛目录授权**：`trimapi` 经 apiscope socket 查询/撤销 `trim.file.userAccess`（token 现读，应用自身目录防撤保护），工作区白名单与可写探测，宿主 SDK 桥接 + `/callback` 独立路由授权页。详见 [docs/fnos-packaging.md](docs/fnos-packaging.md)。

## 已知未做 / 后续可做

- 自动化任务 / IM BOT / 时间线 / 插件市场安装 UI；
- 自定义运行时注册（`runtime_register` 一类的 MCP 工具与审批链路）；
- 子代理 9 个 collab 工具的精细交互面板；
- 多用户隔离（当前是单用户自托管，访问密码只保护 TCP 入口）；
- 代理只支持 http/https（不支持 SOCKS5，见 AGENTS.md 坑 21）。

## 许可

Apache-2.0，见 [LICENSE](LICENSE)。

## 参考源码

`refs/` 下是两份浅克隆，只在本机对照，**不进仓库**（见 `.gitignore`）：

| 目录 | 来源 | 钉住的 commit | 用途 |
|---|---|---|---|
| `refs/deepseek-harness/` | https://github.com/deepseek-ai/deepseek-harness.git | `c66d0951` | 领域模型参考：权限预设、沙箱升档、子代理、审批 seam |
| `refs/claudecode-webui/` | https://github.com/shuangji66/claudecode-webui.git | `22367e6` | 外壳参考：Web 控制台形态、多设备同步、鉴权、右侧栏、设置页 |

两者都是 `--depth 1 --single-branch` 的浅克隆，需要更新时自己 `git -C refs/<name> pull --depth 1`。
