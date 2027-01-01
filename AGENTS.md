# AGENTS.md — codex-webui

把本地 `codex` CLI 包装成可视化 Web 控制台：**单 Go 二进制**（前端产物 `go:embed` 打进去），
后端常驻**一个** `codex app-server` 子进程（多 thread 共享，stdio JSON-RPC 2.0）；
主对话区结构化渲染 19 种 ThreadItem、审批卡、diff、Plan 模式产物，不做终端模拟（右侧栏另提供 PTY 终端）。

- 设计稿：[docs/design.md](docs/design.md)
- 技术选型与实测数据：[docs/tech-selection.md](docs/tech-selection.md)
- 飞牛目录授权与 fpk 部署：[docs/fnos-packaging.md](docs/fnos-packaging.md)

## 1. 构建与测试

```bash
make              # 前端 vite build → 拷到 backend/internal/webui/embed → 编译 bin/codex-webui
make test         # 后端 go test + 前端 vitest & tsc --noEmit
make test-backend # 仅 go test ./...
make release      # -s -w 发布构建
```

前端开发联调：

```bash
CODEX_BINARY=/path/to/codex ./bin/codex-webui -addr 127.0.0.1:8787   # 终端 1（-addr 是调试通道，只绑回环、免访问密码）
cd frontend && npm run dev                                        # 终端 2（5173 端口，已配 /api 与 /ws 代理到 8787）
```

不传 `-addr` 时进程**不开任何 TCP 入口**（只有 unix socket，如果设了 `-sock`）；
端口访问要在「设置 → 访问」里开启（默认关闭，须先设访问密码）。

## 2. 分层与目录

```
backend/
  cmd/codexwebui/       main：装配 settings / authz / manager / hub / gateway，监听一个 TCP 端口
  internal/
    appserver/          JSON-RPC 2.0 客户端（conn.go 进程与 NDJSON 读写、rpc.go 请求配对与分发、retry.go 退避重试）
    thread/             单 thread 状态（thread.go 结构与快照、items.go 19 种类型、events.go 通知归约与审批挂起）
    manager/            app-server 子进程生命周期 + thread 池（订阅/退订、空闲回收、会话命令）
    history/            thread/list / thread/turns/list 等历史 API 封装（不扫盘）
    conversation/       本地 conversation id ↔ codex thread id 映射表（conversations.json）
    gateway/            HTTP API + WebSocket（/ws、/ws/terminal）+ SPA 托管 + 双通道（unix/tcp）+ 路径围栏
    trimapi/            飞牛 apiscope unix socket 客户端（查/撤用户授权目录，token 现读）
    workspace/          工作区白名单（workspaces.json）+ 可写探测（落临时文件再删）
    hub/                topic=threadID 的订阅广播；队列满的客户端直接踢掉
    authz/              访问密码 PBKDF2 摘要 + 登录会话（落盘）+ 登录限流（零第三方依赖）
    settings/           settings.json 原子读写
    wsframe/            最小 WebSocket（RFC 6455）帧编解码
    fsapi/  gitctl/  terminal/   右侧栏文件/Git/PTY（不依赖 codex，也不碰 HTTP）
    webui/              go:embed 前端产物
frontend/
  src/
    transport/types.ts  前后端共享协议类型（Item.raw 是原始 ThreadItem JSON）
    lib/items.ts        各 ThreadItem 字段解析的**唯一入口**
    lib/approval.ts     4 类审批的展示与回包构造
    store/threadState.ts 流式事件归约（纯函数，便于单测）
    store/useAppStore.ts zustand 全局 store + WS 连接
    components/         chat（消息/工具卡/审批/输入框）、layout、right、settings
```

**分层硬规矩**：
1. `gateway` 不直接碰 `exec.Cmd`、不直接读 app-server stdout（一律走 `manager`）。
2. `fsapi` / `gitctl` / `terminal` 不知道 HTTP 与 WS（由 `gateway` 负责围栏与鉴权）。
3. `appserver` 不懂业务（只认 JSON-RPC id / method / params），便于用内存 Transport 单测。
4. 同一份规则只写一次：ThreadItem 字段解析统一走 `lib/items.ts`，审批回包形状统一走 `lib/approval.ts`。

## 3. 已踩过的坑（改到对应代码时别改回去）

