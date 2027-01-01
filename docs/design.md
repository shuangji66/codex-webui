# 初始设计稿（历史归档）

> **状态：调研与设计阶段的历史文档。** 文中的「还没有代码」「待定」「未验证」都是当时的
> 记录；实现现状、分层约定与后续踩坑以 [README.md](../README.md) 与
> [AGENTS.md](../AGENTS.md) 为准。
>
> 以下为原文：所有“实测”均指在本机 Debian 12 / x86_64、`@openai/codex@0.180.0` 上跑出来的结果；
> 调研时未登录（未 `codex login`），所以只验到协议层，模型调用一律 401。登录后的行为
> （真实审批、子代理、用量）当时标注为「未验证」。

## 1. 一句话

把本地 `codex` CLI 包装成可视化 Web 控制台：**后端是 `codex app-server` 的 stdio 客户端，
前端是 ccweb 形态的 Web 控制台**。

三层分工：

| 层 | 参考谁 | 说明 |
|---|---|---|
| 领域模型 | **DSH** | 沙箱三档、审批策略两维、升档审批、子代理（thread + `parentThreadId`） |
| 外壳 | **ccweb** | 单二进制 + 内嵌前端、WS 多设备同步、路径围栏、右侧栏、设置页 |
| 协议层 | **自己写** | `codex app-server` JSON-RPC 2.0，schema 由 `generate-json-schema` 按版本生成 |

**不能抄的**：ccweb 的工具卡、审批卡、子代理补丁、历史扫盘——全是 claude stream-json 专属，
codex 侧要按 19 种 ThreadItem 重画。

## 2. 为什么是 app-server

`codex exec --json` 是单向一次性（一轮结束进程退出），和「常驻会话 + 多轮 + 审批 + 插话」的
Web 控制台形态不兼容。`codex app-server` 才是常驻、双向、带审批的入口：

- 官方定位：「Codex app-server is the interface Codex uses to power rich clients (for example the
  Codex VS Code extension)」
- 协议：JSON-RPC 2.0，wire 上省略 `"jsonrpc":"2.0"` 头
- 传输：`stdio://`（默认）/ `unix://` / `ws://IP:PORT` / `off`
- 规模（0.180.0，v2 schema 756 个定义）：ClientRequest 111、ServerNotification 88、
  ServerRequest（审批）10、ClientNotification 1、ThreadItem 19 种
- 有 `generate-json-schema` / `generate-ts`，可以按当前版本生成类型

### 传输选型：stdio

**用 stdio，不用 daemon / ws。**

- 官方把 WebSocket 传输标为「experimental and unsupported」；stdio 是默认值，不在警告里
- 一个 stdio app-server 进程内部可以托管任意多个 thread（实测 5 个 `thread/start` 并发，
  `thread/loaded/list` 返回 5 个，5 个 thread 可同时 `turn/start`）
- 多设备浏览器 → webui 后端 → **一个** stdio 连接，所以“一客户端”不影响多会话、多设备
- daemon（`codex app-server daemon`）能多客户端共享，但那是给 SSH 远程开发设计的
  （`daemon bootstrap` 的说明就是 “for SSH-driven use”），且走 unix socket 上的 WebSocket

**已知限制（写下来备查）**：

- 一个 thread 在任意时刻只能被一个 app-server 进程持有（写者锁）：
  第二个进程 `thread/resume` 会得到 `already has an active writer`。这个锁**不随
  `thread/unsubscribe` 释放**（实测要等 ~70 秒的 grace period 才 unload），进程退出才立刻释放。
  → 终端 TUI 和 webui 不能同时打开同一个会话；**只有走同一个 daemon 才不撞**。
  webui 只要浏览器，不接 TUI，所以不构成问题。
- `codex app-server proxy --sock <path>`（官方提供的 stdio→daemon 桥）实测**静默无输出**，
  连不上；要用 daemon 就自己说 WebSocket，别指望这个桥。
- unix socket 路径是 `$CODEX_HOME/app-server-control/app-server-control.sock`（**软链**，
  指向 `/tmp/codex-daemon-<uid>/<hash>`）；`--listen unix:///abs/path.sock` 也会做成软链；
  相对路径行为不明确，别用。
- 未登录时协议层全通（握手 / thread/start / turn/start / 事件流），只有真正调用模型时
  才 401。对开发测试很友好。

## 3. 协议要点

### 3.1 生命周期

```
initialize  →  initialized（通知）
thread/start 或 thread/resume  →  thread id
turn/start  →  item/started … item/completed … turn/completed
```

- `initialize` 必须由客户端**先发**，且要在连接后立刻发；先发 `initialized` 通知
- `capabilities.experimentalApi: true` 才收得到实验性方法与字段（否则
  `<descriptor> requires experimentalApi capability`）
- `capabilities.optOutNotificationMethods` 可以按方法名精确屏蔽通知
- `clientInfo.name` 会进 OpenAI 合规日志

### 3.2 核心原语

| 原语 | 说明 |
|---|---|
| Thread | 一段对话。有 id（UUIDv7，**codex 生成，客户端不能指定**）、cwd、model、modelProvider、sandbox、approvalPolicy |
| Turn | 一次用户请求 + 后续 agent 工作。有 id、status、items |
| Item | 输入/输出的最小单位。19 种类型 |

ThreadItem 19 种：`userMessage`、`agentMessage`、`commandExecution`、`fileChange`、
`mcpToolCall`、`webSearch`、`reasoning`、`plan`、`subAgentActivity`、`collabAgentToolCall`、
`dynamicToolCall`、`contextCompaction`、`imageView`、`imageGeneration`、`enteredReviewMode`、
`exitedReviewMode`、`functionCallOutput`、`hookPrompt`、`sleep`。

### 3.3 事件与命令对照（和 claude 的 stream-json 比）

| claude（ccweb 现状） | codex | 备注 |
|---|---|---|
| `control_request{initialize}` | `initialize` + `initialized` | 同构 |
| `control_request/response` | 标准 JSON-RPC（`id` 对称） | 更简单 |
| `can_use_tool` | 3 种 `requestApproval` + `item/tool/requestUserInput` + `mcpServer/elicitation/request` | 见 §4 |
| `control_cancel_request` | `serverRequest/resolved` notification | 语义对应 |
| `permission.resolved` 广播 | 同上 | 语义对应 |
| `result` | `turn/completed` | 对应 |
| `stream_event` | `item/agentMessage/delta`、`item/reasoning/textDelta`、`item/commandExecution/outputDelta`、`item/fileChange/patchUpdated`… | 更细 |
| 中断 | `turn/interrupt`（**要带 `turnId`**，只给 threadId 会 `-32600 missing field turnId`） | 实测 |
| 插话 / 待发送队列 | `turn/steer`、`thread/queue/changed` | 语义略不同 |
| `--resume` / `--fork-session` | `thread/resume` / `thread/fork`（支持 `lastTurnId`、`ephemeral`） | 对应 |
| 会话标题 | `thread/name/set` + `thread/name/updated` | 对应 |
| 会话状态 | `thread/status/changed`（active / idle / notLoaded / systemError） | 对应 |
| 用量 | `thread/tokenUsage/updated` | 对应 |
| 轮末 diff | `turn/diff/updated` | 对应 |
| 计划模式 | `turn/plan/updated` + `plan` item | 对应 |
| api_retry | `error{willRetry:true}` | 对应 |
| 子代理 | `collabAgentToolCall` + `subAgentActivity` + 子 thread | 见 §5 |

