package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"codexwebui/backend/internal/usagestat"
)

// usageTestServer 建一个带 usagestat 账本的测试 server（CODEX_HOME 指向临时目录）。
func usageTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	home := filepath.Join(dir, "codex-home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	store, err := usagestat.Open(filepath.Join(dir, "usage"))
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetEnabled(true); err != nil {
		t.Fatal(err)
	}
	s := newTestServer(t)
	s.deps.Usage = store
	s.deps.CodexHome = func() string { return home }
	return s, home
}

// 写一行 rollout（在 sessions/YYYY/MM/DD 下）。
func writeUsageRollout(t *testing.T, home, day, name, content string) {
	t.Helper()
	dir := filepath.Join(home, "sessions", day[:4], day[4:6], day[6:8])
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

const usageRolloutLine = `{"timestamp":"2026-01-01T10:00:00.000Z","ordinal":1,"type":"token_usage_record","payload":{"thread_id":"t1","turn_id":"turn1","response_id":"r1","model":"m1","usage":{"input_tokens":1000,"cached_input_tokens":800,"cache_write_input_tokens":0,"output_tokens":50,"reasoning_output_tokens":10,"total_tokens":1050}}}` + "\n"

func TestUsageAPIQueryAndScan(t *testing.T) {
	s, home := usageTestServer(t)
	writeUsageRollout(t, home, "20260101", "rollout-a.jsonl", usageRolloutLine)

	if _, err := s.ScanUsageNow(); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/usage?from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z&group=hour", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 = %d body=%s", rec.Code, rec.Body.String())
	}
	var payload usagePayload
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Total.Requests != 1 || payload.Total.Input() != 1000 || payload.Total.Out != 50 {
		t.Fatalf("合计不对: %+v", payload.Total)
	}
	if len(payload.Models) != 1 || payload.Models[0].Model != "m1" {
		t.Fatalf("按模型不对: %+v", payload.Models)
	}
	if len(payload.Hours) != 1 || payload.Hours[0].Hour != "20260101T10" {
		t.Fatalf("小时桶不对: %+v", payload.Hours)
	}
	if payload.Earliest != "20260101" {
		t.Fatalf("earliest = %q", payload.Earliest)
	}
	if !payload.Enabled {
		t.Fatal("enabled 应为 true")
	}
}

// 区间非法（to <= from）→ 400；未启用账本 → 503。
func TestUsageAPIValidation(t *testing.T) {
	s, _ := usageTestServer(t)
	req := httptest.NewRequest(http.MethodGet, "/api/usage?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("to <= from 应 400，got %d", rec.Code)
	}

	// 没装账本的 server → 503。
	s2 := newTestServer(t)
	req2 := httptest.NewRequest(http.MethodGet, "/api/usage", nil)
	rec2 := httptest.NewRecorder()
	s2.Handler().ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusServiceUnavailable {
		t.Fatalf("无账本应 503，got %d", rec2.Code)
	}
}

// 开关：POST /api/usage/settings 同时写 settings.json（重启后仍生效）。
func TestUsageSettingsPersistsToSettings(t *testing.T) {
	s, _ := usageTestServer(t)
	// 初始关闭（测试里 store 是手动打开的，先关掉模拟默认态）。
	if err := s.deps.Usage.SetEnabled(false); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "/api/usage/settings", strings.NewReader(`{"enabled":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 = %d body=%s", rec.Code, rec.Body.String())
	}
	if !s.deps.Usage.Enabled() {
		t.Fatal("POST enabled=true 后 store 应开启")
	}
	if !s.deps.Settings.Get().UsageStatsEnabled {
		t.Fatal("开关应写进 settings.json（UsageStatsEnabled）")
	}
}

// rescan 立刻扫一轮并返回状态。
func TestUsageRescan(t *testing.T) {
	s, home := usageTestServer(t)
	writeUsageRollout(t, home, "20260101", "rollout-a.jsonl", usageRolloutLine)
	req := httptest.NewRequest(http.MethodPost, "/api/usage/rescan", nil)
	rec := httptest.NewRecorder()
	s.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码 = %d body=%s", rec.Code, rec.Body.String())
	}
	// rescan 起的是后台 goroutine：等它扫完再断言（不能直接再调同步 ScanUsageNow，
	// 两次扫描并发写账本 + goroutine 在 TempDir 清理时还在跑）。
	waitFor(t, func() bool {
		got := s.usageScannedAt()
		return !got.Running && got.Files == 1 && got.Messages == 1
	})
	if got := s.usageScannedAt(); got.Error != "" {
		t.Fatalf("扫描报错: %+v", got)
	}
}
