package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/codexenv"
)

// MCP 服务器管理（「MCP 服务器」页，对齐 ccweb 的「设置 → MCP」）。
//
// 职责划分：
//   - 配置真源是 codex 的 config.toml 里的 [mcp_servers.*]（全局，用户级）。读写全走
//     app-server 协议（config/read + config/value/write），本包不解析 TOML——与
//     providers_api.go 同一口径；
//   - **项目级只展示**：<cwd>/.codex/config.toml 的 [mcp_servers.*] 由 codex 自己管理
//     （config/value/write 拒写项目层：`Only writes to the user config are allowed`），
//     而且未信任的项目层根本不加载（config/read 的 layer 带 disabledReason）。界面只读；
//   - 停用/启用直接写 `enabled` 字段（codex 原生支持，runtimeStatus=disabled），
//     不需要 ccweb 那套「摘到暂存文件」；
//   - 探测走 codex 自己的 mcpServerStatus/list{serverName}（会真的连一次），**只接受
//     已保存的服务名**，不接受请求里带命令进来——否则这条接口就是「免审批执行任意命令」；
//   - 远程 MCP 的 OAuth 走 mcpServer/oauth/login，回调由 codex 自己起的本地监听收：
//     codex 没有 per-request 的 redirectUri（claude 有），只能用全局键
//     mcp_oauth_callback_url + mcp_oauth_callback_port。本应用**每次登录现挑一个空闲
//     端口**写进去、登录结束再清掉（临时端口，不长期占端口、不污染配置），并把
//     `/api/mcp/oauth/callback/*` 的 GET 转发到 127.0.0.1:<那个端口>；
//   - 凭据（env / http_headers / URL query）在 config.toml 里是明文，config/read 也
//     原样回传：列表与回包一律掩码，保存时按掩码还原（见 mcp_mask.go）。
//
// 与 ccweb 的差异（按 codex 的实际情况）：
//   - 内置 MCP 只有两条（codexwebui-browser / codexwebui-office，见 mcp_builtin.go）：
//     浏览器与 Office 运行时本来就在本应用托管里，装上却没人用；没有 ccweb 那套
//     「内置增强 / 内置搜索 / 时间线 / 终端」，也不做「内置/已添加」双页签；
//   - 没有 alwaysLoad（claude 的延迟加载开关），codex 无对应概念；
//   - 传输只给 stdio / http（codex 是 streamable HTTP，没有 sse）；
//   - 改完**新会话立即生效**（config/mcpServer/reload 后已加载的 thread 也会重连），
//     不像 claude 要重开会话。

// mcpServerSpec 是 config.toml 里 [mcp_servers.<name>] 的原始字段（TOML 键名）。
type mcpServerSpec struct {
	Command           string            `json:"command,omitempty"`
	Args              []string          `json:"args,omitempty"`
	Env               map[string]string `json:"env,omitempty"`
	EnvVars           []string          `json:"env_vars,omitempty"`
	Cwd               string            `json:"cwd,omitempty"`
	URL               string            `json:"url,omitempty"`
	BearerTokenEnvVar string            `json:"bearer_token_env_var,omitempty"`
	HTTPHeaders       map[string]string `json:"http_headers,omitempty"`
	EnvHTTPHeaders    map[string]string `json:"env_http_headers,omitempty"`
	StartupTimeoutSec *float64          `json:"startup_timeout_sec,omitempty"`
	ToolTimeoutSec    *float64          `json:"tool_timeout_sec,omitempty"`
	EnabledTools      []string          `json:"enabled_tools,omitempty"`
	DisabledTools     []string          `json:"disabled_tools,omitempty"`
	Enabled           *bool             `json:"enabled,omitempty"`
}

// mcpServerView 是给前端的视图（camelCase + 掩码后的凭据）。
type mcpServerView struct {
	Name              string            `json:"name"`
	Enabled           bool              `json:"enabled"`
	Type              string            `json:"type"`
	Command           string            `json:"command,omitempty"`
	Args              []string          `json:"args,omitempty"`
	Env               map[string]string `json:"env,omitempty"`
	EnvVars           []string          `json:"envVars,omitempty"`
	Cwd               string            `json:"cwd,omitempty"`
	URL               string            `json:"url,omitempty"`
	BearerTokenEnvVar string            `json:"bearerTokenEnvVar,omitempty"`
	HTTPHeaders       map[string]string `json:"httpHeaders,omitempty"`
	EnvHTTPHeaders    map[string]string `json:"envHttpHeaders,omitempty"`
	StartupTimeoutSec *float64          `json:"startupTimeoutSec,omitempty"`
	ToolTimeoutSec    *float64          `json:"toolTimeoutSec,omitempty"`
	EnabledTools      []string          `json:"enabledTools,omitempty"`
	DisabledTools     []string          `json:"disabledTools,omitempty"`
	// Builtin 表示这条服务由本应用自己维护（`codexwebui-browser` / `codexwebui-office`）。
	// 界面据此不给编辑/删除按钮，只留探测与启停；POST/DELETE 也拒绝改它。
	Builtin bool `json:"builtin,omitempty"`
}