### 3.4 历史：有 API，不用扫盘

ccweb 的 `internal/history`（非测试约 6k 行）直接读 `~/.claude/projects/**/*.jsonl`，因为 claude
没有查询 API。codex 有：

| 方法 | 用途 |
|---|---|
| `thread/list` | 分页列表：id、cwd、preview、title、model、createdAt/updatedAt、path、status、archived；支持 `cwd` 过滤、`searchTerm`、`includedThreadIds`、`excludedThreadIds`、`cursor` |
| `thread/read` | 读 thread 元数据（`includeTurns` 可选） |
| `thread/turns/list` | 分页取 turn 历史（`itemsView` 控制粒度） |
| `thread/items/list` | 分页取 item（可按 `turnId` 过滤） |
| `thread/loaded/list` | 当前内存里加载的 thread id |

**注意**：`thread/list` **没有 `parentThreadId` 过滤**——返回结果里会混进子代理 thread，
webui 要自己按 `Thread.parentThreadId != null` 筛掉，否则侧栏把每个子代理都显示成一条独立对话。

底层是 SQLite（`$CODEX_HOME/state_5.sqlite` 的 `threads` 表）+ rollout JSONL
（`sessions/YYYY/MM/DD/rollout-*.jsonl`，行类型 `session_meta` / `response_item` / `event_msg`），
但 webui **不需要直接读**。实测：`thread/start` 之后 `thread/list` 立刻可见（`status: notLoaded`），
重启 app-server 后仍在，`thread/resume` 可重开。

### 3.5 会话 id 体系（需要重新设计）

ccweb 的约定：对话 id 必须稳定——UUID 作 `--session-id`，转录文件名、`conversations.json`、
前端 active id 是同一个值；`/clear` 之后四处一起改名。

codex：`thread/start` **不接受客户端指定 id**，id 由 codex 生成（UUIDv7）。

→ webui 要维护自己的 `conversation id ↔ thread id` 映射表（落盘）。改名只发生在自己的表里，
比 ccweb 那种“四处一起改名”简单。

## 4. 权限与沙箱（参考 DSH）

### 4.1 三维模型 → 4 档预设（对齐 DSH）

codex 的权限底层是 **`sandbox` × `approvalPolicy` × `approvalsReviewer`** 三维，不是 claude 的
一维 `--permission-mode`。

| 维度 | 取值 |
|---|---|
| `sandbox` / `SandboxMode` | `read-only` / `workspace-write` / `danger-full-access` |
| `approvalPolicy` / `AskForApproval` | `on-request` / `never` / `granular{mcp_elicitations, rules, sandbox_approval, request_permissions, skill_approval}`（`untrusted` 已退役，写进 config 会让 codex 退出） |
| `approvalsReviewer` | `user` / `auto_review`（`guardian_subagent` 是兼容别名） |

**本应用的界面层做降维**：三维打包成 4 档预设（与 DSH 的 `dsh-permission-presets` 同一做法，
命名也一致）——仅可查看 / 工作区内修改 / 自动 / 完全权限：

| 档位 | sandbox | approvalPolicy | approvalsReviewer | 说明 |
|---|---|---|---|---|
| 仅可查看 | `read-only` | `on-request` | `user` | 只读；改文件或联网都要审批 |
| 工作区内修改 | `workspace-write` | `on-request` | `user` | 工作区内可写可跑命令；越界或联网才审批 |
| 自动 | `workspace-write` | `on-request` | `auto_review` | 同工作区内修改，越界请求交给自动审查判定，不弹窗 |
| 完全权限 | `danger-full-access` | `never` | `user` | 不受沙箱限制、不弹审批 |

- **不含「自定义」档**：那是三维对不上任何预设时的派生态（旧数据 / 手改配置），只展示不可选。
- 权威字段是 key（`settings.DefaultPermissionPreset`、`conversation.Record.PermissionPreset`），
  三维是它展开出来的镜像；下发时仍然按三维分别发（协议层没有预设字段）。
- 与 codex 官方 TUI 的 5 个 `/permissions` 预设（Read Only / Ask for approval / Approve for me /
  Full Access / Custom）对应关系：本应用的「自动」= 官方的 Approve for me（`approvalsReviewer: auto_review`）。

**和 DSH 对照**：DSH 的 `SandboxMode` 也是这三个词（逐字相同）、DSH 的审批策略是
`ask` | `never`（对应 codex 的 `on-request` / `never`），DSH 的 Auto 档是实验插件（`danger-full-access +
ask` + 独立模型审查），codex 的 `auto_review` 是内置审批者（沙箱仍是 `workspace-write`）。

**codex 比 DSH 多的**：`granular` 审批策略、`networkAccess` 维度
（`SandboxPolicy` 有 `networkAccess`、`externalSandbox{networkAccess}`、网络审批
`NetworkApprovalContext{host, protocol}`、`proposedNetworkPolicyAmendments{action, host}`）。
DSH 明确「File effects are the whole policy vocabulary」，不管网络。

**自动审查的模型**：默认用内置的 `codex-auto-review`（`visibility: hide`），第三方 provider 不一定
认这个名字 → 本应用给自定义模型的目录条目写 `auto_review_model_override` = 本模型 id，
审核请求走同一个 provider。

### 4.2 审批：ServerRequest（服务端发请求）

10 种 ServerRequest 里，审批相关 4 种：

| 方法 | 请求什么 |
|---|---|
| `item/commandExecution/requestApproval` | 命令执行。字段：`approvalId`、`command`、`commandActions`、`cwd`、`kind`（`command` / `writeStdin` / `humanCommand`）、`networkApprovalContext`、`proposedExecpolicyAmendment`、`proposedNetworkPolicyAmendments`、`reason`、`threadId`、`turnId` |
| `item/fileChange/requestApproval` | 文件修改。字段：`itemId`、`reason`、`grantRoot`、`threadId`、`turnId` |
| `item/permissions/requestApproval` | 权限升档。`RequestPermissionProfile{fileSystem{entries[{access: read\|write\|deny, path{path\|glob_pattern\|special}}], globScanMaxDepth}, network}` + `cwd` + `reason` |
| `item/tool/requestUserInput` | 模型提问。`questions[]{id, header, question, options[], isOther, isSecret}` → 响应 `{answers: {<id>: {answers: [...]}}}` |

