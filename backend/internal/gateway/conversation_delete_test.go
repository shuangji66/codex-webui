package gateway

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
)

// 删除会话要连 codex 侧的 thread 一起删（`thread/delete`）。
//
// 只删本地映射表会留下一份孤儿 thread：下次 `syncExternalThreads` 从 `thread/list`
// 又把它补回侧栏，用户看到的是「删了又回来」。这里用一个假的 app-server 进程记录
// 收到的 RPC，确认 DELETE 真的发了 thread/delete。

// fakeDeleteCodex 是一个最小的 app-server 替身：initialize 握手 + 记录收到的
// thread/delete 的 threadId 到 rpc.log，其余请求回空结果。
const fakeDeleteCodex = `#!/usr/bin/env python3
import sys, json
log = open("rpc.log", "a")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        m = json.loads(line)
    except Exception:
        continue
    method = m.get("method", "")
    if method == "initialize":
        sys.stdout.write(json.dumps({"id": m["id"], "result": {"userAgent": "fake/1.0"}}) + "\n")
        sys.stdout.flush()
        continue
    if method == "thread/delete":
        params = m.get("params") or {}
        log.write("thread/delete " + str(params.get("threadId", "")) + "\n")
        log.flush()
    if "id" in m:
        sys.stdout.write(json.dumps({"id": m["id"], "result": {}}) + "\n")
        sys.stdout.flush()
`

// startFakeCodexServer 起一个带真实 manager（指向假 codex 脚本）的测试服务器，
// 返回服务器与 rpc.log 的路径。
func startFakeCodexServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "codex")
	if err := os.WriteFile(bin, []byte(fakeDeleteCodex), 0o755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "rpc.log")
	if err := os.WriteFile(logPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// 假脚本按相对路径写 rpc.log，所以 manager 的 Dir 必须设成这个目录。
	m := manager.New(manager.Options{Binary: bin, Dir: dir, Env: os.Environ(), ExperimentalApi: true})
	if err := m.Start(); err != nil {
		t.Fatalf("假 codex 启动失败: %v", err)
	}
	t.Cleanup(func() { _ = m.Close() })

	s := newTestServer(t)
	s.deps.Manager = m
	return s, logPath
}

func TestDeleteConversationDeletesCodexThread(t *testing.T) {
	s, logPath := startFakeCodexServer(t)

	// 造一条已绑定 thread 的会话（CreateDraft + BindThread）。
	d := s.deps.Conversations.CreateDraft("要删的会话", conversation.Record{Cwd: t.TempDir()})
	if err := s.deps.Conversations.BindThread(d.ID, "thread-abc"); err != nil {
		t.Fatal(err)
	}

	rec := doReq(t, s, http.MethodDelete, "/api/conversation/"+d.ID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("删除失败: %d %s", rec.Code, rec.Body.String())
	}

	// 本地记录要删掉。
	if _, ok := s.deps.Conversations.Get(d.ID); ok {
		t.Fatal("本地会话记录应已删除")
	}

	// 并且真的向 app-server 发了 thread/delete（带正确的 threadId）。
	logged, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(logged), "thread/delete thread-abc") {
		t.Fatalf("应调用 thread/delete thread-abc，实际日志: %q", string(logged))
	}
}

// 没有 threadId 的草稿（从没发过消息）删掉时不发 thread/delete，也不报错。
func TestDeleteDraftConversationSkipsThreadDelete(t *testing.T) {
	s, logPath := startFakeCodexServer(t)

	d := s.deps.Conversations.CreateDraft("草稿", conversation.Record{Cwd: t.TempDir()})
	rec := doReq(t, s, http.MethodDelete, "/api/conversation/"+d.ID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("删除草稿失败: %d %s", rec.Code, rec.Body.String())
	}
	logged, _ := os.ReadFile(logPath)
	if strings.Contains(string(logged), "thread/delete") {
		t.Fatalf("草稿没有 thread，不该调 thread/delete: %q", string(logged))
	}
}

// 删除一个不存在的会话仍回 404（别把 404 吞掉）。
func TestDeleteUnknownConversationIs404(t *testing.T) {
	s := newTestServer(t)
	rec := doReq(t, s, http.MethodDelete, "/api/conversation/nope", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的会话应 404，实际 %d", rec.Code)
	}
}

// thread/delete 失败（例如没跑过 turn 的 thread 报 no rollout found）不能挡住本地记录删除：
// 后端容忍这个错误，本地映射表照删。
func TestDeleteConversationToleratesThreadDeleteError(t *testing.T) {
	s := newTestServer(t)
	// rpcOverride 模拟 codex 的 -32600 no rollout found。
	s.rpcOverride = func(method string, params any) (json.RawMessage, error) {
		if method == "thread/delete" {
			return nil, &errRPC{msg: "no rollout found for thread id"}
		}
		return json.RawMessage(`{}`), nil
	}
	d := s.deps.Conversations.CreateDraft("没跑过的会话", conversation.Record{Cwd: t.TempDir()})
	if err := s.deps.Conversations.BindThread(d.ID, "thread-no-rollout"); err != nil {
		t.Fatal(err)
	}

	rec := doReq(t, s, http.MethodDelete, "/api/conversation/"+d.ID, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("thread/delete 失败时也应删本地记录: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := s.deps.Conversations.Get(d.ID); ok {
		t.Fatal("本地会话记录应已删除")
	}
}

// errRPC 是测试用的 RPC 错误（与 appserver.RPCError 形状一致）。
type errRPC struct{ msg string }

func (e *errRPC) Error() string { return "codex rpc error -32600: " + e.msg }
