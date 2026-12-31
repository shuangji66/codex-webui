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
	"codexwebui/backend/internal/codexbin"
	"codexwebui/backend/internal/fsapi"
	"codexwebui/backend/internal/settings"
	"codexwebui/backend/internal/workspace"
)

type fakeDirAuth struct {
	dirs    []string
	removed []string
}

func (f *fakeDirAuth) List(uid int) ([]string, error) {
	if f.dirs == nil {
		return []string{}, nil
	}
	return f.dirs, nil
}

func (f *fakeDirAuth) Remove(uid int, p string) error {
	f.removed = append(f.removed, p)
	out := []string{}
	for _, d := range f.dirs {
		if d != p {
			out = append(out, d)
		}
	}
	f.dirs = out
	return nil
}

func newChannelServer(t *testing.T, da DirAuth) *Server {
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
	return New(Deps{
		Settings:      st,
		Guard:         authz.New(),
		Workspaces:    ws,
		DirAuth:       da,
		DirsProtected: ProtectedDirs(dir, dir),
	})
}

func TestTCPChannelRejectsSpoofedTrimUID(t *testing.T) {
	da := &fakeDirAuth{dirs: []string{"/vol1/a"}}
	s := newChannelServer(t, da)
	h := s.ChannelHandler(ChannelTCP, "")

	req := httptest.NewRequest(http.MethodGet, "/api/dirs", nil)
	req.Header.Set("X-Trim-Userid", "1000") // TCP 上伪造的头
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	var p dirsPayload
	_ = json.Unmarshal(rec.Body.Bytes(), &p)
	if len(p.Dirs) != 0 || p.Error == "" {
		t.Fatalf("TCP 通道必须拒收伪造 X-Trim-Userid，实际: %+v", p)
	}
}

func TestUnixChannelAcceptsGatewayUID(t *testing.T) {
	da := &fakeDirAuth{dirs: []string{"/vol1/a", "/vol1/b"}}
	s := newChannelServer(t, da)
	h := s.ChannelHandler(ChannelUnix, "/app/CodexWebUI")

	req := httptest.NewRequest(http.MethodGet, "/app/CodexWebUI/api/dirs", nil)
	req.Header.Set("X-Trim-Userid", "1000")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	var p dirsPayload
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatal(err)
	}
	if len(p.Dirs) != 2 || p.UID != 1000 {
		t.Fatalf("unix 通道应返回授权目录: %+v", p)
	}
}

func TestRemoveDirRejectsProtectedAndAllowsNormal(t *testing.T) {
	da := &fakeDirAuth{dirs: []string{"/vol1/normal", "/vol1/protected"}}
	s := newChannelServer(t, da)
	s.deps.DirsProtected = []string{"/vol1/protected"}
	h := s.ChannelHandler(ChannelUnix, "")

	// 撤销受保护目录：拒绝（400）。
	req := httptest.NewRequest(http.MethodPost, "/api/dirs/remove", bytes.NewBufferString(`{"path":"/vol1/protected"}`))
	req.Header.Set("X-Trim-Userid", "1000")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("撤销受保护目录应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 撤销普通目录：成功，并返回最新列表。
	req2 := httptest.NewRequest(http.MethodPost, "/api/dirs/remove", bytes.NewBufferString(`{"path":"/vol1/normal"}`))
	req2.Header.Set("X-Trim-Userid", "1000")
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("撤销普通目录应 200，实际 %d: %s", rec2.Code, rec2.Body.String())
	}
	if len(da.removed) != 1 || da.removed[0] != "/vol1/normal" {
		t.Fatalf("Remove 调用不对: %v", da.removed)
	}
}

func TestProtectedConflictAncestorAndRoot(t *testing.T) {
	s := &Server{deps: Deps{DirsProtected: []string{"/vol1/@appcenter/CodexWebUI"}}}
	if _, ok := s.protectedConflict("/"); !ok {
		t.Fatal("撤销根目录必须被拒")
	}
	if _, ok := s.protectedConflict("/vol1/@appcenter"); !ok {
		t.Fatal("撤销父目录必须被拒")
	}
	if _, ok := s.protectedConflict("/vol1/other"); ok {
		t.Fatal("无关目录不应被拒")
	}
}

