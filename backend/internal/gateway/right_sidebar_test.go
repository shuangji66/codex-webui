package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"codexwebui/backend/internal/settings"
	"codexwebui/backend/internal/terminal"
	"codexwebui/backend/internal/workspace"
)

func newRightServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	st, err := settings.Open(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	ws, err := workspace.Open(filepath.Join(dir, "workspaces.json"), "")
	if err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := ws.Add(work); err != nil {
		t.Fatal(err)
	}
	if err := st.Update(func(cfg *settings.Settings) { cfg.AllowedRoots = []string{work} }); err != nil {
		t.Fatal(err)
	}
	s := New(Deps{
		Settings:   st,
		Workspaces: ws,
		Terminals:  terminal.NewManager(terminal.Options{}),
	})
	t.Cleanup(func() { s.deps.Terminals.CloseAll() })
	return s, work
}

func TestFsTreeFileWriteRoundTrip(t *testing.T) {
	s, work := newRightServer(t)
	if err := os.WriteFile(filepath.Join(work, "a.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	get := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec
	}
	rec := get("/api/fs/tree?cwd=" + work)
	if rec.Code != http.StatusOK {
		t.Fatalf("tree 失败: %d %s", rec.Code, rec.Body.String())
	}
	var listing struct {
		Path    string `json:"path"`
		Entries []struct {
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 1 || listing.Entries[0].Name != "a.txt" {
		t.Fatalf("目录内容不对: %+v", listing)
	}

	rec = get("/api/fs/file?cwd=" + work + "&path=a.txt")
	if rec.Code != http.StatusOK {
		t.Fatalf("file 失败: %d %s", rec.Code, rec.Body.String())
	}
	var file struct {
		Content string `json:"content"`
		MtimeMs int64  `json:"mtime_ms"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &file); err != nil {
		t.Fatal(err)
	}
	if file.Content != "hello" || file.MtimeMs <= 0 {
		t.Fatalf("预览不对: %+v", file)
	}

	// 写回。
	body, _ := json.Marshal(map[string]any{
		"cwd":               work,
		"path":              "a.txt",
		"content":           "hello world",
		"expected_mtime_ms": file.MtimeMs,
	})
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/write", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("write 失败: %d %s", rec.Code, rec.Body.String())
	}
	// 旧 mtime 再写 → 409。
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/fs/write", bytes.NewReader(body)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("旧 mtime 应 409，实际 %d", rec.Code)
	}
	// 越界路径 → 403。
	rec = get("/api/fs/file?cwd=" + work + "&path=../escape.txt")
	if rec.Code != http.StatusForbidden && rec.Code != http.StatusBadRequest {
		t.Fatalf("越界应拒绝，实际 %d", rec.Code)
	}
	// 未授权 cwd → 403。
	other := t.TempDir()
	rec = get("/api/fs/tree?cwd=" + other)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d %s", rec.Code, rec.Body.String())
	}
}

func TestGitStatusAndActions(t *testing.T) {
	s, work := newRightServer(t)
	if _, err := os.Stat(filepath.Join(work, ".git")); err == nil {
		t.Skip("工作目录意外是 git 仓库")
	}
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/status?cwd="+work, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status 失败: %d %s", rec.Code, rec.Body.String())
	}
	var st struct {
		IsRepo bool `json:"is_repo"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.IsRepo {
		t.Fatal("非仓库目录应 is_repo=false")
	}

	// 授权范围外的 cwd 拒绝。
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/git/status?cwd="+t.TempDir(), nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权目录应 403，实际 %d", rec.Code)
	}
}

func TestTerminalCreateListDelete(t *testing.T) {
	s, work := newRightServer(t)
	body, _ := json.Marshal(map[string]any{"cwd": work, "cols": 80, "rows": 24, "title": "t"})
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/terminals", bytes.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("创建终端失败: %d %s", rec.Code, rec.Body.String())
	}
	var info struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	if info.ID == "" {
		t.Fatal("未返回终端 id")
	}

	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/terminals?cwd="+work, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败: %d", rec.Code)
	}
	var list []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != info.ID {
		t.Fatalf("终端列表不对: %+v", list)
	}

	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/terminal/slots", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("slots 失败: %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/terminals/"+info.ID, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("删除终端失败: %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/terminals/"+info.ID, nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("删除后应 404，实际 %d", rec.Code)
	}
}
