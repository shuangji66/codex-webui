package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/runtimebin"
	"codexwebui/backend/internal/runtimereg"
)

// 运行时门面：快照包含 11 项内置（不含 sandbox）、鉴权、未知动作与未知 id 的状态码。
func TestRuntimeRegistryRoutes(t *testing.T) {
	s := newTestServer(t)
	dir := t.TempDir()
	lang, err := runtimebin.Open(filepath.Join(dir, "runtime"))
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Runtimes = lang

	// 未鉴权（TCP 通道 + Guard 要求密码）一律 401。
	guard := s.deps.Guard
	guard.SetPasswordSource(func() (string, string) { return "hash", "salt" })
	for _, c := range []struct{ method, path string }{
		{"GET", "/api/runtimes/registry"},
		{"POST", "/api/runtimes/builtin/install"},
		{"DELETE", "/api/runtimes/builtin?id=node"},
	} {
		req := httptest.NewRequest(c.method, c.path, strings.NewReader("{}"))
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("未授权 %s %s 应 401，实际 %d", c.method, c.path, rec.Code)
		}
	}

	// 调试通道（测试默认 TCP 但 Guard 未要求密码时会放行）——直接调 handler。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/runtimes/registry", nil)
	req = req.WithContext(WithChannel(req.Context(), ChannelDebug))
	// 调试通道会检查 Host 是否回环，这里直接调 handler 绕过中间件。
	s.handleRuntimeRegistry(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("快照应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var snap registrySnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatalf("解析快照失败: %v", err)
	}
	if len(snap.Builtin) != 11 {
		t.Fatalf("内置项应为 11 项（不含 sandbox），实际 %d", len(snap.Builtin))
	}
	ids := make([]string, 0, len(snap.Builtin))
	for _, b := range snap.Builtin {
		ids = append(ids, b.ID)
	}
	for _, want := range []string{"node", "python", "libs", "browser", "office", "fonts", "gh", "glab", "lark-cli", "dws", "wecom-cli"} {
		if !strings.Contains(strings.Join(ids, ","), want) {
			t.Fatalf("快照缺少内置 id %s: %v", want, ids)
		}
	}
	if strings.Contains(strings.Join(ids, ","), "sandbox") {
		t.Fatalf("本应用不托管 sandbox: %v", ids)
	}
}

// 未知动作 400、未知 id 400、libs 更新 409（能力不支持）。
func TestBuiltinRuntimeActionErrors(t *testing.T) {
	s := newTestServer(t)
	lang, err := runtimebin.Open(filepath.Join(t.TempDir(), "runtime"))
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Runtimes = lang

	post := func(path, body string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		s.handleBuiltinRuntimeAction(rec, req)
		return rec
	}
	if rec := post("/api/runtimes/builtin/bogus", `{"id":"node"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("未知动作应 400，实际 %d", rec.Code)
	}
	if rec := post("/api/runtimes/builtin/install", `{"id":"not-exist"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("未知 id 应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if rec := post("/api/runtimes/builtin/update", `{"id":"libs"}`); rec.Code != http.StatusConflict {
		t.Fatalf("libs 更新应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if rec := post("/api/runtimes/builtin/install", `{"id":"libs"}`); rec.Code != http.StatusConflict {
		t.Fatalf("没有解释器时装库应 409，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if rec := post("/api/runtimes/builtin/install", `not-json`); rec.Code != http.StatusBadRequest {
		t.Fatalf("坏请求体应 400，实际 %d", rec.Code)
	}
}

// 删除内置项：未知 id 400；已装 node 可删并清空状态。
func TestBuiltinRuntimeRemove(t *testing.T) {
	s := newTestServer(t)
	lang, err := runtimebin.Open(filepath.Join(t.TempDir(), "runtime"))
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Runtimes = lang

	del := func(id string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodDelete, "/api/runtimes/builtin?id="+id, nil)
		s.handleBuiltinRuntimeRemove(rec, req)
		return rec
	}
	if rec := del("not-exist"); rec.Code != http.StatusBadRequest {
		t.Fatalf("未知 id 删除应 400，实际 %d", rec.Code)
	}
	if rec := del("node"); rec.Code != http.StatusOK {
		t.Fatalf("删除 node 应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
}

// 未装配运行时 Manager 时，快照仍 200（只是清单里各项为空状态），不 panic。
func TestRuntimeRegistryWithoutManagers(t *testing.T) {
	s := newTestServer(t)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/runtimes/registry", nil)
	s.handleRuntimeRegistry(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("应 200，实际 %d", rec.Code)
	}
	var snap registrySnapshot
	if err := json.Unmarshal(rec.Body.Bytes(), &snap); err != nil {
		t.Fatal(err)
	}
	if len(snap.Builtin) != len(runtimereg.New(runtimereg.Deps{}).Builtin(req.Context())) {
		t.Fatalf("内置项数量应与注册表一致")
	}
}

// 拉快照 / 装删运行时之后会把当前生效的命令重刷进稳定 bin 目录（PATH 里注入的就是它）。
func TestRuntimeRegistrySyncsStableBinDir(t *testing.T) {
	s := newTestServer(t)
	dir := t.TempDir()
	lang, err := runtimebin.Open(filepath.Join(dir, "runtime"))
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Runtimes = lang
	binDir := filepath.Join(dir, "runtime", "bin")
	s.deps.RuntimeBinDir = binDir

	// 伪造已装 node（bin/node + bin/npm）。
	nodeBin := lang.NodeBin()
	if err := os.MkdirAll(filepath.Dir(nodeBin), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{nodeBin, lang.NpmBin()} {
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/runtimes/registry", nil)
	s.handleRuntimeRegistry(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("应 200，实际 %d", rec.Code)
	}
	// 稳定目录里应出现 node / npm，且指向真实文件。
	for _, name := range []string{"node", "npm"} {
		target, err := os.Readlink(filepath.Join(binDir, name))
		if err != nil {
			t.Fatalf("%s 未软链进稳定目录: %v", name, err)
		}
		if target != filepath.Join(filepath.Dir(nodeBin), name) {
			t.Fatalf("%s 软链目标不对: %s", name, target)
		}
	}

	// 删掉 node 之后，稳定目录里的软链要被清掉（不留死链）。
	delRec := httptest.NewRecorder()
	delReq := httptest.NewRequest(http.MethodDelete, "/api/runtimes/builtin?id=node", nil)
	s.handleBuiltinRuntimeRemove(delRec, delReq)
	if delRec.Code != http.StatusOK {
		t.Fatalf("删除 node 应 200，实际 %d", delRec.Code)
	}
	if _, err := os.Lstat(filepath.Join(binDir, "node")); !os.IsNotExist(err) {
		t.Fatal("删掉 node 后稳定目录里的软链应被清掉")
	}
}
