package manager

import (
	"encoding/json"
	"errors"
	"testing"

	"codexwebui/backend/internal/thread"
)

var errFake = errors.New("fake rpc error")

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

// resume 后重放的 tokenUsage 通知可能比 ensureThread 早到（读循环 goroutine 与
// 调用方 goroutine 的竞态）：先暂存，建好 thread 后回填，不能丢。
func TestEarlyTokenUsageNotificationIsReplayed(t *testing.T) {
	m := New(Options{})
	raw := json.RawMessage(`{
		"threadId":"t-early","turnId":"turn1",
		"tokenUsage":{
			"total":{"totalTokens":3150,"inputTokens":3000,"cachedInputTokens":2300,"outputTokens":150},
			"last":{"totalTokens":2100,"inputTokens":2000,"cachedInputTokens":1500,"outputTokens":100},
			"modelContextWindow":258400
		}
	}`)
	// thread 还没建出来：OnNotification 先到。
	m.OnNotification("thread/tokenUsage/updated", raw)

	th := m.ensureThread("t-early")
	if th == nil {
		t.Fatal("thread 应创建成功")
	}
	usage := th.TokenUsage()
	if usage == nil {
		t.Fatal("早到的 tokenUsage 应在 ensureThread 时回填")
	}
	if usage.ContextTokens != 2000 {
		t.Fatalf("contextTokens = %d, want 2000", usage.ContextTokens)
	}
	if usage.ModelContextWindow == nil || *usage.ModelContextWindow != 258400 {
		t.Fatalf("modelContextWindow = %v", usage.ModelContextWindow)
	}
	// 回填后暂存应清空（不会重复应用）。
	m.mu.Lock()
	_, still := m.earlyUsage["t-early"]
	m.mu.Unlock()
	if still {
		t.Fatal("回填后暂存条目应删除")
	}
}

// LoadHistory 要按 nextCursor 翻页拉完：底栏「N 轮」是 turns.length，只拉第一页
// 会让超过 200 轮的会话永远显示 200。
func TestFetchAllTurnsPaginates(t *testing.T) {
	pages := []string{
		`{"data":[{"id":"t1"},{"id":"t2"}],"nextCursor":"c1"}`,
		`{"data":[{"id":"t3"}],"nextCursor":"c2"}`,
		`{"data":[{"id":"t4"}],"nextCursor":null}`,
	}
	calls := 0
	call := func(method string, params any) (json.RawMessage, error) {
		if method != "thread/turns/list" {
			t.Fatalf("意外的方法: %s", method)
		}
		m := params.(map[string]any)
		if calls == 0 {
			if _, ok := m["cursor"]; ok {
				t.Fatal("第一页不应带 cursor")
			}
		} else if m["cursor"] != "c1" && m["cursor"] != "c2" {
			t.Fatalf("cursor 传递不对: %v", m["cursor"])
		}
		out := json.RawMessage(pages[calls])
		calls++
		return out, nil
	}
	all, err := fetchAllTurns(call, "tid")
	if err != nil {
		t.Fatal(err)
	}
	if calls != 3 {
		t.Fatalf("应翻 3 页，实际 %d", calls)
	}
	if len(all) != 4 {
		t.Fatalf("应拿到 4 个 turn，实际 %d", len(all))
	}
}

// 后续页失败时保留已拿到的，不丢整份历史；第一页失败才报错。
func TestFetchAllTurnsPartialFailure(t *testing.T) {
	calls := 0
	call := func(string, any) (json.RawMessage, error) {
		calls++
		if calls == 1 {
			return json.RawMessage(`{"data":[{"id":"t1"}],"nextCursor":"c1"}`), nil
		}
		return nil, errFake
	}
	all, err := fetchAllTurns(call, "tid")
	if err != nil {
		t.Fatalf("后续页失败不应报错: %v", err)
	}
	if len(all) != 1 {
		t.Fatalf("应保留第一页的 1 个 turn，实际 %d", len(all))
	}
}
