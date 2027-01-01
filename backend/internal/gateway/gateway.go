// Package gateway 是对外唯一入口：HTTP API + WebSocket 会话通道 + 内嵌前端托管。
//
// 三条到达路径，页面相同、凭据要求不同（对齐 ccweb）：
//   - unix socket：飞牛网关按 baseurl 前缀反代，网关已验登录态，本服务免访问密码；
//   - TCP 端口（「设置 → 访问」的端口访问）：挂在根路径、只监听 IPv4，**默认关闭**，
//     开启后必须用访问密码登录（单个密码，无用户名）；开关、端口、密码与登录有效期
//     都在设置页里改，保存时先真的 bind 一次再落盘；
//   - 调试通道（`-addr`，默认关闭）：只绑回环、免访问密码，给本机排障与前端联调用。
package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/browserbin"
	"codexwebui/backend/internal/clitool"
	"codexwebui/backend/internal/codexbin"
	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/history"
	"codexwebui/backend/internal/hub"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/officebin"
	"codexwebui/backend/internal/runtimebin"
	"codexwebui/backend/internal/settings"
	"codexwebui/backend/internal/terminal"
	"codexwebui/backend/internal/thread"
	"codexwebui/backend/internal/usagestat"
)

// Deps 是网关的依赖。
type Deps struct {
	Settings *settings.Store
	Guard    *authz.Guard
	Hub      *hub.Hub
	Manager  *manager.Manager
	History  *history.Store
	// Conversations 是本地会话映射表（conversation id ↔ thread id）。
	Conversations *conversation.Store
	// Terminals 是内置 PTY 终端管理器。
	Terminals *terminal.Manager
	// DirAuth 是飞牛用户授权目录接口（trimapi.Client），可为 nil。
	DirAuth DirAuth
	// DirsProtected 是受保护目录（不能撤销授权）。
	DirsProtected []string
	// Workspaces 是工作区白名单，可为 nil（未启用白名单时不限制）。
	Workspaces WorkspacesStore
	// BaseURL 是 unix 通道的网关前缀（如 /app/CodexWebUI），TCP 通道忽略。
	BaseURL string
	// TrimApp 是飞牛包 appname（前端路由授权用）。
	TrimApp string
	// DataDir 是本应用数据目录（用于推导可写的 CODEX_HOME 兜底目录）。
	DataDir string
	// CodexBin 是 codex 二进制版本托管（「设置 → 部署」），可为 nil。
	CodexBin *codexbin.Manager
	// 托管运行时（「设置 → 运行时」）：语言运行时、浏览器、Office 引擎与可选 CLI。
	// 都可为 nil（未装配时运行时接口回 503 / 空清单）。
	Runtimes *runtimebin.Manager
	Browser  *browserbin.Manager
	Office   *officebin.Manager
	GH       *clitool.Manager
	Glab     *clitool.Manager
	LarkCLI  *clitool.Manager
	DWS      *clitool.Manager
	WeComCLI *clitool.Manager
	// RuntimeBinDir 是托管运行时的稳定命令目录（PATH 里注入的就是它，见
	// internal/runtimepath）。装/删运行时后重刷它的软链即可生效，不必重启 app-server。
	// 空 = 不做软链（单测）。
	RuntimeBinDir string
	// CodexBinary 返回当前期望生效的 codex 二进制路径（由装配层给出：托管优先，其次配置）。
	CodexBinary func() string
	// Usage 是 token 用量账本（定时扫 codex rollout，见 internal/usagestat）；
	// 可为 nil（未启用统计 / 单测）。
	Usage *usagestat.Store
	// CodexHome 返回当前生效的 CODEX_HOME（扫描 rollout 用；可为 nil）。
	CodexHome func() string
	// Version 是进程版本号。
	Version string
	// Assets 是内嵌前端产物（可为 nil：只提供 API）。
	Assets fs.FS
}