其余：`item/tool/call`、`mcpServer/elicitation/request`、`attestation/generate`、
`account/chatgptAuthTokens/refresh`、`applyPatchApproval`、`execCommandApproval`。

**审批响应**（`CommandExecutionApprovalDecision`）：`accept` / `acceptForSession` /
`acceptWithExecpolicyAmendment{...}` / `decline` / `cancel`。文件修改是
`accept` / `acceptForSession` / `decline` / `cancel`。

**和 claude 的关键差异**：claude 的 `can_use_tool` 是「档位级」（给 `{allow:true}` 或
`updatedPermissions`）；codex 是「路径/网络级」授权（`RequestPermissionProfile` 直接给到
文件系统条目和 host）。ccweb 的 `PermissionPanel` 按入参形状渲染（`lib/toolInput`）的设计
可以借鉴（按形状、不按工具名），但**卡片内容要重做**。

### 4.3 升档（escalation）

DSH：`sandbox_permissions` + `justification` 两个参数，`WIDER_MODES` 表约束只能往宽走，
升档要审批，grant 只对本次调用（含嵌套）生效。

codex：`item/permissions/requestApproval` + `item/commandExecution/requestApproval` 的
`approvalId`（“A sandbox retry keeps the same itemId and gets its own opaque approvalId”）。
`CommandExecutionApprovalKind` 里有 `humanCommand`（“A managed checkpoint requiring a fresh
human decision”）。

### 4.4 权限可以逐轮改（比 ccweb 好）

- `thread/start` 带 `sandbox` / `approvalPolicy` / `approvalsReviewer`（thread 级默认）
- `turn/start` 带 `approvalPolicy` / `approvalsReviewer` / `sandboxPolicy` / `cwd` / `model` /
  `effort` / `summary` / `serviceTier`（**逐轮覆盖**，且改的是 thread 的默认）

对比 ccweb/claude：沙箱是**进程启动参数**（`--settings`），改它必须重启进程（ccweb 为此写了
`sandboxProfile` 指纹、竞速、回落一整套）。codex 不需要。

### 4.5 沙箱细节

`SandboxWorkspaceWrite`：`writable_roots[]`、`network_access`、`exclude_slash_tmp`、
`exclude_tmpdir_env_var`。

`SandboxPolicy` 联合体（turn 级）：`dangerFullAccess` / `readOnly{networkAccess}` /
`externalSandbox{networkAccess: restricted|enabled}` / `workspaceWrite{writableRoots[],
networkAccess, excludeSlashTmp, excludeTmpdirEnvVar}`。

## 5. 子代理（参考 DSH 的模型，但 codex 的实现更简单）

**codex 的子代理就是一个 thread**，不是 claude 那种「进程内的任务 + 旁路 jsonl」。

| 字段 | 含义 |
|---|---|
| `Thread.parentThreadId` | “The ID of the parent thread. This will only be set if this thread is a subagent.” |
| `Thread.agentNickname` / `agentRole` | AgentControl 派发的子代理的昵称/角色 |
| `SubAgentSource` | `thread_spawn{depth, parent_thread_id, agent_nickname, agent_role, agent_path}` / `review` / `compact` / `memory_consolidation` / `other` |

**两个 item 类型**：

- `collabAgentToolCall`：`tool` ∈ `spawnAgent` / `sendInput` / `resumeAgent` / `wait` /
  `closeAgent` / `sendMessage` / `followupTask` / `interruptAgent` / `listAgents`；
  `status` ∈ `inProgress` / `completed` / `failed` / `interrupted`；
  `senderThreadId`、`receiverThreadIds[]`、`agentsStates{threadId: {status, message}}`、
  `prompt`、`model`、`reasoningEffort`
- `subAgentActivity`：`agentPath`、`agentThreadId`、`kind` ∈ `started` / `interacted` /
  `interrupted` / `completed`

**状态机** `CollabAgentStatus`：`pendingInit` → `running` → `completed` / `errored` /
`interrupted` / `shutdown` / `notFound`。

**轮次元数据**：`ThreadTurnMetadataRecord` 里有 `type: "agent"` 的记录，
`ThreadTurnAgentActivity` 联合体（`lifecycle` / `collaboration` / `participant`）。

**多代理模式**：`MultiAgentMode` = `explicitRequestOnly` | `proactive` | `{custom}`；
`MultiAgentVersion` = `disabled` | `v1` | `v2`（模型 `Model.multiAgentVersion`）。

### 对 webui 的意义

ccweb 的 `docs/pitfalls/subagents.md` 480 行全是 claude 专属补丁（「实时流里没有 task_notification
就自己造 wake item」「重启后从子代理转录恢复用量」「旁路 jsonl 读子代理对话」）——**codex 侧
天然没有**：子代理是 thread，`thread/read` / `thread/turns/list` / `thread/tokenUsage/updated`
直接拿。

**唯一要自己做的**：

1. `thread/list` 时按 `parentThreadId != null` 过滤子代理（API 不提供这个过滤）
2. 9 个 collab 工具各设计卡片（`agentsStates` 是 map，一个卡片可能显示多个子代理）
3. 子代理的审批挂哪个 thread —— **未验证**（要登录跑真实审批）
4. `MultiAgentMode` 的开关（claude 没有对应物）

## 6. 工具集与会话模式

### 6.1 工具清单（从 rollout 的 `world_state` 实测提取）

跑一轮 `turn/start` 后，rollout 的 `world_state` 里存着模型**实际看到的工具表**。

**顶层工具 15 个**（`top_level_tools.tools`），按命名空间分三组：

| 命名空间 | 工具 | 说明 |
|---|---|---|
| **functions** | `exec` | 跑 JavaScript（V8 isolate）来编排/组合工具调用 |
| | `wait` | 等 `exec` 返回的 cell 拿新输出 |
| | `request_user_input_async` | 工作中问用户问题 |
| | `send_message_to_user_async` | 工作中给用户发消息 |
| | `list_agent_models` | 列出可用的 spawn_agent 模型 |
| **clock** | `sleep` | 暂停一段时间（有新输入提前结束） |
| **collaboration** | `spawn_agent` / `send_message` / `followup_task` / `interrupt_agent` / `list_agents` / `wait_agent` | 子代理的 6 个协作工具（见 §5） |

