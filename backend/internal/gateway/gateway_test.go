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
	"codexwebui/backend/internal/workspace"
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
	return New(Deps{
		Settings:      st,
		Guard:         authz.New(),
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
		bytes.NewBufferString(`{"selected":{"provider":"gw","model":"gpt-test","effort":"high"},"defaultSandbox":"read-only"}`))
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST settings 失败: %d %s", rec.Code, rec.Body.String())
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/settings", nil)
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, req2)
	var st settings.Public
	if err := json.Unmarshal(rec2.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.Selected.Provider != "gw" || st.Selected.Model != "gpt-test" || st.Selected.Effort != "high" {
		t.Fatalf("selected 未持久化: %+v", st.Selected)
	}
	if st.DefaultSandbox != "read-only" {
		t.Fatalf("权限设置未持久化: %+v", st)
	}
	// 其它字段（局部更新没带的）不能被抹掉。
	if st.TCPPort != settings.DefaultTCPPort {
		t.Fatalf("局部更新把 TCPPort 抹成了 %d", st.TCPPort)
	}
}

func TestAuthRequiredBlocksUnauthenticated(t *testing.T) {
	s := newTestServer(t)
	// 开启端口访问（需要密码）：先在设置里存密码 + 打开开关。
	pw := "pw123456"
	if _, err := s.deps.Settings.Apply(settings.Patch{
		TCPEnabled:  boolPtr(true),
		TCPPassword: &pw,
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.CloseTCP)
	// 直接按 TCP 通道打请求：没带 token → 401。
	h := s.ChannelHandler(ChannelTCP, "")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/threads", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录应 401，实际 %d", rec.Code)
	}

	// 登录拿 token。
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, httptest.NewRequest(http.MethodPost, "/api/auth/login",
		bytes.NewBufferString(`{"password":"pw123456"}`)))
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
	h.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("带 token 应通过: %d", rec3.Code)
	}

	// unix 通道不受访问密码约束。
	rec4 := httptest.NewRecorder()
	s.ChannelHandler(ChannelUnix, "").ServeHTTP(rec4, httptest.NewRequest(http.MethodGet, "/api/settings", nil))
	if rec4.Code != http.StatusOK {
		t.Fatalf("unix 通道应免密: %d", rec4.Code)
	}
}

func boolPtr(b bool) *bool { return &b }

// 会话的置顶 / 归档与工作区排序接口：改完要能立刻在列表里读回来。
func TestConversationPinArchiveAndWorkspaceOrder(t *testing.T) {
	s := newTestServer(t)
	dir := t.TempDir()
	ws1, ws2 := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	for _, p := range []string{ws1, ws2} {
		if err := os.Mkdir(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	ws, err := workspace.Open(filepath.Join(dir, "workspaces.json"), ws1)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ws.Add(ws2); err != nil {
		t.Fatal(err)
	}
	s.deps.Workspaces = ws

	d := s.deps.Conversations.CreateDraft("标题", conversation.Record{Cwd: ws1})
	post := func(path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, path, bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		return rec
	}

	if rec := post("/api/conversation/"+d.ID+"/pin", `{"pinned":true}`); rec.Code != http.StatusOK {
		t.Fatalf("pin 失败: %d %s", rec.Code, rec.Body.String())
	}
	if rec := post("/api/conversation/"+d.ID+"/archive", `{"archived":true}`); rec.Code != http.StatusOK {
		t.Fatalf("archive 失败: %d %s", rec.Code, rec.Body.String())
	}
	got, _ := s.deps.Conversations.Get(d.ID)
	if !got.Pinned || !got.Archived {
		t.Fatalf("标记没生效: %+v", got)
	}

	if rec := post("/api/workspaces/order", `{"paths":["`+ws2+`","`+ws1+`"]}`); rec.Code != http.StatusOK {
		t.Fatalf("order 失败: %d %s", rec.Code, rec.Body.String())
	}
	if paths := ws.Paths(); len(paths) != 2 || paths[0] != ws2 {
		t.Fatalf("工作区顺序没变: %v", paths)
	}
}

// 审批回包：前端把 codex 的数字 requestId（实测是 0）原样回传时，请求体必须能解码。
// 以前 requestId 是 string 字段，数字一来就解码失败 → 400「请求体非法」。
func TestDecodeResolveRequestAcceptsNumericRequestID(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/thread/t-1/resolve",
		bytes.NewBufferString(`{"requestId":0,"result":{"decision":"accept"}}`))
	body, err := decodeResolveRequest(req)
	if err != nil {
		t.Fatalf("数字 requestId 不该解码失败: %v", err)
	}
	if body.RequestID != "0" {
		t.Fatalf("requestId 应归一成 %q，实际 %q", "0", body.RequestID)
	}
	if string(body.Result) != `{"decision":"accept"}` {
		t.Fatalf("result 透传不对: %s", body.Result)
	}
}

// 字符串 requestId 仍然可用（向后兼容），且带引号的 JSON 字符串与裸串归一成同一个键。
func TestDecodeResolveRequestAcceptsStringRequestID(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/api/thread/t-2/resolve",
		bytes.NewBufferString(`{"requestId":"abc","result":{"decision":"accept"}}`))
	body, err := decodeResolveRequest(req)
	if err != nil {
		t.Fatalf("字符串 requestId 不该解码失败: %v", err)
	}
	if body.RequestID != "abc" {
		t.Fatalf("requestId 不对: %q", body.RequestID)
	}

	wsBody, err := decodeResolveRequestJSON(json.RawMessage(`{"requestId":7,"result":{"decision":"decline"}}`))
	if err != nil || wsBody.RequestID != "7" {
		t.Fatalf("WS 入口也应接受数字 requestId: %+v err=%v", wsBody, err)
	}
}
