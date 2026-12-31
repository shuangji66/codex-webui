package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
)

// fakeCodexAccount 是内存版 app-server 的 account/* 行为（对齐 0.180.0 实测）：
//   - 未登录：account=null, requiresOpenaiAuth=true；
//   - account/login/start{type:apiKey} → account={"type":"apiKey"}；
//   - account/login/start{type:chatgptDeviceCode} → 返回 loginId/verificationUrl/userCode；
//   - account/logout → account=null（params 必须存在，缺了 codex 报 missing field params）。
type fakeCodexAccount struct {
	mu      sync.Mutex
	account map[string]any
	loginID string
	calls   []string
}

func (f *fakeCodexAccount) call(method string, params any) (json.RawMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, method)
	p, _ := params.(map[string]any)
	switch method {
	case "account/read":
		return mustJSON(map[string]any{
			"account": f.account, "userId": nil, "requiresOpenaiAuth": true,
		}), nil
	case "account/login/start":
		switch p["type"] {
		case "apiKey":
			f.account = map[string]any{"type": "apiKey"}
			return mustJSON(map[string]any{"type": "apiKey"}), nil
		case "chatgptDeviceCode":
			f.loginID = "login-1"
			return mustJSON(map[string]any{
				"type": "chatgptDeviceCode", "loginId": "login-1",
				"verificationUrl": "https://auth.openai.com/codex/device", "userCode": "ABCD-1234",
			}), nil
		}
		return nil, fmt.Errorf("unexpected login type: %v", p["type"])
	case "account/login/cancel":
		if p["loginId"] == "" {
			return nil, fmt.Errorf("loginId 不能为空")
		}
		f.loginID = ""
		return mustJSON(map[string]any{"status": "canceled"}), nil
	case "account/logout":
		if params == nil {
			return nil, fmt.Errorf("Invalid request: missing field `params`")
		}
		f.account = nil
		return mustJSON(map[string]any{}), nil
	}
	return nil, fmt.Errorf("unexpected method: %s", method)
}

func TestCodexLoginStatusReportsAccountInfo(t *testing.T) {
	s := newTestServer(t)
	fake := &fakeCodexAccount{}
	s.rpcOverride = fake.call

	// 未登录。
	rec := doReq(t, s, http.MethodGet, "/api/codex/login-status", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码不对: %d %s", rec.Code, rec.Body.String())
	}
	var st struct {
		LoggedIn           bool   `json:"loggedIn"`
		RequiresOpenaiAuth bool   `json:"requiresOpenaiAuth"`
		AccountType        string `json:"accountType"`
		Email              string `json:"email"`
		PlanType           string `json:"planType"`
		WorkspaceName      string `json:"workspaceName"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.LoggedIn || !st.RequiresOpenaiAuth || st.AccountType != "" {
		t.Fatalf("未登录状态不对: %+v", st)
	}

	// ChatGPT 账号登录：带邮箱、方案与工作区名。
	fake.account = map[string]any{
		"type": "chatgpt", "email": "a@b.com", "planType": "plus", "workspaceName": "个人",
	}
	rec = doReq(t, s, http.MethodGet, "/api/codex/login-status", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if !st.LoggedIn || st.AccountType != "chatgpt" || st.Email != "a@b.com" ||
		st.PlanType != "plus" || st.WorkspaceName != "个人" {
		t.Fatalf("ChatGPT 账号信息不对: %+v", st)
	}
}

func TestCodexLoginKeyStartsAppServerLogin(t *testing.T) {
	s := newTestServer(t)
	fake := &fakeCodexAccount{}
	s.rpcOverride = fake.call

	rec := doReq(t, s, http.MethodPost, "/api/codex/login-key", `{"apiKey":"sk-abc"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("登录失败: %d %s", rec.Code, rec.Body.String())
	}
	if len(fake.calls) == 0 || fake.calls[0] != "account/login/start" {
		t.Fatalf("应走 account/login/start，实际 %v", fake.calls)
	}
	rec = doReq(t, s, http.MethodGet, "/api/codex/login-status", "")
	if !strings.Contains(rec.Body.String(), `"accountType":"apiKey"`) {
		t.Fatalf("登录后状态不对: %s", rec.Body.String())
	}

	// 空 key 必须 400，不能把空字符串发给 app-server。
	rec = doReq(t, s, http.MethodPost, "/api/codex/login-key", `{"apiKey":"  "}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("空 apiKey 应 400，实际 %d", rec.Code)
	}
}

func TestCodexLoginDeviceCodeAndCancel(t *testing.T) {
	s := newTestServer(t)
	fake := &fakeCodexAccount{}
	s.rpcOverride = fake.call

	rec := doReq(t, s, http.MethodPost, "/api/codex/login-device", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("设备码登录失败: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		LoginID         string `json:"loginId"`
		VerificationURL string `json:"verificationUrl"`
		UserCode        string `json:"userCode"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if out.LoginID != "login-1" || out.UserCode != "ABCD-1234" || out.VerificationURL == "" {
		t.Fatalf("设备码信息不对: %+v", out)
	}

	rec = doReq(t, s, http.MethodPost, "/api/codex/login-cancel", `{"loginId":"login-1"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("取消登录失败: %d %s", rec.Code, rec.Body.String())
	}
	// 缺 loginId 必须 400。
	rec = doReq(t, s, http.MethodPost, "/api/codex/login-cancel", `{}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 loginId 应 400，实际 %d", rec.Code)
	}
}

func TestCodexLogoutClearsAccount(t *testing.T) {
	s := newTestServer(t)
	fake := &fakeCodexAccount{account: map[string]any{"type": "apiKey"}}
	s.rpcOverride = fake.call

	rec := doReq(t, s, http.MethodPost, "/api/codex/logout", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("退出登录失败: %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, s, http.MethodGet, "/api/codex/login-status", "")
	if !strings.Contains(rec.Body.String(), `"loggedIn":false`) {
		t.Fatalf("退出后应未登录: %s", rec.Body.String())
	}
}

func TestCodexLoginStatusWithoutAppServerIs503(t *testing.T) {
	s := newTestServer(t)
	rec := doReq(t, s, http.MethodGet, "/api/codex/login-status", "")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("app-server 未启动应 503，实际 %d %s", rec.Code, rec.Body.String())
	}
}