**`exec` 命名空间里的工具 11 个**（`top_level_tools.exec`）——**这才是“干活工具”**，在
`functions.exec` 跑的 JS 里调用：

| 工具 | 说明 |
|---|---|
| `tools.exec_command` | 跑命令 |
| `tools.apply_patch` | 打补丁（改文件） |
| `tools.write_stdin` | 给运行中的命令写 stdin |
| `tools.view_image` | 看图片 |
| `tools.clock__curr_time` | 当前时间 |
| `tools.web__run` | 网页 |
| `tools.list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` | MCP 资源 |

外加 `world_state.tools` 里两个：`goals`、`message_user`。

**和 claude 工具集对照**：

| claude（ccweb） | codex |
|---|---|
| `Bash` | `tools.exec_command`（+ `write_stdin`） |
| `Read` / `Write` / `Edit` / `MultiEdit` | `tools.apply_patch`（统一打补丁） |
| `Glob` / `Grep` | 没有独立工具（走 `exec_command`） |
| `Task` / `Agent` | `collaboration.spawn_agent` 等 6 个 |
| `WebSearch` / `WebFetch` | `tools.web__run` |
| `TodoWrite` | 没有（`goals` 命名空间？） |
| `AskUserQuestion` | `functions.request_user_input_async` |
| `Skill` | 没有（skills 是提示词注入，不是工具） |
| `TaskStop` | `collaboration.interrupt_agent` |
| `ListAgents` / `SendMessage` | `collaboration.list_agents` / `send_message` |
| `Read`（图） | `tools.view_image` |
| — | `functions.exec`（**claude 没有**：跑 JS 编排工具） |
| — | `clock.sleep` / `clock__curr_time` |
| — | 3 个 MCP 资源工具 |

**最大差异**：codex 的模型**不直接调工具**，而是通过 `functions.exec` 跑 JS 来调（Code Mode）。
`exec_command` / `apply_patch` 这些是 **exec 内部**的工具，顶层看不到。

### 6.2 `--disable` 能关掉哪些（实测）

| feature | 关掉后少了什么 |
|---|---|
| `sleep_tool` | `clock` 命名空间（`clock.sleep`、`clock__curr_time`）→ 顶层 -2，exec -1 |
| `shell_tool` | `tools.exec_command` |
| `unified_exec` | `tools.write_stdin` |
| `view_image` | `tools.view_image` |

**关不掉的**（`--disable` 之后还在）：
- `functions.exec` / `wait` / `request_user_input_async` / `send_message_to_user_async` / `list_agent_models`
- `collaboration.*` 全部 6 个（**即使 `--disable multi_agent`**）
- `tools.apply_patch`（**没任何 flag 能关**）
- `tools.web__run`、3 个 MCP 资源工具

### 6.3 结论：极简模式没有意义

**`--disable` 关不干净**：关完还剩 13 个顶层 + 8 个 exec 内工具，`apply_patch` 关不掉，
核心能力（跑命令、改文件、子代理）基本都在。

**且 `--disable` 是进程级**，不能逐 thread（实测 `thread/start.config.features` 无效：
设了 `shell_tool: false`，`config/read` 还是不变）。

→ **不做极简模式**。要做“工具集级”的模式只能分进程，而为一份功能残缺不了多少的进程
多花 90 MB 内存，不划算。

**真正有用的是这几样（都逐 thread / 逐 turn，不用分进程）**：

| 需求 | 怎么给 |
|---|---|
| 只读 / 工作区内修改 / 完全权限 | `sandbox` × `approvalPolicy`（§4） |
| 计划模式 | `turn/start.collaborationMode: "plan"`（见 6.4） |
| 子代理派发策略 | `multiAgentMode`：`explicitRequestOnly` / `proactive`（§5） |
| 不落盘 | `ephemeral` |
| 网络开关 | `sandbox_workspace_write.network_access` |
| 网页搜索 | `web_search`：`disabled` / `cached` / `indexed` / `live` |

### 6.4 Plan 模式（`CollaborationMode`）

**唯一的“会话模式”**：`ModeKind` = `"plan" | "default"`。

**它是什么**：一段**替换 developer instructions 的提示词**（约 9KB），不是工具集、不是权限。
从二进制里挖出的原文标题是 `# Plan Mode (Conversational)`，核心规则：

> **Mode rules (strict)**
> You are in **Plan Mode** until a developer message explicitly ends it.
> Plan Mode is not changed by user intent, tone, or imperative language. If a user asks for execution
> while still in Plan Mode, treat it as a request to **plan the execution**, not perform it.

**三阶段**：

| 阶段 | 干什么 |
|---|---|
| PHASE 1 — Ground in the environment | 先探索（读文件、搜代码）；**不要**问能从环境里查到的问题 |
| PHASE 2 — Intent chat | 问清目标、成功标准、范围、约束、偏好——问到你能量化描述为止 |
| PHASE 3 — Implementation chat | 问清方案、接口、数据流、边界、测试、验收、迁移——**决策完备** |

**能做 / 不能做**（这是提示词层面的约束，不是沙箱）：

- ✅ 允许：读文件、搜索、静态分析、dry-run、跑测试/构建（只要不改 repo 跟踪的文件）
- ❌ 不允许：写文件、跑会改文件的 formatter/linter、apply patch、迁移、codegen
- 判断标准：“如果这个动作是在**做**工作而不是**规划**工作，就别做”

**提问**：优先用 `request_user_input` 工具；只问“会实质改变方案”的问题；能探索出来的别问。

**收尾**：输出一个 `<proposed_plan>...</proposed_plan>` 块（客户端专门渲染），要包含标题、摘要、
**关键接口/类型变更**、测试用例、显式假设；3–5 个小节，只给计划；**不写“要不要我开始执行”**
——用户自己退出 Plan 模式再让你做。

**和 `update_plan` 工具的区别**（提示词里专门说了）：

> `update_plan` is a checklist/progress/TODOs tool; it does not enter or exit Plan Mode. Do not
> confuse it with Plan mode or try to use it while in Plan mode. If you try to use `update_plan` in
> Plan mode, it will return an error.

**协议用法**（实测）：

```json
// turn/start
{"threadId": "...", "input": [...],
 "collaborationMode": {"mode": "plan", "settings": {"model": "gpt-6.3-astra"}}}
```

- 需要 `initialize` 时带 `capabilities.experimentalApi: true`，否则
  `-32600 turn/start.collaborationMode requires experimentalApi capability`
- 出现在 `ThreadSettings.collaborationMode`（`ThreadSettingsUpdatedNotification` 推）、
  `ThreadResumeResponse.collaborationMode`（"Effective collaboration mode. Absent when resuming
  from an older server."）、rollout 的 `world_state.collaboration_mode`（`{mode, model, instructions}`，
  instructions 是个 hash）