1. **`thread/start` 的 `approvalPolicy` 不能传 `""`**：空字符串会被当枚举值发出去，报
   `unknown variant `` `-32600`。`manager.nonEmptyAny` 负责把空字符串过滤掉（`approvalPolicy`、
   `sandboxPolicy`、`collaborationMode` 同处理）。
2. **`thread/resume` 响应顶层的 `sandbox` 不可信**（0.180.0 实测）：`workspace-write` thread
   resume 回来也是 `{"type":"readOnly"}`。`Thread.ApplyStartResponse(raw, fromResume)` 在
   `fromResume=true` 时跳过 sandbox 字段，保留调用方（会话记录）传的 Sandbox。
3. **没跑过 turn 的 thread 没有 rollout 文件**：`thread/resume` 报 `no rollout found for thread id`。
   它其实已经被本进程加载了，Manager.ResumeThread 对此专门容错返回，不把 502 甩给前端。
4. **thread 的 id 不能客户端指定**：新建会话先建本地草稿（`conversation.Store.CreateDraft`），
   首次发送才 `thread/start` 并 `BindThread`。不要让「打开新建页又关掉」留下一堆空 thread。
5. **一条 WS 只维护一个 topic**（`wsClient.topic`）：前端切换会话时重发 `subscribe`，gateway 会先
   退订旧 topic 再订阅新 topic。多客户端同时订阅同一 thread 靠 `hub.Subscribe` 各自订阅，互不挤占。
6. **`thread/list` 会混入子代理 thread**：`history.Store.List` 已按 `ParentThreadID != null` 过滤；
   `syncExternalThreads` 同样过滤，侧栏不会把每个子代理显示成独立对话。
7. **请求入口有界队列**：大量并发 `thread/start` 会返回 `-32001 Server overloaded; retry later.`，
   重试用 `Client.CallRetry`（指数退避 + 抖动）。
8. **文件互读**：`Thread` 里 `meta` 只在 `applyThreadJSONLocked` 中更新，并同步 `t.status`；
   所有导出快照的方法（Snapshot / Meta）都必须持锁。
9. **CODEX_HOME 不可写导致 app-server EOF**：飞牛 `Codex` 用户家目录 `/home/Codex` 不存在且不可写，
   codex 默认 `$HOME/.codex` 建 SQLite 失败直接退出（同时 stderr 打 `PATH aliases: Permission denied`）。
   所有拉起 codex 子进程的地方（`main.go` 的 manager EnvProvider、`codex_api.go` 的 login）必须走
   `codexenv.ResolveHome` + `codexenv.ChildEnv` 保证 CODEX_HOME 真实可写。
   **`ChildEnv` 必须保留父进程的其余环境**：曾经写成「只输出 CODEX_HOME / PATH / HOME 三项」，
   结果 codex 子进程没有 `CODEX_API_KEY` 与 `LANG`——`/proc/<codex pid>/environ` 里只有 3 项。
   改它时用 `TestChildEnvKeepsParentEnv` 兜底。
   **但代理变量是例外**：`ChildEnv` 会 `netproxy.StripEnv` 剔掉继承来的 `HTTPS_PROXY` 等
   （代理一律由「设置 → 加速」决定，空 = 直连），需要代理时由装配层用 `codexenv.WithProxy` 追加。
10. **`Not logged in` 误判**：判断登录状态不能 `Contains("logged in")`（会把 `Not logged in` 判成真），
    必须先排除 `not logged in`；`cleanCodexOutput` 顺带过滤 stderr 的 PATH aliases WARNING 行。
11. **Restart 必须「先起新再关旧」**：直接杀掉旧进程再拉起新二进制，一旦新版本起不来服务就永久离线。
    `Manager.Restart` 先 `startFresh` 握手成功再切指针、关旧进程；失败时保持旧实例存活。
12. **托管版本切换自动重启**：`/api/codex/active` 会 `SetActive` 后立即 `Restart`（失败回滚 `active`），
    保证列表里的「运行中」徽章（读 `status.runningVersion`，注意字段名不是 `runningVer`）与后端一致。
13. **数据目录统一为 `${TRIM_PKGVAR}`**：飞牛部署时 `defaultDataDir()` 直接返回 `${TRIM_PKGVAR}`（不带 `codex-webui` 子目录）。
    settings / conversations / workspaces / codex 托管版本 / 默认 CODEX_HOME（`<dataDir>/codex-home`）全部落在里面；
    子进程 `HOME` 也设为 `dataDir`；`run` 启动时会调用 `migrateLegacyDataDir` 把旧的 `<dataDir>/codex-webui/` 子目录内容平滑迁移上来。
    **不要改回 `$HOME/.codex` 当默认 CODEX_HOME**（会造成配置/登录态落到应用数据目录之外，且飞牛包 HOME 不可写时会崩）。
14. **TRIM_APPNAME 跨包污染**：从 SSH 终端手动启动会继承当前 shell 里别的应用（如 `ClaudeCode`）的
    `TRIM_APPNAME`；`resolveTrimAppName` 在 `TRIM_PKGVAR` 存在时优先取 `TRIM_PKGVAR` 末级目录名作为包名。
15. **默认工作区是 data-share 目录，不是 `/`**：安装包在 `config/resource` 里声明了 `data-share: Codex`，
    飞牛把它挂成 `TRIM_DATA_SHARE_PATHS`（`/vol1/@appshare/Codex`，默认已授权给本应用）。
    `defaultWorkspaceSeed` 的优先级：`settings.defaultCwd` > `CODEXWEBUI_PROJECTS_ROOT` >
    `TRIM_DATA_SHARE_PATHS` > `/vol1/@appshare/<包名>`（手动启动的兜底）> 进程 cwd。
    **根目录 `/` 一律不采用**：飞牛启动器拉起进程时 cwd 就是 `/`，拿它当工作区等于把整个文件系统交给 codex；
    `workspace.Open` 播种时跳过 `/`，`normalize` 会清掉旧版本写进 `workspaces.json` 的 `/` 条目（并落盘），
    前端 `pickUsableCwd` 同样跳过 `/`（旧版本把它存进过 localStorage）。
16. **第三方模型的协议事实**（0.180.0 实测，改「模型」页时别改回去）：
    - `model/list` 只认内置目录，不拉网关的 `/models`；但第三方模型的元数据可以写进
      **`model_catalog_json`**（全局配置，路径指向一个 `{models:[...]}` 文件）：条目带
      `context_window` / `input_modalities` / `supported_reasoning_levels` / `default_reasoning_level`
      就对 turn 生效（推理档位会透传、不再发 20KB 兜底 system prompt）。目录文件按请求读取，
      写文件后新 turn 立即生效（不必重启）；但 `model/list` 有内存缓存，重启前不会刷新。
      条目必填字段：`supported_reasoning_levels`/`shell_type`/`visibility`/`supported_in_api`/
      `priority`/`support_verbosity`/`truncation_policy`/`experimental_supported_tools`。
    - **`model_catalog_json` 是全局的**：设了它内置 GPT 目录会被整个替换掉 → 本应用写的是
      「`codex debug models` 现取的内置目录 + 自定义模型」合并文件，自定义条目用
      `visibility:"hide"`（元数据生效但不混进 OpenAI 的可见列表）；没有自定义模型时清掉该配置。
    - `model_catalog_url`（按 provider）也能用，但只在**配置变更 + 新进程**时生效，
      运行期写入不刷新（实测），所以不用它。
    - `modelProvider/config/write` 传**不存在的** `providerId` 报 `Unknown provider ID.`（不是新建）；
      不传 `providerId` 才按名称推导 id 新建（重名自动追加 `-2`）。
    - provider 是 **thread 级且不可变**：`thread/resume` 换 provider 报
      `Cannot change this thread's model provider from ... to ... on resume.`。
      → 只有草稿能换提供商，已建 thread 的会话在 UI 上锁定；`sendConversationMessage` 的 resume 也不传 provider。
    - 删默认提供商后 `config.toml` 的 `model_provider` 仍指着它，之后所有 `thread/start` 报
      `Model provider ... not found` → 删除默认提供商必须顺手 `default/set` 回 `openai`。
    - 密钥写 `experimental_bearer_token`（codex 自己落盘，0600），不用 `env_key`：后者要注入子进程环境且
      **同时存在时 env_key 优先**（界面填的密钥会静默失效），所以写密钥时顺手清掉 `env_key`。
    - 「获取可用模型」是本应用的能力（`GET {base}/models`，OpenAI 兼容格式）：`/models` 404 时回落
      `/v1/models`；base 不带 `/v1` 时（DeepSeek 官方文档写 `https://api.deepseek.com`）两个都要试。
