package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"codexwebui/backend/internal/search"
	"codexwebui/backend/internal/settings"
)

// 内置联网搜索（codexwebui-web MCP）配置接口：
//   - GET  /api/search        读配置（密钥只回是否已设置）+ 内置 MCP 是否被停用
//   - POST /api/search/config 保存基地址/密钥/条数/地区，并确保内置 MCP 已注册
//   - POST /api/search/test   用已保存的配置真搜一次，返回引擎与耗时

func (s *Server) handleSearchGet(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 GET"})
		return
	}
	writeJSON(w, http.StatusOK, s.searchStatus())
}

func (s *Server) handleSearchConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		BaseURL    *string `json:"base_url"`
		APIKey     *string `json:"api_key"`
		ClearKey   *bool   `json:"clear_key"`
		Count      *int    `json:"count"`
		BingMarket *string `json:"search_bing_market"`
	}
	if err := readJSON(r, &body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法"})
		return
	}
	if _, err := s.deps.Settings.Apply(settings.Patch{
		SearchBaseURL:    body.BaseURL,
		SearchAPIKey:     body.APIKey,
		SearchClearKey:   body.ClearKey,
		SearchCount:      body.Count,
		SearchBingMarket: body.BingMarket,
	}); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	// 保存时顺手确保内置服务已写入 config.toml（不动 enabled：用户手动停用仍保持）。
	if err := s.EnsureBuiltinMCP(); err != nil {
		writeJSON(w, http.StatusOK, s.searchStatusWithErr("配置已保存，但同步内置 MCP 失败: "+err.Error()))
		return
	}
	writeJSON(w, http.StatusOK, s.searchStatus())
}

func (s *Server) handleSearchTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
		return
	}
	var body struct {
		Query string `json:"query"`
	}
	_ = readJSON(r, &body)
	q := body.Query
	if q == "" {
		q = "deepseek"
	}
	cur := s.deps.Settings.Get()
	start := time.Now()
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()

	var notes []string
	if key := cur.SearchAPIKey; key != "" {
		res, err := search.Search(ctx, cur.SearchBaseURL, key, q, cur.SearchCount)
		if err == nil {
			writeJSON(w, http.StatusOK, map[string]any{
				"ok": true, "engine": "DeepSeek",
				"latency_ms": time.Since(start).Milliseconds(),
				"count":      len(res), "results": searchPreview(res),
			})
			return
		}
		notes = append(notes, "DeepSeek 失败："+err.Error())
	}
	free := search.FreeSearch(ctx, q, search.FreeOptions{
		Market: cur.SearchBingMarket, Count: cur.SearchCount,
		DataDir: s.deps.DataDir, Proxy: cur.ProxyURL,
	})
	if len(free.Results) > 0 {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "engine": free.Engine,
			"latency_ms": time.Since(start).Milliseconds(),
			"count":      len(free.Results), "results": searchPreview(free.Results),
			"notes": notes,
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok": false, "latency_ms": time.Since(start).Milliseconds(),
		"error": "每条路都没成功：" + joinNotes(append(notes, free.Attempts...)),
	})
}

func (s *Server) searchStatus() map[string]any {
	return s.searchStatusWithErr("")
}

func (s *Server) searchStatusWithErr(syncErr string) map[string]any {
	cur := s.deps.Settings.Get()
	out := map[string]any{
		"base_url":           cur.SearchBaseURL,
		"count":              cur.SearchCount,
		"search_api_key_set": cur.SearchAPIKey != "",
		"search_bing_market": cur.SearchBingMarket,
		"server_name":        WebMCPServer,
	}
	if enabled, exists := s.readWebMCPEnabled(); exists && !enabled {
		out["disabled"] = true
	} else {
		out["disabled"] = false
	}
	if syncErr != "" {
		out["error"] = syncErr
	}
	return out
}

// webMCPEnabledFlag / webMCPExists 读用户配置层里 codexwebui-web 的 enabled（缺失 = 开启）。
func (s *Server) readWebMCPEnabled() (enabled, exists bool) {
	enabled = true
	res, err := s.callClient("config/read", map[string]any{})
	if err != nil {
		return true, false
	}
	var out struct {
		Config struct {
			MCPServers map[string]map[string]any `json:"mcp_servers"`
		} `json:"config"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return true, false
	}
	cfg, ok := out.Config.MCPServers[WebMCPServer]
	if !ok {
		return true, false
	}
	if v, isBool := cfg["enabled"].(bool); isBool {
		return v, true
	}
	return true, true
}

func searchPreview(results []search.Result) []map[string]string {
	out := make([]map[string]string, 0, 3)
	for i, r := range results {
		if i >= 3 {
			break
		}
		out = append(out, map[string]string{"title": r.Title, "url": r.URL})
	}
	return out
}

func joinNotes(in []string) string {
	s := ""
	for i, x := range in {
		if i > 0 {
			s += "；"
		}
		s += x
	}
	return s
}