// mcpSaveBody 是 POST /api/mcp 的请求体。
type mcpSaveBody struct {
	Name              string            `json:"name"`
	Type              string            `json:"type"`
	Enabled           *bool             `json:"enabled"`
	Command           string            `json:"command"`
	Args              []string          `json:"args"`
	Env               map[string]string `json:"env"`
	EnvVars           []string          `json:"envVars"`
	Cwd               string            `json:"cwd"`
	URL               string            `json:"url"`
	BearerTokenEnvVar string            `json:"bearerTokenEnvVar"`
	HTTPHeaders       map[string]string `json:"httpHeaders"`
	EnvHTTPHeaders    map[string]string `json:"envHttpHeaders"`
	StartupTimeoutSec *float64          `json:"startupTimeoutSec"`
	ToolTimeoutSec    *float64          `json:"toolTimeoutSec"`
	EnabledTools      []string          `json:"enabledTools"`
	DisabledTools     []string          `json:"disabledTools"`
}

// mcpLayerConfig 是 config/read 里某一层配置中本包关心的字段。
type mcpLayerConfig struct {
	MCPServers        map[string]json.RawMessage `json:"mcp_servers"`
	OAuthCallbackURL  *string                    `json:"mcp_oauth_callback_url"`
	OAuthCallbackPort *int                       `json:"mcp_oauth_callback_port"`
}

type mcpConfigRead struct {
	Layers []struct {
		Name struct {
			Type           string `json:"type"`
			File           string `json:"file"`
			DotCodexFolder string `json:"dotCodexFolder"`
		} `json:"name"`
		Config         mcpLayerConfig `json:"config"`
		DisabledReason *string        `json:"disabledReason"`
	} `json:"layers"`
}

// mcpListResponse 是 GET /api/mcp 的返回。
type mcpListResponse struct {
	Servers []mcpServerView `json:"servers"`
	// Project 是项目级（<cwd>/.codex/config.toml）的只读条目。
	Project     []mcpServerView `json:"project"`
	ProjectPath string          `json:"projectPath,omitempty"`
	// ProjectDisabledReason 非空表示项目层存在但没被加载（项目未信任）。
	ProjectDisabledReason string `json:"projectDisabledReason,omitempty"`
	// ConfigPath 是用户级 config.toml 的路径（界面显示「配置写在哪」）。
	ConfigPath string `json:"configPath,omitempty"`
	// OAuth 是当前全局 OAuth 回调配置（空表示未设置、走 codex 默认的本地随机端口）。
	OAuth mcpOAuthInfo `json:"oauth"`
}

type mcpOAuthInfo struct {
	CallbackURL  string `json:"callbackUrl,omitempty"`
	CallbackPort int    `json:"callbackPort,omitempty"`
}

// mcpProbeResult 是 POST /api/mcp/probe 的返回。
type mcpProbeResult struct {
	OK            bool     `json:"ok"`
	LatencyMs     int64    `json:"latency_ms"`
	Error         string   `json:"error,omitempty"`
	RuntimeStatus string   `json:"runtime_status,omitempty"`
	AuthStatus    string   `json:"auth_status,omitempty"`
	ServerName    string   `json:"server_name,omitempty"`
	ServerVersion string   `json:"server_version,omitempty"`
	Tools         []string `json:"tools,omitempty"`
	Resources     []string `json:"resources,omitempty"`
	ToolsError    string   `json:"tools_error,omitempty"`
}

// mcpRuntimeEntry 是 GET /api/mcp/status 里单个服务的运行态。
type mcpRuntimeEntry struct {
	RuntimeStatus string   `json:"runtimeStatus"`
	AuthStatus    string   `json:"authStatus,omitempty"`
	Tools         []string `json:"tools,omitempty"`
	ToolsError    string   `json:"toolsError,omitempty"`
}

// mcpProbeTimeout 是单次探测/状态查询的超时。
//
// mcpServerStatus/list 会真的去连 server：失败或挂起的 server 一次调用会试**两次**，
// 默认 startup_timeout_sec=30 → 单个挂起 server 就要 60 秒。所以这里给 90 秒
// （不是 callClient 的 30 秒），否则会在最慢的那一档提前 502。
const mcpProbeTimeout = 90 * time.Second

// mcpOAuthTimeoutSecs 是一次 OAuth 登录在 codex 那边等待回调的时限（秒）。
const mcpOAuthTimeoutSecs = 300

// mcpOAuthPending 是一次进行中的 OAuth 授权（同一时刻只允许一个）。
type mcpOAuthPending struct {
	LoginID string
	Name    string
	Port    int
	// PrevURL / PrevPort 是登录前 config.toml 里这两个键的值（nil = 本来就没有），
	// 登录结束后原样恢复（没有就删掉），不污染用户配置。
	PrevURL  *string
	PrevPort *int

	Done    bool
	Success bool
	Error   string

	StartedAt time.Time
}

// mcpOAuthState 串行化「挑端口 → 写配置 → 发起登录」这一整段，并记录待完成的授权。
type mcpOAuthState struct {
	mu  sync.Mutex
	cur *mcpOAuthPending
}

// ---- 路由 ----