// Server 是网关服务器。
type Server struct {
	deps Deps
	mux  *http.ServeMux
	// rpcOverride 供单测替换 app-server 调用（nil 时走真实 Manager.Client）。
	rpcOverride func(method string, params any) (json.RawMessage, error)
	// builtinCatalogOverride 供单测替换 `codex debug models`（内置模型目录）。
	builtinCatalogOverride func() ([]map[string]any, error)

	log *log.Logger

	// tcp 是端口访问（TCP 直连通道）的监听状态：端口来自设置，保存后可运行期换端口。
	tcp tcpState
	// tcpOpMu 串行化「改端口/开关 + 落盘」这一整段：两个标签页同时保存时，
	// 不能让监听和 settings.json 各自保留不同请求的结果。
	tcpOpMu sync.Mutex

	// debug 是调试通道（-addr，只绑回环）的监听状态；与 tcp 完全独立，
	// 生命周期由启动参数决定，运行期不改也不关。
	debug debugState

	// loginSem 限制同时进行的密码校验（PBKDF2）数量：限流器按来源计数，
	// 同一来源并发打进来时仍可能有多个请求同时跑 PBKDF2 打满 CPU。
	loginSem chan struct{}
	// logins 是访问密码的登录失败限流（按来源 IP）。
	logins *authz.LoginLimiter

	// mcpOAuth 是一次进行中的远程 MCP 授权（临时端口 + 回调转发，见 mcp_api.go）。
	mcpOAuth mcpOAuthState

	// usage 是用量扫描的运行状态（见 usage_api.go）。
	usage usageScanState
	// 本地消息队列（「排队」与「插话」的投递调度，见 queue.go）。
	queuesMu    sync.Mutex
	queues      map[string]*convQueueState
	queueFileMu sync.Mutex
	// queueRunner 供单测替换 turn/steer/interrupt 的 RPC 调用（nil = 走真实 Manager）。
	queueRunner queueRunner
	queuePath   string
}

// maxConcurrentLoginChecks 限制同时进行的 PBKDF2 密码校验数（进程级）。
const maxConcurrentLoginChecks = 2

// New 创建网关服务器。
func New(d Deps) *Server {
	s := &Server{
		deps:     d,
		mux:      http.NewServeMux(),
		log:      log.New(log.Writer(), "[codex-webui] ", log.LstdFlags),
		loginSem: make(chan struct{}, maxConcurrentLoginChecks),
		logins:   authz.NewLoginLimiter(0, 0, 0),
	}
	// 鉴权的密码摘要与登录有效期都**现读设置**（设置页可运行期改，改完立刻生效：
	// 改密码让旧会话失效，改有效期让已登录设备按新值算）。装配层不用再单独接一遍。
	if d.Guard != nil && d.Settings != nil {
		d.Guard.SetPasswordSource(func() (string, string) {
			_, hash, salt := d.Settings.TCPAccess()
			return hash, salt
		})
		d.Guard.SetTTLSource(func() time.Duration { return d.Settings.LoginTTL() })
	}
	s.routes()
	s.initQueue()
	return s
}

// Handler 返回 HTTP handler。
func (s *Server) Handler() http.Handler { return s.mux }