17. **Codex 账号登录只走运行中的 app-server，不要跑 `codex login` 子进程**（0.180.0 实测）：
    - 登录状态读 `account/read`（返回 `{account, userId, requiresOpenaiAuth}`）：
      未登录 `account=null`；API Key `{type:"apiKey"}`；ChatGPT `{type:"chatgpt",email,planType,workspaceName}`。
      解析 `codex login status` 的文本拿不到方案/邮箱，还得多起一个进程，已废弃。
    - 登录 `account/login/start`：`{type:"apiKey",apiKey}` 立即生效；`{type:"chatgptDeviceCode"}` 返回
      `verificationUrl` + `userCode`（服务器没有浏览器，设备码是唯一可行的网页登录路径）；
      `{type:"chatgpt"}` 的浏览器登录在服务器上没法用。`account/login/cancel{loginId}` 取消，`account/logout` 退出。
    - **`account/logout` 的 params 不能省**：缺了报 `Invalid request: missing field \`params\``（传 `{}` 即可）。
    - **外部 `codex login` 登录后运行中的 app-server 不生效**：它把凭据缓存在内存，`account/read`
      仍返回 `account:null`，必须重启 app-server 才读得到（所以界面登录必须走 app-server 协议）。
    - `account/login/completed` 通知**没有 threadId**，`manager.OnNotification` 会丢弃它（只按 threadId 分派），
      所以前端登录后靠轮询 `/api/codex/login-status` 感知完成，不要等通知。
    - `account/rateLimits/read` 需要 ChatGPT 账号；API Key 登录时报 `codex account authentication required`。
18. **Plan 是逐轮的，`collaborationMode` 会延续到后续轮次**（0.180.0 实测）：
    `turn/start` 带 `collaborationMode:{mode:"plan",settings:{model}}` 后，下一轮**不传**该字段时
    codex 仍按 plan 跑（rollout 的 `world_state` / `turn_context` 逐轮继承）。所以每轮必须**显式**
    发 `mode:"plan"` 或 `mode:"default"`（`buildTurnConfig` 两个分支都发），只发「开」不发「关」
    会让用户关掉 Plan 后下一轮还是 Plan。`settings.model` 是协议必填（空串会被拒），
    未指定时回落 thread 当前模型。Plan 开关不进会话记录、不写 localStorage（逐轮参数）。
19. **附件只认服务器路径，不收字节**（0.180.0 实测）：`turn/start.input` 是 `UserInput` 联合体，
    图片是 `localImage{path}`、文件引用是 `mention{name,path}`、技能是 `skill{name,path}`。
    浏览器选中的文件必须先 `POST /api/attachments/upload`（原始字节，落到 `<dataDir>/uploads/`，
    文件名带内容 sha256 前缀避免同名覆盖）再拿返回的绝对路径当输入项。技能走 `/api/skills`
    （`skills/list` 拍平）；`mention` 的 `path` 是文件路径，正文里 `@` 只是文本，不构成引用。
20. **会话页没有工作区选择器**：cwd 在 thread 建好后绑定，改它没有意义（后端 `/settings` 虽还
    接受 `cwd`，但 UI 不再暴露）。工作区胶囊只在草稿页；Plan 在输入框工具条里（逐轮可切）。
21. **「设置 → 加速」的代理只收 http/https，不支持 SOCKS5**（0.180.0 实测）：
    - 模型请求那条链路（rama 客户端）认 `socks5://` / `socks5h://`（纯 SOCKS5 中转实测能连上
      `api.openai.com` 拿到 401）；
    - 但**账号登录（设备码）那条链路不认**：给它纯 SOCKS5 端口，codex 会对着 SOCKS 服务器发
      `CONNECT auth.openai.com:443 HTTP/1.1`，直接 `error sending request`（换 Clash 混合端口正常）。
      设备码是服务器上唯一可行的 ChatGPT 登录路径 → 入口就挡掉 SOCKS（`settings.NormalizeProxyURL`）。
    - 代理与 npm 镜像都是**进程启动参数**（`codexenv.WithProxy` 注入 `HTTPS_PROXY` 等 + `npm_config_registry`），
      改完必须重启 app-server：`POST /api/settings/proxy` 落盘后立刻 `Manager.Restart()`，失败回滚设置、
      旧进程继续服务。面板自己的请求（`netproxy.DynamicFunc`）与 git 子进程（`gitctl.proxySource`）
      逐次现读设置，不必重启。
    - 代理空 = 直连：`ChildEnv` 会 `netproxy.StripEnv` 剔掉继承来的代理变量，不能悄悄继承宿主机代理。
22. **权限是 4 档预设（对齐 dsh），不是两维菜单**：`settings.PermissionPresets`（后端）与
    `frontend/src/lib/permissionPresets.ts` 是同一张表（两侧同步改）：仅可查看 / 工作区内修改 /
    自动 / 完全权限。每档打包 `sandbox × approvalPolicy × approvalsReviewer`：
    - 自动档 = `workspace-write + on-request + auto_review`（沙箱同「工作区内修改」，越界请求交给
      自动审查判定，不弹窗）；完全权限档 = `danger-full-access + never`（不弹审批）；
    - **`untrusted` 已退役**：`config.toml` 写它 codex 直接退出
      （`approval_policy = "untrusted" is no longer supported`），协议层 `thread/start` 虽仍收，
      界面绝不能把它当有效档位。三维对不上任何预设 → 派生态「自定义」（只展示，不可选）；
    - 存储：设置页 `defaultPermissionPreset`、会话记录 `permissionPreset` 都是**权威字段**，
      `sandbox / approvalPolicy / approvalsReviewer` 是它展开出来的镜像。读旧配置时按两维反推
      （`PresetOfKnobs`），反推不出回落默认档；写入时只认 key（或三维反推得到合法档位），
      反推不出就 400，不静默改档；
    - 三维必须齐全下发：空串会被 codex 当枚举值报错（见坑 1），`resolveKnobs` / `resolvePermission`
      保证不返回空字段；
    - 切到完全权限档要二次确认（`DANGER_CONFIRM` / `isDangerousPreset`），设置页与会话菜单两处都要；
    - 自定义模型的目录条目写 `auto_review_model_override` = 本模型 id：不写的话「自动」档审核
      会去要 `codex-auto-review`（第三方中转不认，报 404），写成本模型就走同一个 provider。
    - `thread/settings/updated` 推送的 `approvalPolicy` / `approvalsReviewer` 前端要读
      （`threadState.ts`）——后端 `events.go` 是读的，前端漏读会让档位显示停在旧值。
23. **飞牛启动脚本不 export PATH → 进程里根本没有 PATH**：`packaging/fnos/cmd/main`（以及飞牛
    模板生成的 `/var/apps/<pkg>/cmd/main`）只 export 了 `CODEXWEBUI_SOCK` / `CODEXWEBUI_BASEURL`，
    而启动器是**空环境 exec**；bash 会补一个默认 PATH，但那是 shell 变量、**不导出**，于是
    `codex-webui` 进程的 `os.Getenv("PATH")` 是空串。Go 的 `exec.LookPath` 对空 PATH 直接失败
    （不会回落到 `/bin:/usr/bin`），表现是 Git 面板报
    `exec: "git": executable file not found in $PATH`、内置终端找不到 bash/sh（codex 会话不受影响，
    它用托管版本绝对路径启动）。两条硬规矩：
    - 兜底必须打在**本进程**环境上（`main.go` 的 `envpath.Apply()`）——只给子进程 `cmd.Env` 补 PATH
      **没用**，`exec.Command` 解析可执行文件路径读的是本进程的 PATH（`gitctl.ensurePath` 曾因此
      形同虚设，单测里 PATH 正常也测不出来）；
    - 拼子进程 PATH 一律用 `envpath.Effective()`，不要裸 `os.Getenv("PATH")`：
      `codexenv.ChildEnv` 曾拼出 `/opt/codex/bin:`，`/usr/bin` 整个丢掉。
    回归测试：`envpath_test.go`、`codexenv/env_test.go`、`gitctl/proxy_test.go`、`terminal/terminal_test.go`。
