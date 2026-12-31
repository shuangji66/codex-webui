package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWebSearchSettingsGetAndPost(t *testing.T) {
	s := newTestServer(t)
	cfg := map[string]any{"web_search": nil}
	s.rpcOverride = func(method string, params any) (json.RawMessage, error) {
		p, _ := params.(map[string]any)
		switch method {
		case "config/read":
			return mustJSON(map[string]any{"config": map[string]any{"web_search": cfg["web_search"]}}), nil
		case "config/value/write":
			if p["keyPath"] != "web_search" || p["mergeStrategy"] != "replace" {
				t.Fatalf("意外的 config/value/write 参数: %+v", p)
			}
			cfg["web_search"] = p["value"]
			return mustJSON(map[string]any{"status": "ok"}), nil
		}
		t.Fatalf("意外的方法: %s", method)
		return nil, nil
	}

	do := func(method, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, "/api/settings/web-search", bytes.NewBufferString(body))
		rec := httptest.NewRecorder()
		s.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 未配置（null）→ 关闭。
	if rec := do(http.MethodGet, ""); rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte(`"enabled":false`)) {
		t.Fatalf("默认应为关闭: %d %s", rec.Code, rec.Body.String())
	}
	// 开启 → 写 "live"。
	if rec := do(http.MethodPost, `{"enabled":true}`); rec.Code != http.StatusOK {
		t.Fatalf("开启失败: %d %s", rec.Code, rec.Body.String())
	}
	if cfg["web_search"] != "live" {
		t.Fatalf("开启应写 live，实际 %v", cfg["web_search"])
	}
	if rec := do(http.MethodGet, ""); !bytes.Contains(rec.Body.Bytes(), []byte(`"enabled":true`)) {
		t.Fatalf("开启后 GET 应为 true: %s", rec.Body.String())
	}
	// 关闭 → 写 "disabled"。
	if rec := do(http.MethodPost, `{"enabled":false}`); rec.Code != http.StatusOK {
		t.Fatalf("关闭失败: %d %s", rec.Code, rec.Body.String())
	}
	if cfg["web_search"] != "disabled" {
		t.Fatalf("关闭应写 disabled，实际 %v", cfg["web_search"])
	}
	// 其它非 disabled 值（如 cached）也视为已开启。
	cfg["web_search"] = "cached"
	if rec := do(http.MethodGet, ""); !bytes.Contains(rec.Body.Bytes(), []byte(`"enabled":true`)) {
		t.Fatalf("cached 应视为开启: %s", rec.Body.String())
	}
	// 非法请求体 → 400。
	if rec := do(http.MethodPost, `{}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺少 enabled 应 400，实际 %d", rec.Code)
	}
}
