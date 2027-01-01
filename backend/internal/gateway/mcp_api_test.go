package gateway

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeCodexMCP 是内存版 app-server：模拟 config/read、config/value/write、
// config/mcpServer/reload、mcpServerStatus/list、mcpServer/oauth/login。
//
// 行为对齐 0.180.0 实测：
//   - config/read 的 layers[] 里 user 层是**原始配置**（没有 environment_id / enabled /
//     tool_timeout_sec 这些归一化字段）；顶层 config 是归一化后的有效值；
//   - config/value/write 的 keyPath 里带点的名字要加引号（mcp_servers."a.b"）；
//   - value=nil 删键；子键（mcp_servers."x".enabled）只改那一个字段。
type fakeCodexMCP struct {
	mu      sync.Mutex
	servers map[string]map[string]any
	// top 是顶层配置（mcp_oauth_callback_url / mcp_oauth_callback_port）。
	top map[string]any
	// project 是项目层的 mcp_servers（只读）。
	project        map[string]map[string]any
	projectReason  string
	statusData     []mcpStatusItem
	calls          []string
	lastStatusArgs map[string]any
	loginResp      string
	loginErr       error
	loginParams    map[string]any
}

func newFakeCodexMCP() *fakeCodexMCP {
	return &fakeCodexMCP{
		servers: map[string]map[string]any{},
		top:     map[string]any{},
	}
}

func (f *fakeCodexMCP) call(method string, params any) (json.RawMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, method)
	p, _ := params.(map[string]any)

	switch method {
	case "config/read":
		userLayer := map[string]any{
			"mcp_servers": f.servers,
		}
		for k, v := range f.top {
			userLayer[k] = v
		}
		layers := []map[string]any{{
			"name":   map[string]any{"type": "user", "file": "/data/codex-home/config.toml"},
			"config": userLayer,
		}}
		if f.project != nil {
			l := map[string]any{
				"name":   map[string]any{"type": "project", "dotCodexFolder": "/ws/.codex"},
				"config": map[string]any{"mcp_servers": f.project},
			}
			if f.projectReason != "" {
				l["disabledReason"] = f.projectReason
			}
			layers = append(layers, l)
		}
		return mustJSON(map[string]any{
			"config": f.topConfig(),
			"layers": layers,
		}), nil

	case "config/value/write":
		keyPath, _ := p["keyPath"].(string)
		value := p["value"]
		switch {
		case keyPath == "mcp_oauth_callback_url", keyPath == "mcp_oauth_callback_port", keyPath == "web_search":
			if value == nil {
				delete(f.top, keyPath)
			} else {
				f.top[keyPath] = value
			}
			return mustJSON(map[string]any{"status": "ok"}), nil
		case strings.HasPrefix(keyPath, "mcp_servers."):
			rest := strings.TrimPrefix(keyPath, "mcp_servers.")
			name, field := splitMCPKeyPath(rest)
			if field == "" {
				if value == nil {
					delete(f.servers, name)
				} else {
					obj, _ := value.(map[string]any)
					if obj == nil {
						return nil, fmt.Errorf("value 不是对象")
					}
					// 浅拷贝：测试里断言的是写下去的内容。
					cp := map[string]any{}
					for k, v := range obj {
						cp[k] = v
					}
					f.servers[name] = cp
				}
				return mustJSON(map[string]any{"status": "ok"}), nil
			}
			cur := f.servers[name]
			if cur == nil {
				return nil, fmt.Errorf("unknown MCP server: %s", name)
			}
			if value == nil {
				delete(cur, field)
			} else {
				cur[field] = value
			}
			return mustJSON(map[string]any{"status": "ok"}), nil
		}
		return nil, fmt.Errorf("unexpected keyPath: %s", keyPath)

	case "config/mcpServer/reload":
		return mustJSON(map[string]any{}), nil

	case "mcpServerStatus/list":
		f.lastStatusArgs = map[string]any{}
		for k, v := range p {
			f.lastStatusArgs[k] = v
		}
		data := f.statusData
		if data == nil {
			data = []mcpStatusItem{}
		}
		return mustJSON(map[string]any{"data": data}), nil

	case "mcpServer/oauth/login":
		f.loginParams = map[string]any{}
		for k, v := range p {
			f.loginParams[k] = v
		}
		if f.loginErr != nil {
			return nil, f.loginErr
		}
		resp := f.loginResp
		if resp == "" {
			resp = `{"authorizationUrl":"https://auth.example/authorize?state=abc","loginId":"login-1"}`
		}
		return json.RawMessage(resp), nil
	}
	return nil, fmt.Errorf("unexpected method: %s", method)
}

