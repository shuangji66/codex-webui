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