- **Plan 产物**：`ThreadItem` 的 `plan` 类型（`{id, text}`）+ `PlanDeltaNotification`（流式 delta）
  + `TurnPlanUpdatedNotification`（`TurnPlanStep[]`，`pending` / `inProgress` / `completed`）
- ⚠️ `TurnPlanUpdatedNotification` 是 `update_plan` 工具（TODO 清单）的产物，**不是** Plan 模式的
  `<proposed_plan>`。两个东西别混

**和 claude 的 plan mode 对照**：

| | claude（ccweb） | codex |
|---|---|---|
| 是什么 | `ExitPlanMode` 工具 + 权限模式 | **提示词**（collaborationMode） |
| 怎么进 | `--permission-mode plan` | `turn/start.collaborationMode: {mode: "plan"}` |
| 退出 | 调 `ExitPlanMode` 工具 | 下一轮 `collaborationMode: {mode: "default"}` |
| 产物 | 计划卡片（`PlanCard`） | `<proposed_plan>` 块（文本里） |
| 是不是工具集 | 不是（只是模式） | 不是（纯提示词） |

**最大的不同**：claude 的 plan mode 是**权限模式**（走 `--permission-mode`，和审批联动）；
codex 的 plan 是**提示词**——**它不限制工具，靠模型自律**（提示词说“别改文件”，但 `apply_patch`
工具还在，模型理论上能调）。

**对 webui 的意义**：

1. **Plan 模式值得做**：它是 codex 唯一的「会话模式」，有对应的 UI（`<proposed_plan>` 块要
   专门渲染，`PlanDeltaNotification` 可以流式）
2. **需要开 `experimentalApi`**：`turn/start.collaborationMode` 是实验性字段
3. **Plan 的“不做修改”靠提示词，不靠沙箱**——所以如果用户开了 Plan 模式又给了
   `danger-full-access`，模型仍可能改文件。要做强约束的话，Plan 模式应该搭配
   `sandbox: read-only`
4. **两套 plan 别混**：`collaborationMode: "plan"`（对话式规划）vs `update_plan` 工具
   （TODO 清单，走 `TurnPlanUpdatedNotification`）。ccweb 的 `PlanCard` 对应的是后者那种
   “步骤清单”

### 6.5 Code Mode（PTC）：**默认就是**，不是模式

**codex 的默认工具调用方式就是“程序化调工具”（Code Mode / PTC）**——模型不直接调
`exec_command` / `apply_patch`，而是写一段 JS，在 `functions.exec` 里跑，JS 里再调 `tools.*`。

**证据**：`world_state` 里 `functions.exec` 的描述（16.7KB，实测抓的）：

> Run JavaScript code to orchestrate/compose tool calls
> - Evaluates the provided JavaScript code in a **fresh V8 isolate** as an async module.
> - All nested tools are available on the global `tools` object, for example `await tools.exec_command(...)`.
> - Runs raw JavaScript -- no Node, no file system, no network access, no console.
> - 支持 `// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}` pragma
> - 全局 helper：`exit()` / `text(...)` / `image(...)`

`functions.exec` 一直在顶层工具表里（`--disable` 什么都关不掉它，见 6.2）。

**`--enable code_mode` / `--enable code_mode_only` 实测无变化**：工具表完全一样（15 顶层 +
11 exec 内）。相关 feature flag：

| flag | stage | 默认 |
|---|---|---|
| `code_mode` | under development | false |
| `code_mode_only` | under development | false |
| `code_mode_host` | **stable** | true |
| `code_mode_host_output_truncation` | stable | true |
| `code_mode_interrupt` | stable | true |
| `code_mode_mcp_result_dedup` / `code_mode_prewarm` / `code_mode_tool_search` | under development | false |

二进制里有一句警告：

> Code Mode is enabled in configuration, but model `...` does not advertise Code Mode support.
> This may degrade model performance. Disable `features.code_mode` and `features.code_mode_only`,
> or select a model whose metadata enables Code Mode.

→ **Code Mode 要模型自己声明支持**（model metadata 里有 `tool_mode: "code_mode_only"`），
模型不支持就白开。`code_mode_host` 是 stable 且 true，所以宿主一直在跑。

**和 DSH 的 PTC 对照**：

| | DSH | codex |
|---|---|---|
| 工具 | `run_code`（`tool-registry-ptc`） | `functions.exec` |
| 运行时 | `ptc-runtime-node`（Node 跑 TS/JS） | 内置 V8 isolate |
| 嵌套工具 | `tools.bash(...)` 等 | `tools.exec_command(...)` 等 |
| 有开关吗 | 是（`tool-registry-ptc` 独立插件，可装卸） | **没有**——Code Mode 是默认形态 |
| 状态 | 稳定 | `code_mode_host` stable；`code_mode` / `code_mode_only` under development |

**所以“PTC 模式”这个提法对 codex 不成立**：

- **不是可选模式**：它是默认的工具调用方式
- **关不掉**：`functions.exec` 在 `--disable` 之后还在
- **也没有“模型直接调工具”的模式**（像 claude 那样 `tool_use` → `Bash` / `Read`）——
  codex 的模型永远通过 `functions.exec` 跑 JS

**对 webui 的 UI 影响**（和 ccweb 最大的不同）：

- claude 的 `ToolCardHost` 按工具名直接渲染（`Bash` → 命令卡、`Read` → 文件行…）
- **codex 的卡片要按「`functions.exec` 里的 JS + 它调了哪些嵌套工具 + 结果」来画**——
  要渲染 JS 源码、它调用了哪些 `tools.*`（`exec_command` / `apply_patch` / `view_image`…）、
  每个嵌套调用的输入输出
- 也就是说 **ccweb 那套“按工具名分派卡片”的模型不能照搬**——codex 侧是“一个 `exec` 卡片
  里面嵌 N 个嵌套工具调用”

## 7. 模型与提供商

### 7.1 第三方模型 = config.toml 里的 provider

| 方法 | 作用 |
|---|---|
| `modelProvider/list` | `{data: [{id, name, canEdit, baseUrl, settings}], defaultProviderId, canChangeDefault}` |
| `modelProvider/config/write` | 新建/修改 provider（写回 config.toml） |
| `modelProvider/default/set` | 设默认（写 `model_provider = "..."`） |
| `modelProvider/capabilities/read` | `{imageGeneration, webSearch}` |

**实测**：`config/write` 传 `{type: "customGateway", name, baseUrl, envKey}`（不传 `providerId`
就自动分配 id），写出：

```toml
[model_providers.my-gateway]
base_url = "https://api.example.com/v1"
env_key = "MY_GW_KEY"
name = "My Gateway"
wire_api = "responses"
```