func TestFSMkdirRejectsNestedOrTraversalName(t *testing.T) {
	s := newTestServer(t)
	for _, bad := range []string{"a/b", "..", ".", "", "a\\b"} {
		payload, _ := json.Marshal(map[string]string{"parent": "/tmp", "name": bad})
		req := httptest.NewRequest(http.MethodPost, "/api/fs/mkdir", bytes.NewBuffer(payload))
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		if rec.Code == http.StatusOK {
			t.Fatalf("非法目录名 %q 应被拒", bad)
		}
	}
}

func TestBarePrefixDoesNotRedirect(t *testing.T) {
	s := newTestServer(t)
	h := s.ChannelHandler(ChannelUnix, "/app/CodexWebUI")
	req := httptest.NewRequest(http.MethodGet, "/app/CodexWebUI?token=xyz", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	// 必须 200（index.html 或 API），绝不能 301 丢 query。
	if rec.Code == http.StatusMovedPermanently || rec.Code == http.StatusFound {
		t.Fatalf("裸前缀不能 301/302: %d %s", rec.Code, rec.Header().Get("Location"))
	}
}

func TestCodexStatusEndpoint(t *testing.T) {
	cm, err := codexbin.Open(filepath.Join(t.TempDir(), "versions"))
	if err != nil {
		t.Fatal(err)
	}
	s := newChannelServer(t, nil)
	s.deps.CodexBin = cm
	s.deps.CodexBinary = func() string { return "codex" }

	req := httptest.NewRequest(http.MethodGet, "/api/codex/status", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("codex/status 应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var st codexbin.Status
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st.Installed == nil {
		t.Fatal("installed 应是空数组而非 null")
	}
}

func TestFSBrowseListsDirsAndHonorsHidden(t *testing.T) {
	s := newTestServer(t)
	root := t.TempDir()
	for _, d := range []string{"proj", ".git"} {
		if err := os.Mkdir(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "a.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/fs/browse?path="+root, nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("browse 应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var res fsapi.BrowseResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res.Path != filepath.Clean(root) || res.Parent != filepath.Dir(filepath.Clean(root)) {
		t.Fatalf("path/parent 不对: %+v", res)
	}
	if len(res.Entries) != 1 || res.Entries[0].Name != "proj" {
		t.Fatalf("应只列非隐藏子目录，实际 %+v", res.Entries)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/fs/browse?path="+root+"&hidden=1", nil)
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, req2)
	var res2 fsapi.BrowseResult
	if err := json.Unmarshal(rec2.Body.Bytes(), &res2); err != nil {
		t.Fatal(err)
	}
	if len(res2.Entries) != 2 {
		t.Fatalf("hidden=1 应列出隐藏目录，实际 %+v", res2.Entries)
	}

	// 路径不存在：400 + error，不 500。
	req3 := httptest.NewRequest(http.MethodGet, "/api/fs/browse?path="+filepath.Join(root, "nope"), nil)
	rec3 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusBadRequest {
		t.Fatalf("不存在的目录应 400，实际 %d", rec3.Code)
	}
}

// browse 不给 path 时起点是当前工作区（不是根目录）。
func TestFSBrowseDefaultsToCurrentWorkspace(t *testing.T) {
	s := newTestServer(t)
	root := t.TempDir()
	ws, err := workspace.Open(filepath.Join(t.TempDir(), "workspaces.json"), root)
	if err != nil {
		t.Fatal(err)
	}
	s.deps.Workspaces = ws
	_ = os.Mkdir(filepath.Join(root, "inside"), 0o755)

	req := httptest.NewRequest(http.MethodGet, "/api/fs/browse", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("browse 应 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var res fsapi.BrowseResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res.Path != filepath.Clean(root) {
		t.Fatalf("默认起点应是当前工作区 %s，实际 %s", root, res.Path)
	}
}

func TestFSBrowseRequiresAuth(t *testing.T) {
	s := newChannelServer(t, nil)
	pw := "s3cret123"
	if _, err := s.deps.Settings.Apply(settings.Patch{TCPEnabled: boolPtr(true), TCPPassword: &pw}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.CloseTCP)
	// TCP 通道：没带登录令牌 → 401。
	req := httptest.NewRequest(http.MethodGet, "/api/fs/browse?path=/", nil)
	rec := httptest.NewRecorder()
	s.ChannelHandler(ChannelTCP, "").ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未授权访问 browse 应 401，实际 %d", rec.Code)
	}
}