// handleMCP 是 /api/mcp：GET 列表、POST 保存、DELETE 删除。
func (s *Server) handleMCP(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	switch r.Method {
	case http.MethodGet:
		s.listMCP(w, r)
	case http.MethodPost:
		s.saveMCP(w, r)
	case http.MethodDelete:
		s.deleteMCP(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

// handleMCPAction 是 /api/mcp/<action>（enabled / probe / auth / auth/status / logout / status）。
func (s *Server) handleMCPAction(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/api/mcp/")
	// 回调路由免鉴权（外部授权服务器 302 过来，浏览器不一定带令牌）——单独分流。
	if strings.HasPrefix(rest, "oauth/callback/") {
		s.mcpOAuthCallback(w, r)
		return
	}
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	switch rest {
	case "enabled":
		s.setMCPEnabled(w, r)
	case "probe":
		s.probeMCP(w, r)
	case "status":
		s.mcpStatus(w, r)
	case "auth":
		s.startMCPAuth(w, r)
	case "auth/status":
		s.mcpAuthStatus(w, r)
	case "logout":
		s.logoutMCP(w, r)
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作: " + rest})
	}
}

// ---- 读配置 ----

// readMCPConfig 读一次 config/read（含各层），返回用户层与项目层。
func (s *Server) readMCPConfig(cwd string) (*mcpConfigRead, *mcpLayerConfig, *mcpLayerConfig, string, string, error) {
	params := map[string]any{"includeLayers": true}
	if cwd != "" {
		params["cwd"] = cwd
	}
	res, err := s.callClient("config/read", params)
	if err != nil {
		return nil, nil, nil, "", "", err
	}
	var parsed mcpConfigRead
	if err := json.Unmarshal(res, &parsed); err != nil {
		return nil, nil, nil, "", "", fmt.Errorf("解析 config/read 响应失败: %w", err)
	}
	var userLayer, projectLayer *mcpLayerConfig
	userPath := ""
	projectReason := ""
	for i := range parsed.Layers {
		l := &parsed.Layers[i]
		switch l.Name.Type {
		case "user":
			userLayer = &l.Config
			userPath = l.Name.File
		case "project":
			projectLayer = &l.Config
			if l.DisabledReason != nil {
				projectReason = *l.DisabledReason
			}
		}
	}
	if userLayer == nil {
		userLayer = &mcpLayerConfig{}
	}
	return &parsed, userLayer, projectLayer, userPath, projectReason, nil
}

// specToView 把原始配置转成前端视图（掩码凭据）。
func specToView(name string, spec mcpServerSpec) mcpServerView {
	enabled := true
	if spec.Enabled != nil {
		enabled = *spec.Enabled
	}
	typ := "stdio"
	if strings.TrimSpace(spec.URL) != "" {
		typ = "http"
	}
	v := mcpServerView{
		Name:              name,
		Enabled:           enabled,
		Type:              typ,
		Command:           spec.Command,
		Args:              spec.Args,
		EnvVars:           spec.EnvVars,
		Cwd:               spec.Cwd,
		URL:               mcpMaskURL(spec.URL),
		BearerTokenEnvVar: spec.BearerTokenEnvVar,
		EnvHTTPHeaders:    spec.EnvHTTPHeaders,
		StartupTimeoutSec: spec.StartupTimeoutSec,
		ToolTimeoutSec:    spec.ToolTimeoutSec,
		EnabledTools:      spec.EnabledTools,
		DisabledTools:     spec.DisabledTools,
	}
	if len(spec.Env) > 0 {
		env := make(map[string]string, len(spec.Env))
		for k, val := range spec.Env {
			env[k] = val
		}
		mcpMaskMap(env)
		v.Env = env
	}
	if len(spec.HTTPHeaders) > 0 {
		hd := make(map[string]string, len(spec.HTTPHeaders))
		for k, val := range spec.HTTPHeaders {
			hd[k] = val
		}
		mcpMaskMap(hd)
		v.HTTPHeaders = hd
	}
	return v
}

// viewsOf 把一层里的 mcp_servers 解析成排序后的视图列表。
func viewsOf(raw map[string]json.RawMessage) []mcpServerView {
	out := make([]mcpServerView, 0, len(raw))
	for name, body := range raw {
		var spec mcpServerSpec
		if err := json.Unmarshal(body, &spec); err != nil {
			// 单条坏了不影响整页：给一条最小视图（前端至少能看到名字）。
			out = append(out, mcpServerView{Name: name, Enabled: true, Type: "stdio"})
			continue
		}
		out = append(out, specToView(name, spec))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// listMCP 处理 GET /api/mcp（只读配置，很快；运行态走 /api/mcp/status）。
func (s *Server) listMCP(w http.ResponseWriter, r *http.Request) {
	cwd := strings.TrimSpace(r.URL.Query().Get("cwd"))
	if cwd != "" {
		abs, err := s.authorizedCwd(cwd)
		if err != nil {
			s.writeCwdError(w, err)
			return
		}
		cwd = abs
	}
	_, userLayer, projectLayer, userPath, projectReason, err := s.readMCPConfig(cwd)
	if err != nil {
		writeClientErr(w, err)
		return
	}
	resp := mcpListResponse{
		Servers:    viewsOf(userLayer.MCPServers),
		Project:    []mcpServerView{},
		ConfigPath: userPath,
	}
	markBuiltinMCP(resp.Servers)
	if userLayer.OAuthCallbackURL != nil {
		resp.OAuth.CallbackURL = *userLayer.OAuthCallbackURL
	}
	if userLayer.OAuthCallbackPort != nil {
		resp.OAuth.CallbackPort = *userLayer.OAuthCallbackPort
	}
	if projectLayer != nil {
		resp.Project = viewsOf(projectLayer.MCPServers)
		resp.ProjectDisabledReason = projectReason
	}
	writeJSON(w, http.StatusOK, resp)
}

// ---- 写配置 ----

// mcpServerKeyPath 返回某个服务在 config.toml 里的 keyPath。
//
// **名字必须加引号**：`mcp_servers.a.b` 会被当成嵌套（a 下面 b），codex 直接报
// `invalid transport in mcp_servers.a`（实测 0.180.0）；`mcp_servers."a.b"` 才对。
func mcpServerKeyPath(name string) string {
	return `mcp_servers."` + name + `"`
}

// reloadMCPServers 让 codex 重读 MCP 配置（已加载的 thread 会按新配置重连）。
func (s *Server) reloadMCPServers() {
	if _, err := s.callClient("config/mcpServer/reload", map[string]any{}); err != nil {
		s.log.Printf("重载 MCP 配置失败（已加载的会话可能仍用旧连接）: %v", err)
	}
}

// broadcastMCPChanged 通知所有设备「MCP 配置变了，重拉一次」。
func (s *Server) broadcastMCPChanged() {
	if s.deps.Hub != nil {
		s.deps.Hub.BroadcastAll("mcp.changed", nil)
	}
}

// saveMCP 处理 POST /api/mcp：新增或覆盖一条用户级服务。
func (s *Server) saveMCP(w http.ResponseWriter, r *http.Request) {
	var body mcpSaveBody
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	name := strings.TrimSpace(body.Name)
	if !mcpValidName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的 MCP 服务名：只能用字母、数字、点、下划线与短横线，且不能以符号开头"})
		return
	}
	// 内置服务（本应用自己维护的那几条）不许编辑：改了下次启动会被 EnsureBuiltinMCP
	// 覆盖回原样，中间那段时间会话里跑的是「用户以为改过、实际马上会消失」的配置。
	// 启停仍然开放（那是 enabled 字段，Ensure 不会动它）。
	if isBuiltinMCPServer(name) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "内置 MCP 服务由本应用自动维护（浏览器 / Office），不能编辑；需要临时关掉请用「停用」"})
		return
	}
	typ := strings.ToLower(strings.TrimSpace(body.Type))
	command := strings.TrimSpace(body.Command)
	rawURL := strings.TrimSpace(body.URL)
	if typ == "" {
		typ = "stdio"
		if rawURL != "" {
			typ = "http"
		}
	}
	switch typ {
	case "stdio":
		if command == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "stdio 类型的服务必须填命令（例如 npx）"})
			return
		}
		if rawURL != "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "stdio 类型的服务不能同时填 URL"})
			return
		}
	case "http":
		if rawURL == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "http 类型的服务必须填 URL"})
			return
		}
		u, err := url.Parse(rawURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "URL 必须是 http(s) 地址"})
			return
		}
		command = ""
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未知的传输类型: " + typ + "（只支持 stdio / http）"})
		return
	}

	// 读现有配置：既用来还原掩码，也用来保留本页不认识的字段（写回时整对象替换）。
	_, userLayer, _, _, _, err := s.readMCPConfig("")
	if err != nil {
		writeClientErr(w, err)
		return
	}
	var oldSpec mcpServerSpec
	oldRaw := map[string]any{}
	if raw, ok := userLayer.MCPServers[name]; ok {
		_ = json.Unmarshal(raw, &oldSpec)
		_ = json.Unmarshal(raw, &oldRaw)
	}

	// 合并凭据：掩码 = 沿用旧值，空 = 删除，其余按新值写。
	env, err := mcpMergeSecrets(body.Env, oldSpec.Env, "env")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	headers, err := mcpMergeSecrets(body.HTTPHeaders, oldSpec.HTTPHeaders, "header")
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	mergedURL := rawURL
	if typ == "http" {
		mergedURL = mcpMergeURL(rawURL, oldSpec.URL)
	}
	envVars, err := mcpMergeEnvNames(body.EnvVars)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	envHTTPHeaders, err := mcpMergeEnvNamesMap(body.EnvHTTPHeaders)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}

	// 从旧对象里删掉本页管理的字段，再写入新值（其余字段原样保留）。
	for _, k := range []string{
		"command", "args", "env", "env_vars", "cwd", "url", "bearer_token_env_var",
		"http_headers", "env_http_headers", "startup_timeout_sec", "tool_timeout_sec",
		"enabled_tools", "disabled_tools", "enabled",
	} {
		delete(oldRaw, k)
	}
	value := oldRaw
	enabled := true
	if body.Enabled != nil {
		enabled = *body.Enabled
	}
	value["enabled"] = enabled
	if typ == "stdio" {
		value["command"] = command
		if args := cleanList(body.Args); len(args) > 0 {
			value["args"] = args
		}
		if len(env) > 0 {
			value["env"] = env
		}
		if len(envVars) > 0 {
			value["env_vars"] = envVars
		}
		if cwd := strings.TrimSpace(body.Cwd); cwd != "" {
			value["cwd"] = cwd
		}
	} else {
		value["url"] = mergedURL
		if len(headers) > 0 {
			value["http_headers"] = headers
		}
		if len(envHTTPHeaders) > 0 {
			value["env_http_headers"] = envHTTPHeaders
		}
		if v := strings.TrimSpace(body.BearerTokenEnvVar); v != "" {
			if !mcpEnvKeyRE.MatchString(v) {
				writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的环境变量名: " + v})
				return
			}
			value["bearer_token_env_var"] = v
		}
	}
	if body.StartupTimeoutSec != nil && *body.StartupTimeoutSec > 0 {
		value["startup_timeout_sec"] = *body.StartupTimeoutSec
	}
	if body.ToolTimeoutSec != nil && *body.ToolTimeoutSec > 0 {
		value["tool_timeout_sec"] = *body.ToolTimeoutSec
	}
	if list := cleanList(body.EnabledTools); len(list) > 0 {
		value["enabled_tools"] = list
	}
	if list := cleanList(body.DisabledTools); len(list) > 0 {
		value["disabled_tools"] = list
	}

	if _, err := s.callClient("config/value/write", map[string]any{
		"keyPath":       mcpServerKeyPath(name),
		"mergeStrategy": "replace",
		"value":         value,
	}); err != nil {
		writeClientErr(w, err)
		return
	}
	s.reloadMCPServers()
	s.broadcastMCPChanged()
	writeJSON(w, http.StatusOK, map[string]any{"server": specToView(name, specOf(value))})
}

