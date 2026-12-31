package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/settings"
)

func newTestServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	st, err := settings.Open(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	convs, err := conversation.Open(filepath.Join(dir, "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	g, err := authz.NewGuard("", "")
	if err != nil {
		t.Fatal(err)
	}
	return New(Deps{
		Settings:      st,
		Guard:         g,
		Manager:       manager.New(manager.Options{}),
		Conversations: convs,
	})
}

func TestFencePathBlocksOutsideAllowedRoots(t *testing.T) {
	s := newTestServer(t)
	root := t.TempDir()
	outside := t.TempDir()
	// 软链接指向外部目录——必须被 EvalSymlinks 拦下来。
	link := filepath.Join(root, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if err := s.Settings_UpdateAllowedRoots([]string{root}); err != nil {
		t.Fatal(err)
	}

	if _, err := s.fencePath(filepath.Join(root, "a.txt")); err != nil {
		t.Fatalf("授权目录内应放行: %v", err)
	}
	if _, err := s.fencePath(outside); err == nil {
		t.Fatal("授权目录外应拒绝")
	}
	if _, err := s.fencePath(link); err == nil {
		t.Fatal("通过软链接越界应拒绝")
	}
}

// Settings_UpdateAllowedRoots 是测试辅助：直接写 settings。
func (s *Server) Settings_UpdateAllowedRoots(roots []string) error {
	return s.deps.Settings.Update(func(st *settings.Settings) { st.AllowedRoots = roots })
}

func TestCreateDraftConversationIsLocalOnly(t *testing.T) {
	s := newTestServer(t)
	body := bytes.NewBufferString(`{"title":"测试对话","cwd":"` + t.TempDir() + `","sandbox":"read-only","approvalPolicy":"on-request"}`)
	req := httptest.NewRequest(http.MethodPost, "/api/conversations", body)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("状态码不对: %d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Data conversation.Record `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Data.ID == "" || resp.Data.ThreadID != "" {
		t.Fatalf("草稿不该有 threadId: %+v", resp.Data)
	}
	if resp.Data.Sandbox != "read-only" || resp.Data.ApprovalPolicy != "on-request" {
		t.Fatalf("权限设置没存上: %+v", resp.Data)
	}
}

func TestSettingsGetAndPost(t *testing.T) {
	s := newTestServer(t)
	req := httptest.NewRequest(http.MethodPost, "/api/settings",
		bytes.NewBufferString(`{"defaultModel":"gpt-test","defaultSandbox":"read-only"}`))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST settings 失败: %d %s", rec.Code, rec.Body.String())
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, req2)
	var st settings.Settings
	if err := json.Unmarshal(rec2.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.DefaultModel != "gpt-test" || st.DefaultSandbox != "read-only" {
		t.Fatalf("设置未持久化: %+v", st)
	}
}

func TestAuthRequiredBlocksUnauthenticated(t *testing.T) {
	dir := t.TempDir()
	hash, salt, err := authz.HashPassword("pw123")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "settings.json"),
		[]byte(`{"accessPasswordHash":"`+hash+`","accessPasswordSalt":"`+salt+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	st, _ := settings.Open(filepath.Join(dir, "settings.json"))
	g, _ := authz.NewGuard(hash, salt)
	s := New(Deps{Settings: st, Guard: g, Manager: manager.New(manager.Options{})})

	// 没带 token：401。
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/threads", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录应 401，实际 %d", rec.Code)
	}

	// 登录拿 token。
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, httptest.NewRequest(http.MethodPost, "/api/auth/login",
		bytes.NewBufferString(`{"password":"pw123"}`)))
	if rec2.Code != http.StatusOK {
		t.Fatalf("登录应成功: %d %s", rec2.Code, rec2.Body.String())
	}
	var loginResp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(rec2.Body.Bytes(), &loginResp)
	if loginResp.Token == "" {
		t.Fatal("登录未返回 token")
	}

	// 带 token：放行。
	req3 := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	req3.Header.Set("Authorization", "Bearer "+loginResp.Token)
	rec3 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("带 token 应通过: %d", rec3.Code)
	}
}