24. **「设置 → 运行时」托管 11 项（不含沙箱、不做自定义）**：node 24.x / python 3.14.x / libs /
    browser / office / fonts / gh / glab / lark-cli / dws / wecom-cli，门面在
    `internal/runtimereg` + `gateway/runtimes_api.go`（`GET /api/runtimes/registry`、
    `POST /api/runtimes/builtin/{action}`、`DELETE /api/runtimes/builtin?id=`）。
    - **不托管 bubblewrap**：codex 自己的沙箱用它 vendor 树里自带的 bwrap（`codexbin` 整棵 vendor
      一起下发），面板不再装第二份；
    - **Python venv 的 bin 不能经软链进 PATH**：CPython 靠 `sys.executable` 向上找 `pyvenv.cfg`
      判定自己在不在 venv 里，经软链启动会退回基础解释器（`import docx` 报 ModuleNotFoundError，
      实测）。所以 node / 可选 CLI 走**稳定 bin 目录**（`<dataDir>/runtime/bin`，`internal/runtimepath`
      维护软链，装删后由 gateway 重刷——PATH 是 app-server 启动参数，带版本号的目录换了就得重启
      进程打断会话），Python 那条 `runtimeMgr.PythonPathDir()` **原样**进 PATH（venv 路径
      `python/office-venv` 固定，升级 Python 只换里面的符号链接）；
    - `PATH` 注入在 `main.go` 的 `EnvProvider`（`codexenv.PrependPath`），不在任何子进程 `cmd.Env`
      里拼（坑 23）；
    - 代理（`SetProxySource`）要接到五个运行时包上，否则下载不走「设置 → 加速」；
    - 版本线：`NodeVersion = "24.24.0"` / `NodeSeries = "24"` / `PythonVersion = "3.14.11"` /
      `PythonSeries = "3.14"`；改版本要同步 `nodeSHA256` 摘要表（`runtimebin_test.go` 钉住）。
    回归测试：`runtimebin/runtimebin_test.go`、`runtimepath/runtimepath_test.go`、
    `gateway/runtimes_api_test.go`、`frontend/.../RuntimesSettings.test.tsx`。
25. **MCP 服务器管理（`gateway/mcp_api.go` + `mcp_mask.go` + 前端 `McpPage.tsx`）**：
    配置真源是 `$CODEX_HOME/config.toml` 的 `[mcp_servers.*]`，读写全走 app-server 协议
    （`config/read` + `config/value/write`），**不解析 TOML**（与 `providers_api.go` 同一口径）。
    路由：`GET/POST/DELETE /api/mcp`、`POST /api/mcp/{enabled,probe,auth,logout}`、
    `GET /api/mcp/{status,auth/status}`、`GET /api/mcp/oauth/callback/*`（免鉴权）。
    - **`mcpServerStatus/list` 会真的去连 server，且失败/挂起的会重试两次**：默认
      `startup_timeout_sec=30` → 单个挂起 server 一次调用要 **60 秒**（实测）；设 4 秒则 8 秒。
      `detail=toolsAndAuthOnly` 不省时间。所以：**列表页（`GET /api/mcp`）绝不调它**；
      探测单独走 `POST /api/mcp/probe`（只传 `serverName`，超时 90 秒 `mcpProbeTimeout`）；
      运行态走 `GET /api/mcp/status?threadId=`（**必须带已加载的 threadId**，不带时
      `runtimeStatus` 恒为 `null`；带上了且 thread 已连上是 0.04–0.08 秒）。
    - **编辑回填必须用 `config/read` 的 `layers[name.type=="user"].config.mcp_servers`**：
      顶层 `config.mcp_servers` 是归一化后的有效值（多了 `environment_id` / `enabled` /
      `tool_timeout_sec`），写回会污染 config.toml。项目层 `name.type=="project"` 的
      `disabledReason` 非空 = 项目未信任、未加载（**项目级只展示，协议也拒写**：
      `Only writes to the user config are allowed`）。
    - **`keyPath` 里名字必须加引号**：`mcp_servers."a.b"`；`mcp_servers.a.b` 被当成嵌套，
      codex 报 `invalid transport in mcp_servers.a`。`replace` 是整对象替换（本页写回时把
      不认识的字段从旧对象里保留、把本页管理的字段清掉再写）；`value: null` 删键。
    - **写完必须 `config/mcpServer/reload`**（否则已加载的 thread 仍用旧连接/看不到新
      server），再 `Hub.BroadcastAll("mcp.changed", nil)` 让其他设备重拉。
    - **停用 = 写 `mcp_servers."x".enabled = false`**（codex 原生字段，thread 侧
      `runtimeStatus=disabled`、不启动、无通知）；不需要 ccweb 那套「摘到暂存文件」。
    - **凭据掩码是双向约定**：`env` / `http_headers` / URL query 里的凭据在 `config/read`
      是明文，列表与回包一律掩码成 `redacted`；保存时值仍等于 `redacted` 表示沿用旧真值
      （旧记录里没有这个键就丢掉），空值表示删掉这一项。URL 只逐段替换命中的 query
      值、其余字节不动（`rawQueryReplace`，别用 `url.Values` 读写会重排参数）；
      `bearer_token_env_var` / `env_vars` / `env_http_headers` 只是变量名，不掩。
    - **OAuth 用临时端口**：codex 没有 per-request 的 `redirectUri`（claude 有），只能用
      全局键 `mcp_oauth_callback_url` + `mcp_oauth_callback_port`。`POST /api/mcp/auth`
      现挑一个空闲端口写进去（运行期写入立刻生效，不用重启）、`mcpServer/oauth/login`
      拿 `authorizationUrl` + `loginId`，回调路由把 `GET /api/mcp/oauth/callback/*` 原样
      转发到 `127.0.0.1:<端口>`（codex 认它自己给的 `<url>/<hash>` 路径，别的路径回 400），
      登录结束（收到 `mcpServer/oauthLogin/completed` 通知或超时）后把两个键恢复原样。
      `port=0` 不合法（`invalid MCP OAuth callback port 0`）；同一时刻只允许一个授权
      （`mcpOAuth.mu` 串行，并发会 `Address in use`）。
    - **`mcpServer/oauthLogin/completed` 没有 threadId**，`manager.OnNotification` 按
      threadId 分派会丢掉它 → `manager.SetGlobalNotification`（装配层 `main.go` 接
      `srv.OnGlobalNotification`）把无 threadId 的通知转给网关；**处理必须在 goroutine
      里做**（回调跑在 app-server 读循环 goroutine 上，同步发 RPC 会死锁）。
    - **登出走 CLI**：没有登出的协议方法，`codex mcp logout <name>`；默认
      `mcp_oauth_credentials_store="auto"` 在无 keyring 的服务器上报
      `failed to delete OAuth tokens from keyring`，所以显式带
      `-c mcp_oauth_credentials_store=file`（凭据在 `$CODEX_HOME/.credentials.json`）。
    - **OAuth 授权后已加载的 thread 仍停在 `authenticationRequired`**（凭据是连接时读的），
      收尾时调 `config/mcpServer/reload` 让它按新凭据重连。
    - 回归测试：`gateway/mcp_api_test.go`、`frontend/src/lib/mcpForm.test.ts`。