// specOf 把写下去的 map 转回 spec（用于回包）。
func specOf(value map[string]any) mcpServerSpec {
	b, _ := json.Marshal(value)
	var spec mcpServerSpec
	_ = json.Unmarshal(b, &spec)
	return spec
}

// cleanList 去空白、去空项，保持顺序。
func cleanList(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if v := strings.TrimSpace(s); v != "" {
			out = append(out, v)
		}
	}
	return out
}

// mcpMergeEnvNames 校验并去重「从父进程透传的环境变量名」列表。
func mcpMergeEnvNames(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, s := range cleanList(in) {
		if !mcpEnvKeyRE.MatchString(s) {
			return nil, fmt.Errorf("非法的环境变量名: %s", s)
		}
		if seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out, nil
}

// mcpMergeEnvNamesMap 校验 env_http_headers（头名 → 环境变量名）的键与值。
func mcpMergeEnvNamesMap(in map[string]string) (map[string]string, error) {
	if len(in) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if k == "" {
			continue
		}
		if !mcpHeaderKeyRE.MatchString(k) {
			return nil, fmt.Errorf("非法的请求头名: %s", k)
		}
		if v == "" {
			continue
		}
		if !mcpEnvKeyRE.MatchString(v) {
			return nil, fmt.Errorf("非法的环境变量名: %s", v)
		}
		out[k] = v
	}
	if len(out) == 0 {
		return nil, nil
	}
	return out, nil
}