`default/set` 加一行 `model_provider = "my-gateway"`。

**API key 不落 config**：`env_key` 只是环境变量名，密钥从环境变量读（`GatewayAuth` 三种模式：
`none` / `environmentVariable{envKey}` / `externallyConfigured`）。→ webui 拉起 app-server 时
把密钥注入环境变量（ccweb 的 `settings.Env()` 就是干这个的）。

**四类 provider**（`ProviderSettings`）：

| type | 说明 |
|---|---|
| `openai` | 内置（`canEdit: false`） |
| `customGateway` | 第三方网关（`auth`、`baseUrl`、`envKey`、`name`） |
| `bedrock` | AWS（`profile`、`region`；id `amazon-bedrock` / `amazon-bedrock-runtime`） |
| `gcp` | Google Cloud（`projectId`、`location`、`credentialFile`） |

**协议族**：`wire_api = "responses"` → **OpenAI Responses**，不是 Anthropic Messages。
第三方网关必须说 Responses 协议（或做转换）。

### 7.2 切换粒度

- **provider 是 thread 级**：`ThreadStartParams.modelProvider`（实测生效——指定 `my-gateway`
  后 turn 打到那个 baseUrl，报 `Missing environment variable: MY_GW_KEY`）。
  `TurnStartParams` **没有** `modelProvider` 字段。
- **model / effort / serviceTier / summary 是 turn 级**（逐轮可换）。
- **`model/list` 是 provider 相关的**：换 provider 后要重新拉。

### 7.3 模型目录

`model/list` 返回每个模型：`id`、`model`、`displayName`、`description`、`hidden`、
`supportedReasoningEfforts[{reasoningEffort, description}]`、`defaultReasoningEffort`、
`serviceTiers[{id, name, description}]`、`inputModalities`、`multiAgentVersion`、
`supportsPersonality`、`isDefault`。

**`ReasoningEffort` 是自由字符串**（schema 只有 `minLength: 1`，不是 enum）——档位由模型自己
声明，UI 要按 `supportedReasoningEfforts` 渲染。ccweb 的「档位 = 默认 + 模型声明的档位」两级
菜单可以直接照搬。

## 8. 扩展体系（MCP / Skills / Plugins / Hooks）

codex 有四块扩展，**都有 CLI 子命令 + app-server 协议方法**（不用像 ccweb 那样自己扫盘 / 读配置）。

### 8.1 MCP 服务器

**CLI**：`codex mcp list | get | add | remove | login | logout`

```bash
codex mcp add testmcp -- /bin/echo hello                    # stdio
codex mcp add httpmcp --url https://example.com/mcp \
  --bearer-token-env-var MY_MCP_TOKEN                       # streamable HTTP
```

写进 `config.toml`（实测）：

```toml
[mcp_servers.testmcp]
command = "/bin/echo"
args = ["hello"]

[mcp_servers.httpmcp]
url = "https://example.com/mcp"
bearer_token_env_var = "MY_MCP_TOKEN"
```

`mcp add` 还有 `--env KEY=VALUE`、`--oauth-client-id`、`--oauth-client-secret`、
`--oauth-client-registration <AUTO|CIMD|DCR>`。

**协议**：

| 方法 | 用途 |
|---|---|
| `mcpServerStatus/list` | 列 server + 状态 + 工具目录（**实测**返回 `name`、`runtimeStatus`、`httpOrigin`/`httpUrl`、`pluginId`、`serverInfo`、`serverCapabilities`、`tools{}`、`toolsError`、`resources`、`resourceTemplates`、`authStatus`） |
| `config/mcpServer/reload` | 重新加载配置 |
| `mcpServer/oauth/login` | OAuth 登录 |
| `mcpServer/tool/call` | 直接调工具 |
| `mcpServer/resource/read` | 读资源 |

状态枚举：`McpServerConnectionStatus` = `notStarted` / `starting` / `connected` /
`authenticationRequired` / `failed` / `cancelled` / `disabled`；
`McpAuthStatus` = `unknown` / `unsupported` / `notLoggedIn` / `bearerToken` / `oAuth`。

**实测：`mcpServerStatus/list` 会真的去连 server**（我加了个假 server，返回的是
`toolsError: "MCP startup failed: handshaking with MCP server failed: ... Broken pipe"`；
HTTP 那个返回 `"Environment variable MY_MCP_TOKEN ... is not set"`），**慢**（十几秒才回）。
→ **要异步**，不能阻塞首屏。配合 `mcpServer/startupStatus/updated` 通知
（`starting` / `ready` / `failed` / `cancelled`，带 `durationMs`、`error`、
`failureReason: reauthenticationRequired`）。ccweb 的 MCP 页是读配置文件（不连），所以快——
这个差异要注意。

**和 ccweb 对照**：ccweb 的 MCP 页走 `/api/mcp`（自己读 claude 配置）；
`bearer_token_env_var` **只存环境变量名不存密钥**，比 ccweb 的「掩码 + 保存还原」更干净。

> 实现见 `backend/internal/gateway/mcp_api.go`（2026-12 落地）：配置走协议读写
> （`config/read` 的 user 层 + `config/value/write`，名字加引号）、停用写 `enabled`、
> 探测走 `mcpServerStatus/list{serverName}`（只认已保存名）、OAuth 用**临时端口** +
> 回调转发（`mcp_oauth_callback_url` / `mcp_oauth_callback_port` 登录期间写、结束恢复）。
> 实测细节与坑见 `AGENTS.md` 第 25 条。

### 8.2 Skills

**目录**：`$CODEX_HOME/skills/`（实测有 `.system/` 下的 7 个内置：`create-statusline`、
`imagegen`、`openai-docs`、`review-agent`、`skill-creator`、`skill-installer`、
`match-settings-to-the-task`）。

**协议**：

| 方法 | 用途 |
|---|---|
| `skills/list` | `{cwds: [...], forceReload}` → `[{cwd, skills: [{name, description, interface, path, scope, enabled, pluginId}]}]` |
| `skills/config/write` | `{enabled, name, path}` 启用/禁用 |
| `skills/extraRoots/set` | `{extraRoots[]}` 加额外技能根目录 |

**实测**：每个 skill 带 `scope`（`user` / `repo` / `system` / `admin`）、`enabled`、`pluginId`、
`interface`（`displayName`、`shortDescription`、`iconSmall`/`iconLarge`、`defaultPrompt`）。
还有 `skills/changed` 通知。

**和 ccweb 对照**：ccweb 的技能中心是 `/api/skills`（自己扫 SKILL.md）；codex 有
`skills/list` + `skills/config/write`，**不用扫盘**。