// routes 注册全部路由。
func (s *Server) routes() {
	s.mux.HandleFunc("/api/info", s.handleInfo)
	s.mux.HandleFunc("/api/auth/login", s.handleLogin)
	s.mux.HandleFunc("/api/auth/logout", s.handleLogout)
	s.mux.HandleFunc("/api/threads", s.handleThreads)
	s.mux.HandleFunc("/api/thread/", s.handleThread) // /api/thread/{id}[/action]
	s.mux.HandleFunc("/api/rpc", s.handleGenericRPC)
	s.mux.HandleFunc("/api/models", s.handleModels)
	s.mux.HandleFunc("/api/providers", s.handleProviders)
	s.mux.HandleFunc("/api/providers/", s.handleProvidersAction) // /api/providers/{default|models}
	s.mux.HandleFunc("/api/conversations", s.handleConversations)
	s.mux.HandleFunc("/api/conversation/", s.handleConversation)
	s.mux.HandleFunc("/api/fs", s.handleFS)
	s.mux.HandleFunc("/api/fs/tree", s.handleFsTree)
	s.mux.HandleFunc("/api/fs/search", s.handleFsSearch)
	s.mux.HandleFunc("/api/fs/file", s.handleFsFile)
	s.mux.HandleFunc("/api/fs/stat", s.handleFsStat)
	s.mux.HandleFunc("/api/fs/write", s.handleFsWrite)
	s.mux.HandleFunc("/api/fs/raw", s.handleFsRaw)
	s.mux.HandleFunc("/api/fs/download", s.handleFsDownload)
	s.mux.HandleFunc("/api/fs/browse", s.handleFSBrowse)
	s.mux.HandleFunc("/api/fs/access", s.handleFSAccess)
	s.mux.HandleFunc("/api/fs/mkdir", s.handleFSMkdir)
	s.mux.HandleFunc("/api/attachments/upload", s.handleAttachmentUpload)
	s.mux.HandleFunc("/api/skills", s.handleSkills)
	s.mux.HandleFunc("/api/mcp", s.handleMCP)
	s.mux.HandleFunc("/api/mcp/", s.handleMCPAction)
	s.mux.HandleFunc("/api/dirs", s.handleListDirs)
	s.mux.HandleFunc("/api/dirs/remove", s.handleRemoveDir)
	s.mux.HandleFunc("/api/workspaces", s.handleWorkspaces)
	s.mux.HandleFunc("/api/workspaces/current", s.handleWorkspaceCurrent)
	s.mux.HandleFunc("/api/workspaces/rename", s.handleWorkspaceRename)
	s.mux.HandleFunc("/api/workspaces/order", s.handleWorkspaceOrder)
	s.mux.HandleFunc("/api/git", s.handleGit)
	s.mux.HandleFunc("/api/git/repos", s.handleGitRepos)
	s.mux.HandleFunc("/api/git/status", s.handleGitStatus)
	s.mux.HandleFunc("/api/git/diff", s.handleGitDiff)
	s.mux.HandleFunc("/api/git/show", s.handleGitShow)
	s.mux.HandleFunc("/api/git/log", s.handleGitLog)
	s.mux.HandleFunc("/api/git/branches", s.handleGitBranches)
	s.mux.HandleFunc("/api/git/stage", s.handleGitStage)
	s.mux.HandleFunc("/api/git/unstage", s.handleGitUnstage)
	s.mux.HandleFunc("/api/git/discard", s.handleGitDiscard)
	s.mux.HandleFunc("/api/git/commit", s.handleGitCommit)
	s.mux.HandleFunc("/api/git/checkout", s.handleGitCheckout)
	s.mux.HandleFunc("/api/git/fetch", s.handleGitFetch)
	s.mux.HandleFunc("/api/git/pull", s.handleGitPull)
	s.mux.HandleFunc("/api/git/push", s.handleGitPush)
	s.mux.HandleFunc("/api/git/sync", s.handleGitSync)
	s.mux.HandleFunc("/api/terminals", s.handleTerminalsRoot)
	s.mux.HandleFunc("/api/terminals/", s.handleTerminalAction)
	s.mux.HandleFunc("/api/terminal/slots", s.handleTerminalSlots)
	s.mux.HandleFunc("/ws/terminal", s.handleTerminalWS)
	s.mux.HandleFunc("/api/codex/", s.handleCodexDeploy)
	s.mux.HandleFunc("/api/runtimes/registry", s.authed(s.handleRuntimeRegistry))
	s.mux.HandleFunc("/api/runtimes/builtin/", s.authed(s.handleBuiltinRuntimeAction))
	s.mux.HandleFunc("/api/runtimes/builtin", s.authed(s.handleBuiltinRuntimeRemove))
	s.mux.HandleFunc("/api/settings", s.handleSettings)
	s.mux.HandleFunc("/api/settings/proxy", s.handleApplyProxy)
	s.mux.HandleFunc("/api/search", s.authed(s.handleSearchGet))
	s.mux.HandleFunc("/api/search/config", s.authed(s.handleSearchConfig))
	s.mux.HandleFunc("/api/usage", s.authed(s.handleUsage))
	s.mux.HandleFunc("/api/usage/settings", s.authed(s.handleUsageSettings))
	s.mux.HandleFunc("/api/usage/rescan", s.authed(s.handleUsageRescan))
	s.mux.HandleFunc("/api/search/test", s.authed(s.handleSearchTest))
	s.mux.HandleFunc("/api/history", s.handleHistory)
	s.mux.HandleFunc("/ws", s.handleWS)
	s.mux.HandleFunc("/", s.handleSPA)
}

