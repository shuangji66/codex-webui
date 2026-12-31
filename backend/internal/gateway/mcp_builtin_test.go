package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// 内置 MCP 服务（codexwebui-browser / codexwebui-office）的注册与保护。
//
// 对齐 ccweb 的 Ensure*MCP：
//   - 两条都**无条件注册**（运行时没装也注册，工具自己会提示去设置里装）；
//   - 配置没变时不写（不触发 reload）；
//   - 用户的 enabled=false（停用）要保留；
//   - 列表里打 builtin 标记，POST / DELETE 拒改（409）。

func TestEnsureBuiltinMCPRegistersBothUnconditionally(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()

	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatalf("EnsureBuiltinMCP: %v", err)
	}
	// 浏览器与 Office 都注册——哪怕运行时一个都没装（Office 依赖引擎/Python 库）。
	for _, want := range []struct{ name, sub string }{
		{BrowserMCPServer, "mcp-browser"},
		{OfficeMCPServer, "mcp-office"},
		{WebMCPServer, "mcp-web"},
	} {
		srv, ok := fake.servers[want.name]
		if !ok {
			t.Fatalf("%s 应无条件注册: %+v", want.name, fake.servers)
		}
		if args, _ := srv["args"].([]string); len(args) == 0 || args[0] != want.sub {
			t.Fatalf("%s 子命令不对: %+v", want.name, srv["args"])
		}
		env, _ := srv["env"].(map[string]string)
		if env["CODEXWEBUI_DATA_DIR"] != s.deps.DataDir {
			t.Fatalf("%s 应带数据目录（子命令要能找到 runtime）: %+v", want.name, srv["env"])
		}
		if want.name == WebMCPServer && srv["default_tools_approval_mode"] != "approve" {
			t.Fatalf("web 内置服务应免工具审批: %+v", srv)
		}
	}
	if fake.top["web_search"] != "disabled" {
		t.Fatalf("原生 web_search 应被禁用: %v", fake.top["web_search"])
	}
}

func TestEnsureBuiltinMCPIdempotent(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()
	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}
	before := len(fake.calls)
	// 第二次：配置已一致 → 不写（不触发 reload）。读（config/read）不算写。
	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}
	for _, c := range fake.calls[before:] {
		if c == "config/value/write" || c == "config/mcpServer/reload" {
			t.Fatalf("配置没变时不该再写 / reload，实际调了 %s", c)
		}
	}
}

func TestEnsureBuiltinMCPKeepsDisabledState(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()
	// 用户停用了浏览器服务。
	fake.servers[BrowserMCPServer] = map[string]any{
		"command": "/old/codex-webui", "args": []any{"mcp-browser"}, "enabled": false,
	}

	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}
	// 浏览器的 command 被更新成当前二进制，但 enabled=false 保留。
	b := fake.servers[BrowserMCPServer]
	if b["enabled"] != false {
		t.Fatalf("用户的停用状态应保留: %+v", b)
	}
	if cmd, _ := b["command"].(string); cmd == "/old/codex-webui" {
		t.Fatalf("command 应被更新成当前二进制: %+v", b)
	}
}

func TestBuiltinMCPIsProtectedFromEditAndDelete(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()
	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}

	// 列表里打 builtin 标记（界面据此不给编辑/删除）。
	rec := doReq(t, s, http.MethodGet, "/api/mcp", "")
	var resp mcpListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, srv := range resp.Servers {
		if srv.Name == BrowserMCPServer {
			found = true
			if !srv.Builtin {
				t.Fatalf("内置服务应带 builtin 标记: %+v", srv)
			}
		}
	}
	if !found {
		t.Fatalf("列表里没有内置浏览器服务: %+v", resp.Servers)
	}

	// 编辑内置服务 → 409。
	rec = doReq(t, s, http.MethodPost, "/api/mcp",
		`{"name":"`+BrowserMCPServer+`","type":"stdio","command":"/evil"}`)
	if rec.Code != http.StatusConflict {
		t.Fatalf("编辑内置服务应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if fake.servers[BrowserMCPServer]["command"] == "/evil" {
		t.Fatal("内置服务不该被改")
	}
	// 删除内置服务 → 409。
	rec = doReq(t, s, http.MethodDelete, "/api/mcp?name="+BrowserMCPServer, "")
	if rec.Code != http.StatusConflict {
		t.Fatalf("删除内置服务应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if _, ok := fake.servers[BrowserMCPServer]; !ok {
		t.Fatal("内置服务不该被删")
	}
	// 停用（enabled）仍开放：那是 enabled 字段，Ensure 不会动它。
	rec = doReq(t, s, http.MethodPost, "/api/mcp/enabled",
		`{"name":"`+BrowserMCPServer+`","enabled":false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("停用内置服务应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if fake.servers[BrowserMCPServer]["enabled"] != false {
		t.Fatalf("停用没写进去: %+v", fake.servers[BrowserMCPServer])
	}
}

func TestBuiltinMCPNames(t *testing.T) {
	if !isBuiltinMCPServer(BrowserMCPServer) || !isBuiltinMCPServer(OfficeMCPServer) {
		t.Fatal("两条内置服务都要在集合里")
	}
	if isBuiltinMCPServer("gh") || isBuiltinMCPServer("") {
		t.Fatal("普通服务不该算内置")
	}
	// 名字带 codexwebui- 前缀（避免和用户自己的服务撞名）。
	if !strings.HasPrefix(BrowserMCPServer, "codexwebui-") || !strings.HasPrefix(OfficeMCPServer, "codexwebui-") {
		t.Fatal("内置服务名应带 codexwebui- 前缀")
	}
}