26. **内置 MCP 服务（`codexwebui-browser` / `codexwebui-office` / `codexwebui-web`）**：对齐 ccweb 的 Ensure*MCP，
    配置在 `gateway/mcp_builtin.go`，子命令在 `cmd/codexwebui/mcp{browser,office}.go`
    （`main.go` 在 `flag.Parse` **之前**按 `os.Args[1]` 分流）。
    - **同一份二进制当命令**（`selfExecutable()` + 子命令 `mcp-browser` / `mcp-office`）：
      stdio 上换行分隔 JSON-RPC 2.0（`cmd/codexwebui/mcpserver.go` 公共骨架）。
      **stdout 只能放协议帧**，日志一律走 stderr；`initialize` 必须带 `instructions`
      （跨工具约定：什么时候用哪个工具、收尾要关浏览器、不要 pip install）；工具错误一律
      作为 `isError` 结果返回（不是 JSON-RPC error）。
    - **两条都无条件注册**（运行时没装也写配置——工具自己会提示去「设置 → 运行时」装；
      不要改回「装好才注册」：没装时那条服务就整个消失，模型连提示都看不到）。
      只在 `main.go` 启动时调一次 `EnsureBuiltinMCP`，不需要运行时的安装/删除钩子。
    - **配置没变时不写**（避免每次启动都 reload + 广播）；**不动 `enabled`**（用户停用的
      状态要保持）；`env` 里写 `CODEXWEBUI_DATA_DIR`（子命令是独立进程，要据此找到
      `<dataDir>/runtime` 的 node / python / 字体）。
    - **子命令要自己接运行时**：`mcp-browser` 要 `browserbin.Open + SetRuntimes(runtimebin)`；
      `mcp-office` 要 `officebin.Open + SetRuntimes + SetFonts(officefonts) + Warmup()`
      （ccweb 踩过的坑：只接主进程，独立子进程的 node 查找退回 PATH 必失败）。
    - **内置服务不能编辑/删除**（`isBuiltinMCPServer`：POST/DELETE 409，列表带 `builtin`
      标记、界面不给编辑/删除按钮）；想临时关掉用「停用」（写 `enabled=false`，Ensure 不动）。
    - 路径围栏与 ccweb 同一条：`screenshotPath` / `resolveInput` 把模型给的路径收进
      工作区（`os.Getwd()`——codex 用 thread 的 cwd 拉起 stdio MCP 子进程，实测 0.180.0），
      符号链接按真实路径判。截图 / 转换的临时产物落 `officebin.ScratchDir()`（24h 回收）。
    - **`codexwebui-web`（子命令 `mcp-web`，`cmd/codexwebui/mcpweb.go`）**：提供 `web_search` /
      `web_fetch`，移植自 ccweb（`internal/search` DeepSeek 优先 + Bing/DuckDuckGo 免费兜底；
      `internal/fetch` 直连抓取 + SSRF 拦截，配置在 `settings.json` 的 `searchBaseUrl` /
      `searchApiKey` / `searchCount` / `searchBingMarket`，接口 `/api/search*`）。
    - **三条内置 MCP 配置都带 `default_tools_approval_mode: "approve"`**：否则 codex 对 MCP 工具
      审批走 elicitation（`mcpServer/elicitation/request`），弹「Allow tool?」。前端
      `lib/approval.ts` 对**无字段空表单**的 elicitation 必须给「允许」（回
      `{action:"accept", content:{}}`，MCP 工具确认表单不需要输入字段），只有带字段表单
      才只给拒绝/取消。
    - **原生 `web_search` 固定禁用**：第三方网关（如 wb2api）执行托管 `web_search` 后不把结果
      回传给 codex，界面没工具卡、上下文历史里也没有结果；且 codex 在 thread 创建时固化
      该配置（之后 resume 传 `config.web_search="disabled"` 也降不下来）。所以：
      `EnsureBuiltinMCP` 把用户配置 `web_search` 写成 `"disabled"`；`manager.StartThread` /
      `ResumeThread` 也显式带 `config.web_search = "disabled"`。
    - 回归测试：`cmd/codexwebui/mcp_test.go`、`gateway/mcp_builtin_test.go`、`cmd/codexwebui/mcpweb_test.go`。
27. **子代理的审批必须由父 thread 接管**：子代理在 codex 里就是一个 thread（`parentThreadId`），
    前端只订阅顶层会话，**子代理 thread 从不订阅**。它发来的审批请求带着**自己的** threadId，
    `manager.OnRequest` 若按 `m.threads[tid]` 找不到就回 `-32601` —— 审批被直接拒掉、codex 干等。
    - `manager.subagents`（子代理 threadId → 父 threadId）是这张归属表，`ensureThread` 给每个
      thread 装 `SetSubagentHook`，在 `item/started|completed` 的 `collabAgentToolCall.receiverThreadIds`
      与 `subAgentActivity.agentThreadId` 里发现子代理 id 时登记（`thread.Item.SubagentThreadIDs`）；
    - `OnRequest` 找不到 th 时回落到父 thread 的 `HandleChildRequest`（**不能**走 `HandleRequest`：
      后者按 `params.threadId` 校验归属，那是子代理自己的 id，永远对不上父 thread）；
    - `PendingApproval.FromSubagent` / `AgentThreadID` 标来源，前端审批卡显示「来自子代理」；
    - 子代理的 `serverRequest/resolved` 通知也要转给父 thread，否则那张审批卡一直留在界面上；
    - 回归测试：`thread/events_test.go`（`TestHandleChildRequestAdoptsSubagentApproval`）、
      `manager/manager_test.go`（`TestOnRequestRoutesSubagentApprovalToParent`）。
