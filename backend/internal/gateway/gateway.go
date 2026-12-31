// Package gateway 是对外唯一入口：HTTP API + WebSocket 会话通道 + 内嵌前端托管。
//
// 与 ccweb 的差别：本应用默认单用户自托管，只监听一个 TCP 端口（默认回环），
// 不做 unix socket / baseurl 注入；访问密码可选。
package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"path"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/codexbin"
	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/history"
	"codexwebui/backend/internal/hub"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/settings"
	"codexwebui/backend/internal/terminal"
	"codexwebui/backend/internal/thread"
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
	// CodexBinary 返回当前期望生效的 codex 二进制路径（由装配层给出：托管优先，其次配置）。
	CodexBinary func() string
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
}

// New 创建网关服务器。
func New(d Deps) *Server {
	s := &Server{deps: d, mux: http.NewServeMux()}
	s.routes()
	return s
}

// Handler 返回 HTTP handler。
func (s *Server) Handler() http.Handler { return s.mux }

// routes 注册全部路由。
func (s *Server) routes() {
	s.mux.HandleFunc("/api/info", s.handleInfo)
	s.mux.HandleFunc("/api/auth/login", s.handleLogin)
	s.mux.HandleFunc("/api/threads", s.handleThreads)
	s.mux.HandleFunc("/api/thread/", s.handleThread) // /api/thread/{id}[/action]
	s.mux.HandleFunc("/api/rpc", s.handleGenericRPC)
	s.mux.HandleFunc("/api/models", s.handleModels)
	s.mux.HandleFunc("/api/providers", s.handleProviders)
	s.mux.HandleFunc("/api/providers/", s.handleProvidersAction) // /api/providers/{default|models}
	s.mux.HandleFunc("/api/conversations", s.handleConversations)
	s.mux.HandleFunc("/api/conversation/", s.handleConversation)
	s.mux.HandleFunc("/api/fs", s.handleFS)
	s.mux.HandleFunc("/api/fs/browse", s.handleFSBrowse)
	s.mux.HandleFunc("/api/fs/access", s.handleFSAccess)
	s.mux.HandleFunc("/api/fs/mkdir", s.handleFSMkdir)
	s.mux.HandleFunc("/api/attachments/upload", s.handleAttachmentUpload)
	s.mux.HandleFunc("/api/skills", s.handleSkills)
	s.mux.HandleFunc("/api/dirs", s.handleListDirs)
	s.mux.HandleFunc("/api/dirs/remove", s.handleRemoveDir)
	s.mux.HandleFunc("/api/workspaces", s.handleWorkspaces)
	s.mux.HandleFunc("/api/workspaces/current", s.handleWorkspaceCurrent)
	s.mux.HandleFunc("/api/workspaces/rename", s.handleWorkspaceRename)
	s.mux.HandleFunc("/api/git", s.handleGit)
	s.mux.HandleFunc("/ws/terminal", s.handleTerminalWS)
	s.mux.HandleFunc("/api/codex/", s.handleCodexDeploy)
	s.mux.HandleFunc("/api/settings", s.handleSettings)
	s.mux.HandleFunc("/api/history", s.handleHistory)
	s.mux.HandleFunc("/ws", s.handleWS)
	s.mux.HandleFunc("/", s.handleSPA)
}

// ---- 中间件与辅助 ----

// authed 包装一个 handler，校验访问密码（若设置）。
func (s *Server) authed(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.authorized(r) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
			return
		}
		h(w, r)
	}
}

// authorized 判断请求是否带有效凭据（token 头、query token、或免密）。
func (s *Server) authorized(r *http.Request) bool {
	// unix socket 通道：前置飞牛网关已校验登录态，本机可信入口不重复校验访问密码。
	if channelOf(r) == ChannelUnix {
		return true
	}
	if s.deps.Guard == nil || !s.deps.Guard.AuthRequired() {
		return true
	}
	tok := r.Header.Get("Authorization")
	if strings.HasPrefix(tok, "Bearer ") {
		tok = strings.TrimPrefix(tok, "Bearer ")
	}
	if tok == "" {
		tok = r.URL.Query().Get("token")
	}
	if tok == "" {
		if c, err := r.Cookie("codexwebui_token"); err == nil {
			tok = c.Value
		}
	}
	return s.deps.Guard.VerifyToken(tok)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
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
	info := map[string]any{
		"version":      s.deps.Version,
		"authRequired": s.deps.Guard != nil && s.deps.Guard.AuthRequired() && ch != ChannelUnix,
		"authorized":   s.authorized(r),
		"appServer":    s.deps.Manager != nil && s.deps.Manager.Alive(),
		"channel":      string(ch),
		"baseUrl":      s.effectiveBase(r),
		"trimApp":      s.deps.TrimApp,
		"codexBin":     s.deps.Manager.BinaryInUse(),
	}
	writeJSON(w, http.StatusOK, info)
}

// ---- /api/auth/login ----

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Password string `json:"password"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if s.deps.Guard == nil || !s.deps.Guard.VerifyPassword(body.Password) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "密码错误"})
		return
	}
	tok, err := s.deps.Guard.IssueToken()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "签发令牌失败"})
		return
	}
	// 同时下发 cookie，便于浏览器直接带。
	http.SetCookie(w, &http.Cookie{
		Name: "codexwebui_token", Value: tok, Path: "/",
		HttpOnly: true, SameSite: http.SameSiteLaxMode,
		MaxAge: int((24 * time.Hour).Seconds()),
	})
	writeJSON(w, http.StatusOK, map[string]any{"token": tok})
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

func (s *Server) resolveApproval(w http.ResponseWriter, r *http.Request, id string) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		RequestID string          `json:"requestId"`
		Result    json.RawMessage `json:"result"`
		Error     string          `json:"error"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	th := s.deps.Manager.Thread(id)
	if th == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未订阅该 thread"})
		return
	}
	var err error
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
	c := s.deps.Manager.Client()
	if c == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "app-server 未启动"})
		return
	}
	res, err := c.Call("model/list", params, 30*time.Second)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_, _ = w.Write(res)
}

// ---- /api/settings ----

func (s *Server) handleSettings(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, s.deps.Settings.Get())
	case http.MethodPost:
		var body settings.Settings
		if err := readJSON(r, &body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
			return
		}
		// 密码摘要/盐不由前端直接写（走专门的改密码接口）；这里保留原值。
		old := s.deps.Settings.Get()
		body.AccessPasswordHash = old.AccessPasswordHash
		body.AccessPasswordSalt = old.AccessPasswordSalt
		// ProviderModels 由「模型」页的专门接口维护：设置页整份提交时若没带就保留旧值，
		// 避免设置页保存一次把自定义模型列表清空。
		if body.ProviderModels == nil {
			body.ProviderModels = old.ProviderModels
		}
		if err := s.deps.Settings.Set(body); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, body)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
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