// deleteMCP 处理 DELETE /api/mcp?name=...。
func (s *Server) deleteMCP(w http.ResponseWriter, r *http.Request) {
	name := strings.TrimSpace(r.URL.Query().Get("name"))
	if !mcpValidName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的 MCP 服务名"})
		return
	}
	// 内置服务删不得：删掉之后模型立刻没有那些工具，下次启动 EnsureBuiltinMCP
	// 又原样写回来——用户看到的是「删了又自己长出来」。只想暂时关掉就用「停用」。
	if isBuiltinMCPServer(name) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "内置 MCP 服务由本应用自动维护（浏览器 / Office），不能删除；需要临时关掉请用「停用」"})
		return
	}
	if _, err := s.callClient("config/value/write", map[string]any{
		"keyPath":       mcpServerKeyPath(name),
		"mergeStrategy": "replace",
		"value":         nil,
	}); err != nil {
		writeClientErr(w, err)
		return
	}
	s.reloadMCPServers()
	s.broadcastMCPChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// setMCPEnabled 处理 POST /api/mcp/enabled：{name, enabled}。
func (s *Server) setMCPEnabled(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Name    string `json:"name"`
		Enabled bool   `json:"enabled"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	name := strings.TrimSpace(body.Name)
	if !mcpValidName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的 MCP 服务名"})
		return
	}
	if _, err := s.callClient("config/value/write", map[string]any{
		"keyPath":       mcpServerKeyPath(name) + ".enabled",
		"mergeStrategy": "replace",
		"value":         body.Enabled,
	}); err != nil {
		writeClientErr(w, err)
		return
	}
	s.reloadMCPServers()
	s.broadcastMCPChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- 探测 / 运行态 ----

// mcpStatusItem 是 mcpServerStatus/list 返回里本包用得到的部分。
type mcpStatusItem struct {
	Name          string                     `json:"name"`
	RuntimeStatus *string                    `json:"runtimeStatus"`
	AuthStatus    string                     `json:"authStatus"`
	Tools         map[string]json.RawMessage `json:"tools"`
	Resources     []struct {
		URI  string `json:"uri"`
		Name string `json:"name"`
	} `json:"resources"`
	ToolsError *string `json:"toolsError"`
	ServerInfo *struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	} `json:"serverInfo"`
}

// mcpStatusCall 调一次 mcpServerStatus/list（超时给够，见 mcpProbeTimeout）。
func (s *Server) mcpStatusCall(params map[string]any) ([]mcpStatusItem, error) {
	res, err := s.callClientTimeout("mcpServerStatus/list", params, mcpProbeTimeout)
	if err != nil {
		return nil, err
	}
	var out struct {
		Data []mcpStatusItem `json:"data"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return nil, fmt.Errorf("解析 mcpServerStatus/list 响应失败: %w", err)
	}
	return out.Data, nil
}