28. **后台终端（unified exec 会话）走三个实验性方法**：`thread/backgroundTerminals/list|terminate|clean`
    （`gateway/background_terminals.go` → `/api/thread/{id}/background[/terminate|/clean]`）。
    - 必须 `capabilities.experimentalApi: true`（已开），否则报 `requires experimentalApi capability`；
    - 每条 `ThreadBackgroundTerminal` 都带 `processId`（`write_stdin` 的会话 id），所以「终止」
      永远有目标，不需要 ccweb 那套「taskId 为空就不给按钮」；
    - **没有推送通知**：前端只能打开菜单时轮询（`BackgroundTerminalsButton` 2.5s）；
    - `commandExecution` item 的 `processId` / `source`（`unifiedExecStartup|unifiedExecInteraction`）
      是判断「这条命令已转入后台」的依据，`items.ts` 的 `commandView` 读它；
    - `item/commandExecution/terminalInteraction`（模型 `write_stdin` 写了什么）前端在
      `threadState.ts` 记进 `raw.terminalInputs`，命令卡里显示。
28. **没有「默认模型 / 默认提供商」机制，模型与推理等级对齐 ccweb / dsh 的 `selected`**：
    - 全局只有一份 `settings.selected`（`{provider, model, effort}`）——它是「**新对话**用哪一档」，
      不是「当前模型」。没有 `defaultModel` / `defaultProvider` / `defaultEffort` 三项，也没有
      「设为默认」按钮与 `/api/providers/default`（codex 的 `model_provider` 仍由 codex 自己管，
      只在删默认提供商时兜底落回 `openai`）；
    - 前端唯一入口是 `useAppStore.selectModel(provider, model, effort)`（对齐 ccweb 的 `selectModel`、
      dsh 的 `session.selectModel`）：**已有对话只改它自己的记录**（`conversations.json`），
      草稿页（还没建 thread 的新对话）改的就是「新对话用哪一档」；两条路都顺手写回全局
      `selected`——在 A 里选的那一档就是下一张新对话页的默认，而 B/C 读自己的记录不受影响
      （ccweb 踩过的「切一次模型所有对话都跟着换」）；
    - **不替用户挑默认模型**：`loadModels` 不写 `draftSettings.model`（旧代码取 `model/list` 的
      `isDefault` / 第一项塞进去），没选过就是没选过——菜单触发器显示「请选择模型」（没有可用模型时
      「未添加模型」）；
    - **推理等级只认模型自己声明的档位**（`lib/models.ts` 的 `modelEfforts`：内置读 `model/list` 的
      `supportedReasoningEfforts`、自定义读 `ProviderModel.reasoningEfforts`）。模型没声明档位就没有
      「推理等级」这一项，**不要编一套 `low/medium/high` 兜底**；选中的档位不在候选里一律回落
      「默认」（空串 = 不向 API 声明，对齐 ccweb 的 `effortFor`）。换模型时沿用当前档位（新模型也
      支持的话），否则回落默认；
    - `effort` 的空串是**有效值**（默认档），所以 `Selection` 用普通 string 不用指针；`settings.Patch`
      的 `selected` 是整份替换（nil = 不改），写入时 `Normalize` 把「有模型没提供商」整份清掉；
    - 模型 / 推理等级**不进 localStorage**（`PREF_KEY` 只存权限档位四项），否则刷新后本地旧值会盖掉
      服务端新选的那一份；
    - 删提供商时 `settings.selected` 指向它要一并清空（否则新对话拿着悬空 provider 去建 thread 会 502）；
    - 回归测试：`gateway/gateway_test.go`（`TestSettingsGetAndPost`）、
      `gateway/providers_api_test.go`（`TestProviderSetDefaultEndpointGone`）、
      `frontend/src/lib/models.test.ts`（`modelEfforts / normalizeEffort`）。

29. **审批 / 提问的 requestId 是 JSON-RPC id，实测是数字（0 起），不是字符串**：
    - codex 0.180.0 的服务端请求是 `{"id":0,"method":"item/commandExecution/requestApproval",…}`；
      RequestId schema 是 `string | int64`，两种都可能来。三条硬规矩：
    - 后端挂起表的键一律过 `thread.ApprovalKey(id)`（数字 `0` 与字符串 `"0"` 归一成同一个键）；
      `gateway` 两处回包入口（HTTP `resolveApproval` 与 WS `wsResolve`）的 `requestId` 必须按
      `json.RawMessage` 接再归一——写成 `string` 字段时，前端回传数字 `0` 会解码失败报
      400「请求体非法」（症状：点允许/拒绝/提交回答都报这个错）；
    - 前端 `if (!pa?.requestId) return state` 是**错的**（`0` 是假值）：首条审批的实时事件被丢，
      界面不自动弹审批，要等发消息后 HTTP 响应带回 snapshot 才出现。取键统一走
      `approvalKey()`（`transport/types.ts`），`PendingApproval.requestId` 类型是 `string | number`；
    - 按钮按 params 里的 `availableDecisions` 裁剪（0.180.0 实测会带，schema 里没有）：命令审批
      给的是 `["accept", {"acceptWithExecpolicyAmendment":{…}}, "cancel"]`——**没有**
      `acceptForSession` 与 `decline`，不裁就会多出 codex 不认的按钮。字段缺失时（老版本）退回全给；
    - 回归测试：`thread/events_test.go`（`TestApprovalNumericRequestID` /
      `TestApprovalKeyNormalizesStringAndNumber` / `TestServerRequestResolvedNumericID`）、
      `gateway/gateway_test.go`（`TestDecodeResolveRequestAcceptsNumericRequestID`）、
      `frontend/src/store/threadState.test.ts`（数字 requestId 接住与去重）、
      `frontend/src/lib/approval.test.ts`（availableDecisions 裁剪）。

