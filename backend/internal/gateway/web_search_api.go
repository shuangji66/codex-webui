package gateway

import (
	"encoding/json"
	"net/http"
)

// 「设置 → CLI」的联网搜索开关：真源是 codex 用户配置 config.toml 顶层的 web_search
// （`disabled` / `cached` / `indexed` / `live`），读写走 app-server 协议
// （config/read + config/value/write），不解析 TOML，与 mcp_api.go 同一口径。
//
// 开关只有两档：开 = "live"（实时联网检索），关 = "disabled"。
// 不写本地 settings.json，避免和 config.toml 出现两份不一致的状态；
// config/value/write 对运行期写入立即生效（新 turn 读取最新配置），无需重启 app-server。

func (s *Server) handleWebSearchSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		enabled, err := s.readWebSearchEnabled()
		if err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"enabled": enabled})
	case http.MethodPost:
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if err := readJSON(r, &body); err != nil || body.Enabled == nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体非法：需要 enabled 布尔值"})
			return
		}
		mode := "disabled"
		if *body.Enabled {
			mode = "live"
		}
		if _, err := s.callClient("config/value/write", map[string]any{
			"keyPath":       "web_search",
			"mergeStrategy": "replace",
			"value":         mode,
		}); err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"enabled": *body.Enabled})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

func (s *Server) readWebSearchEnabled() (bool, error) {
	res, err := s.callClient("config/read", map[string]any{})
	if err != nil {
		return false, err
	}
	var out struct {
		Config struct {
			WebSearch string `json:"web_search"`
		} `json:"config"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return false, err
	}
	return out.Config.WebSearch != "" && out.Config.WebSearch != "disabled", nil
}
