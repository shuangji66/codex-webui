package manager

import (
	"encoding/json"
	"testing"

	"codexwebui/backend/internal/thread"
)

// TestSandboxPolicyMapping 验证 SandboxPolicy 的 type 到 SandboxMode 的映射（前后端一致口径）。
func TestSandboxPolicyMapping(t *testing.T) {
	cases := map[string]string{
		"workspaceWrite":   "workspace-write",
		"dangerFullAccess": "danger-full-access",
		"readOnly":         "read-only",
	}
	for in, want := range cases {
		th := thread.New("t1", nil, nil)
		th.ApplyStartResponse(json.RawMessage(`{"sandbox":{"type":"`+in+`"}}`), false)
		if got := th.Meta().Sandbox; got != want {
			t.Fatalf("sandbox %s → %q，期望 %q", in, got, want)
		}
	}
}

func TestNonEmptyAnyFiltersEmptyString(t *testing.T) {
	if nonEmptyAny("") || nonEmptyAny("   ") || nonEmptyAny(nil) {
		t.Fatal("空字符串和 nil 都应视为未设置")
	}
	if !nonEmptyAny("on-request") {
		t.Fatal("合法策略应通过")
	}
}

// 子代理的审批请求：manager 靠「子代理 → 父 thread」归属表转给父 thread 挂起。
// 没这张表的话 OnRequest 会回 -32601，审批直接被拒（codex 干等）。
func TestOnRequestRoutesSubagentApprovalToParent(t *testing.T) {
	em := &fakeEmitter{}
	_ = em
	m := New(Options{})
	parent := m.ensureThread("parent-1")
	if parent == nil {
		t.Fatal("父 thread 应创建成功")
	}
	// 父 thread 的 item 里出现子代理 id → 登记归属。
	parent.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"parent-1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"i1","type":"collabAgentToolCall","tool":"spawnAgent",
			"senderThreadId":"parent-1","receiverThreadIds":["child-1"],
			"status":"inProgress","agentsStates":{}}
	}`))

	m.OnRequest(
		json.RawMessage(`11`),
		"item/commandExecution/requestApproval",
		json.RawMessage(`{"threadId":"child-1","turnId":"turn-c","itemId":"i-1","command":"ls"}`),
	)
	pend := parent.Pending()
	if len(pend) != 1 {
		t.Fatalf("子代理审批应挂到父 thread 上，实际 %d 条", len(pend))
	}
	if !pend[0].FromSubagent || pend[0].AgentThreadID != "child-1" {
		t.Fatalf("应标记来自子代理: %+v", pend[0])
	}

	// 完全不认识的 thread：仍然不挂起（回到原来的行为——没有 client 时不回错误）。
	m.OnRequest(
		json.RawMessage(`12`),
		"item/commandExecution/requestApproval",
		json.RawMessage(`{"threadId":"nobody","turnId":"t","itemId":"i"}`),
	)
	if len(parent.Pending()) != 1 {
		t.Fatalf("不认识的 thread 不该挂到父 thread 上: %+v", parent.Pending())
	}

	// 父 thread 退订后，归属表一起清掉（不会指向空对象）。
	m.forgetThread("parent-1")
	if _, ok := m.subagents["child-1"]; ok {
		t.Fatal("父 thread 退订后子代理归属应清掉")
	}
}

// fakeEmitter 是 manager 测试用的空广播器。
type fakeEmitter struct{}

func (fakeEmitter) Emit(string, string, any) {}
