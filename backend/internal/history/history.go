// Package history 封装 codex 的历史查询 API（thread/list、thread/read、
// thread/turns/list、thread/items/list），**不扫盘**（design.md §3.4）。
package history

import (
	"encoding/json"
	"fmt"
	"time"
)

// Caller 是 history 对 appserver 客户端的最小依赖（便于单测）。
type Caller interface {
	Call(method string, params any, timeout time.Duration) (json.RawMessage, error)
}

// Store 是历史查询的入口。
type Store struct {
	caller Caller
}

// New 创建 Store。
func New(c Caller) *Store { return &Store{caller: c} }

// Thread 是 thread/list 返回的一条 thread 摘要。
type Thread struct {
	ID             string  `json:"id"`
	Name           *string `json:"name"`
	Preview        string  `json:"preview"`
	Cwd            string  `json:"cwd"`
	Model          *string `json:"model"`
	ModelProvider  string  `json:"modelProvider"`
	ParentThreadID *string `json:"parentThreadId"`
	Ephemeral      bool    `json:"ephemeral"`
	CreatedAt      int64   `json:"createdAt"`
	UpdatedAt      int64   `json:"updatedAt"`
	Status         struct {
		Type string `json:"type"`
	} `json:"status"`
	// Archived 在部分版本里是顶层字段。
	Archived bool `json:"archived"`
}

// IsSubagent 报告这条 thread 是不是子代理 thread。
// thread/list 没有 parentThreadId 过滤（design.md §3.4），webui 要自己筛。
func (t Thread) IsSubagent() bool {
	return t.ParentThreadID != nil && *t.ParentThreadID != ""
}

// ListParams 是 thread/list 的查询参数。
type ListParams struct {
	Cwd      string
	Search   string
	Cursor   string
	Limit    int
	Archived *bool
}

// ListResult 是分页结果。
type ListResult struct {
	Data       []Thread `json:"data"`
	NextCursor string   `json:"nextCursor"`
}

// List 调 thread/list，并**过滤掉子代理 thread**（见 IsSubagent）。
func (s *Store) List(p ListParams) (ListResult, error) {
	params := map[string]any{}
	if p.Cwd != "" {
		params["cwd"] = p.Cwd
	}
	if p.Search != "" {
		params["searchTerm"] = p.Search
	}
	if p.Cursor != "" {
		params["cursor"] = p.Cursor
	}
	if p.Limit > 0 {
		params["limit"] = p.Limit
	}
	if p.Archived != nil {
		params["archived"] = *p.Archived
	}

	res, err := s.caller.Call("thread/list", params, 30*time.Second)
	if err != nil {
		return ListResult{}, err
	}
	var out ListResult
	if err := json.Unmarshal(res, &out); err != nil {
		return ListResult{}, fmt.Errorf("history: 解析 thread/list 响应失败: %w", err)
	}
	// 过滤子代理：否则侧栏会把每个子代理都显示成一条独立对话。
	filtered := out.Data[:0]
	for _, t := range out.Data {
		if t.IsSubagent() {
			continue
		}
		filtered = append(filtered, t)
	}
	out.Data = filtered
	return out, nil
}

// Read 调 thread/read（默认不带 turns；历史用 turns/list 分页取）。
func (s *Store) Read(threadID string, includeTurns bool) (json.RawMessage, error) {
	params := map[string]any{"threadId": threadID, "includeTurns": includeTurns}
	return s.caller.Call("thread/read", params, 30*time.Second)
}

// Turn 是 thread/turns/list 返回的一轮。
type Turn struct {
	ID          string            `json:"id"`
	Status      string            `json:"status"`
	StartedAt   *int64            `json:"startedAt"`
	CompletedAt *int64            `json:"completedAt"`
	DurationMs  *int64            `json:"durationMs"`
	Items       []json.RawMessage `json:"items"`
	Error       json.RawMessage   `json:"error"`
}

// TurnsResult 是 turn 分页结果。
type TurnsResult struct {
	Data       []Turn `json:"data"`
	NextCursor string `json:"nextCursor"`
}

// Turns 调 thread/turns/list。itemsView 控制粒度（notLoaded / summary / full）。
func (s *Store) Turns(threadID, cursor string, limit int, itemsView, sortDirection string) (TurnsResult, error) {
	params := map[string]any{"threadId": threadID}
	if cursor != "" {
		params["cursor"] = cursor
	}
	if limit > 0 {
		params["limit"] = limit
	}
	if itemsView != "" {
		params["itemsView"] = itemsView
	}
	if sortDirection != "" {
		params["sortDirection"] = sortDirection
	}
	res, err := s.caller.Call("thread/turns/list", params, 30*time.Second)
	if err != nil {
		return TurnsResult{}, err
	}
	var out TurnsResult
	if err := json.Unmarshal(res, &out); err != nil {
		return TurnsResult{}, fmt.Errorf("history: 解析 thread/turns/list 响应失败: %w", err)
	}
	return out, nil
}

// LoadedIDs 调 thread/loaded/list（当前内存里加载的 thread）。
func (s *Store) LoadedIDs() ([]string, error) {
	res, err := s.caller.Call("thread/loaded/list", map[string]any{}, 10*time.Second)
	if err != nil {
		return nil, err
	}
	var out struct {
		Data []string `json:"data"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return nil, err
	}
	return out.Data, nil
}
