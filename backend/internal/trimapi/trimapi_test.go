package trimapi

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// startFakeGateway 在临时 unix socket 上起一个假飞牛网关。
func startFakeGateway(t *testing.T, handler http.Handler) string {
	t.Helper()
	// unix socket 路径长度有限（108 字节）：放 /tmp 下短名字。
	dir, err := os.MkdirTemp("/tmp", "trim")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "g.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return sock
}

func TestListParsesPathsAndNull(t *testing.T) {
	sock := startFakeGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 校验 token 头与外壳。
		if r.Header.Get("Authorization") != "Bearer tok-123" {
			w.WriteHeader(401)
			return
		}
		var env map[string]json.RawMessage
		_ = json.NewDecoder(r.Body).Decode(&env)
		var req string
		_ = json.Unmarshal(env["req"], &req)
		if req != "trim.file.getUserAccessibleFolders" {
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 10001, "msg": "未知请求"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code": 0, "data": map[string]any{"paths": []string{"/vol1/a", "/vol1/b"}},
		})
	}))

	c := New(sock, "CodexWebUI", func() string { return "tok-123" })
	paths, err := c.List(1000)
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) != 2 || paths[0] != "/vol1/a" {
		t.Fatalf("paths 不对: %v", paths)
	}
}

func TestNullPathsBecomesEmptySlice(t *testing.T) {
	sock := startFakeGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"paths": nil}})
	}))
	c := New(sock, "CodexWebUI", func() string { return "tok" })
	paths, err := c.List(1000)
	if err != nil {
		t.Fatal(err)
	}
	if paths == nil || len(paths) != 0 {
		t.Fatalf("null 应统一成空切片: %v", paths)
	}
}

func TestBusinessErrorIncludesCodeAndMsg(t *testing.T) {
	sock := startFakeGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 模拟 scope 未声明。
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 1000002, "msg": "api scope not declared"})
	}))
	c := New(sock, "CodexWebUI", func() string { return "tok" })
	_, err := c.List(1000)
	var be *Error
	if !errors.As(err, &be) || be.Code != 1000002 {
		t.Fatalf("期望业务错误 1000002，实际: %v", err)
	}
}

func TestTokenReadEachCall(t *testing.T) {
	calls := 0
	sock := startFakeGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		got := r.Header.Get("Authorization")
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"paths": []string{got}}})
	}))
	// 第二次调用时换掉 token：必须现读，不能缓存。
	tokenVal := "tok-1"
	c := New(sock, "CodexWebUI", func() string { return tokenVal })
	p1, err := c.List(1)
	if err != nil {
		t.Fatal(err)
	}
	tokenVal = "tok-2"
	p2, err := c.List(1)
	if err != nil {
		t.Fatal(err)
	}
	if p1[0] != "Bearer tok-1" || p2[0] != "Bearer tok-2" {
		t.Fatalf("token 未现读: %v / %v", p1, p2)
	}
	if calls != 2 {
		t.Fatalf("调用次数不对: %d", calls)
	}
}

func TestMissingTokenReturnsErrNoToken(t *testing.T) {
	c := New("/tmp/nonexistent-trim.sock", "CodexWebUI", func() string { return "" })
	_, err := c.List(1)
	if !errors.Is(err, ErrNoToken) {
		t.Fatalf("期望 ErrNoToken，实际 %v", err)
	}
}

func TestRemoveChecksSucField(t *testing.T) {
	suc := true
	sock := startFakeGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "data": map[string]any{"suc": suc}})
	}))
	c := New(sock, "CodexWebUI", func() string { return "tok" })
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = ctx
	if err := c.Remove(1, "/vol1/x"); err != nil {
		t.Fatalf("suc=true 应成功: %v", err)
	}
	suc = false
	if err := c.Remove(1, "/vol1/x"); err == nil {
		t.Fatal("suc=false 应报错")
	}
}