// toolNames 返回一个服务工具名的排序列表。
func toolNames(tools map[string]json.RawMessage) []string {
	names := make([]string, 0, len(tools))
	for k := range tools {
		names = append(names, k)
	}
	sort.Strings(names)
	return names
}

// probeMCP 处理 POST /api/mcp/probe：{name, threadId?}。
//
// **只接受已保存的服务名**：不接受请求里带命令或 URL 进来——否则这条接口就等于
// 「免审批执行任意命令」。先保存、再探测。
func (s *Server) probeMCP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Name     string `json:"name"`
		ThreadID string `json:"threadId"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	name := strings.TrimSpace(body.Name)
	if !mcpValidName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的 MCP 服务名"})
		return
	}
	params := map[string]any{"serverName": name}
	if tid := strings.TrimSpace(body.ThreadID); tid != "" {
		params["threadId"] = tid
	}
	start := time.Now()
	items, err := s.mcpStatusCall(params)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		writeClientErr(w, err)
		return
	}
	out := mcpProbeResult{LatencyMs: latency}
	var item *mcpStatusItem
	for i := range items {
		if items[i].Name == name {
			item = &items[i]
			break
		}
	}
	if item == nil {
		out.Error = "没有找到这个 MCP 服务的状态（可能已从配置里删除）"
		writeJSON(w, http.StatusOK, out)
		return
	}
	if item.RuntimeStatus != nil {
		out.RuntimeStatus = *item.RuntimeStatus
	}
	out.AuthStatus = item.AuthStatus
	out.Tools = toolNames(item.Tools)
	for _, res := range item.Resources {
		out.Resources = append(out.Resources, res.URI)
	}
	if item.ServerInfo != nil {
		out.ServerName = item.ServerInfo.Name
		out.ServerVersion = item.ServerInfo.Version
	}
	if item.ToolsError != nil && *item.ToolsError != "" {
		out.ToolsError = *item.ToolsError
		out.Error = *item.ToolsError
	}
	out.OK = out.Error == "" && (out.RuntimeStatus == "" || out.RuntimeStatus == "connected" || out.RuntimeStatus == "notStarted")
	writeJSON(w, http.StatusOK, out)
}

// mcpStatus 处理 GET /api/mcp/status?threadId=...：返回该 thread 里各服务的运行态。
//
// 必须带已加载的 threadId：不带时 mcpServerStatus/list 会为每个服务现起进程、
// runtimeStatus 恒为 null（见 design.md 实测）。
func (s *Server) mcpStatus(w http.ResponseWriter, r *http.Request) {
	tid := strings.TrimSpace(r.URL.Query().Get("threadId"))
	if tid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 threadId"})
		return
	}
	items, err := s.mcpStatusCall(map[string]any{"threadId": tid, "limit": 50})
	if err != nil {
		writeClientErr(w, err)
		return
	}
	servers := make(map[string]mcpRuntimeEntry, len(items))
	for _, it := range items {
		entry := mcpRuntimeEntry{
			AuthStatus: it.AuthStatus,
			Tools:      toolNames(it.Tools),
		}
		if it.RuntimeStatus != nil {
			entry.RuntimeStatus = *it.RuntimeStatus
		}
		if it.ToolsError != nil {
			entry.ToolsError = *it.ToolsError
		}
		servers[it.Name] = entry
	}
	writeJSON(w, http.StatusOK, map[string]any{"servers": servers})
}

// ---- OAuth ----

// mcpCallbackURL 按本次请求的通道算出 OAuth 回调地址（前端没给时的兜底）。
//
// 与 ccweb 的 mcpCallbackURL 同一口径：绝对地址，且能真的打开我们的路由——
// unix 通道带 baseurl 前缀，TCP 通道是根路径。
func (s *Server) mcpCallbackURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if p := r.Header.Get("X-Forwarded-Proto"); p == "https" || p == "http" {
		scheme = p
	}
	host := r.Host
	if host == "" {
		return ""
	}
	return scheme + "://" + host + s.baseOf(r) + "/api/mcp/oauth/callback"
}

// pickFreePort 挑一个当前空闲的 TCP 端口（监听 0 再关掉）。
func pickFreePort() (int, error) {
	ln, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port, nil
}

// writeMCPConfigValue 写/清一个顶层配置键（value=nil 表示删键）。
func (s *Server) writeMCPConfigValue(keyPath string, value any) error {
	_, err := s.callClient("config/value/write", map[string]any{
		"keyPath":       keyPath,
		"mergeStrategy": "replace",
		"value":         value,
	})
	return err
}

// startMCPAuth 处理 POST /api/mcp/auth：{name, callbackUrl?}。
//
// 流程（codex 没有 per-request 的 redirectUri，只能靠两个全局键）：
//  1. 现挑一个空闲端口，把 mcp_oauth_callback_url / mcp_oauth_callback_port 写进配置
//     （运行期写入立刻生效，不用重启 app-server）；
//  2. 调 mcpServer/oauth/login 拿 authorizationUrl + loginId；
//  3. 记进 pending；回调由 mcpOAuthCallback 转发到 127.0.0.1:<端口>；
//  4. 登录结束（收到 oauthLogin/completed 通知或超时）后把两个键恢复原样。
func (s *Server) startMCPAuth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Name        string `json:"name"`
		CallbackURL string `json:"callbackUrl"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	name := strings.TrimSpace(body.Name)
	if !mcpValidName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的 MCP 服务名"})
		return
	}
	callbackURL := strings.TrimSpace(body.CallbackURL)
	if callbackURL == "" {
		callbackURL = s.mcpCallbackURL(r)
	}
	if callbackURL == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "无法确定 OAuth 回调地址"})
		return
	}
	if u, err := url.Parse(callbackURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "回调地址必须是 http(s) 绝对地址"})
		return
	}

	// 只接受已保存的 http 类型服务：不允许请求里带 URL 进来（否则等于让 codex
	// 去连任意地址并走一遍 OAuth）。先保存、再授权。
	_, userLayer, _, _, _, err := s.readMCPConfig("")
	if err != nil {
		writeClientErr(w, err)
		return
	}
	raw, ok := userLayer.MCPServers[name]
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "没有这个 MCP 服务: " + name})
		return
	}
	var spec mcpServerSpec
	_ = json.Unmarshal(raw, &spec)
	if strings.TrimSpace(spec.URL) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "只有 http 类型的服务需要授权"})
		return
	}
	if spec.Enabled != nil && !*spec.Enabled {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "这条服务处于停用状态，先「启用」再授权"})
		return
	}

	s.mcpOAuth.mu.Lock()
	if cur := s.mcpOAuth.cur; cur != nil && !cur.Done && time.Since(cur.StartedAt) < mcpOAuthTimeoutSecs*time.Second {
		s.mcpOAuth.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": "已有一次 MCP 授权在进行中（" + cur.Name + "），等它结束或稍后再试"})
		return
	}
	port, err := pickFreePort()
	if err != nil {
		s.mcpOAuth.mu.Unlock()
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "挑空闲端口失败: " + err.Error()})
		return
	}
	pending := &mcpOAuthPending{
		Name:      name,
		Port:      port,
		PrevURL:   userLayer.OAuthCallbackURL,
		PrevPort:  userLayer.OAuthCallbackPort,
		StartedAt: time.Now(),
	}
	s.mcpOAuth.cur = pending
	s.mcpOAuth.mu.Unlock()

	if err := s.writeMCPConfigValue("mcp_oauth_callback_url", callbackURL); err != nil {
		s.finishMCPAuth(pending, false, "写回调地址失败: "+err.Error())
		writeClientErr(w, err)
		return
	}
	if err := s.writeMCPConfigValue("mcp_oauth_callback_port", port); err != nil {
		s.finishMCPAuth(pending, false, "写回调端口失败: "+err.Error())
		writeClientErr(w, err)
		return
	}
	res, err := s.callClientTimeout("mcpServer/oauth/login", map[string]any{
		"name": name, "timeoutSecs": mcpOAuthTimeoutSecs,
	}, 30*time.Second)
	if err != nil {
		s.finishMCPAuth(pending, false, err.Error())
		writeClientErr(w, err)
		return
	}
	var login struct {
		AuthorizationURL string `json:"authorizationUrl"`
		LoginID          string `json:"loginId"`
	}
	if err := json.Unmarshal(res, &login); err != nil || login.AuthorizationURL == "" {
		s.finishMCPAuth(pending, false, "codex 没有返回授权地址")
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "codex 没有返回授权地址"})
		return
	}
	s.mcpOAuth.mu.Lock()
	pending.LoginID = login.LoginID
	s.mcpOAuth.mu.Unlock()

	// 超时兜底：codex 自己的 timeoutSecs 到了会推 failed 通知，但通知丢了（比如进程
	// 重启）时不能让那两个全局键一直留在配置里。
	go func(p *mcpOAuthPending) {
		time.Sleep(time.Duration(mcpOAuthTimeoutSecs+15) * time.Second)
		s.mcpOAuth.mu.Lock()
		still := s.mcpOAuth.cur == p && !p.Done
		s.mcpOAuth.mu.Unlock()
		if still {
			s.finishMCPAuth(p, false, "授权超时（未收到回调）")
		}
	}(pending)

	writeJSON(w, http.StatusOK, map[string]any{
		"authorizationUrl": login.AuthorizationURL,
		"loginId":          login.LoginID,
	})
}