// ---- 中间件与辅助 ----

// authed 包装一个 handler，按通道校验凭据（见 authorized）。
func (s *Server) authed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authorized(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
			return
		}
		h(w, r)
	}
}

// requireAuth 是给 handler 用的鉴权守卫：未授权时写 401 并返回 false。
//
// 业务接口一律先过它（或等价的 s.authorized 判断）：TCP 端口访问通道开启后，
// 没带有效登录会话令牌的请求必须被挡在门外。
func (s *Server) requireAuth(w http.ResponseWriter, r *http.Request) bool {
	if s.authorized(r) {
		return true
	}
	writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
	return false
}

// authorized 判断请求在该通道上是否被授权。
//
// 规则全在 authz.Guard 里：unix socket 与调试通道免访问密码（前置网关已验登录态 /
// 只绑回环），TCP 端口在设过访问密码时必须带有效的登录会话令牌。
func (s *Server) authorized(r *http.Request) bool {
	if s.deps.Guard == nil {
		return true
	}
	return s.deps.Guard.Check(authzChannelOf(r), r.Header.Get("Authorization"), r.URL.Query().Get("token"))
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func readJSON(r *http.Request, v any) error {
	defer r.Body.Close()
	return json.NewDecoder(r.Body).Decode(v)
}

// ---- /api/info ----

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	ch := channelOf(r)
	tcpPort, tcpListening, tcpErr := s.TCPStatus()
	debugAddr, debugListening := s.DebugStatus()
	info := map[string]any{
		"version": s.deps.Version,
		// authRequired / authMode 按「本次请求的通道」回答：同一个进程里 unix socket
		// 免密、TCP 端口要密码，不能给一个全局答案。
		"authRequired": s.deps.Guard != nil && s.deps.Guard.Required(authzChannelOf(r)),
		"authorized":   s.authorized(r),
		"authMode":     s.authMode(r),
		"appServer":    s.deps.Manager != nil && s.deps.Manager.Alive(),
		"channel":      string(ch),
		"baseUrl":      s.effectiveBase(r),
		"trimApp":      s.deps.TrimApp,
		// 端口访问的真实状态，供「设置 → 访问」显示「监听中 / 监听失败」。
		"tcpPort":      tcpPort,
		"tcpListening": tcpListening,
		"tcpError":     tcpErr,
		// 调试通道：开启时把实际监听的地址给前端，让「设置 → 访问」能如实显示
		// 「这条会话走的是免密调试入口」。空串 = 调试模式没开。
		"debugAddr":      debugAddr,
		"debugListening": debugListening,
	}
	// 运行中的 codex 二进制路径只给已授权请求：/api/info 免鉴权，不能把宿主路径
	// 泄露给未登录访客（前端也不需要它，界面规则本来就不展示文件系统路径）。
	if s.authorized(r) {
		info["codexBin"] = s.deps.Manager.BinaryInUse()
	}
	writeJSON(w, http.StatusOK, info)
}

// authMode 返回本次请求通道的鉴权方式（token / password / none），供前端区分凭据类型。
func (s *Server) authMode(r *http.Request) string {
	switch {
	case s.deps.Guard == nil:
		return "none"
	case s.deps.Guard.Required(authzChannelOf(r)):
		return "password"
	default:
		return "none"
	}
}

// ---- /api/auth/login、/api/auth/logout ----

