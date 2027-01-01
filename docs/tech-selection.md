# 技术选型（历史记录）

> 配套 [design.md](design.md)。这里记调研阶段**定下来的选型**和**实测数据**。
> 实测环境：Debian 12 / x86_64、`@openai/codex@0.180.0`、Go 1.27.5、Node 26.15.1。
>
> **现状校正**（后续实现演进，以 [AGENTS.md](../AGENTS.md) 为准）：权限 UI 最终落成
> 4 档预设（不是两维直出）；历史查询走 `thread/list` + `thread/turns/list`（不扫盘），
> 另有用量统计单独扫 rollout；托管运行时 11 项；内置 MCP 3 条（浏览器 / Office / 联网搜索）。

## 1. 已定

| 项 | 选 | 依据 |
|---|---|---|
| 后端语言 | **Go**（go 1.27，零外部依赖，`go:embed`） | 单二进制 + 内嵌前端；WebSocket 手写 hijack（无第三方库） |
| 前端 | **React 19 + TS + Tailwind v4 + Vite + zustand** | 与 ccweb 同栈 |
| 与 codex 接入 | **自写 JSON-RPC 2.0 客户端，走 `codex app-server` stdio** | 见 §2 |
| 进程模型 | **单 app-server 多 thread** | 见 §3 实测 |
| 权限 UI | 最终实现为 **4 档预设**（内部展开 `sandbox × approvalPolicy × approvalsReviewer`） | 对齐 DSH 的 4 档预设，见 AGENTS.md 坑 22；早期曾倾向两维直出 |
| 代码来源 | **只参考，不直接拷**，全部重写 | 见 §4 |

## 2. 为什么自写 JSON-RPC 客户端（而不是用官方 SDK）

官方有 `@openai/codex-sdk`（0.180.0，Apache-2.0），但**它走的是 `codex exec --experimental-json`**，
不是 `app-server`（`dist/index.js:181`：`const commandArgs = ["exec", "--experimental-json"]`）。

SDK 的 API 面只有：`Codex.startThread/resumeThread` → `Thread.run/runStreamed`，选项是
`model / sandboxMode / workingDirectory / approvalPolicy / modelReasoningEffort / webSearchMode /
additionalDirectories / threadSource`。**webui 需要的东西它基本没有**：

| webui 需要 | SDK 有吗 |
|---|---|
| 常驻多轮会话 | ❌ `run()` 每轮 spawn 一个进程，`stdin.end()` 后退出 |
| 审批（ServerRequest 回包） | ❌ 无 `requestApproval` 概念 |
| 中断 | ❌ 只有 `AbortSignal`（杀进程） |
| 插话 `turn/steer` | ❌ |
| `thread/list` 历史列表 | ❌ 只有 `resumeThread(id)` |
| 模型列表 / provider | ❌ |
| MCP / Skills / Plugins / Hooks | ❌ |
| 子代理 | ❌ 只有 item 类型 |
| 用量 | 只有 `turn.completed` 的 `usage` |

官方文档原话：「If you are automating jobs or running Codex in CI, use the Codex SDK」——
**SDK 是给一次性任务/CI 设计的**，不是给长驻 Web 控制台的。

→ 自写。参考 DSH 的 `refs/deepseek-harness/packages/subagent/subagent-codex/src/wire.ts`
（712 行，真 app-server 的 JSON-RPC 适配，但只覆盖一次性子代理）读协议细节。

## 3. 单进程多 thread：实测数据

### 3.1 能开多少

| 场景 | 结果 |
|---|---|
| 100 个 `thread/start`（逐个等回包） | **1.3 秒**全成 |
| 500 个 `thread/start`（批量发，不等回包） | **471 成 / 28 错**，90 秒内没跑完 |

**错的那 28 个是 `-32001 Server overloaded; retry later.`**（JSON-RPC error）。
app-server 的请求入口是**有界队列**——满了就拒。→ **客户端要带指数退避重试**。

### 3.2 内存