30. **用量 / 上下文占用 / 缓存命中（0.180.0 实测，改这块别改回去）**：
    - `thread/tokenUsage/updated` 的载荷是 `{threadId,turnId,tokenUsage:{total,last,modelContextWindow}}`，
      `total`/`last` 都是 `{inputTokens,cachedInputTokens,cacheWriteInputTokens,outputTokens,reasoningOutputTokens,totalTokens}`。
      **`inputTokens` 已包含 `cachedInputTokens` 与 `cacheWriteInputTokens`**（mock 回 input=1000/cached=800/cacheWrite=100 →
      codex 报 input=1000、total=input+output）——三者不是并列项，**不能相加**（否则翻倍）。
      `reasoningOutputTokens` 是 `outputTokens` 的子集，只作附注。
    - 上下文占用 = 最近一次请求的 `last.inputTokens`；缓存命中率 = `last.cachedInputTokens / last.inputTokens`。
      压缩（compact）后 codex 会推一条 `last` 只有 `totalTokens` 有值（其余全 0）的「压缩标记」：
      上下文占用取 `totalTokens`，**保留上一条的 last 明细与命中率**（`thread/tokenusage.go` 的 `mergeTokenUsage`）。
    - **`modelContextWindow` 已扣 5% 预留**（config `model_context_window=200000` 实测报 190000），
      直接用，不要再换算。
    - **`thread/resume` 会重放一条 `tokenUsage` 通知**（历史累计立刻恢复），它可能比 `ensureThread` 先到
      （读循环 goroutine 与调用方 goroutine 竞态）→ `manager.earlyUsage` 暂存、建好 thread 后回填。
    - `account/usage/read` 需要 ChatGPT 账号（API Key/第三方报 `codex account authentication required`），不能当主数据源；
      `thread/list` / `thread/read` / `thread/turns/list` 都不带 tokenUsage。
    - 跨会话统计靠**扫 rollout**（`internal/usagestat`）：`$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`
      与 `archived_sessions/`，每行 `token_usage_record` 带 `usage`/`turn_id`/`model` + 文件 `timestamp`，
      按 `response_id` 去重、按 UTC 小时 × 模型分桶；**不要**同时数 `event_msg.token_count`（同一个数的第二次记录，会翻倍）。
      口径换算：`Usage.In = input_tokens - cached - cache_write`（保证 `Input() == codex input_tokens`）。
    - 用量页开关是 `settings.UsageStatsEnabled`（默认关）；`/api/usage/settings` 的 POST 必须同时写 settings.json，
      否则重启后又变回关闭。`LoadHistory` 要按 `nextCursor` 翻页拉完（底栏「N 轮」= turns.length，只拉 200 轮会少算）。
    - **tok/s（decode 统计）**：协议里没有耗时字段（`tokenUsage` 只有 token 数），
      照 dsh 的 `sessionStats` 口径在 host 侧量（`thread/decode.go`）：
      `decodeMs = 首个非空 delta 到达 → agentMessage 的 item/completed`，`decodeTokens = 那次请求的
      last.outputTokens`，`tok/s = decodeTokens ÷ (decodeMs/1000)`。**按请求计**（不是按 item）：
      一个请求可能先出 reasoning item 再出 agentMessage，reasoning 的首 token 也算起点
      （codex 的思考走 `item/reasoning/summaryTextDelta`，不是 `textDelta`——两者都要记首 token）。
      每次 `thread/tokenUsage/updated` 结算一次并清零计时；压缩标记（只有 totalTokens）不结算；
      超过 `MaxGenerationTPS=1000` 的样本丢弃（上游合并下发）。样本经 `KindDecode` 事件 + hub 旁路观察者
      （`gateway/decode_stats.go`）累进 `conversations.json` 的 `sessionStats`（`conversation.AddSessionDecode`），
      前端在 `turn/completed` 时重拉会话列表拿新值。
    - 回归测试：`thread/tokenusage_test.go`、`thread/decode_test.go`、`manager/manager_test.go`（`TestEarlyTokenUsageNotificationIsReplayed` /
      `TestFetchAllTurnsPaginates`）、`usagestat/usage_test.go`、`gateway/usage_api_test.go`、
      `gateway/decode_stats_test.go`、`frontend/src/lib/usage.test.ts`、`frontend/src/components/chat/UsageStats.test.tsx`。


31. **插话走 `turn/steer`、排队在本地队列管理（`gateway/queue.go`），不要复用 `turn/start` 做插话，也不要用 codex 自带队列**：
    - **活跃轮里调 `turn/start` 不报错**，而是把输入并进当前轮（返回同一个 turnId），**同时还会
      把 `model` / `effort` / `collaborationMode` 顺手改到 thread 上**（0.180.0 实测）→ 插话必须走
      `turn/steer`（`Manager.SteerTurnWithClientID`，`clientUserMessageId` 会回填到 `userMessage.clientId`）；
    - codex 自带 `thread/queue/*`（experimentalApi 专属）：空闲时 `add` **立刻起一轮**、自然轮末无条件
      自动 drain、通知只有 threadId → 不用它。本地队列放网关侧按会话串行（`convQueueState.opMu`）管理，
      落盘 `<dataDir>/message_queues.json`（重启后 paused，由用户恢复），变更经 `Hub.Emit(threadID,
      "queue/changed", view)` 广播给所有订阅者；自动派发只由 `manager.SetThreadNotificationHook` 观察
      到 `turn/completed`（状态更新**之后**调用，hook 内不能同步发 RPC）触发，一次只派队首一条；
      手动 `interrupt` 成功后调 `pauseQueueForThread` 暂停队列（保留消息，点「继续队列」恢复）；
    - **插话投递窗口竞态**：`turn/steer` 在空闲时返回 `-32600 no active turn to steer`，工具/审批期间
      调用成功但输入要等工具/审批结束才注入（`userMessage` item 那时才发 `item/started`）。所以：
      前端点插话后先挂乐观回显（`steer/echo` WS 广播同步到其它标签页），按 `clientId` 精确对账退休，
      排队消息只进 QueueDock、不占对话流；后端 `deliverMessage` 遇窗口已关错误自动回落 `turn/start`；
    - **被插话/interrupt 打断的半截 `agentMessage` 永远没有 `item/completed`**，也不在 `turn/completed.items`
      里（`turn/completed.items` 实测连首条 userMessage 都不一定带，不能整表覆盖！）：
      `thread/events.go` 的 `onTurnCompleted` 负责把该轮 `CompletedAtMs == 0` 的 `agentMessage` 清掉并广播
      `items/pruned`；
    - **前端 `applyEvent` 的每个 case 返回必须写 `{ ...state, snapshot: … }`**：原本各分支是字面量
      `{ snapshot, pending }` 返回，加上 `queue`/`echoes` 字段后漏展开 `...state` 会被下一条 WS `item/delta`
      当场抹掉（`threadState.test.ts` 有回归测试）；
    - 忙碌时投递偏好是 `settings.busyEnterBehavior`（`queue` 默认 / `steer`），普通 Enter / 主按钮走它，
      `Cmd/Ctrl+Enter` 强制插话（空草稿 + 队列非空时把整队插话）。
    - 回归测试：`gateway/queue_test.go`、`thread/events_test.go`（`TestSteerPrunesUnfinishedAgentMessageOnTurnCompleted`）、
      `frontend/src/lib/submission.test.ts`、`frontend/src/store/threadState.test.ts`。

