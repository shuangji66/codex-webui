package gateway

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/officebin"
	"codexwebui/backend/internal/runtimebin"
)

// 内置 MCP 服务（codexwebui-browser / codexwebui-office）的注册与保护。
//
// 对齐 ccweb 的 Ensure*MCP：
//   - 浏览器无条件注册；Office 装好（引擎或 Python 库在）才注册，都没装就摘掉；
//   - 配置没变时不写（不触发 reload）；
//   - 用户的 enabled=false（停用）要保留；
//   - 列表里打 builtin 标记，POST / DELETE 拒改（409）。

func TestEnsureBuiltinMCPRegistersBrowserAlways(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()

	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatalf("EnsureBuiltinMCP: %v", err)
	}
	b, ok := fake.servers[BrowserMCPServer]
	if !ok {
		t.Fatalf("浏览器服务应无条件注册: %+v", fake.servers)
	}
	if b["args"].([]string)[0] != "mcp-browser" {
		t.Fatalf("子命令不对: %+v", b["args"])
	}
	env, _ := b["env"].(map[string]string)
	if env["CODEXWEBUI_DATA_DIR"] != s.deps.DataDir {
		t.Fatalf("应带数据目录（子命令要能找到 runtime）: %+v", b["env"])
	}
	// Office 没装（引擎与 Python 库都没有）→ 不注册。
	if _, ok := fake.servers[OfficeMCPServer]; ok {
		t.Fatalf("Office 没装不该注册: %+v", fake.servers)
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

func TestEnsureBuiltinMCPKeepsDisabledAndOfficeConditional(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()
	// 用户停用了浏览器服务。
	fake.servers[BrowserMCPServer] = map[string]any{
		"command": "/old/codex-webui", "args": []any{"mcp-browser"}, "enabled": false,
	}
	// 引擎装好（CLI 文件 + 引擎包目录都在）。
	officeDir := filepath.Join(t.TempDir(), "office")
	s.deps.Office, _ = officebin.Open(officeDir)
	if err := os.MkdirAll(filepath.Dir(s.deps.Office.CLIPath()), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.deps.Office.CLIPath(), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if pkg := officebin.EnginePackage(); pkg != "" {
		engineDir := filepath.Join(officeDir, "office", officebin.KitVersion, "node_modules", filepath.FromSlash(pkg))
		if err := os.MkdirAll(engineDir, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}
	// 浏览器的 command 被更新成当前二进制，但 enabled=false 保留。
	if b := fake.servers[BrowserMCPServer]; b["enabled"] != false {
		t.Fatalf("用户的停用状态应保留: %+v", b)
	}
	// Office 装了 → 注册。
	o, ok := fake.servers[OfficeMCPServer]
	if !ok {
		t.Fatalf("Office 装好应注册: %+v", fake.servers)
	}
	if o["args"].([]string)[0] != "mcp-office" {
		t.Fatalf("Office 子命令不对: %+v", o["args"])
	}

	// 删掉引擎 → 下次 Ensure 把 Office 摘掉（否则每次会话握手超时）。
	_ = os.RemoveAll(filepath.Join(officeDir, "office"))
	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}
	if _, ok := fake.servers[OfficeMCPServer]; ok {
		t.Fatalf("Office 卸载后应摘掉配置: %+v", fake.servers)
	}
}

func TestEnsureBuiltinMCPRegistersOfficeWhenOnlyPythonLibs(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()
	rt, err := runtimebin.Open(filepath.Join(t.TempDir(), "runtime"))
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Runtimes = rt
	// 只装了 Python 库（venv 的 .ready 在）→ office_env 仍有价值 → 注册。
	if err := os.MkdirAll(rt.VenvDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rt.VenvDir(), ".ready"), []byte("1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := s.EnsureBuiltinMCP(); err != nil {
		t.Fatal(err)
	}
	if _, ok := fake.servers[OfficeMCPServer]; !ok {
		t.Fatalf("只装了 Python 库也应注册 Office（office_env 有用）: %+v", fake.servers)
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