### 8.3 Plugins（codex 独有，claude 没有对应物）

**CLI**：`codex plugin add | list | remove | marketplace add|list|upgrade|remove`

**协议**：

| 方法 | 用途 |
|---|---|
| `plugin/list` | `{cwds?, forceRefetch?, marketplaceKinds?}` → `{marketplaces[], marketplaceLoadErrors[], featuredPluginIds[]}` |
| `plugin/installed` | 已安装的 |
| `plugin/read` | 详情（`PluginDetail`：`apps`、`hooks`、`mcpServers`、`skills`、`onboardingSkill`、`scheduledTasks`、`appTemplates`） |
| `plugin/install` | `{pluginName, marketplacePath?, remoteMarketplaceName?}` |
| `plugin/uninstall` | `{pluginId}` |
| `plugin/reconcile` | 对账（bundle / 安装态变更） |
| `plugin/skill/read` | 读插件里的 skill |
| `marketplace/add|remove|upgrade` | 管理 marketplace |
| `plugin/share/*` | save / list / checkout / delete / updateTargets |

**插件源**（`PluginSource`）：`local{path}` / `git{url, refName, sha, path}` /
`npm{package, registry, version}` / `remote`。

**marketplace 种类**（`PluginListMarketplaceKind`）：`local` / `vertical` /
`workspace-directory` / `shared-with-me` / `created-by-me-remote`。

**feature flag**：`plugins`（stable true）、`remote_plugin`（stable true）、
`plugin_sharing`（stable true）、`recommended_plugins`（stable **false**）。

**实测**：空环境 `plugin/list` → `{marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: []}`。

### 8.4 Hooks

**协议**：`hooks/list`（`{cwds}` 或 `{threadId}`）→ `HooksListEntry{cwd, hooks[], errors[], warnings[]}`。
实测空环境返回 `{data: [{cwd, hooks: [], warnings: [], errors: []}]}`。

**14 个事件名**（`HookEventName`）：

```
preModelRequest, postModelRequest, preToolUse, permissionRequest,
postToolUse, preCompact, postCompact, sessionStart, sessionEnd,
userPromptSubmit, subagentStart, subagentStop, stop, interrupt
```

**来源**（`HookSource`）：`system` / `user` / `project` / `mdm` / `sessionFlags` / `plugin` /
`cloudRequirements` / `cloudManagedConfig` / `legacyManagedConfigFile` /
`legacyManagedConfigMdm` / `unknown`。

**信任状态**（`HookTrustStatus`）：`managed` / `untrusted` / `trusted` / `modified`
（对应 CLI 的 `--dangerously-bypass-hook-trust`）。

**运行时通知**：`hook/started`、`hook/completed`（带 `HookRunSummary`：`eventName`、
`executionMode`、`handlerType`、`scope`、`source`、`sourcePath`、`status`、`durationMs`、
`entries[]`、`displayOrder`…）。

**feature flag**：`hooks`（stable true）。

**和 ccweb 对照**：ccweb 没有 hook 管理页（坑库里只提到过 claude 的 PreToolUse `defer`）。
codex 有 `hooks/list` + 两个通知，可以做一个 Hook 页。

### 8.5 其它扩展相关方法

| 类 | 方法 |
|---|---|
| 工具搜索 | `fuzzyFileSearch`（+ `fuzzyFileSearch/sessionUpdated` / `sessionCompleted`） |
| 外部 agent 配置导入 | `externalAgentConfig/detect`、`externalAgentConfig/import`、`import/readHistories`、`import/recordHistory`（+ `import/completed` / `import/progress`） |
| 配置 | `config/read`、`config/value/write`、`config/batchWrite`、`configRequirements/read`、`configWarning` 通知 |
| 特性开关 | `experimentalFeature/list`、`experimentalFeature/enablement/set` |
| 账户 | `account/*`（login / logout / rateLimits / usage / gatewayOAuth / workspaceMessages / securitySetup） |
| 反馈 | `feedback/save`、`feedback/upload` |
| 应用 | `app/list`、`app/read`、`app/installed` |
| 文件系统 | `fs/readFile`、`fs/writeFile`、`fs/readDirectory`、`fs/createDirectory`、`fs/remove`、`fs/copy`、`fs/getMetadata`、`fs/watch`、`fs/unwatch` |

### 8.6 对 webui 的意义：ccweb 功能区几乎都有协议对应

| ccweb 功能区 | codex 协议 |
|---|---|
| 模型页 | `model/list` + `modelProvider/*` |
| MCP 页 | `mcpServerStatus/list` + `config/mcpServer/reload` + `mcpServer/oauth/login` |
| 技能中心 | `skills/list` + `skills/config/write` + `skills/extraRoots/set` |
| 插件页 | `plugin/list` + `plugin/installed` + `plugin/install` / `uninstall` + `marketplace/*` |
| （新增）Hook 页 | `hooks/list` + `hook/started` / `hook/completed` |
| 用量 | `thread/tokenUsage/updated` + `account/usage/read` |
| 代码评审 | `review/start` |

**要自己造的**（协议里没有）：自动化任务（ccweb 的 `schedule` 是自建 MCP + `schedules.json`）、
BOT（IM 机器人，ccweb 的 `internal/bot` 全是自己实现）、时间线。

## 9. 值得做成开关的参数

### 9.1 三层

| 层 | 在哪 | 生效范围 |
|---|---|---|
| 进程级 | app-server 的 `-c key=value` / `--enable` / `--disable` / 环境变量 | 整个 app-server |
| 对话级 | `thread/start` 的 15 个字段 | 这个 thread（之后所有 turn 的默认） |
| 轮次级 | `turn/start` 的 19 个字段 | 覆盖本 turn 及之后 |
| 配置 | `thread/start.config`（`additionalProperties: true`，任意 config.toml 键） | 这个 thread |

### 9.2 必做

| 参数 | 取值 | 层 |
|---|---|---|
| `sandbox` | read-only / workspace-write / danger-full-access | thread + turn |
| `approvalPolicy` | untrusted / on-request / never / granular{…} | thread + turn |
| `approvalsReviewer` | user / auto_review / guardian_subagent | thread + turn |
| `model` | `model/list` 的 id | thread + turn |
| `modelProvider` | `modelProvider/list` 的 id | thread |
| `effort` | 模型声明的档位 | turn |
| `serviceTier` | 模型 `serviceTiers` 的 id | thread + turn |
| `cwd` | 路径 | thread + turn |
| `ephemeral` | bool（不落盘） | thread |
| `multiAgentMode` | explicitRequestOnly / proactive | thread |
| `web_search` | disabled / cached / indexed / live | config |

### 9.3 可选