// handleLogout 注销调用方持有的登录会话（幂等：无效令牌同样 200）。
//
// 不挂鉴权中间件：令牌过期/填错时前端也要能清掉本地凭据。它只能吊销「请求里
// 自己带的那个令牌」，不能吊销别人的会话。
func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	token := authz.Credential(r.Header.Get("Authorization"), r.URL.Query().Get("token"))
	if s.deps.Guard != nil {
		if err := s.deps.Guard.RevokeSession(token); err != nil {
			s.log.Printf("注销会话落盘失败（重启后该令牌可能仍然有效）: %v", err)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleLogin 用访问密码换一个登录会话令牌。
//
// 这是唯一接受明文密码的接口：密码在这里按 PBKDF2 摘要校验一次，之后浏览器带的是
// 随机会话令牌（Guard.Check 只查会话表，表里存的是令牌的 SHA-256）。密码本身不能
// 当 Bearer 用，settings.json 里也只有摘要。
//
// 会话表落盘，重启进程/升级应用不会把已登录的设备踢下线；它的唯一边界是
// 「签发时刻 + 设置里的登录有效期」（默认 24 小时）。
func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	// 先过限流，**在读请求体之前**：被锁的来源连解析都不做，更不会跑 PBKDF2
	// （那正是「几十个并发把 CPU 打满」的杠杆）。
	source := loginSource(r)
	if ok, wait := s.logins.Allowed(source); !ok {
		secs := int(wait.Seconds()) + 1
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("尝试次数过多，请 %d 秒后再试", secs)})
		return
	}
	var body struct {
		Password string `json:"password"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	// 只有「端口访问开启且设过密码」才有可登录的入口。这两种不是「猜密码」，
	// **不计入失败次数**：否则一个没开端口访问的部署被脚本扫几次就锁住了。
	enabled, hash, _ := s.deps.Settings.TCPAccess()
	if !enabled || hash == "" {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "端口访问未开启或未设置访问密码"})
		return
	}
	select {
	case s.loginSem <- struct{}{}:
		defer func() { <-s.loginSem }()
	default:
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "登录尝试过多，请稍后再试"})
		return
	}
	if !s.deps.Guard.VerifyPassword(body.Password) {
		locked := s.logins.Fail(source)
		if locked {
			secs := int(s.logins.LockoutDuration().Seconds()) + 1
			writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": fmt.Sprintf("密码错误次数过多，请 %d 秒后再试", secs)})
			return
		}
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "密码不正确"})
		return
	}
	s.logins.Succeed(source)
	token, expires, err := s.deps.Guard.NewSession(hash)
	if token == "" {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "无法创建登录会话"})
		return
	}
	if err != nil {
		// 会话表写不进盘（只读挂载 / 磁盘满 / 属主变了）：登录照常，
		// 只是重启进程后要重登一次。不要因为这个回 500——那会让「端口访问」整个不可用。
		s.log.Printf("登录会话落盘失败（本次登录仍然有效，重启后需要重新登录）: %v", err)
	}
	writeJSON(w, http.StatusOK, map[string]any{"token": token, "expiresAt": expires})
}

// ---- /api/threads（列表 / 新建） ----

func (s *Server) handleThreads(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.listThreads(w, r)
	case http.MethodPost:
		s.createThread(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

func (s *Server) listThreads(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	limit := 50
	if v := q.Get("limit"); v != "" {
		fmt.Sscanf(v, "%d", &limit)
	}
	res, err := s.deps.History.List(history.ListParams{
		Cwd: q.Get("cwd"), Search: q.Get("search"), Cursor: q.Get("cursor"), Limit: limit,
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) createThread(w http.ResponseWriter, r *http.Request) {
	var body manager.ThreadConfig
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	meta, err := s.deps.Manager.StartThread(body)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"thread": meta})
}

// ---- /api/thread/{id}[/action] ----

func (s *Server) handleThread(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/thread/")
	parts := strings.SplitN(rest, "/", 2)
	id := parts[0]
	if id == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 thread id"})
		return
	}
	if len(parts) == 1 {
		// /api/thread/{id}：GET 返回快照。
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 GET"})
			return
		}
		th := s.deps.Manager.Thread(id)
		if th == nil {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "未订阅该 thread"})
			return
		}
		writeJSON(w, http.StatusOK, th.Snapshot())
		return
	}
	action := parts[1]
	switch action {
	case "turn":
		s.startTurn(w, r, id)
	case "interrupt":
		s.interruptTurn(w, r, id)
	case "steer":
		s.steerTurn(w, r, id)
	case "resolve":
		s.resolveApproval(w, r, id)
	case "name":
		s.setThreadName(w, r, id)
	case "archive":
		s.archiveThread(w, r, id)
	case "delete":
		s.deleteThread(w, r, id)
	case "resume":
		s.resumeThread(w, r, id)
	case "turns":
		s.listTurns(w, r, id)
	case "background":
		s.handleBackgroundTerminals(w, r, id, "")
	case "background/terminate":
		s.handleBackgroundTerminals(w, r, id, "terminate")
	case "background/clean":
		s.handleBackgroundTerminals(w, r, id, "clean")
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作: " + action})
	}
}

func (s *Server) startTurn(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body manager.TurnConfig
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	turnID, err := s.deps.Manager.StartTurn(id, body)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"turnId": turnID})
}

func (s *Server) interruptTurn(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		TurnID string `json:"turnId"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if err := s.deps.Manager.InterruptTurn(id, body.TurnID); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	s.pauseQueueForThread(id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) steerTurn(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		ExpectedTurnID string `json:"expectedTurnId"`
		Input          []any  `json:"input"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if err := s.deps.Manager.SteerTurn(id, body.ExpectedTurnID, body.Input); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// resolveRequest 是审批回包的请求体（HTTP 与 WS 两条入口共用）。
type resolveRequest struct {
	// RequestID 是 JSON-RPC 的 id：codex 服务端请求里它是**数字**（实测 0、1…），
	// 也可能是字符串。按 json.RawMessage 接再用 thread.ApprovalKey 归一成字符串；
	// 写成 string 字段会在回传数字 id 时解码失败 → 400「请求体非法」。
	RequestID string
	Result    json.RawMessage
	Error     string
}

func decodeResolveRequest(r *http.Request) (resolveRequest, error) {
	var raw struct {
		RequestID json.RawMessage `json:"requestId"`
		Result    json.RawMessage `json:"result"`
		Error     string          `json:"error"`
	}
	if err := readJSON(r, &raw); err != nil {
		return resolveRequest{}, err
	}
	return resolveRequest{
		RequestID: thread.ApprovalKey(raw.RequestID),
		Result:    raw.Result,
		Error:     raw.Error,
	}, nil
}

// decodeResolveRequestJSON 同上，给 WS 的 data 用。
func decodeResolveRequestJSON(data json.RawMessage) (resolveRequest, error) {
	var raw struct {
		RequestID json.RawMessage `json:"requestId"`
		Result    json.RawMessage `json:"result"`
		Error     string          `json:"error"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return resolveRequest{}, err
	}
	return resolveRequest{
		RequestID: thread.ApprovalKey(raw.RequestID),
		Result:    raw.Result,
		Error:     raw.Error,
	}, nil
}

