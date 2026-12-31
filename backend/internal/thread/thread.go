// Package thread 维护单个 codex thread 的运行时状态：
// item 累积、流式 delta 拼接、审批挂起与回包、轮次状态、事件广播。
//
// 这一层不碰 I/O（不直接调 appserver），只依赖一个很小的 Sender 接口——
// 便于单测，也让 manager 可以在不启动真实 codex 的情况下驱动它。
package thread

import (
	"encoding/json"
	"sync"
	"time"
)

// Sender 是 thread 对 appserver 客户端的最小依赖（便于单测替身）。
type Sender interface {
	Call(method string, params any, timeout time.Duration) (json.RawMessage, error)
	Notify(method string, params any) error
	Reply(id json.RawMessage, result any) error
	ReplyError(id json.RawMessage, code int, message string) error
}

// Emitter 是 thread 向订阅者（hub）广播事件的最小接口。
type Emitter interface {
	// Emit 推一条事件给订阅了该 thread 的所有连接。
	Emit(threadID, kind string, data any)
}

// Turn 是一轮（用户请求 + agent 工作）。
type Turn struct {
	ID          string `json:"id"`
	ClientTurn  string `json:"clientTurnId,omitempty"`
	Status      string `json:"status"`
	StartedAt   int64  `json:"startedAt,omitempty"`
	CompletedAt int64  `json:"completedAt,omitempty"`
	DurationMs  int64  `json:"durationMs,omitempty"`
	Error       string `json:"error,omitempty"`
	Items       []Item `json:"items"`
}

// PendingApproval 是一条挂起的审批（等待前端回包）。
//
// codex 的审批是「服务端请求」：它发来带 id 的请求，客户端必须回一个结果。
// 在 Web 控制台里这个回包由某个浏览器连接发起，所以 thread 必须把请求挂起、
// 记录 request id，等前端回包时再 Reply。
type PendingApproval struct {
	// RequestID 是 JSON-RPC 的 id（服务端请求自带，回包时要原样带回）。
	RequestID json.RawMessage `json:"requestId"`
	// Method 是三种 requestApproval 之一，或 requestUserInput。
	Method string `json:"method"`
	// Params 是原始 params（前端按形状渲染）。
	Params json.RawMessage `json:"params"`
	// ThreadID / TurnID / ItemID 从 params 里提出来，方便前端按会话定位。
	ThreadID string `json:"threadId,omitempty"`
	TurnID   string `json:"turnId,omitempty"`
	ItemID   string `json:"itemId,omitempty"`
	// ApprovalID 是 commandExecution 的 approvalId（同 itemId 可能有多个审批）。
	ApprovalID string `json:"approvalId,omitempty"`
	// ReceivedAtMs 是收到请求的时间。
	ReceivedAtMs int64 `json:"receivedAtMs"`
	// FromSubagent 为 true 表示这条审批来自子代理 thread，被父 thread 接管展示
	// （子代理 thread 不单独订阅，它的通知与审批都归到父 thread 上）。
	// AgentThreadID 是发来请求的那个子代理 thread id。
	FromSubagent  bool   `json:"fromSubagent,omitempty"`
	AgentThreadID string `json:"agentThreadId,omitempty"`
}

// Thread 是单个 thread 的运行时状态。
type Thread struct {
	ID     string
	sender Sender
	emit   Emitter

	mu sync.Mutex

	// 元数据（thread/start 或 thread/resume 的返回）
	meta ThreadMeta

	// turns 按到达顺序累积（最新在末尾）。
	turns []*Turn
	// itemIndex: itemID -> 所在 turn 的下标（delta 通知只带 itemId，要反查）。
	itemIndex map[string]int

	// 流式 delta 的累积缓冲：itemID -> 已收到的文本。
	// 因为 item/completed 到达时才是权威内容，这里只用于 UI 实时展示。
	streamText      map[string]string
	streamReasoning map[string]string
	streamCommand   map[string]string
	streamPlan      map[string]string

	// 挂起的审批：requestID(string) -> *PendingApproval
	pending map[string]*PendingApproval

	// status 是 thread 的活跃状态（idle / active / systemError / notLoaded）。
	status string
	// activeFlags 是 active 时的附加标记（waitingOnApproval / waitingOnUserInput）。
	activeFlags []string

	// tokenUsage 是当前 thread 的用量投影（由 thread/tokenUsage/updated 归约而来，
	// 见 tokenusage.go：上下文占用 / 缓存命中率都是后端算好的派生字段）。
	tokenUsage *TokenUsage
	// decode 记录「当前请求」的首 token 时刻与消息完成时刻（tok/s 用，见 decode.go）。
	decode *decodeTracker
	// decodeSamples 是已结算但还没被消费的 decode 样本（随 KindDecode 事件发出，
	// 由 gateway 累进 conversations.json 的 sessionStats）。
	decodeSamples []DecodeSample
	// diff 是本轮聚合 diff（turn/diff/updated）。
	diff string
	// plan 是 update_plan 的步骤清单（turn/plan/updated）。
	plan json.RawMessage

	// lastActive 是最近一次活动时间（空闲回收用）。
	lastActive time.Time

	// onSubagent 在 item 里发现子代理 thread id 时被调（manager 注入，用于把子代理
	// thread 登记进池子好接住它后续的审批请求）。nil = 不关心。
	onSubagent func(childID string)
}

