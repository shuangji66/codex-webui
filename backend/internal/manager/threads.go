package manager

import (
	"encoding/json"
	"fmt"
	"strings"

	"codexwebui/backend/internal/thread"
)

// ThreadConfig 是 thread/start 的参数（对话级配置）。
//
// 只暴露有 UI 意义的字段（design.md §9.2 必做清单）：
// sandbox × approvalPolicy × approvalsReviewer 两维权限、model / modelProvider、
// effort / serviceTier、cwd、ephemeral、multiAgentMode。
type ThreadConfig struct {
	Cwd               string `json:"cwd,omitempty"`
	Model             string `json:"model,omitempty"`
	ModelProvider     string `json:"modelProvider,omitempty"`
	Sandbox           string `json:"sandbox,omitempty"`
	ApprovalPolicy    any    `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string `json:"approvalsReviewer,omitempty"`
	ServiceTier       string `json:"serviceTier,omitempty"`
	Ephemeral         *bool  `json:"ephemeral,omitempty"`
	// MultiAgentMode 是子代理派发策略（explicitRequestOnly / proactive）。
	MultiAgentMode string `json:"multiAgentMode,omitempty"`
}

// StartThread 调 thread/start 并订阅该 thread。
func (m *Manager) StartThread(cfg ThreadConfig) (thread.ThreadMeta, error) {
	params := map[string]any{}
	if cfg.Cwd != "" {
		params["cwd"] = cfg.Cwd
	}
	if cfg.Model != "" {
		params["model"] = cfg.Model
	}
	if cfg.ModelProvider != "" {
		params["modelProvider"] = cfg.ModelProvider
	}
	if cfg.Sandbox != "" {
		params["sandbox"] = cfg.Sandbox
	}
	if nonEmptyAny(cfg.ApprovalPolicy) {
		params["approvalPolicy"] = cfg.ApprovalPolicy
	}
	if cfg.ApprovalsReviewer != "" {
		params["approvalsReviewer"] = cfg.ApprovalsReviewer
	}
	if cfg.ServiceTier != "" {
		params["serviceTier"] = cfg.ServiceTier
	}
	if cfg.Ephemeral != nil {
		params["ephemeral"] = *cfg.Ephemeral
	}
	if cfg.MultiAgentMode != "" {
		params["config"] = map[string]any{"multi_agent_mode": cfg.MultiAgentMode}
	}
	// 禁用原生托管 web_search（codex 在 thread 创建时固化该配置，后续改 config.toml 不会清掉
	// 已创建 thread 的原生工具）。联网搜索统一走内置 MCP codexwebui-web。
	params["config"] = mergeConfigOverride(params["config"], map[string]any{"web_search": "disabled"})

	res, err := m.call("thread/start", params)
	if err != nil {
		return thread.ThreadMeta{}, err
	}
	var out struct {
		Thread json.RawMessage `json:"thread"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return thread.ThreadMeta{}, fmt.Errorf("manager: 解析 thread/start 响应失败: %w", err)
	}
	id := extractID(out.Thread)
	if id == "" {
		return thread.ThreadMeta{}, fmt.Errorf("manager: thread/start 响应没有 thread id")
	}
	th := m.ensureThread(id)
	th.HandleNotification("thread/started", mustWrapThread(out.Thread))
	// 响应顶层带 sandbox / approvalPolicy / model / cwd 等，不在 Thread 对象里。
	th.ApplyStartResponse(res, false)
	return th.Meta(), nil
}