// splitMCPKeyPath 把 `"a.b".enabled` 拆成 (a.b, enabled)；没有子键时 field 为空。
func splitMCPKeyPath(rest string) (name, field string) {
	if strings.HasPrefix(rest, `"`) {
		if end := strings.Index(rest[1:], `"`); end >= 0 {
			name = rest[1 : 1+end]
			rem := rest[2+end:]
			if strings.HasPrefix(rem, ".") {
				return name, strings.TrimPrefix(rem, ".")
			}
			return name, ""
		}
	}
	if i := strings.IndexByte(rest, '.'); i >= 0 {
		return rest[:i], rest[i+1:]
	}
	return rest, ""
}

func newMCPTestServer(t *testing.T) (*Server, *fakeCodexMCP) {
	t.Helper()
	s := newTestServer(t)
	fake := newFakeCodexMCP()
	s.rpcOverride = fake.call
	return s, fake
}

func TestMCPListMasksSecretsAndUsesUserLayer(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.servers["gh"] = map[string]any{
		"command": "npx",
		"args":    []any{"-y", "@modelcontextprotocol/server-github"},
		"env":     map[string]any{"GITHUB_TOKEN": "ghp_secret", "PLAIN": "x"},
	}
	fake.servers["remote"] = map[string]any{
		"url":          "https://mcp.example.com/mcp?apikey=topsecret&transport=sse",
		"http_headers": map[string]any{"X-Api-Key": "hdr-secret"},
	}
	fake.project = map[string]map[string]any{
		"proj": {"command": "uvx", "args": []any{"proj-mcp"}},
	}
	fake.projectReason = "add /ws as a trusted project"

	rec := doReq(t, s, http.MethodGet, "/api/mcp", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("列表应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var resp mcpListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Servers) != 2 {
		t.Fatalf("应有 2 条用户级服务，实际 %d", len(resp.Servers))
	}
	var gh, remote *mcpServerView
	for i := range resp.Servers {
		switch resp.Servers[i].Name {
		case "gh":
			gh = &resp.Servers[i]
		case "remote":
			remote = &resp.Servers[i]
		}
	}
	if gh == nil || remote == nil {
		t.Fatalf("缺少服务: %+v", resp.Servers)
	}
	if gh.Type != "stdio" || remote.Type != "http" {
		t.Fatalf("传输类型判断不对: %s / %s", gh.Type, remote.Type)
	}
	if gh.Env["GITHUB_TOKEN"] != mcpSecretMask || gh.Env["PLAIN"] != mcpSecretMask {
		t.Fatalf("env 应被掩码: %+v", gh.Env)
	}
	if remote.HTTPHeaders["X-Api-Key"] != mcpSecretMask {
		t.Fatalf("http_headers 应被掩码: %+v", remote.HTTPHeaders)
	}
	if !strings.Contains(remote.URL, "apikey="+mcpSecretMask) {
		t.Fatalf("URL query 里的凭据应被掩码: %s", remote.URL)
	}
	if !strings.Contains(remote.URL, "transport=sse") {
		t.Fatalf("URL query 里的无害参数应原样保留: %s", remote.URL)
	}
	if resp.ConfigPath == "" {
		t.Fatal("应带上用户级 config.toml 路径")
	}
	// 项目级只展示 + 带 disabledReason。
	if len(resp.Project) != 1 || resp.Project[0].Name != "proj" {
		t.Fatalf("项目级条目应只读展示: %+v", resp.Project)
	}
	if resp.ProjectDisabledReason == "" {
		t.Fatal("未信任的项目层应带 disabledReason")
	}
}

func TestMCPSaveRestoresMaskedSecretsAndReloads(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.servers["gh"] = map[string]any{
		"command": "npx",
		"args":    []any{"-y", "old"},
		"env":     map[string]any{"GITHUB_TOKEN": "ghp_secret"},
	}
	// 前端原样回填掩码：应沿用旧真值；PLAIN 留空 = 删除。
	body := `{"name":"gh","type":"stdio","command":"npx","args":["-y","new"],
		"env":{"GITHUB_TOKEN":"redacted","PLAIN":""}}`
	rec := doReq(t, s, http.MethodPost, "/api/mcp", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	envMap := envOf(fake.servers["gh"]["env"])
	if envMap["GITHUB_TOKEN"] != "ghp_secret" {
		t.Fatalf("掩码应还原成旧真值: %+v", fake.servers["gh"]["env"])
	}
	if _, ok := envMap["PLAIN"]; ok {
		t.Fatal("空值应删掉这一项")
	}
	if fake.servers["gh"]["enabled"] != true {
		t.Fatalf("保存应写入 enabled: %+v", fake.servers["gh"])
	}
	// 回包也必须掩码（它带着刚写下去的真值）。
	if strings.Contains(rec.Body.String(), "ghp_secret") {
		t.Fatalf("回包泄漏了真值: %s", rec.Body.String())
	}
	// 写完必须 reload。
	reloaded := false
	for _, c := range fake.calls {
		if c == "config/mcpServer/reload" {
			reloaded = true
		}
	}
	if !reloaded {
		t.Fatal("保存后应调 config/mcpServer/reload")
	}
}

func TestMCPSaveWritesQuotedKeyPathAndValidates(t *testing.T) {
	s, fake := newMCPTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/mcp",
		`{"name":"a.b","type":"http","url":"https://x/mcp","enabled":false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.servers["a.b"]; !ok {
		t.Fatalf("带点的名字应作为单个键写入: %+v", fake.servers)
	}
	if fake.servers["a.b"]["enabled"] != false {
		t.Fatalf("enabled=false 应被保留: %+v", fake.servers["a.b"])
	}

	// 非法名字 / 缺命令 / 同时给 command 与 url / 非 http(s) URL 都 400。
	for _, body := range []string{
		`{"name":"-bad","type":"stdio","command":"x"}`,
		`{"name":"ok","type":"stdio"}`,
		`{"name":"ok","type":"stdio","command":"x","url":"https://x"}`,
		`{"name":"ok","type":"http","url":"ftp://x"}`,
		`{"name":"ok","type":"sse","url":"https://x"}`,
		`{"name":"ok","type":"stdio","command":"x","env":{"1BAD":"v"}}`,
	} {
		if rec := doReq(t, s, http.MethodPost, "/api/mcp", body); rec.Code != http.StatusBadRequest {
			t.Fatalf("应 400，实际 %d（%s）: %s", rec.Code, body, rec.Body.String())
		}
	}
}

func TestMCPDeleteAndEnabled(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.servers["gh"] = map[string]any{"command": "npx"}

	rec := doReq(t, s, http.MethodPost, "/api/mcp/enabled", `{"name":"gh","enabled":false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("停用应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if fake.servers["gh"]["enabled"] != false {
		t.Fatalf("应写 enabled=false: %+v", fake.servers["gh"])
	}
	if fake.servers["gh"]["command"] != "npx" {
		t.Fatalf("停用不该动其它字段: %+v", fake.servers["gh"])
	}

	rec = doReq(t, s, http.MethodDelete, "/api/mcp?name=gh", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("删除应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.servers["gh"]; ok {
		t.Fatalf("删除应删掉整条: %+v", fake.servers)
	}
	if rec := doReq(t, s, http.MethodDelete, "/api/mcp?name=-bad", ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("非法名字应 400，实际 %d", rec.Code)
	}
}

func TestMCPProbeUsesSavedNameOnly(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.statusData = []mcpStatusItem{{
		Name:          "demo",
		RuntimeStatus: strPtr("connected"),
		AuthStatus:    "unsupported",
		Tools:         map[string]json.RawMessage{"echo": nil, "slow": nil},
		ServerInfo: &struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		}{Name: "probe-mcp", Version: "1.0.0"},
	}}

	rec := doReq(t, s, http.MethodPost, "/api/mcp/probe", `{"name":"demo","threadId":"t1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("探测应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var res mcpProbeResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if !res.OK || res.RuntimeStatus != "connected" || res.ServerName != "probe-mcp" {
		t.Fatalf("探测结果不对: %+v", res)
	}
	if len(res.Tools) != 2 || res.Tools[0] != "echo" {
		t.Fatalf("工具列表不对: %+v", res.Tools)
	}
	// 只传 serverName（+ threadId），不接受请求里带命令。
	if fake.lastStatusArgs["serverName"] != "demo" || fake.lastStatusArgs["threadId"] != "t1" {
		t.Fatalf("status/list 参数不对: %+v", fake.lastStatusArgs)
	}
	if _, ok := fake.lastStatusArgs["command"]; ok {
		t.Fatal("探测不该接受命令参数")
	}
	// 失败态（toolsError）也 200，但 ok=false 且带原因。
	fake.statusData = []mcpStatusItem{{
		Name:          "demo",
		RuntimeStatus: strPtr("failed"),
		ToolsError:    strPtr("MCP startup failed: timed out"),
	}}
	rec = doReq(t, s, http.MethodPost, "/api/mcp/probe", `{"name":"demo"}`)
	var res2 mcpProbeResult
	_ = json.Unmarshal(rec.Body.Bytes(), &res2)
	if res2.OK || !strings.Contains(res2.Error, "timed out") {
		t.Fatalf("失败探测应带原因: %+v", res2)
	}
	if rec := doReq(t, s, http.MethodPost, "/api/mcp/probe", `{"name":"-bad"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("非法名字应 400，实际 %d", rec.Code)
	}
}

func TestMCPStatusNeedsThreadID(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.statusData = []mcpStatusItem{{
		Name:          "demo",
		RuntimeStatus: strPtr("connected"),
		Tools:         map[string]json.RawMessage{"echo": nil},
	}}
	if rec := doReq(t, s, http.MethodGet, "/api/mcp/status", ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 threadId 应 400，实际 %d", rec.Code)
	}
	rec := doReq(t, s, http.MethodGet, "/api/mcp/status?threadId=t1", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Servers map[string]mcpRuntimeEntry `json:"servers"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Servers["demo"].RuntimeStatus != "connected" || len(resp.Servers["demo"].Tools) != 1 {
		t.Fatalf("运行态不对: %+v", resp.Servers)
	}
}

// OAuth：挑临时端口写进配置 → 发起登录 → 回调转发到 127.0.0.1:<端口> → 收尾恢复配置。
func TestMCPOAuthFlowUsesTempPortAndRestoresConfig(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.servers["oa"] = map[string]any{"url": "http://127.0.0.1:9914/mcp"}
	// 用户原本配了 callback_url：收尾时要原样恢复（不是删掉）。
	fake.top["mcp_oauth_callback_url"] = "https://nas.example/api/mcp/oauth/callback"

	rec := doReq(t, s, http.MethodPost, "/api/mcp/auth",
		`{"name":"oa","callbackUrl":"http://nas.local:8787/api/mcp/oauth/callback"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("发起授权应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var start struct {
		AuthorizationURL string `json:"authorizationUrl"`
		LoginID          string `json:"loginId"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &start); err != nil {
		t.Fatal(err)
	}
	if start.AuthorizationURL == "" || start.LoginID != "login-1" {
		t.Fatalf("授权响应不对: %+v", start)
	}
	// 两个全局键应被临时改写：url 是本次的回调地址，port 是一个空闲端口。
	if got, _ := fake.topValue("mcp_oauth_callback_url"); got != "http://nas.local:8787/api/mcp/oauth/callback" {
		t.Fatalf("应写入本次回调地址: %v", got)
	}
	portAny, _ := fake.topValue("mcp_oauth_callback_port")
	port, _ := portAny.(int)
	if port <= 0 || port > 65535 {
		t.Fatalf("应写入一个合法端口: %v", portAny)
	}
	if fake.loginParams["name"] != "oa" {
		t.Fatalf("oauth/login 参数不对: %+v", fake.loginParams)
	}

	// 起一个本地监听在那个端口上，验证回调转发。
	var gotPath, gotQuery string
	ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		t.Fatalf("起本地监听失败（端口 %d）: %v", port, err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		_, _ = w.Write([]byte("Authentication complete. You may close this window."))
	})}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	rec = doReq(t, s, http.MethodGet,
		"/api/mcp/oauth/callback/abc123?code=c0de&state=st", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("回调转发应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if gotPath != "/api/mcp/oauth/callback/abc123" || gotQuery != "code=c0de&state=st" {
		t.Fatalf("转发应原样带 path+query: path=%q query=%q", gotPath, gotQuery)
	}

	// 授权完成通知（没有 threadId，由 manager 转进来）→ 收尾：恢复配置、reload。
	s.OnGlobalNotification("mcpServer/oauthLogin/completed",
		json.RawMessage(`{"name":"oa","loginId":"login-1","success":true}`))
	waitFor(t, func() bool {
		rec := doReq(t, s, http.MethodGet, "/api/mcp/auth/status?loginId=login-1", "")
		var st struct {
			Pending bool `json:"pending"`
			Success bool `json:"success"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &st)
		if st.Pending || !st.Success {
			return false
		}
		// 成功状态先于配置恢复写入，继续等收尾把两个键恢复完。
		urlVal, _ := fake.topValue("mcp_oauth_callback_url")
		_, hasPort := fake.topValue("mcp_oauth_callback_port")
		return urlVal == "https://nas.example/api/mcp/oauth/callback" && !hasPort
	})
	reloaded := false
	for _, c := range fake.callsCopy() {
		if c == "config/mcpServer/reload" {
			reloaded = true
		}
	}
	if !reloaded {
		t.Fatal("授权完成后应 reload 让已加载会话重连")
	}

	// 回调再来一次：没有进行中的授权 → 410。
	if rec := doReq(t, s, http.MethodGet, "/api/mcp/oauth/callback/abc123?code=x", ""); rec.Code != http.StatusGone {
		t.Fatalf("没有进行中的授权应 410，实际 %d", rec.Code)
	}
}

func TestMCPOAuthRejectsStdioAndDisabled(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.servers["local"] = map[string]any{"command": "npx"}
	rec := doReq(t, s, http.MethodPost, "/api/mcp/auth", `{"name":"local"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("stdio 服务不该能授权，实际 %d: %s", rec.Code, rec.Body.String())
	}
	fake.servers["off"] = map[string]any{"url": "https://x/mcp", "enabled": false}
	rec = doReq(t, s, http.MethodPost, "/api/mcp/auth", `{"name":"off"}`)
	if rec.Code != http.StatusConflict {
		t.Fatalf("停用的服务应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, s, http.MethodPost, "/api/mcp/auth", `{"name":"nope"}`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的服务应 404，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestMCPLogoutNeedsCodexBinary(t *testing.T) {
	s, fake := newMCPTestServer(t)
	fake.servers["oa"] = map[string]any{"url": "https://x/mcp"}
	if rec := doReq(t, s, http.MethodPost, "/api/mcp/logout", `{"name":"-bad"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("非法名字应 400，实际 %d", rec.Code)
	}
	// 测试环境没有 codex 二进制：应 503（不是 panic / 500）。
	if rec := doReq(t, s, http.MethodPost, "/api/mcp/logout", `{"name":"oa"}`); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("没有 codex 二进制应 503，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

func TestMCPAuthRequiresAuthorization(t *testing.T) {
	s, _ := newMCPTestServer(t)
	s.deps.Guard.SetPasswordSource(func() (string, string) { return "hash", "salt" })
	for _, c := range []struct{ method, path string }{
		{http.MethodGet, "/api/mcp"},
		{http.MethodPost, "/api/mcp"},
		{http.MethodDelete, "/api/mcp?name=x"},
		{http.MethodPost, "/api/mcp/enabled"},
		{http.MethodPost, "/api/mcp/probe"},
		{http.MethodGet, "/api/mcp/status?threadId=t"},
		{http.MethodPost, "/api/mcp/auth"},
		{http.MethodGet, "/api/mcp/auth/status"},
		{http.MethodPost, "/api/mcp/logout"},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(c.method, c.path, strings.NewReader("{}"))
		s.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("未授权 %s %s 应 401，实际 %d", c.method, c.path, rec.Code)
		}
	}
	// 回调路由免鉴权（外部授权服务器 302 过来）：没有进行中的授权时是 410 而不是 401。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/mcp/oauth/callback/abc", nil)
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusGone {
		t.Fatalf("回调路由应免鉴权（410），实际 %d", rec.Code)
	}
}

func TestMCPMaskAndMergeHelpers(t *testing.T) {
	if got := mcpMaskURL("https://u:pw@x/mcp?apikey=k&z=%20a"); !strings.Contains(got, "apikey="+mcpSecretMask) ||
		!strings.Contains(got, "z=%20a") || strings.Contains(got, "pw") {
		t.Fatalf("掩码应只改敏感值、其余逐字节保留: %s", got)
	}
	// 掩码换回旧真值；旧记录里没有的键整段丢掉。
	if got := mcpMergeURL("https://x/mcp?apikey=redacted&token=redacted",
		"https://x/mcp?apikey=real"); got != "https://x/mcp?apikey=real" {
		t.Fatalf("merge 结果不对: %s", got)
	}
	env, err := mcpMergeSecrets(map[string]string{"A": "redacted", "B": "", "C": "new"},
		map[string]string{"A": "old"}, "env")
	if err != nil {
		t.Fatal(err)
	}
	if env["A"] != "old" || env["C"] != "new" || len(env) != 2 {
		t.Fatalf("env 合并结果不对: %+v", env)
	}
	// 请求头名走 HTTP field-name 规则（X-Tencent-Meeting-Token 合法）。
	if _, err := mcpMergeSecrets(map[string]string{"X-Tencent-Meeting-Token": "v"}, nil, "header"); err != nil {
		t.Fatalf("合法头名被判非法: %v", err)
	}
	if _, err := mcpMergeSecrets(map[string]string{"1BAD": "v"}, nil, "env"); err == nil {
		t.Fatal("非法环境变量名应报错")
	}
	if !mcpValidName("a.b") || mcpValidName("-x") || mcpValidName("") {
		t.Fatal("名字规则不对")
	}
}

// ---- 测试辅助 ----

// envOf 把 fake 里存的键值表（可能是 map[string]string 或 map[string]any）统一成 map[string]string。
func envOf(v any) map[string]string {
	switch m := v.(type) {
	case map[string]string:
		return m
	case map[string]any:
		out := make(map[string]string, len(m))
		for k, x := range m {
			out[k] = fmt.Sprint(x)
		}
		return out
	}
	return map[string]string{}
}

func strPtr(s string) *string { return &s }

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("等待条件超时")
}

func (f *fakeCodexMCP) topConfig() map[string]any {
	m := map[string]any{"mcp_servers": f.servers}
	for k, v := range f.top {
		m[k] = v
	}
	return m
}

// topValue / callsCopy 在测试 goroutine 里读 fake 的状态时持锁：
// OAuth 收尾（finishMCPAuth）在后台 goroutine 里写这些字段。
func (f *fakeCodexMCP) topValue(key string) (any, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	v, ok := f.top[key]
	return v, ok
}

func (f *fakeCodexMCP) callsCopy() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}