// SetSubagentHook 注册「发现子代理 thread」的回调。
func (t *Thread) SetSubagentHook(fn func(childID string)) {
	t.mu.Lock()
	t.onSubagent = fn
	t.mu.Unlock()
}

// ThreadMeta 是 thread 的元数据。
type ThreadMeta struct {
	ID             string `json:"id"`
	Name           string `json:"name,omitempty"`
	Preview        string `json:"preview,omitempty"`
	Cwd            string `json:"cwd,omitempty"`
	Model          string `json:"model,omitempty"`
	ModelProvider  string `json:"modelProvider,omitempty"`
	ParentThreadID string `json:"parentThreadId,omitempty"`
	Ephemeral      bool   `json:"ephemeral,omitempty"`
	CreatedAt      int64  `json:"createdAt,omitempty"`
	UpdatedAt      int64  `json:"updatedAt,omitempty"`
	// Sandbox / ApprovalPolicy / ApprovalsReviewer 是 thread 级默认。
	Sandbox           string `json:"sandbox,omitempty"`
	ApprovalPolicy    string `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string `json:"approvalsReviewer,omitempty"`
	// CollaborationMode 是 Plan 模式（plan / default）。
	CollaborationMode string `json:"collaborationMode,omitempty"`
}

// New 创建一个 thread 状态对象。
func New(id string, sender Sender, emit Emitter) *Thread {
	return &Thread{
		ID:              id,
		meta:            ThreadMeta{ID: id},
		sender:          sender,
		emit:            emit,
		itemIndex:       make(map[string]int),
		decode:          newDecodeTracker(),
		streamText:      make(map[string]string),
		streamReasoning: make(map[string]string),
		streamCommand:   make(map[string]string),
		streamPlan:      make(map[string]string),
		pending:         make(map[string]*PendingApproval),
		status:          "idle",
		lastActive:      time.Now(),
	}
}

// Touch 更新最后活动时间。
func (t *Thread) Touch() {
	t.mu.Lock()
	t.lastActive = time.Now()
	t.mu.Unlock()
}

// LastActive 返回最后活动时间。
func (t *Thread) LastActive() time.Time {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.lastActive
}

// Status 返回 thread 状态与 activeFlags。
func (t *Thread) Status() (string, []string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.status, append([]string(nil), t.activeFlags...)
}

// Meta 返回元数据快照。
func (t *Thread) Meta() ThreadMeta {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.meta
}

// PendingCount 返回挂起的审批数。
func (t *Thread) PendingCount() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.pending)
}

// Snapshot 是给前端的一份完整状态快照（打开会话时先发它，再发增量）。
type Snapshot struct {
	Meta        ThreadMeta        `json:"meta"`
	Status      string            `json:"status"`
	ActiveFlags []string          `json:"activeFlags,omitempty"`
	Turns       []Turn            `json:"turns"`
	Pending     []PendingApproval `json:"pending,omitempty"`
	TokenUsage  *TokenUsage       `json:"tokenUsage,omitempty"`
	Diff        string            `json:"diff,omitempty"`
	Plan        json.RawMessage   `json:"plan,omitempty"`
}

// Snapshot 返回完整快照。
func (t *Thread) Snapshot() Snapshot {
	t.mu.Lock()
	defer t.mu.Unlock()
	turns := make([]Turn, 0, len(t.turns))
	for _, tv := range t.turns {
		cp := *tv
		// 必须用 make 而不是 append([]Item(nil), ...)：空切片会被 append 成 nil，
		// 序列化出来是 `"items":null`，前端 TurnView 对 null 调 .filter() 直接白屏。
		cp.Items = append(make([]Item, 0, len(tv.Items)), tv.Items...)
		turns = append(turns, cp)
	}
	pend := make([]PendingApproval, 0, len(t.pending))
	for _, p := range t.pending {
		pend = append(pend, *p)
	}
	var usage *TokenUsage
	if t.tokenUsage != nil {
		cp := *t.tokenUsage
		usage = &cp
	}
	return Snapshot{
		Meta:        t.meta,
		Status:      t.status,
		ActiveFlags: append([]string(nil), t.activeFlags...),
		Turns:       turns,
		Pending:     pend,
		TokenUsage:  usage,
		Diff:        t.diff,
		Plan:        t.plan,
	}
}

// TokenUsage 返回当前用量投影（副本；没有时返回 nil）。
func (t *Thread) TokenUsage() *TokenUsage {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.tokenUsage == nil {
		return nil
	}
	cp := *t.tokenUsage
	return &cp
}