// finishMCPAuth 收尾一次授权：记结果、恢复那两个全局配置键（只做一次）。
func (s *Server) finishMCPAuth(p *mcpOAuthPending, success bool, errText string) {
	s.mcpOAuth.mu.Lock()
	if p.Done {
		s.mcpOAuth.mu.Unlock()
		return
	}
	p.Done = true
	p.Success = success
	p.Error = errText
	prevURL, prevPort := p.PrevURL, p.PrevPort
	s.mcpOAuth.mu.Unlock()

	// 恢复原值（本来没有就删键）：不把临时的回调配置留在用户配置里。
	if prevURL == nil {
		_ = s.writeMCPConfigValue("mcp_oauth_callback_url", nil)
	} else {
		_ = s.writeMCPConfigValue("mcp_oauth_callback_url", *prevURL)
	}
	if prevPort == nil {
		_ = s.writeMCPConfigValue("mcp_oauth_callback_port", nil)
	} else {
		_ = s.writeMCPConfigValue("mcp_oauth_callback_port", *prevPort)
	}
	if success {
		// 拿到新 token 后已加载的 thread 仍是旧状态（authenticationRequired），
		// reload 让它们按新凭据重连。
		s.reloadMCPServers()
	}
	s.broadcastMCPChanged()
}

// mcpOAuthCallback 转发 OAuth 回调给 codex 自己起的本地监听。
//
// 免鉴权：外部授权服务器的 302 会把浏览器带过来（常常是另一台设备、没有我们的
// 登录态）。安全边界：只接受 GET、只转发到固定回环地址上的**本次授权端口**、
// 不读请求体；state 的校验在 codex 内部做（它自己回 200 + 通知里 success=false）。
func (s *Server) mcpOAuthCallback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 GET"})
		return
	}
	s.mcpOAuth.mu.Lock()
	cur := s.mcpOAuth.cur
	port := 0
	if cur != nil && !cur.Done {
		port = cur.Port
	}
	s.mcpOAuth.mu.Unlock()
	if port == 0 {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusGone)
		_, _ = w.Write([]byte("没有正在进行的 MCP 授权（可能已超时或已完成），请回到应用里重新发起。"))
		return
	}
	// 原样转发 path + query（codex 认的是它自己给的 <callbackUrl>/<hash> 路径）。
	target := "http://127.0.0.1:" + fmt.Sprint(port) + r.URL.RequestURI()
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Get(target)
	if err != nil {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte("转发 MCP 回调失败: " + err.Error()))
		return
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(body)
}

