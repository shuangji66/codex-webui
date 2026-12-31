package gateway

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestSearchConfigGetSaveAndDisabledStatus(t *testing.T) {
	s, fake := newMCPTestServer(t)
	s.deps.DataDir = t.TempDir()

	rec := doReq(t, s, http.MethodGet, "/api/search", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/search: %d %s", rec.Code, rec.Body.String())
	}
	var st map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if st["count"] != float64(10) || st["search_api_key_set"] != false {
		t.Fatalf("默认搜索设置不对: %v", st)
	}

	rec = doReq(t, s, http.MethodPost, "/api/search/config",
		`{"base_url":"https://search.example.com/v1/tools/","api_key":"sk-secret","count":8,"search_bing_market":"zh-CN"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("保存搜索配置失败: %d %s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil || st["search_api_key_set"] != true || st["count"] != float64(8) || st["base_url"] != "https://search.example.com/v1/tools" {
		t.Fatalf("保存后返回不对: %v", st)
	}
	if b := rec.Body.String(); json.Valid([]byte(b)) && containsStr(b, "sk-secret") {
		t.Fatalf("响应不应回传密钥明文: %s", b)
	}
	if _, ok := fake.servers[WebMCPServer]; !ok {
		t.Fatalf("保存后应已注册内置搜索 MCP")
	}

	// 用户手动停用内置搜索 MCP：状态应如实返回 disabled=true。
	fake.servers[WebMCPServer]["enabled"] = false
	rec = doReq(t, s, http.MethodGet, "/api/search", "")
	_ = json.Unmarshal(rec.Body.Bytes(), &st)
	if st["disabled"] != true {
		t.Fatalf("用户停用后应返回 disabled=true: %v", st)
	}

	// 非法条数与地区 → 400。
	if rec = doReq(t, s, http.MethodPost, "/api/search/config", `{"count":999}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("count 越界应 400，实际 %d", rec.Code)
	}
	if rec = doReq(t, s, http.MethodPost, "/api/search/config", `{"search_bing_market":"xx"}`); rec.Code != http.StatusBadRequest {
		t.Fatalf("非法地区应 400，实际 %d", rec.Code)
	}
}

func containsStr(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
