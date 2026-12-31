package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
)

// 后台终端（codex 的 unified exec 会话）：模型跑的命令超时后会转入后台，
// 之后用 write_stdin 继续轮询 / 输入。协议层是三个**实验性**方法：
//
//   - thread/backgroundTerminals/list      → {data: [ThreadBackgroundTerminal], nextCursor}
//   - thread/backgroundTerminals/terminate → {threadId, processId}
//   - thread/backgroundTerminals/clean     → {threadId}（全部终止）
//
// 需要 initialize 时声明 capabilities.experimentalApi（manager 已开）。
// 字段（0.180.0 experimental schema）：processId / itemId / command / cwd / osPid /
// cpuPercent / rssKb。

// backgroundTerminal 是一条还在跑的后台终端（对应 codex 的 ThreadBackgroundTerminal）。
type backgroundTerminal struct {
	ProcessID  string   `json:"processId"`
	ItemID     string   `json:"itemId"`
	Command    string   `json:"command"`
	Cwd        string   `json:"cwd"`
	OsPid      *uint32  `json:"osPid,omitempty"`
	CPUPercent *float64 `json:"cpuPercent,omitempty"`
	RSSKB      *uint64  `json:"rssKb,omitempty"`
}

// handleBackgroundTerminals 处理 /api/thread/{id}/background[/action]：
//
//   - GET  /api/thread/{id}/background            列出还在跑的后台终端
//   - POST /api/thread/{id}/background/terminate  终止一个（body: {processId}）
//   - POST /api/thread/{id}/background/clean      全部终止
func (s *Server) handleBackgroundTerminals(w http.ResponseWriter, r *http.Request, id string, action string) {
	switch action {
	case "":
		if r.Method != http.MethodGet {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 GET"})
			return
		}
		res, err := s.callClient("thread/backgroundTerminals/list", map[string]any{"threadId": id})
		if err != nil {
			writeClientErr(w, err)
			return
		}
		var out struct {
			Data       []backgroundTerminal `json:"data"`
			NextCursor string               `json:"nextCursor"`
		}
		if err := json.Unmarshal(res, &out); err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]any{"error": "解析后台终端列表失败: " + err.Error()})
			return
		}
		if out.Data == nil {
			out.Data = []backgroundTerminal{}
		}
		writeJSON(w, http.StatusOK, out)
	case "terminate":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		var body struct {
			ProcessID string `json:"processId"`
		}
		if err := readJSON(r, &body); err != nil || strings.TrimSpace(body.ProcessID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 processId"})
			return
		}
		if _, err := s.callClient("thread/backgroundTerminals/terminate", map[string]any{
			"threadId": id, "processId": body.ProcessID,
		}); err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	case "clean":
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		if _, err := s.callClient("thread/backgroundTerminals/clean", map[string]any{"threadId": id}); err != nil {
			writeClientErr(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "未知操作: " + action})
	}
}