32. **业务接口必须逐个鉴权，开启端口访问先落盘再服务（初步审查修复，2027-01-02）**：
    - 每个业务 handler 入口都要过 `s.authorized(r)`（或 `s.requireAuth(w, r)`）——`routes()` 里
      大量路由是直接 `HandleFunc` 注册的，漏掉一个就等于把该能力向局域网敞开（曾漏过
      `/api/fs/tree|file|write|download|raw|…`、`/api/git/*`、`/api/dirs*`）；
      `gateway/gateway_test.go` 的 `TestTCPChannelRequiresLoginForAllBusinessRoutes` 逐条钉住路由表，
      新增业务路由要补进去；
    - `/api/info` 免鉴权，**不能泄露宿主路径**（`codexBin` 只在 `authorized` 时返回）；
    - 开启端口访问的顺序是 `bindTCP`（只 bind 校验）→ `Settings.Apply` 落盘密码摘要 →
      `serveTCP` 开始服务（`tcp.go` / `settings_api.go`）。反过来先 serve 再 Apply 时
      `Guard` 现读设置拿到的还是旧摘要（首次开启是空 = 免密），会留下免密窗口；
    - `fencePath` 对不存在的路径用 `evalSymlinksAllowMissing` 解析最深已存在祖先，
      不能因为 `EvalSymlinks` 失败就回落原路径（软链 + 新子路径会绕过 `AllowedRoots`）；
    - `mcpAuthStatus` 必须在锁内拷贝 `mcpOAuthPending` 字段（`finishMCPAuth` 在后台 goroutine 写）。
    - 回归测试：`gateway/gateway_test.go`（`TestTCPChannelRequiresLoginForAllBusinessRoutes`、
      `TestFencePathBlocksOutsideAllowedRoots`）、`gateway/mcp_api_test.go`。

## 4. 飞牛与双通道约定

1. **uid 只认 `unix` 通道的 `X-Trim-Userid`**：`ChannelHandler(ChannelUnix, base)` 包装的请求才允许读这个头；
   TCP 通道一律拒收（防伪造他人 uid）。未经过 `ChannelHandler` 的直接单测调用默认视为 `tcp`。
2. **三条通道，鉴权规则按通道判定**（`Server.authorized` → `authz.Guard.Check`）：
   - `unix`（`-sock`，飞牛网关反代）：免访问密码，信任网关注入的 `X-Trim-Userid`；
   - `tcp`（「设置 → 访问」的**端口访问**）：**默认关闭**，开启后必须用访问密码登录
     （单个密码，无用户名；PBKDF2 摘要落盘，登录换会话令牌，会话表落盘 `access_sessions.json`，
     重启不踢人；改密码让旧会话立刻失效）；**只监听 IPv4**（`gateway.TCPListenHost = 0.0.0.0`，
     `net.Listen("tcp4", …)`，别改回双栈 `:port`）；开关/端口/密码/登录有效期（12–72h，默认 24）
     都在设置页里改，保存时**先 bind 校验、再落盘、最后才开始服务**（被占用就 400、不落盘、
     旧监听不受影响；见坑 32）；
   - `debug`（`-addr` / `CODEXWEBUI_DEBUG_ADDR`，默认关闭）：**只绑回环、免访问密码**，
     给本机排障与前端联调用；`gateway.NormalizeDebugAddr` 把非回环地址改写成 `127.0.0.1`，
     `ListenDebug` 再拒一次非回环地址，且请求的 `Host` 必须是回环（防 DNS rebinding）。
   - `tcp` 与 `debug` 通道都过 `originAllowed` 跨源围栏（`unix` 不做，Host 会被网关改写）。
   - 登录失败按来源 IP 限流（`authz.LoginLimiter`，5 次 / 15 分钟 → 锁 1 分钟），
     同时最多 2 个并发 PBKDF2 校验（`loginSem`），防止拿到端口的人打满 CPU。
3. **`/api/info` 免鉴权**（登录页要先读它才知道要不要登录），但如实回 `authRequired` /
   `authorized` / `authMode`（按通道算），不返回宿主路径等敏感信息；业务接口一律
   `s.authorized(r)` 把关（回归测试见 `TestTCPChannelRequiresLoginForAllBusinessRoutes`）。
4. **`/api/settings` 是局部更新**（`settings.Patch`，nil 字段不改）+ **脱敏视图**
   （`settings.Public`：密码只回 `tcpPasswordSet`，摘要/明文永不回传）。前端各设置页
   只发自己改动的字段——整份回发会把「端口访问」那几项一起带上、触发多余的监听调整。
5. **旧版访问密码字段迁移**：`accessPasswordHash/Salt` 读入时搬进 `tcpPasswordHash/Salt`
   （用户原密码照常可用），端口访问开关仍是关闭的。
6. **子路径（baseurl）来自环境变量**：`CODEXWEBUI_BASEURL` > `BASEURL`（`-baseurl` 仅显式传入时覆盖）；
   `normalizeBaseURL` 统一补前导 `/`、去尾斜杠，`/` 与空串都归一为无前缀。unix socket 路径同理读
   `CODEXWEBUI_SOCK` / `ADMIN_SOCK`。
7. **前端所有请求走 `apiUrl()` / `wsUrl()`**（`lib/runtime.ts`，读 `<base href>`），
   不准硬编码 `/api` 或裸 `location.host + "/ws"`，否则飞牛网关前缀下全部 404。
8. **飞牛授权只能由用户确认**：后端 `trimapi` 只有 List / Remove，没有 Add；授予走前端
   `lib/fnos.ts` 的 `authorizeFnosDir` / `pickFnosDir`（宿主内 SDK 桥接，宿主外路由授权 `/callback`）。
   添加工作区遵循「能写就不申请」：先 `POST /api/fs/access` 落临时文件探测，写不进才弹授权。
9. **回调页 `/callback` 不挂应用壳层**：`main.tsx` 用 `isAuthCallbackPath` 分流直接渲染 `AuthCallbackPage`。

## 5. 前端技术栈

- React 19 + TypeScript **7.1**（`tsc` 为原生 Go 编译器，要求补 `src/vite-env.d.ts` 的 `/// <reference types="vite/client" />`，否则 CSS 副作用导入报 TS2882）。
- Vite 8 + Tailwind v4 + zustand 5.1 + `@trimjs/web-app` ^0.7.0。
- 测试：`npx vitest run --environment node` + `npm run type-check`（`tsc --noEmit`）。

**UI 设计硬规矩：界面上禁止出现文件系统路径（文件路径、目录路径、二进制可执行路径等），唯一例外是面包屑导航（breadcrumbs）**（表单输入框本身需要用户填路径的除外，但列表/卡片/标题/摘要/说明文字一律不展示路径串）。例如 MCP 列表卡不摊 command 可执行文件路径、只显示名称/类型/状态/说明与操作。

## 6. Git 约定

- **没有明确指示，禁止开分支**（也禁止新建 worktree / 切换分支）：直接在当前分支 `main` 上提交。
- 只有用户明确说了「开分支 / 建 PR / 用 worktree」才另建分支；用户没提就按上面的默认做。
- 提交前先 `git status` 确认只暂存本次改动的文件（`bin/`、`frontend/dist/`、`embed/` 产物已被 `.gitignore` 忽略，不要强行 add）。