func (s *Server) resolveApproval(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	body, err := decodeResolveRequest(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if body.RequestID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 requestId"})
		return
	}
	th := s.deps.Manager.Thread(id)
	if th == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未订阅该 thread"})
		return
	}
	if body.Error != "" {
		err = th.ResolveError(body.RequestID, -32603, body.Error)
	} else {
		err = th.Resolve(body.RequestID, body.Result)
	}
	if errors.Is(err, thread.ErrNoPending) {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "该审批已不存在"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) setThreadName(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if err := s.deps.Manager.SetThreadName(id, body.Name); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) archiveThread(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	if err := s.deps.Manager.ArchiveThread(id); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) deleteThread(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	if err := s.deps.Manager.DeleteThread(id); err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) resumeThread(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body manager.ThreadConfig
	_ = readJSON(r, &body)
	meta, err := s.deps.Manager.ResumeThread(id, body, true)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"thread": meta})
}

func (s *Server) listTurns(w http.ResponseWriter, r *http.Request, id string) {
	q := r.URL.Query()
	limit := 50
	if v := q.Get("limit"); v != "" {
		fmt.Sscanf(v, "%d", &limit)
	}
	res, err := s.deps.History.Turns(id, q.Get("cursor"), limit, q.Get("itemsView"), q.Get("sortDirection"))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// ---- /api/models、/api/providers ----

func (s *Server) handleModels(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	params := map[string]any{}
	if v := r.URL.Query().Get("provider"); v != "" {
		params["modelProvider"] = v
	}
	// 未指定 provider 时列的是 OpenAI 内置目录：OpenAI 账号未登录不返回这些模型，
	// 前端模型选择器自然只剩自定义提供商的模型。
	if _, custom := params["modelProvider"]; !custom {
		accRaw, err := s.callClient("account/read", map[string]any{})
		if err != nil {
			writeClientErr(w, err)
			return
		}
		var acc struct {
			Account *json.RawMessage `json:"account"`
		}
		if err := json.Unmarshal(accRaw, &acc); err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "解析 account/read 响应失败: " + err.Error()})
			return
		}
		if acc.Account == nil || string(*acc.Account) == "null" {
			writeJSON(w, http.StatusOK, map[string]any{"data": []any{}})
			return
		}
	}
	res, err := s.callClientTimeout("model/list", params, 30*time.Second)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(res)
}