// mcpAuthStatus 处理 GET /api/mcp/auth/status?loginId=...：前端轮询授权结果。
func (s *Server) mcpAuthStatus(w http.ResponseWriter, r *http.Request) {
	loginID := strings.TrimSpace(r.URL.Query().Get("loginId"))
	// 字段必须在持锁时拷出来：收尾（finishMCPAuth）在后台 goroutine 里写同一个
	// pending 结构，解锁后再读 cur.Done / cur.Error 就是数据竞争。
	s.mcpOAuth.mu.Lock()
	cur := s.mcpOAuth.cur
	var curLoginID, curName, curErr string
	var done, success bool
	if cur != nil {
		curLoginID = cur.LoginID
		curName = cur.Name
		curErr = cur.Error
		done = cur.Done
		success = cur.Success
	}
	s.mcpOAuth.mu.Unlock()
	if cur == nil || (loginID != "" && curLoginID != "" && curLoginID != loginID) {
		writeJSON(w, http.StatusOK, map[string]any{"pending": false, "success": false, "error": "这次授权已失效（可能已结束或应用重启过）"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"pending": !done,
		"success": done && success,
		"error":   curErr,
		"name":    curName,
	})
}

// logoutMCP 处理 POST /api/mcp/logout：{name}。
//
// codex 没有登出的协议方法（只有 CLI `codex mcp logout`）。默认的
// mcp_oauth_credentials_store="auto" 在无 keyring 的服务器上会报
// `failed to delete OAuth tokens from keyring`（实测 0.180.0），所以显式带
// `-c mcp_oauth_credentials_store=file`。凭据存在 $CODEX_HOME/.credentials.json。
func (s *Server) logoutMCP(w http.ResponseWriter, r *http.Request) {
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
	name := strings.TrimSpace(body.Name)
	if !mcpValidName(name) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "非法的 MCP 服务名"})
		return
	}
	bin := s.currentCodexBin()
	if bin == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "没有可用的 codex 二进制"})
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "-c", "mcp_oauth_credentials_store=file", "mcp", "logout", name)
	cmd.Env = codexenv.ChildEnv(s.resolveCodexHome(), bin)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg == "" {
			msg = strings.TrimSpace(out.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "登出失败: " + msg})
		return
	}
	s.reloadMCPServers()
	s.broadcastMCPChanged()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// OnGlobalNotification 处理没有 threadId 的 app-server 通知（由装配层接进 manager）。
//
// `mcpServer/oauthLogin/completed` 没有 threadId，manager 的按 threadId 分派会丢掉它
// （与 account/login/completed 同款坑）——所以 manager 把这类通知转给这里。
//
// **必须在 goroutine 里做事**：这个回调跑在 app-server 读循环的 goroutine 上，
// 同步再发 RPC 会等一个只有读循环才能送来的响应 → 死锁。
func (s *Server) OnGlobalNotification(method string, params json.RawMessage) {
	switch method {
	case "mcpServer/oauthLogin/completed":
		var p struct {
			Name    string `json:"name"`
			LoginID string `json:"loginId"`
			Success bool   `json:"success"`
			Error   string `json:"error"`
		}
		if err := json.Unmarshal(params, &p); err != nil {
			return
		}
		s.mcpOAuth.mu.Lock()
		cur := s.mcpOAuth.cur
		match := cur != nil && !cur.Done &&
			((p.LoginID != "" && cur.LoginID == p.LoginID) || (p.LoginID == "" && cur.Name == p.Name))
		s.mcpOAuth.mu.Unlock()
		if !match {
			return
		}
		errText := ""
		if !p.Success {
			errText = p.Error
			if errText == "" {
				errText = "授权失败"
			}
		}
		go s.finishMCPAuth(cur, p.Success, errText)
	}
}
