package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// resolvePermission：有 key 按 key 展开；没 key 按三维反推；都认不出回落默认档。
// 返回值永远三维齐全（空串发给 codex 会被当枚举值报错）。
func TestResolvePermission(t *testing.T) {
	// 按 key
	p := resolvePermission("auto", "", "", "")
	if p.Key != "auto" || p.Sandbox != "workspace-write" || p.ApprovalPolicy != "on-request" || p.ApprovalsReviewer != "auto_review" {
		t.Fatalf("auto 档展开不对: %+v", p)
	}
	// key 优先于三维（用户选的就是档位）
	p = resolvePermission("read-only", "danger-full-access", "never", "user")
	if p.Key != "read-only" || p.Sandbox != "read-only" {
		t.Fatalf("key 应优先: %+v", p)
	}
	// 没 key：按三维反推
	p = resolvePermission("", "workspace-write", "on-request", "auto_review")
	if p.Key != "auto" {
		t.Fatalf("三维应反推成 auto，实际 %q", p.Key)
	}
	// 都没有 → 默认档
	p = resolvePermission("", "", "", "")
	if p.Key != "workspace-write" || p.Sandbox != "workspace-write" || p.ApprovalPolicy != "on-request" || p.ApprovalsReviewer != "user" {
		t.Fatalf("默认档不对: %+v", p)
	}
	// 认不出的 key + 对不上的三维 → 默认档
	p = resolvePermission("bogus", "read-only", "never", "user")
	if p.Key != "workspace-write" {
		t.Fatalf("认不出应回落默认档: %+v", p)
	}
}

// 新建草稿会话：传 permissionPreset 时三维由它展开并落进会话记录。
func TestCreateConversationWithPermissionPreset(t *testing.T) {
	s := newTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/conversations", `{"title":"t","permissionPreset":"auto"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("新建失败: %d %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Data struct {
			PermissionPreset  string `json:"permissionPreset"`
			Sandbox           string `json:"sandbox"`
			ApprovalPolicy    string `json:"approvalPolicy"`
			ApprovalsReviewer string `json:"approvalsReviewer"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Data.PermissionPreset != "auto" {
		t.Fatalf("档位没存上: %+v", resp.Data)
	}
	if resp.Data.Sandbox != "workspace-write" || resp.Data.ApprovalPolicy != "on-request" || resp.Data.ApprovalsReviewer != "auto_review" {
		t.Fatalf("三维没展开对: %+v", resp.Data)
	}
}

// 改会话权限档位：按 key 展开成三维；未知档位 400。
func TestUpdateConversationPermissionPreset(t *testing.T) {
	s := newTestServer(t)
	rec := doReq(t, s, http.MethodPost, "/api/conversations", `{"title":"t"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("新建失败: %d", rec.Code)
	}
	var created struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	id := created.Data.ID

	req := httptest.NewRequest(http.MethodPost, "/api/conversation/"+id+"/settings",
		bytes.NewBufferString(`{"permissionPreset":"danger-full-access"}`))
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, req)
	if rec2.Code != http.StatusOK {
		t.Fatalf("改档失败: %d %s", rec2.Code, rec2.Body.String())
	}
	var updated struct {
		Data struct {
			PermissionPreset  string `json:"permissionPreset"`
			Sandbox           string `json:"sandbox"`
			ApprovalPolicy    string `json:"approvalPolicy"`
			ApprovalsReviewer string `json:"approvalsReviewer"`
		} `json:"data"`
	}
	_ = json.Unmarshal(rec2.Body.Bytes(), &updated)
	if updated.Data.Sandbox != "danger-full-access" || updated.Data.ApprovalPolicy != "never" || updated.Data.ApprovalsReviewer != "user" {
		t.Fatalf("完全权限档三维不对: %+v", updated.Data)
	}

	// 未知档位：400，且原值不变。
	req3 := httptest.NewRequest(http.MethodPost, "/api/conversation/"+id+"/settings",
		bytes.NewBufferString(`{"permissionPreset":"bogus"}`))
	rec3 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusBadRequest {
		t.Fatalf("未知档位应 400，实际 %d", rec3.Code)
	}
}