// ---- /api/history ----

func (s *Server) handleHistory(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	q := r.URL.Query()
	limit := 50
	if v := q.Get("limit"); v != "" {
		fmt.Sscanf(v, "%d", &limit)
	}
	res, err := s.deps.History.List(history.ListParams{
		Cwd: q.Get("cwd"), Search: q.Get("search"), Cursor: q.Get("cursor"), Limit: limit,
	})
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// ---- SPA ----

// handleSPA 提供内嵌前端产物；非 /api 路径回退到 index.html。
func (s *Server) handleSPA(w http.ResponseWriter, r *http.Request) {
	if s.deps.Assets == nil {
		http.NotFound(w, r)
		return
	}
	p := strings.TrimPrefix(r.URL.Path, "/")
	if p == "" {
		p = "index.html"
	}
	// 带扩展名的请求找不到就 404（不能回退到 index.html）。
	if b, err := fs.ReadFile(s.deps.Assets, p); err == nil {
		if p == "index.html" {
			b = rewriteBaseHref(b, s.effectiveBase(r))
		}
		serveAsset(w, p, b)
		return
	}
	if path.Ext(p) != "" {
		http.NotFound(w, r)
		return
	}
	b, err := fs.ReadFile(s.deps.Assets, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	serveAsset(w, "index.html", rewriteBaseHref(b, s.effectiveBase(r)))
}

func serveAsset(w http.ResponseWriter, name string, b []byte) {
	switch {
	case strings.HasSuffix(name, ".html"):
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
	case strings.HasSuffix(name, ".js"):
		w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	case strings.HasSuffix(name, ".css"):
		w.Header().Set("Content-Type", "text/css; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	case strings.HasSuffix(name, ".svg"):
		w.Header().Set("Content-Type", "image/svg+xml")
	case strings.HasSuffix(name, ".json"):
		w.Header().Set("Content-Type", "application/json")
	default:
		w.Header().Set("Content-Type", "application/octet-stream")
	}
	_, _ = w.Write(b)
}

// 确保 sync 被用（保留给将来的锁需求）。
var _ sync.Locker

// handleGenericRPC 转发允许的 codex 协议方法（供设置/扩展页调用）。
// 白名单制：只放行只读查询与已知管理方法，避免前端随意调用危险 RPC。
var allowedRPCMethods = map[string]bool{
	"skills/list":              true,
	"skills/config/write":      true,
	"hooks/list":               true,
	"plugin/list":              true,
	"plugin/installed":         true,
	"mcpServerStatus/list":     true,
	"config/mcpServer/reload":  true,
	"modelProvider/list":       true,
	"model/list":               true,
	"account/read":             true,
	"account/rateLimits/read":  true,
	"permissionProfile/list":   true,
	"experimentalFeature/list": true,
	"thread/archive":           true,
	"thread/unarchive":         true,
	"review/start":             true,
}

func (s *Server) handleGenericRPC(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	var body struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if !allowedRPCMethods[body.Method] {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "该方法不在白名单内: " + body.Method})
		return
	}
	c := s.deps.Manager.Client()
	if c == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "app-server 未启动"})
		return
	}
	res, err := c.Call(body.Method, body.Params, 60*time.Second)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(res)
}