| 状态 | RSS |
|---|---|
| app-server 刚起（空闲） | **88–92 MB** |
| 30 个空 thread | 168 MB（≈ +2.7 MB/thread） |
| 100 个空 thread | 214 MB（≈ +1.3 MB/thread） |
| 472 个空 thread | 411 MB（≈ +0.7 MB/thread） |

**注意**：这是**空 thread**（没跑过 turn，因为没登录）。真实对话带历史、上下文、工具结果，
会大得多。按 100 个空 thread 的 214 MB 算，**每 thread 的固定开销约 1–3 MB**；真实对话的
增量要登录后实测（见 design.md §12 未验证）。

### 3.3 会话结束会释放吗

**不会自动释放。** 实测：

- 建 5 个 thread，**不发 `thread/unsubscribe`**，空闲 90 秒：`thread/loaded/list` 还是 5 个，
  RSS 154 MB 没降。→ **没有空闲回收**。
- 发 `thread/unsubscribe`：**约 60 秒 grace period** 后 `loaded` 从 5 → 0（实测 t=60s）。
- `thread/delete`：**立刻**从 loaded 里消失。
- **RSS 不会因为 unload 而下降**（148 MB → 148 MB）——分配器不还给 OS。要降得重启进程。

→ **webui 必须自己做回收**（这是 ccweb 那套 `session-pool` 的等价物）：

| 策略 | 做法 |
|---|---|
| 订阅/退订 | 前端打开对话 → `thread/resume`（或 `thread/start`）→ 订阅；关掉 → `thread/unsubscribe` → 60 秒后自动 unload |
| 空闲回收 | 自己记 `lastActive`，超时主动 `thread/unsubscribe` |
| 上限 | 并发 loaded thread 数设上限（ccweb 的池默认 8）；超了 unload 最久没动的 |
| 内存 | 100 个空 thread 才 214 MB，不用太紧张；但真实对话要留余量 |

### 3.4 写者锁（再记一次）

一个 thread 在任意时刻只能被一个 app-server 进程持有。第二个进程 `thread/resume` 会得到
`already has an active writer`。**这个锁不随 `thread/unsubscribe` 释放**，要等 grace period
（实测 ~70 秒）或进程退出。

→ 单 app-server 多 thread 的方案下这不是问题（只有一个进程）。但如果将来要开第二个
app-server（比如给子代理），要注意不能同时 resume 同一个 thread。

## 4. 代码组织：只参考不拷，细分文件

### 4.1 只参考不拷

`refs/` 下的两份源码（ccweb、DSH）**只读**。原因：

- ccweb 的代码里满是 claude 的协议假设（`can_use_tool`、`stream_event`、`--session-id`、
  `~/.claude/projects` 扫盘），直接拷过来会带着这些假设，改起来比重写慢
- ccweb 的文件大小本身是个问题（见 4.2）——照抄会把技术债一起抄进来
- DSH 是 harness 架构（Cordis 插件、session projection），和 webui 客户端不是一个形态

**可以照搬的只有「思路」**（坑库、设计口径、交互习惯），不是代码。

### 4.2 细分文件，避免拆分技术债

ccweb 的现状（反例）：

| 文件 | 行数 |
|---|---|
| `backend/internal/gateway/*.go` 合计 | 46,835 |
| `backend/internal/gateway/ws.go` | 1,036 |
| `backend/internal/agent/session/session.go` | 601（+ 同目录 15 个文件合计 5,687） |
| `frontend/src/components/right/RightSidebar.tsx` | 2,372 |
| `frontend/src/lib/model.ts` | 2,000+ |
| `frontend/src/transport/types.ts` | 2,120 |
| `frontend/src/store/*.ts` 合计 | 13,938 |

ccweb 的 `docs/pitfalls` 里反复出现「这份镜像在两边各写一遍」的补丁（`isTaskNotification` /
`isImageAnnotation` / `localWork` / `wakeSummaryFor` 前后端各一份）——**这是同一份规则写了两遍，
不是文件大的问题**。文件大是症状，不是病因。

