package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/authz"
	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/settings"
)

// ---- buildTurnConfig（send 的 turn/start 组装，纯函数） ----

func TestBuildTurnConfigPlanIsPerTurn(t *testing.T) {
	rec := conversation.Record{Model: "gpt-5"}

	// plan=true → mode:plan + settings.model（协议必填）。
	on := true
	cfg, err := buildTurnConfig(rec, "plan this", nil, &on, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	cm, _ := cfg.CollaborationMode.(map[string]any)
	if cm["mode"] != "plan" {
		t.Fatalf("plan=true 应发 mode:plan，实际 %+v", cm)
	}
	if st, _ := cm["settings"].(map[string]any); st["model"] != "gpt-5" {
		t.Fatalf("settings.model 必须带上，实际 %+v", cm)
	}

	// plan=false → **显式** mode:default：不发的话 codex 沿用上一轮的 plan。
	off := false
	cfg, err = buildTurnConfig(rec, "just do it", nil, &off, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	cm, _ = cfg.CollaborationMode.(map[string]any)
	if cm["mode"] != "default" {
		t.Fatalf("plan=false 必须显式发 mode:default，实际 %+v", cm)
	}

	// 不传 plan 且会话记录没设：也发 default（保证每轮语义明确）。
	cfg, err = buildTurnConfig(rec, "hi", nil, nil, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	cm, _ = cfg.CollaborationMode.(map[string]any)
	if cm["mode"] != "default" {
		t.Fatalf("默认应为 default，实际 %+v", cm)
	}
}

func TestBuildTurnConfigPlanNeedsModel(t *testing.T) {
	on := true
	if _, err := buildTurnConfig(conversation.Record{}, "x", nil, &on, nil, ""); err == nil {
		t.Fatal("没有模型时应报错（collaborationMode.settings.model 必填）")
	}
	// 回落到 thread 当前模型也接受。
	cfg, err := buildTurnConfig(conversation.Record{}, "x", nil, &on, nil, "gpt-thread")
	if err != nil {
		t.Fatalf("thread 有模型应放行: %v", err)
	}
	cm, _ := cfg.CollaborationMode.(map[string]any)
	if st, _ := cm["settings"].(map[string]any); st["model"] != "gpt-thread" {
		t.Fatalf("应回落到 thread 模型，实际 %+v", cm)
	}
}

func TestBuildTurnConfigInputItems(t *testing.T) {
	rec := conversation.Record{Model: "gpt-5"}
	extra := []any{
		map[string]any{"type": "localImage", "path": "/data/uploads/a.png"},
		map[string]any{"type": "skill", "name": "skill-a", "path": "/sk/a/SKILL.md"},
		// 调用方误带的 text 项要被过滤掉（正文由 text 参数给，避免重复）。
		map[string]any{"type": "text", "text": "dup"},
	}
	cfg, err := buildTurnConfig(rec, "看这张图", extra, nil, nil, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Input) != 3 {
		t.Fatalf("应为 text + localImage + skill 三项，实际 %d: %+v", len(cfg.Input), cfg.Input)
	}
	first, _ := cfg.Input[0].(map[string]any)
	if first["type"] != "text" || first["text"] != "看这张图" {
		t.Fatalf("第一项应是正文，实际 %+v", cfg.Input[0])
	}
	second, _ := cfg.Input[1].(map[string]any)
	if second["type"] != "localImage" || second["path"] != "/data/uploads/a.png" {
		t.Fatalf("第二项应是图片，实际 %+v", cfg.Input[1])
	}
}

func TestBuildTurnConfigOnlyAttachmentsAllowed(t *testing.T) {
	rec := conversation.Record{Model: "gpt-5"}
	extra := []any{map[string]any{"type": "localImage", "path": "/x.png"}}
	cfg, err := buildTurnConfig(rec, "  ", extra, nil, nil, "")
	if err != nil {
		t.Fatalf("只有附件应放行: %v", err)
	}
	if len(cfg.Input) != 1 {
		t.Fatalf("不应凭空补空 text 项，实际 %+v", cfg.Input)
	}
	// 什么都没有：报错。
	if _, err := buildTurnConfig(rec, " ", nil, nil, nil, ""); err == nil {
		t.Fatal("空消息应报错")
	}
}

// ---- 附件上传 ----

func newUploadServer(t *testing.T) *Server {
	t.Helper()
	dir := t.TempDir()
	st, err := settings.Open(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	s := newTestServer(t)
	s.deps.Settings = st
	s.deps.DataDir = dir
	return s
}

func uploadReq(t *testing.T, s *Server, name, content string) (int, string) {
	t.Helper()
	r := httptest.NewRequest(http.MethodPost, "/api/attachments/upload?name="+name, strings.NewReader(content))
	r.Header.Set("Content-Type", "application/octet-stream")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, r)
	var out struct {
		Path string `json:"path"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out.Path
}

func TestAttachmentUploadWritesUnderDataDir(t *testing.T) {
	s := newUploadServer(t)

	code, p1 := uploadReq(t, s, "pic.png", "AAA")
	if code != http.StatusOK || p1 == "" {
		t.Fatalf("上传失败: %d %q", code, p1)
	}
	if !strings.HasPrefix(p1, filepath.Join(s.deps.DataDir, "uploads")) {
		t.Fatalf("应落在 dataDir/uploads 下: %s", p1)
	}
	if b, err := os.ReadFile(p1); err != nil || string(b) != "AAA" {
		t.Fatalf("落盘内容不对: %v %q", err, b)
	}
	// 同内容再传一次：复用同一路径（不产生第二份）。
	if _, p2 := uploadReq(t, s, "pic.png", "AAA"); p2 != p1 {
		t.Fatalf("同内容应复用同一路径: %s vs %s", p1, p2)
	}
	// 同名不同内容：不能覆盖前一份。
	if _, p3 := uploadReq(t, s, "pic.png", "BBB"); p3 == p1 {
		t.Fatalf("同名不同内容不应覆盖: %s", p3)
	}
	// 文件名里的目录分隔符被剥掉：必须仍落在 uploads 目录内。
	if _, p4 := uploadReq(t, s, "..%2F..%2Fevil.png", "CCC"); filepath.Dir(p4) != filepath.Dir(p1) {
		t.Fatalf("必须仍落在 uploads 目录内: %s", p4)
	}
	// 空内容拒绝。
	if code, _ := uploadReq(t, s, "empty.png", ""); code != http.StatusBadRequest {
		t.Fatalf("空内容应 400，实际 %d", code)
	}
}

// 上传接口的鉴权：开了访问密码后，未带令牌必须 401。
func TestAttachmentUploadRequiresAuth(t *testing.T) {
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
	g, err := authz.NewGuard(hash, salt)
	if err != nil {
		t.Fatal(err)
	}
	s := New(Deps{Settings: st, Guard: g, Manager: manager.New(manager.Options{}), DataDir: dir})

	r := httptest.NewRequest(http.MethodPost, "/api/attachments/upload?name=a.png", bytes.NewReader([]byte("x")))
	r.Header.Set("Content-Type", "application/octet-stream")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, r)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未授权应 401，实际 %d", rec.Code)
	}

	loginRec := httptest.NewRecorder()
	s.Handler().ServeHTTP(loginRec, httptest.NewRequest(http.MethodPost, "/api/auth/login",
		bytes.NewBufferString(`{"password":"pw123"}`)))
	if loginRec.Code != http.StatusOK {
		t.Fatalf("登录应成功: %d %s", loginRec.Code, loginRec.Body.String())
	}
	var loginResp struct {
		Token string `json:"token"`
	}
	_ = json.Unmarshal(loginRec.Body.Bytes(), &loginResp)

	r2 := httptest.NewRequest(http.MethodPost, "/api/attachments/upload?name=a.png", bytes.NewReader([]byte("x")))
	r2.Header.Set("Content-Type", "application/octet-stream")
	r2.Header.Set("Authorization", "Bearer "+loginResp.Token)
	rec2 := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec2, r2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("带令牌应放行: %d %s", rec2.Code, rec2.Body.String())
	}
}

// ---- /api/skills ----

// fakeSkillsRPC 只应答 skills/list（其余方法由 rpcOverride 兜底）。
func fakeSkillsRPC(method string, params any) (json.RawMessage, error) {
	if method != "skills/list" {
		return mustJSON(map[string]any{}), nil
	}
	return mustJSON(map[string]any{"data": []map[string]any{{
		"cwd": "/tmp",
		"skills": []map[string]any{
			{"name": "skill-a", "description": "A", "path": "/sk/a/SKILL.md", "scope": "user", "enabled": true},
			{"name": "skill-b", "path": "/sk/b/SKILL.md", "scope": "user", "enabled": false},
		},
	}}}), nil
}

func TestSkillsEndpointFlattensList(t *testing.T) {
	s := newTestServer(t)
	s.rpcOverride = fakeSkillsRPC
	rec := doReq(t, s, http.MethodGet, "/api/skills?cwd=/tmp", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("skills 失败: %d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Data []struct {
			Name    string `json:"name"`
			Path    string `json:"path"`
			Enabled bool   `json:"enabled"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Data) != 2 || out.Data[0].Name != "skill-a" || !out.Data[0].Enabled {
		t.Fatalf("技能列表不对: %+v", out.Data)
	}
	if out.Data[1].Enabled {
		t.Fatalf("disabled 技能应标 enabled=false: %+v", out.Data[1])
	}
}