`summary`（auto/concise/detailed/none）、`verbosity`（low/medium/high）、`review_model`、
`model_context_window`、`model_auto_compact_token_limit`、`developerInstructions`、
`baseInstructions`、`disabledPluginIds`、`outputSchema`、`tools.web_search{allowed_domains,
context_size, location}`、`serviceTier`、`features`（挑几个有 UI 意义的）。

### 9.4 不做

`personality`（**已标 deprecated**：“no longer select a style”）、`sessionStartSource`、
`threadSource`、`serviceName`、`cyber-access-program`、`--cloud`、`--env`、`--no-alt-screen`、
`--no-daemon`、`--worktree`（exec 的）、93 个 feature flag 全量、`--strict-config`。

### 9.5 进程级（部署页，不是对话开关）

`CODEX_HOME`、`--listen`、`--log-dir`、`--forced-login-method`、`-c key=value`、
`--strict-config`；登录 `codex login --device-auth` / `--with-api-key` / `--with-access-token`、
`codex login status`。

**`codex doctor --json`** 是现成的健康检查（20 项：app_server.status、auth.credentials、
config.load、git.environment、installation、mcp.config、network.*、runtime.*、sandbox.*、
security.endpoint、state.*、system.*、terminal.*、updates.status）——部署页可以直接解析它。

## 10. 架构草案（待定）

### 10.1 后端

单 Go 二进制 + 内嵌前端（ccweb 形态）。核心包：

```
gateway     HTTP/WS 入口、鉴权、路由
hub         订阅/广播（按 thread id 做 topic）
manager     管 app-server 子进程（stdio 连接）、thread 生命周期
appserver   JSON-RPC 2.0 客户端（读写循环、请求/响应配对、通知分发）
thread      单个 thread 的状态（item 累积、审批挂起、重放缓冲）
history     thread/list + thread/read + thread/turns/list 的封装（不扫盘）
fsapi       文件树/预览（与协议无关，参考 ccweb）
gitctl      git CLI（与协议无关，参考 ccweb）
terminal    PTY（与协议无关，参考 ccweb）
```

**待定的架构选择**：

1. **一会话一进程** vs **单 app-server 多 thread**
   - 单 app-server 多 thread：省资源，thread 状态持久化在 SQLite/rollout，可 `thread/resume`
   - 一会话一进程：隔离好，一个 thread 崩了不影响别的；但每个进程都有一份内存 + SQLite 连接
   - 倾向单进程多 thread（实测 5 个并发没问题）；代价是一个 thread 卡住会影响其他
2. **权限/沙箱前端**：照搬 ccweb 的一维档位（内部映射到两维），还是直接暴露两维
3. **历史**：走 `thread/list` API（推荐），还是像 ccweb 那样自己读 rollout jsonl

### 10.2 前端

React + TS + Tailwind（ccweb 的形态）。与协议无关、可参考 ccweb 的：
布局、输入框（+ 菜单 / @ 引用 / 模型档位两级菜单）、右侧栏（文件 / Git / PTY 终端）、
鉴权、路径围栏、WS 同步、设置页结构、坑库写法。

**要按 codex 重做的**：工具卡（按 19 种 ThreadItem）、审批卡（按 `RequestPermissionProfile` 的
路径/网络形状）、子代理卡（9 个 collab 工具 + `agentsStates` map）。

## 11. 与 ccweb 的差异清单（不能照搬的）

| 项 | ccweb（claude） | codex |
|---|---|---|
| 会话 id | 对话 id = claude session id = 转录文件名 | thread id 由 codex 生成（UUIDv7）→ 要映射表 |
| 会话模式 | `--bare` / `--tools ""` | 没有等价物 |
| 权限模型 | 一维 `--permission-mode`（+ 自造两档） | 两维 `sandbox` × `approvalPolicy` |
| 权限切换 | 进程启动参数，改要重启进程 | `turn/start` 逐轮可改 |
| 沙箱 | `--settings` 的 `sandbox` 段 | `SandboxPolicy` 联合体（含 network） |
| 子代理 | 进程内任务 + 旁路 jsonl | 独立 thread + `parentThreadId` |
| 历史 | 扫 `~/.claude/projects/**/*.jsonl` | `thread/list` / `thread/read` / `thread/turns/list` |
| 提供商 | Anthropic 兼容端点（env 注入） | `model_provider` + `env_key`（config.toml） |
| 协议族 | Anthropic Messages | OpenAI Responses（`wire_api = "responses"`） |
| 部署 | claudebin 从 npm 下载 claude | `codex login`（device-auth / api-key） |
| 审批 | `can_use_tool`（档位级） | 3 种 `requestApproval`（路径/网络级） |
| 工具卡 | 按 claude 工具名 | 按 19 种 ThreadItem 类型 |
| 登录状态 | — | `codex login status` / `codex doctor` |

## 12. 未验证（要登录才能测）

- 真实审批流程：`requestApproval` 在多客户端下谁回、会不会重复弹卡
- 子代理的审批挂哪个 thread（`threadId` 填父还是子）
- 子代理 thread 在 `thread/list` 里实际长什么样（`parentThreadId` 是否总是有值）
- `agentsStates` 的实际更新频率
- 真实 turn 的完整事件序列（现在只看到 401 重试）
- `turn/steer` 的实际语义
- `thread/name/set`、`thread/archive`、`thread/revert` 的实际行为
- 用量（`thread/tokenUsage/updated`）的实际数值形状
- 多客户端共享同一个 daemon 时的审批去重
- MCP 真实 server 的 `tools{}` 目录形状、`mcpServer/startupStatus/updated` 的实际时序
- 插件的真实 `plugin/list` / `plugin/install` 流程（空环境下只有空数组）
- hook 触发时的 `hook/started` / `hook/completed` 实际载荷
- `--disable` 关掉 `shell_tool` 之后，**模型实际看到的工具**是不是真的少了（只看了
  `world_state.top_level_tools` 少 2 个，没跑到模型调用那步）
- Plan 模式的实际行为：`<proposed_plan>` 块长什么样、`PlanDeltaNotification` 的流式节奏、
  `update_plan` 在 Plan 模式下真的报错吗
- `collaborationMode` 的 `settings.model` / `settings.developer_instructions` 字段的实际效果
  （只传了 `mode` + `model`，没传 `developer_instructions`）

## 13. 调研产物（本机，未入库）

- `/tmp/codexprobe/node_modules` —— `@openai/codex@0.180.0`（417M，含 linux-x64 二进制）
- `/tmp/codexprobe/schemas` —— `codex app-server generate-json-schema` 生成的 39 个 schema 文件
- `refs/deepseek-harness/`（331M，commit `c66d0951`）
- `refs/claudecode-webui/`（50M，commit `22367e6`）