**别用行数硬上限**：按 ccweb 自己的分布（Go 中位 272 / p75 548 / p90 831；TS 中位 161 /
p75 316 / p90 534），`Go ≤400 / TS ≤300` 落在 p75 以下，ccweb 三分之一的文件都得拆——
照这个标准连它自己都不合格。而且：
- **行数不等于复杂度**：ccweb 注释占 18.7%（18k 注释 / 98k 行），注释块不占复杂度
- **有些文件天然就该长**：数据表（`providerCatalog.ts` 3198 行）、类型定义（`types.ts` 2120 行）、
  生成代码（DSH 的 `api-catalog.ts` 15174 行）——给它们设上限只会逼人把数据表切成 8 个文件
- **硬上限会催生「为拆而拆」**：职责边界不在那条缝上时，拆出来的是三个互相调用的半截东西

### 4.3 约定（建议写进 `AGENTS.md`，等有代码时）

**判断标准是「这个文件是不是在做两件不相关的事」，不是「超没超 400 行」。**

**文件大小（软目标 + 硬上限）**：

| 项 | 软目标 | 硬上限 | 说明 |
|---|---|---|---|
| Go 单个文件 | 600–800 行 | 1200 行 | 到硬上限肯定该拆了；软目标内看职责混没混 |
| TS/TSX 单个文件 | 400–500 行 | 800 行 | 组件超了就拆子组件 / hook |
| 单函数 | 80 行 | — | 超过就拆 |
| 单包文件数 | 20 个 | — | 超了说明该分包 |

**豁免（不设行数限制）**：

- 数据/目录表（模型目录、provider 目录、配置表）
- 纯类型声明（`types.ts` 这类）
- 生成代码（schema 生成的、`generate-ts` 产出的）——**生成产物不进手写约定**
- 注释块**不计入行数**（要写清楚「为什么」，不该因为注释多而被逼着拆文件）

**目录**：按**领域**分包，不按层分。参考 ccweb 的包名但重新划：

```
backend/internal/
  appserver/     JSON-RPC 客户端（连接、读写循环、请求配对）—— 无业务
    conn.go        stdio 连接 + 读写循环
    rpc.go         请求/响应配对、通知分发、超时
    retry.go       指数退避（-32001 Server overloaded）
  thread/        单 thread 状态（item 累积、审批挂起、重放）
    thread.go
    items.go       19 种 ThreadItem 的解析
    approval.go    3 种 requestApproval 的挂起/回包
    replay.go      断线重连补发
  manager/        thread 生命周期 + 池（加载上限、空闲回收、写者锁）
  history/        thread/list / thread/read / thread/turns/list 封装
  gateway/        HTTP/WS 入口、路由、鉴权
  hub/            订阅/广播（topic = thread id）
  fsapi/          文件树/预览
  gitctl/         git CLI
  terminal/       PTY
  settings/       配置
  authz/          鉴权
```

**硬规矩（不是行数）**：

1. **同一份规则只写一次**。ccweb 的前后端镜像（`isTaskNotification` 那种）是反面教材——
   要么放共享包，要么用 schema 生成。
2. **一个包一个领域，不跨层调用**。`gateway` 不碰 `exec.Cmd`、`fsapi` 不碰 HTTP、
   `appserver` 不懂业务（ccweb 的分层表值得抄）。
3. **改到哪个域读哪份坑库**，文档跟着代码走。
4. **gofmt / vet / 测试通过才提交**（ccweb 的 CI 就是这个）。

**注释**：写「为什么」，不写「是什么」（ccweb 的注释风格值得学——每条坑都写清「踩过、别改回去」）。

## 5. 当时的待定项（现已落地）

| 项 | 最终结论 |
|---|---|
| 前端是整体重搭还是只重写协议层 | 整体重写（React 19 + TS + Vite + Tailwind + zustand），未拷 ccweb 代码 |
| 历史：走 API vs 扫 rollout jsonl | 会话历史走 `thread/list` / `thread/turns/list`（不扫盘）；「用量统计」页另按开关扫描 rollout（`internal/usagestat`） |
| 自动化任务 / BOT / 时间线 | 尚未实现（见 README「已知未做」） |
| 权限 UI | 4 档预设（见 AGENTS.md 坑 22） |
