# 初步代码审查记录（2027-01-02）

范围：后端 `backend/`（重点 `gateway` 鉴权 / 路径围栏 / 并发）、协议与线程层，
以及文档与测试基线。目标：**修复最严重问题、整理文档；小问题暂不处理**。

## 已修复（严重）

### 1. TCP 端口访问通道上文件 / Git / 目录授权接口缺少登录校验（高危）

`gateway/gateway.go` 的 `routes()` 里注册的 `/api/fs/tree|search|file|stat|write|raw|download`、
`/api/git/repos|status|diff|show|log|branches|stage|unstage|discard|commit|checkout|fetch|pull|push|sync`、
`/api/dirs`、`/api/dirs/remove` 这些 handler 没有调用 `s.authorized(r)`。
开启端口访问后，局域网内未登录请求可以直接列目录 / 读文件 / 写文本文件 / 执行 Git 提交与推送。

- 修复：新增 `Server.requireAuth` 守卫，并为上述全部 handler 在入口处统一鉴权（`gateway.go`、`fs_git.go`、`dirs_api.go`）。
- 回归测试：`TestTCPChannelRequiresLoginForAllBusinessRoutes` 逐条钉住全部业务路由在未登录时返回 401；
  后续新增路由必须同步补进该测试。

### 2. 开启端口访问时的免密窗口（竞态）

`saveSettings` 原先先 `ListenTCP`（立即开始服务）再 `Settings.Apply`（落盘访问密码）。
首次开启时 `Guard` 现读设置的密码摘要还是空 = 该通道免密，新端口会有一小段可未登录访问的窗口。

- 修复：`tcp.go` 拆成 `bindTCP`（只 bind 校验）与 `serveTCP`（切换状态并开始服务）；
  `saveSettings` 改为 **bind → Apply 落盘 → serve**；落盘失败直接关闭新 listener，旧监听未受影响。

### 3. `fencePath` 对「不存在的子路径」可被符号链接绕过

`filepath.EvalSymlinks` 对不存在的路径会失败，旧代码直接回落到原路径做前缀判断：
`AllowedRoots` 里的软链指向外部目录时，`<link>/new-dir` 能通过围栏校验。

- 修复：`evalSymlinksAllowMissing` 解析最深的已存在祖先再拼回剩余分量，围栏以真实路径为锚点。
- 回归测试：`TestFencePathBlocksOutsideAllowedRoots` 增加「软链 / 尚不存在的子路径」断言。

### 4. `mcpAuthStatus` 数据竞争

轮询接口在释放 `mcpOAuth.mu` 后继续读 `cur.Done / cur.Success / cur.Error / cur.Name`，
而 `finishMCPAuth` 在后台 goroutine 里写这些字段（`-race` 可稳定复现）。

- 修复：持锁拷贝字段后再返回响应。

### 5. `/api/info` 未鉴权泄露宿主二进制路径

`codexBin` 字段对未登录请求也返回运行中的 codex 绝对路径（且前端并未使用）。

- 修复：仅已授权请求才返回该字段。

### 6. 测试稳定性

- `TestMCPOAuthFlowUsesTempPortAndRestoresConfig`：读取 fake 状态不持锁、且授权成功状态先于配置恢复写入；
  改为持锁读取并等待配置恢复完成。
- `TestUsageRescan`：后台扫描与同步扫描并发写账本、TempDir 清理时 goroutine 未结束；
  改为等待后台扫描完成后断言。

## 验证

- `make test`（后端 `go test ./...` + 前端 vitest 402 项 + `tsc --noEmit`）通过；
- `go test -race ./...` 通过；
- `go vet ./...` 通过。

## 观察项（未处理，留待后续）

- `originAllowed` 允许同注册域（eTLD+1）跨子域来源，属于注释中写明的设计取舍；
  TCP 通道有会话令牌、调试通道有 Host 回环校验兜底，暂不改。
- `/api/info` 仍免鉴权返回版本、入口状态等非敏感信息（登录页需要）。
- `manager.OnNotification` 对未订阅 thread 的 `thread/tokenUsage/updated` 暂存 `earlyUsage`，
  子代理 thread 也可能被暂存；量级很小，未做清理策略。
- 并发写盘（settings / conversations / workspaces / message_queues）各自手写 tmp+rename，
  尚未统一到 `internal/atomicfile`（大多未 fsync）。