// ResumeThread 调 thread/resume 并订阅该 thread。
//
// excludeTurns=true 时不把全量历史塞进响应（codex 已把 full-history hydration 标为
// deprecated），历史由 history 包按 thread/turns/list 分页取。
func (m *Manager) ResumeThread(threadID string, cfg ThreadConfig, excludeTurns bool) (thread.ThreadMeta, error) {
	params := map[string]any{"threadId": threadID}
	if excludeTurns {
		params["excludeTurns"] = true
	}
	if cfg.Cwd != "" {
		params["cwd"] = cfg.Cwd
	}
	if cfg.Model != "" {
		params["model"] = cfg.Model
	}
	if cfg.ModelProvider != "" {
		params["modelProvider"] = cfg.ModelProvider
	}
	if nonEmptyAny(cfg.ApprovalPolicy) {
		params["approvalPolicy"] = cfg.ApprovalPolicy
	}
	if cfg.ApprovalsReviewer != "" {
		params["approvalsReviewer"] = cfg.ApprovalsReviewer
	}
	if cfg.Sandbox != "" {
		params["sandbox"] = cfg.Sandbox
	}
	// 同上：未创建过 live 快照的 thread resume 时也确保不带原生 web_search。
	params["config"] = mergeConfigOverride(params["config"], map[string]any{"web_search": "disabled"})

	res, err := m.call("thread/resume", params)
	if err != nil {
		// 已知情况：刚 thread/start 但还没跑过 turn 的 thread 没有 rollout 文件，
		// 此时 resume 报 "no rollout found for thread id"。它本进程已经在内存里加载了，
		// 直接返回已订阅的 thread 即可（不要把错误甩给前端）。
		if strings.Contains(err.Error(), "no rollout found") {
			th := m.ensureThread(threadID)
			if cfg.Sandbox != "" {
				th.SetMetaSandbox(cfg.Sandbox)
			}
			return th.Meta(), nil
		}
		return thread.ThreadMeta{}, err
	}
	var out struct {
		Thread json.RawMessage `json:"thread"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return thread.ThreadMeta{}, fmt.Errorf("manager: 解析 thread/resume 响应失败: %w", err)
	}
	th := m.ensureThread(threadID)
	if len(out.Thread) > 0 {
		th.HandleNotification("thread/started", mustWrapThread(out.Thread))
	}
	th.ApplyStartResponse(res, true)
	// 若调用方显式给了 sandbox，优先用调用方的（见 thread.ApplyStartResponse 注释）。
	if cfg.Sandbox != "" {
		th.SetMetaSandbox(cfg.Sandbox)
	}
	return th.Meta(), nil
}

// Unsubscribe 退订一个 thread（app-server 会在 grace period 后 unload）。
func (m *Manager) Unsubscribe(threadID string) error {
	_, err := m.call("thread/unsubscribe", map[string]any{"threadId": threadID})
	m.forgetThread(threadID)
	return err
}

// TurnConfig 是 turn/start 的逐轮覆盖字段。
type TurnConfig struct {
	Input               []any  `json:"input"`
	ClientUserMessageID string `json:"clientUserMessageId,omitempty"`
	Model               string `json:"model,omitempty"`
	Effort              string `json:"effort,omitempty"`
	Summary             string `json:"summary,omitempty"`
	ServiceTier         string `json:"serviceTier,omitempty"`
	Cwd                 string `json:"cwd,omitempty"`
	ApprovalPolicy      any    `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer   string `json:"approvalsReviewer,omitempty"`
	SandboxPolicy       any    `json:"sandboxPolicy,omitempty"`
	// CollaborationMode 是 Plan 模式：{"mode":"plan","settings":{"model":"..."}}。
	CollaborationMode any `json:"collaborationMode,omitempty"`
}

// StartTurn 调 turn/start。返回 turn id。
func (m *Manager) StartTurn(threadID string, cfg TurnConfig) (string, error) {
	params := map[string]any{"threadId": threadID, "input": cfg.Input}
	if cfg.ClientUserMessageID != "" {
		params["clientUserMessageId"] = cfg.ClientUserMessageID
	}
	if cfg.Model != "" {
		params["model"] = cfg.Model
	}
	if cfg.Effort != "" {
		params["effort"] = cfg.Effort
	}
	if cfg.Summary != "" {
		params["summary"] = cfg.Summary
	}
	if cfg.ServiceTier != "" {
		params["serviceTier"] = cfg.ServiceTier
	}
	if cfg.Cwd != "" {
		params["cwd"] = cfg.Cwd
	}
	if nonEmptyAny(cfg.ApprovalPolicy) {
		params["approvalPolicy"] = cfg.ApprovalPolicy
	}
	if cfg.ApprovalsReviewer != "" {
		params["approvalsReviewer"] = cfg.ApprovalsReviewer
	}
	if nonEmptyAny(cfg.SandboxPolicy) {
		params["sandboxPolicy"] = cfg.SandboxPolicy
	}
	if nonEmptyAny(cfg.CollaborationMode) {
		params["collaborationMode"] = cfg.CollaborationMode
	}
	res, err := m.call("turn/start", params)
	if err != nil {
		return "", err
	}
	var out struct {
		Turn struct {
			ID string `json:"id"`
		} `json:"turn"`
	}
	if err := json.Unmarshal(res, &out); err != nil {
		return "", fmt.Errorf("manager: 解析 turn/start 响应失败: %w", err)
	}
	return out.Turn.ID, nil
}

// InterruptTurn 中断当前轮（必须带 turnId，只给 threadId 会 -32600）。
func (m *Manager) InterruptTurn(threadID, turnID string) error {
	_, err := m.call("turn/interrupt", map[string]any{"threadId": threadID, "turnId": turnID})
	return err
}

// SteerTurn 在轮次进行中插话（expectedTurnId 必须匹配当前活跃轮次）。
func (m *Manager) SteerTurn(threadID, expectedTurnID string, input []any) error {
	return m.SteerTurnWithClientID(threadID, expectedTurnID, input, "")
}

// SteerTurnWithClientID 与 SteerTurn 相同，但额外携带 clientUserMessageId：
// codex 会把它回填到 userMessage item 的 `clientId` 字段，前端据此把乐观气泡与
// 真正的 item/started 对上（不必按文本猜哪条是刚插进去的话）。
func (m *Manager) SteerTurnWithClientID(threadID, expectedTurnID string, input []any, clientUserMessageID string) error {
	params := map[string]any{
		"threadId": threadID, "expectedTurnId": expectedTurnID, "input": input,
	}
	if clientUserMessageID != "" {
		params["clientUserMessageId"] = clientUserMessageID
	}
	_, err := m.call("turn/steer", params)
	return err
}

// SetThreadName 改会话标题。
func (m *Manager) SetThreadName(threadID, name string) error {
	_, err := m.call("thread/name/set", map[string]any{"threadId": threadID, "name": name})
	return err
}

// ArchiveThread 归档。
func (m *Manager) ArchiveThread(threadID string) error {
	_, err := m.call("thread/archive", map[string]any{"threadId": threadID})
	return err
}

// DeleteThread 删除（立刻从 loaded 消失）。
func (m *Manager) DeleteThread(threadID string) error {
	_, err := m.call("thread/delete", map[string]any{"threadId": threadID})
	m.forgetThread(threadID)
	return err
}

// call 是带默认超时的 RPC。
func (m *Manager) call(method string, params any) (json.RawMessage, error) {
	c := m.Client()
	if c == nil {
		return nil, fmt.Errorf("manager: app-server 未启动")
	}
	return c.Call(method, params, defaultCallTimeout)
}

// extractID 从任意带 id 字段的 JSON 里取 id。
func extractID(raw json.RawMessage) string {
	var v struct {
		ID string `json:"id"`
	}
	if json.Unmarshal(raw, &v) == nil {
		return v.ID
	}
	return ""
}

// mustWrapThread 把 Thread JSON 包成 {"thread": ...}（复用 thread/started 的处理器）。
func mustWrapThread(raw json.RawMessage) json.RawMessage {
	b, err := json.Marshal(map[string]json.RawMessage{"thread": raw})
	if err != nil {
		return nil
	}
	return b
}

// LoadHistory 拉取该 thread 的历史 turns 并填进运行时状态。
//
// 为什么用 sortDirection:"asc"：codex 默认 desc（最新在前），前端渲染需要正序。
//
// **必须翻页拉完**（`nextCursor`）：底栏的「N 轮」是 `turns.length`，只拉第一页
// （200 轮）的话超过 200 轮的会话永远显示 200（与 ccweb 踩过的「8 轮」同一条坑）。
// 每页仍用 `itemsView:"full"`（前端要渲染 item 内容），页数设一个上限防异常循环。
func (m *Manager) LoadHistory(threadID string) error {
	all, err := fetchAllTurns(m.call, threadID)
	if err != nil {
		return err
	}
	th := m.ensureThread(threadID)
	th.SeedTurns(all)
	return nil
}

// fetchAllTurns 按 nextCursor 翻页拉完 thread/turns/list（asc 正序）。
//
// 抽成独立函数便于单测（manager 的 call 依赖真实 *appserver.Client，没法替身）。
// call 是「发一个 RPC」的最小依赖。
func fetchAllTurns(call func(method string, params any) (json.RawMessage, error), threadID string) ([]json.RawMessage, error) {
	const (
		limit    = 200
		maxPages = 20 // 最多 4000 轮；再多也不该在一次打开里全拉
	)
	var all []json.RawMessage
	cursor := ""
	for page := 0; page < maxPages; page++ {
		params := map[string]any{
			"threadId": threadID, "limit": limit, "itemsView": "full", "sortDirection": "asc",
		}
		if cursor != "" {
			params["cursor"] = cursor
		}
		res, err := call("thread/turns/list", params)
		if err != nil {
			if page == 0 {
				return nil, err
			}
			break // 已拿到的先填进去，不因后续页失败丢整份历史
		}
		var out struct {
			Data       []json.RawMessage `json:"data"`
			NextCursor *string           `json:"nextCursor"`
		}
		if err := json.Unmarshal(res, &out); err != nil {
			if page == 0 {
				return nil, fmt.Errorf("manager: 解析 thread/turns/list 响应失败: %w", err)
			}
			break
		}
		all = append(all, out.Data...)
		if out.NextCursor == nil || *out.NextCursor == "" || *out.NextCursor == cursor {
			break
		}
		cursor = *out.NextCursor
	}
	return all, nil
}

// nonEmptyAny 判断一个 any 参数是否非空：空字符串也算未设置。
// 防坑：codex 的 AskForApproval 是严格枚举，传 "" 会报 unknown variant “。
func nonEmptyAny(v any) bool {
	if v == nil {
		return false
	}
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s) != ""
	}
	return true
}

func mergeConfigOverride(existing any, extra map[string]any) map[string]any {
	out := map[string]any{}
	if m, ok := existing.(map[string]any); ok {
		for k, v := range m {
			out[k] = v
		}
	}
	for k, v := range extra {
		out[k] = v
	}
	return out
}
