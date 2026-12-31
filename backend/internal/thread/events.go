package thread

import (
	"encoding/json"
	"strings"
	"time"
)

// 事件种类（推给前端的 kind）。与 codex 的 method 名保持一一对应，
// 前端按 kind 分派；这里只做少量归一化（如 delta 归到 item 上）。
const (
	KindSnapshot       = "snapshot"
	KindThreadStarted  = "thread/started"
	KindStatusChanged  = "thread/status/changed"
	KindNameUpdated    = "thread/name/updated"
	KindSettingsUpdate = "thread/settings/updated"
	KindTurnStarted    = "turn/started"
	KindTurnCompleted  = "turn/completed"
	KindItemStarted    = "item/started"
	KindItemCompleted  = "item/completed"
	KindItemDelta      = "item/delta"
	KindTurnDiff       = "turn/diff/updated"
	KindTurnPlan       = "turn/plan/updated"
	KindTokenUsage     = "thread/tokenUsage/updated"
	// KindDecode 是 host 侧量出来的 decode 样本（tok/s 用，见 decode.go）。
	KindDecode           = "thread/decode"
	KindApproval         = "approval/request"
	KindApprovalResolved = "approval/resolved"
	KindError            = "error"
	KindWarning          = "warning"
	KindQueueChanged     = "thread/queue/changed"
	KindCompacted        = "thread/compacted"
	// KindItemsPruned 广播「本轮结束时仍未闭合、且不在 turn/completed 最终 items 里的 item」
	// 被清理的消息：主要来源是 turn/steer 打断半截流式输出后留下的 agentMessage
	// （codex 不会给它发 item/completed，reload 历史也不带它）。
	KindItemsPruned = "items/pruned"
)

// HandleNotification 处理一条 thread 相关通知（由 manager 从 appserver 分发过来）。
//
// 只有带 threadId 的通知会走到这里（threadId 匹配本 thread）；不匹配的返回 false，
// 由调用方决定怎么处理。
func (t *Thread) HandleNotification(method string, params json.RawMessage) {
	t.mu.Lock()
	t.lastActive = time.Now()
	t.mu.Unlock()

	switch method {
	case "thread/started":
		t.onThreadStarted(params)
	case "thread/status/changed":
		t.onStatusChanged(params)
	case "thread/name/updated":
		t.onNameUpdated(params)
	case "thread/settings/updated":
		t.onSettingsUpdated(params)
	case "turn/started":
		t.onTurnStarted(params)
	case "turn/completed":
		t.onTurnCompleted(params)
	case "item/started":
		t.onItemStarted(params)
	case "item/completed":
		t.onItemCompleted(params)
	case "item/agentMessage/delta":
		t.onTextDelta(params, "agentMessage")
	case "item/reasoning/textDelta":
		t.onTextDelta(params, "reasoning")
	case "item/reasoning/summaryTextDelta":
		t.onReasoningSummaryDelta(params)
	case "item/commandExecution/outputDelta":
		t.onCommandOutputDelta(params)
	case "item/fileChange/outputDelta":
		t.onFileChangeOutputDelta(params)
	case "item/fileChange/patchUpdated":
		t.onFileChangePatchUpdated(params)
	case "item/plan/delta":
		t.onPlanDelta(params)
	case "turn/diff/updated":
		t.onTurnDiff(params)
	case "turn/plan/updated":
		t.onTurnPlan(params)
	case "thread/tokenUsage/updated":
		t.onTokenUsage(params)
	case "thread/queue/changed":
		t.emitThread(KindQueueChanged, map[string]any{"threadId": t.ID})
	case "thread/compacted":
		t.emitThread(KindCompacted, params)
	case "error":
		t.onError(params)
	case "warning":
		t.emitThread(KindWarning, params)
	case "serverRequest/resolved":
		t.onServerRequestResolved(params)
	default:
		// 未处理的通知：原样透传给前端（前端可能自己关心）。
		t.emitThread(method, params)
	}
}

// HandleRequest 处理一条服务端请求（审批 / 提问）。返回 false 表示不是本 thread 的。
func (t *Thread) HandleRequest(id json.RawMessage, method string, params json.RawMessage) bool {
	return t.handleRequest(id, method, params, "")
}

// HandleChildRequest 处理一条**子代理 thread** 发来的请求（审批 / 提问）。
//
// 子代理 thread 不单独订阅：它发来的请求归到父 thread 上挂起、展示，前端只在
// 父会话里看到这张审批卡。childID 是子代理自己的 thread id（记进 PendingApproval，
// 界面据此提示「子代理在请求审批」）。
//
// 不能直接走 HandleRequest：它会按 params.threadId 校验归属，而那个字段是子代理
// 自己的 id，永远不等于父 thread 的 id，会被当成「不是本 thread 的」丢掉。
func (t *Thread) HandleChildRequest(id json.RawMessage, method string, params json.RawMessage, childID string) bool {
	return t.handleRequest(id, method, params, childID)
}

func (t *Thread) handleRequest(id json.RawMessage, method string, params json.RawMessage, childID string) bool {
	switch method {
	case "item/commandExecution/requestApproval",
		"item/fileChange/requestApproval",
		"item/permissions/requestApproval",
		"item/tool/requestUserInput",
		"mcpServer/elicitation/request":
	default:
		return false
	}

	pa := PendingApproval{
		RequestID:    append(json.RawMessage(nil), id...),
		Method:       method,
		Params:       append(json.RawMessage(nil), params...),
		ReceivedAtMs: time.Now().UnixMilli(),
	}
	// 从 params 里提取定位字段（不同方法字段名不同）。
	var head struct {
		ThreadID   string `json:"threadId"`
		TurnID     string `json:"turnId"`
		ItemID     string `json:"itemId"`
		ApprovalID string `json:"approvalId"`
	}
	_ = json.Unmarshal(params, &head)
	pa.ThreadID = head.ThreadID
	pa.TurnID = head.TurnID
	pa.ItemID = head.ItemID
	pa.ApprovalID = head.ApprovalID
	if childID != "" {
		// 子代理的请求：threadId 是子代理自己的，不做归属校验，改为标记来源。
		pa.FromSubagent = true
		pa.AgentThreadID = childID
	} else if pa.ThreadID != "" && pa.ThreadID != t.ID {
		return false
	}

	t.mu.Lock()
	t.pending[ApprovalKey(id)] = &pa
	// 审批挂起时 thread 的 activeFlags 会带 waitingOnApproval；这里乐观地标一下，
	// 真正的状态仍以 thread/status/changed 为准。
	t.mu.Unlock()

	t.emitThread(KindApproval, pa)
	return true
}

// Pending 返回当前挂起的审批列表。
func (t *Thread) Pending() []PendingApproval {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]PendingApproval, 0, len(t.pending))
	for _, p := range t.pending {
		out = append(out, *p)
	}
	return out
}

// ApprovalKey 把 JSON-RPC 的 id（**可能是数字也可能是字符串**，见 RequestId schema：
// `anyOf: string | int64`）归一成挂起表里的键。
//
// codex 0.180.0 实测服务端请求的 id 是数字（`{"id":0,"method":"item/...requestApproval"}`），
// 而前端拿到的是 JSON 里的原值（`0`），回传时也会是数字。键必须两种形态都落到同一个值，
// 否则 `pending["0"]` 与前端回传的 `0` 对不上 → 前端看到 404「该审批已不存在」。
func ApprovalKey(id json.RawMessage) string {
	s := strings.TrimSpace(string(id))
	// 字符串 id 去掉外层引号：`"abc"` 与 `abc` 视为同一个键（前端传的是裸字符串）。
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var unquoted string
		if err := json.Unmarshal([]byte(s), &unquoted); err == nil {
			return unquoted
		}
	}
	return s
}

// Resolve 由前端回包：把决定转成 codex 要的响应格式并 Reply。
//
// method 是挂起请求的 method（决定响应体的形状）：
//   - item/commandExecution/requestApproval → {decision}
//   - item/fileChange/requestApproval        → {decision}
//   - item/permissions/requestApproval       → {permissions, scope}
//   - item/tool/requestUserInput             → {answers}
//
// requestID 是前端传回的 id 文本（数字 id 会以 `"0"` 这种字符串形式到达），
// 用 ApprovalKey 归一后再查挂起表。
func (t *Thread) Resolve(requestID string, body json.RawMessage) error {
	key := ApprovalKey(json.RawMessage(requestID))
	t.mu.Lock()
	pa, ok := t.pending[key]
	if ok {
		delete(t.pending, key)
	}
	t.mu.Unlock()
	if !ok {
		return ErrNoPending
	}

	var result any
	if err := json.Unmarshal(body, &result); err != nil {
		return err
	}
	if err := t.sender.Reply(pa.RequestID, result); err != nil {
		return err
	}
	t.emitThread(KindApprovalResolved, map[string]any{"requestId": pa.RequestID})
	return nil
}

// ResolveError 回一个错误响应（例如前端明确拒绝、或超时）。
func (t *Thread) ResolveError(requestID string, code int, message string) error {
	key := ApprovalKey(json.RawMessage(requestID))
	t.mu.Lock()
	pa, ok := t.pending[key]
	if ok {
		delete(t.pending, key)
	}
	t.mu.Unlock()
	if !ok {
		return ErrNoPending
	}
	if err := t.sender.ReplyError(pa.RequestID, code, message); err != nil {
		return err
	}
	t.emitThread(KindApprovalResolved, map[string]any{"requestId": pa.RequestID})
	return nil
}

// ---- 各通知的具体处理 ----

func (t *Thread) onThreadStarted(params json.RawMessage) {
	var p struct {
		Thread json.RawMessage `json:"thread"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.applyThreadJSONLocked(p.Thread)
	t.mu.Unlock()
	t.emitThread(KindThreadStarted, params)
}

func (t *Thread) onStatusChanged(params json.RawMessage) {
	var p struct {
		Status struct {
			Type        string   `json:"type"`
			ActiveFlags []string `json:"activeFlags"`
		} `json:"status"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.status = p.Status.Type
	t.activeFlags = p.Status.ActiveFlags
	t.mu.Unlock()
	t.emitThread(KindStatusChanged, map[string]any{
		"threadId": t.ID, "status": p.Status.Type, "activeFlags": p.Status.ActiveFlags,
	})
}

func (t *Thread) onNameUpdated(params json.RawMessage) {
	var p struct {
		ThreadName *string `json:"threadName"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	if p.ThreadName != nil {
		t.meta.Name = *p.ThreadName
	}
	t.mu.Unlock()
	t.emitThread(KindNameUpdated, params)
}

func (t *Thread) onSettingsUpdated(params json.RawMessage) {
	var p struct {
		ThreadSettings json.RawMessage `json:"threadSettings"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	// 只把前端关心的几个字段更新进 meta。
	var s struct {
		ApprovalPolicy    json.RawMessage `json:"approvalPolicy"`
		ApprovalsReviewer string          `json:"approvalsReviewer"`
		SandboxPolicy     struct {
			Type string `json:"type"`
		} `json:"sandboxPolicy"`
		CollaborationMode *struct {
			Mode string `json:"mode"`
		} `json:"collaborationMode"`
		Model string `json:"model"`
		Cwd   string `json:"cwd"`
	}
	if err := json.Unmarshal(p.ThreadSettings, &s); err == nil {
		t.mu.Lock()
		if s.Model != "" {
			t.meta.Model = s.Model
		}
		if s.Cwd != "" {
			t.meta.Cwd = s.Cwd
		}
		if s.SandboxPolicy.Type != "" {
			t.meta.Sandbox = sandboxTypeToMode(s.SandboxPolicy.Type)
		}
		if s.ApprovalsReviewer != "" {
			t.meta.ApprovalsReviewer = s.ApprovalsReviewer
		}
		if s.CollaborationMode != nil {
			t.meta.CollaborationMode = s.CollaborationMode.Mode
		}
		if len(s.ApprovalPolicy) > 0 {
			t.meta.ApprovalPolicy = approvalPolicyString(s.ApprovalPolicy)
		}
		t.mu.Unlock()
	}
	t.emitThread(KindSettingsUpdate, p.ThreadSettings)
}

func (t *Thread) onTurnStarted(params json.RawMessage) {
	var p struct {
		Turn json.RawMessage `json:"turn"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.upsertTurnLocked(p.Turn)
	t.mu.Unlock()
	t.emitThread(KindTurnStarted, params)
}

func (t *Thread) onTurnCompleted(params json.RawMessage) {
	var p struct {
		Turn json.RawMessage `json:"turn"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.upsertTurnLocked(p.Turn)
	// 轮次结束：把流式缓冲清掉（权威内容已经在 turn.items 里）。
	t.clearStreamsLocked()
	// turn/completed 的 items 并不含本轮全部条目（实测连首条 userMessage 都不一定带），
	// 所以不能按它整表覆盖；但**被 steer 或 interrupt 打断的那半截流式 agentMessage**
	// 只有 item/started、永远没有 item/completed，也不在完成列表里 → 顺手清掉。
	var pruned []string
	for i := range t.turns {
		tv := t.turns[i]
		if tv.Status == "inProgress" {
			continue
		}
		keep := make([]Item, 0, len(tv.Items))
		for _, it := range tv.Items {
			if it.Type == ItemAgentMessage && it.CompletedAtMs == 0 {
				pruned = append(pruned, it.ID)
				delete(t.itemIndex, it.ID)
				continue
			}
			keep = append(keep, it)
		}
		tv.Items = keep
	}
	t.mu.Unlock()
	if len(pruned) > 0 {
		t.emitThread(KindItemsPruned, map[string]any{"threadId": t.ID, "itemIds": pruned})
	}
	t.emitThread(KindTurnCompleted, params)
}

func (t *Thread) onItemStarted(params json.RawMessage) {
	var p struct {
		Item        json.RawMessage `json:"item"`
		TurnID      string          `json:"turnId"`
		StartedAtMs int64           `json:"startedAtMs"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	it, err := ParseItem(p.Item)
	if err != nil {
		return
	}
	// 通知外层时间戳优先（item 本体上可能也带一份，ParseItem 已读出来）。
	if p.StartedAtMs != 0 {
		it.StartedAtMs = p.StartedAtMs
	}

	t.mu.Lock()
	t.addItemLocked(p.TurnID, it)
	hook := t.onSubagent
	t.mu.Unlock()
	t.notifySubagents(it, hook)
	t.emitThread(KindItemStarted, params)
}

func (t *Thread) onItemCompleted(params json.RawMessage) {
	var p struct {
		Item          json.RawMessage `json:"item"`
		TurnID        string          `json:"turnId"`
		CompletedAtMs int64           `json:"completedAtMs"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	it, err := ParseItem(p.Item)
	if err != nil {
		return
	}
	if p.CompletedAtMs != 0 {
		it.CompletedAtMs = p.CompletedAtMs
	}

	t.mu.Lock()
	t.replaceItemLocked(p.TurnID, it)
	// 该 item 的流式缓冲不再需要。
	delete(t.streamText, it.ID)
	delete(t.streamReasoning, it.ID)
	delete(t.streamCommand, it.ID)
	delete(t.streamPlan, it.ID)
	// decode 计时：记下 agentMessage 的完成时刻（首 token 时刻在 delta 里记过，
	// 输出 token 要等随后的 tokenUsage 通知）。
	if t.decode != nil {
		t.decode.noteMessageCompleted(it.Type, it.ID, it.CompletedAtMs)
	}
	hook := t.onSubagent
	t.mu.Unlock()
	t.notifySubagents(it, hook)
	t.emitThread(KindItemCompleted, params)
}

// notifySubagents 把 item 里提到的子代理 thread id 逐个交给 hook（不持锁调用）。
func (t *Thread) notifySubagents(it Item, hook func(string)) {
	if hook == nil {
		return
	}
	for _, id := range it.SubagentThreadIDs() {
		hook(id)
	}
}

func (t *Thread) onTextDelta(params json.RawMessage, kind string) {
	var p struct {
		ItemID       string `json:"itemId"`
		Delta        string `json:"delta"`
		ContentIndex *int   `json:"contentIndex"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	if kind == "reasoning" {
		t.streamReasoning[p.ItemID] += p.Delta
	} else {
		t.streamText[p.ItemID] += p.Delta
	}
	// decode 计时：本次请求的第一条非空 delta 到达时记下首 token 时刻。
	if t.decode != nil {
		t.decode.noteFirstToken(p.Delta, time.Now())
	}
	t.mu.Unlock()
	payload := map[string]any{
		"itemId": p.ItemID, "kind": kind, "delta": p.Delta,
	}
	// reasoning 的 content[] 是多段数组，codex 用 contentIndex 指出写哪一段。
	if p.ContentIndex != nil {
		payload["contentIndex"] = *p.ContentIndex
	}
	t.emitThread(KindItemDelta, payload)
}

func (t *Thread) onReasoningSummaryDelta(params json.RawMessage) {
	var p struct {
		ItemID       string `json:"itemId"`
		Delta        string `json:"delta"`
		SummaryIndex *int   `json:"summaryIndex"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.streamReasoning[p.ItemID] += p.Delta
	// decode 计时：reasoning 的 summary delta 也是「模型的第一个 token」
	// （dsh 的 isTokenDelta 把 reasoning 算首 token；codex 的思考走这个通知）。
	if t.decode != nil {
		t.decode.noteFirstToken(p.Delta, time.Now())
	}
	t.mu.Unlock()
	payload := map[string]any{
		"itemId": p.ItemID, "kind": "reasoningSummary", "delta": p.Delta,
	}
	if p.SummaryIndex != nil {
		payload["summaryIndex"] = *p.SummaryIndex
	}
	t.emitThread(KindItemDelta, payload)
}

func (t *Thread) onCommandOutputDelta(params json.RawMessage) {
	var p struct {
		ItemID string `json:"itemId"`
		Delta  string `json:"delta"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.streamCommand[p.ItemID] += p.Delta
	t.mu.Unlock()
	t.emitThread(KindItemDelta, map[string]any{
		"itemId": p.ItemID, "kind": "commandOutput", "delta": p.Delta,
	})
}

func (t *Thread) onFileChangeOutputDelta(params json.RawMessage) {
	var p struct {
		ItemID string `json:"itemId"`
		Delta  string `json:"delta"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.emitThread(KindItemDelta, map[string]any{
		"itemId": p.ItemID, "kind": "fileChangeOutput", "delta": p.Delta,
	})
}

func (t *Thread) onFileChangePatchUpdated(params json.RawMessage) {
	var p struct {
		ItemID  string          `json:"itemId"`
		Changes json.RawMessage `json:"changes"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	// 把最新 changes 写回 item 本体（fileChange 的 changes 字段）。
	t.mu.Lock()
	t.patchItemLocked(p.ItemID, func(raw map[string]any) {
		var changes any
		if json.Unmarshal(p.Changes, &changes) == nil {
			raw["changes"] = changes
		}
	})
	t.mu.Unlock()
	t.emitThread("item/fileChange/patchUpdated", params)
}

func (t *Thread) onPlanDelta(params json.RawMessage) {
	var p struct {
		ItemID string `json:"itemId"`
		Delta  string `json:"delta"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.streamPlan[p.ItemID] += p.Delta
	t.mu.Unlock()
	t.emitThread(KindItemDelta, map[string]any{
		"itemId": p.ItemID, "kind": "plan", "delta": p.Delta,
	})
}

func (t *Thread) onTurnDiff(params json.RawMessage) {
	var p struct {
		Diff string `json:"diff"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	t.mu.Lock()
	t.diff = p.Diff
	t.mu.Unlock()
	t.emitThread(KindTurnDiff, p)
}

func (t *Thread) onTurnPlan(params json.RawMessage) {
	t.mu.Lock()
	t.plan = append(json.RawMessage(nil), params...)
	t.mu.Unlock()
	t.emitThread(KindTurnPlan, params)
}

func (t *Thread) onTokenUsage(params json.RawMessage) {
	// 解析成强类型投影（上下文占用 / 缓存命中率由后端算，见 tokenusage.go），
	// 原始 params 只在解析失败时原样透传（老版本 / 形状变化时不至于整条丢掉）。
	v, ok := ParseTokenUsage(params)
	t.mu.Lock()
	if ok {
		v = mergeTokenUsage(t.tokenUsage, v)
		t.tokenUsage = v
		// decode 结算：每次 tokenUsage 代表一次请求结束（实测 0.180.0：
		// item/completed → tokenUsage → turn/completed）。用 last.outputTokens
		// 补分子，然后把计时清零（下一次请求重新计首 token）。
		// 压缩标记（只有 totalTokens）不结算——那次没有请求。
		if t.decode != nil && !v.Last.isCompactionMarker() {
			if smp := t.decode.take(v.TurnID); smp != nil && v.Last.OutputTokens > 0 {
				smp.Tokens = v.Last.OutputTokens
				// 超过上限的样本丢弃（上游把整段回复合并下发 → 速度虚高）。
				if float64(smp.Tokens)/(float64(smp.Ms)/1000) <= MaxGenerationTPS {
					t.decodeSamples = append(t.decodeSamples, *smp)
				}
			}
		}
	}
	samples := t.decodeSamples
	if len(samples) > 0 {
		t.decodeSamples = nil
	}
	t.mu.Unlock()
	if ok {
		if len(samples) > 0 {
			t.emitThread(KindDecode, samples)
		}
		t.emitThread(KindTokenUsage, v)
		return
	}
	if len(samples) > 0 {
		t.emitThread(KindDecode, samples)
	}
	t.emitThread(KindTokenUsage, params)
}

func (t *Thread) onError(params json.RawMessage) {
	t.emitThread(KindError, params)
}

func (t *Thread) onServerRequestResolved(params json.RawMessage) {
	// 服务端自己把请求解掉了（例如超时/中断）：清掉挂起并通知前端。
	var p struct {
		RequestID json.RawMessage `json:"requestId"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	key := ApprovalKey(p.RequestID)
	t.mu.Lock()
	delete(t.pending, key)
	t.mu.Unlock()
	t.emitThread(KindApprovalResolved, map[string]any{"requestId": p.RequestID})
}

// ---- 内部工具 ----

func (t *Thread) emitThread(kind string, data any) {
	if t.emit != nil {
		t.emit.Emit(t.ID, kind, data)
	}
}

// applyThreadJSONLocked 把一条 Thread JSON 的字段更新进 meta（调用方持锁）。
func (t *Thread) applyThreadJSONLocked(raw json.RawMessage) {
	if len(raw) == 0 {
		return
	}
	var th struct {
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
	}
	if err := json.Unmarshal(raw, &th); err != nil {
		return
	}
	if th.ID != "" {
		t.meta.ID = th.ID
	}
	if th.Name != nil {
		t.meta.Name = *th.Name
	}
	if th.Preview != "" {
		t.meta.Preview = th.Preview
	}
	if th.Cwd != "" {
		t.meta.Cwd = th.Cwd
	}
	if th.Model != nil {
		t.meta.Model = *th.Model
	}
	if th.ModelProvider != "" {
		t.meta.ModelProvider = th.ModelProvider
	}
	if th.ParentThreadID != nil {
		t.meta.ParentThreadID = *th.ParentThreadID
	}
	t.meta.Ephemeral = th.Ephemeral
	if th.CreatedAt > 0 {
		t.meta.CreatedAt = th.CreatedAt
	}
	if th.UpdatedAt > 0 {
		t.meta.UpdatedAt = th.UpdatedAt
	}
	if th.Status.Type != "" {
		t.status = th.Status.Type
	}
}

// upsertTurnLocked 把一条 Turn JSON 合并进 turns（调用方持锁）。
func (t *Thread) upsertTurnLocked(raw json.RawMessage) {
	var tv struct {
		ID          string            `json:"id"`
		ClientTurn  *string           `json:"clientTurnId"`
		Status      string            `json:"status"`
		StartedAt   *int64            `json:"startedAt"`
		CompletedAt *int64            `json:"completedAt"`
		DurationMs  *int64            `json:"durationMs"`
		Error       json.RawMessage   `json:"error"`
		Items       []json.RawMessage `json:"items"`
	}
	if err := json.Unmarshal(raw, &tv); err != nil || tv.ID == "" {
		return
	}
	turn := t.findOrCreateTurnLocked(tv.ID)
	turn.Status = tv.Status
	if tv.ClientTurn != nil {
		turn.ClientTurn = *tv.ClientTurn
	}
	if tv.StartedAt != nil {
		turn.StartedAt = *tv.StartedAt
	}
	if tv.CompletedAt != nil {
		turn.CompletedAt = *tv.CompletedAt
	}
	if tv.DurationMs != nil {
		turn.DurationMs = *tv.DurationMs
	}
	if len(tv.Error) > 0 && string(tv.Error) != "null" {
		turn.Error = string(tv.Error)
	}
	// 响应里带的 items 是权威的：按 id 覆盖或追加。
	for _, rawItem := range tv.Items {
		if it, err := ParseItem(rawItem); err == nil && it.ID != "" {
			t.replaceItemInTurnLocked(turn, it)
		}
	}
}

func (t *Thread) findOrCreateTurnLocked(turnID string) *Turn {
	for _, tv := range t.turns {
		if tv.ID == turnID {
			return tv
		}
	}
	tv := &Turn{ID: turnID, Items: []Item{}}
	t.turns = append(t.turns, tv)
	return tv
}

// addItemLocked 把 item 放进指定 turn（不存在就建）。
func (t *Thread) addItemLocked(turnID string, it Item) {
	turn := t.findOrCreateTurnLocked(turnID)
	// 已存在同 id 的 item：就地更新。
	for i := range turn.Items {
		if turn.Items[i].ID == it.ID {
			turn.Items[i] = it
			t.itemIndex[it.ID] = indexOfTurn(t.turns, turn)
			return
		}
	}
	turn.Items = append(turn.Items, it)
	t.itemIndex[it.ID] = indexOfTurn(t.turns, turn)
}

// replaceItemLocked 用完成态 item 覆盖（或追加）。
func (t *Thread) replaceItemLocked(turnID string, it Item) {
	turn := t.findOrCreateTurnLocked(turnID)
	t.replaceItemInTurnLocked(turn, it)
}

func (t *Thread) replaceItemInTurnLocked(turn *Turn, it Item) {
	for i := range turn.Items {
		if turn.Items[i].ID == it.ID {
			// 保留 startedAt（完成态 JSON 里通常不带它）。
			if it.StartedAtMs == 0 {
				it.StartedAtMs = turn.Items[i].StartedAtMs
			}
			turn.Items[i] = it
			t.itemIndex[it.ID] = indexOfTurn(t.turns, turn)
			return
		}
	}
	turn.Items = append(turn.Items, it)
	t.itemIndex[it.ID] = indexOfTurn(t.turns, turn)
}

func indexOfTurn(turns []*Turn, target *Turn) int {
	for i, tv := range turns {
		if tv == target {
			return i
		}
	}
	return -1
}

// patchItemLocked 就地改某 item 的原始 JSON（用于 patchUpdated 这类增量字段）。
func (t *Thread) patchItemLocked(itemID string, fn func(map[string]any)) {
	idx, ok := t.itemIndex[itemID]
	if !ok || idx < 0 || idx >= len(t.turns) {
		return
	}
	turn := t.turns[idx]
	for i := range turn.Items {
		if turn.Items[i].ID != itemID {
			continue
		}
		var raw map[string]any
		if err := json.Unmarshal(turn.Items[i].Raw, &raw); err != nil {
			return
		}
		fn(raw)
		if b, err := json.Marshal(raw); err == nil {
			turn.Items[i].Raw = b
		}
		return
	}
}

func (t *Thread) clearStreamsLocked() {
	t.streamText = make(map[string]string)
	t.streamReasoning = make(map[string]string)
	t.streamCommand = make(map[string]string)
	t.streamPlan = make(map[string]string)
}

// sandboxTypeToMode 把 SandboxPolicy 的 type 转成 SandboxMode 的三个词。
func sandboxTypeToMode(t string) string {
	switch strings.ToLower(t) {
	case "workspacewrite":
		return "workspace-write"
	case "dangerfullaccess":
		return "danger-full-access"
	case "readonly", "externalsandbox":
		return "read-only"
	}
	return t
}

// approvalPolicyString 把 AskForApproval 的 JSON 值转成展示用字符串。
func approvalPolicyString(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Granular json.RawMessage `json:"granular"`
	}
	if json.Unmarshal(raw, &obj) == nil && len(obj.Granular) > 0 {
		return "granular"
	}
	return ""
}

// ApplyStartResponse 把 thread/start / thread/resume 响应顶层的字段写进 meta。
//
// 这些字段（sandbox / approvalPolicy / approvalsReviewer / model / cwd / serviceTier）
// 不在 Thread 对象里，而在响应顶层——thread/started 通知只带 thread 对象，
// 所以必须由 manager 在拿到响应后显式喂进来。
func (t *Thread) ApplyStartResponse(raw json.RawMessage, fromResume bool) {
	if len(raw) == 0 {
		return
	}
	var r struct {
		Thread            json.RawMessage `json:"thread"`
		Cwd               string          `json:"cwd"`
		Model             string          `json:"model"`
		ModelProvider     string          `json:"modelProvider"`
		ApprovalsReviewer string          `json:"approvalsReviewer"`
		ApprovalPolicy    json.RawMessage `json:"approvalPolicy"`
		Sandbox           json.RawMessage `json:"sandbox"`
		CollaborationMode *struct {
			Mode string `json:"mode"`
		} `json:"collaborationMode"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(r.Thread) > 0 {
		t.applyThreadJSONLocked(r.Thread)
	}
	if r.Cwd != "" {
		t.meta.Cwd = r.Cwd
	}
	if r.Model != "" {
		t.meta.Model = r.Model
	}
	if r.ModelProvider != "" {
		t.meta.ModelProvider = r.ModelProvider
	}
	if r.ApprovalsReviewer != "" {
		t.meta.ApprovalsReviewer = r.ApprovalsReviewer
	}
	if len(r.ApprovalPolicy) > 0 {
		if v := approvalPolicyString(r.ApprovalPolicy); v != "" {
			t.meta.ApprovalPolicy = v
		}
	}
	// 已知坑：thread/resume 响应里的顶层 sandbox 即使对 workspace-write thread 也常返回
	// {"type":"readOnly"}（0.180.0 实测）。resume 时若调用方指定了 Sandbox，用调用方的；
	// 没指定则保留现有 meta.Sandbox，不拿 resume 响应的这个值覆盖。
	if !fromResume && len(r.Sandbox) > 0 {
		// sandbox 是 SandboxPolicy 联合体（{type:"workspaceWrite",...}）或 SandboxMode 字符串。
		var s string
		if json.Unmarshal(r.Sandbox, &s) == nil && s != "" {
			t.meta.Sandbox = s
		} else {
			var obj struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(r.Sandbox, &obj) == nil && obj.Type != "" {
				t.meta.Sandbox = sandboxTypeToMode(obj.Type)
			}
		}
	}
	if r.CollaborationMode != nil {
		t.meta.CollaborationMode = r.CollaborationMode.Mode
	}
}

// SetMetaStatus 设置 thread 状态（用于 thread/start 响应里没有 status 时的初始值）。
func (t *Thread) SetMetaStatus(status string) {
	t.mu.Lock()
	if status != "" {
		t.status = status
	}
	t.mu.Unlock()
}

// SeedTurns 用历史查询（thread/turns/list）的结果初始化 turns。
//
// 为什么需要它：thread/resume 推荐带 excludeTurns: true（避免全量回填被标 deprecated），
// 此时 Snapshot().Turns 是空的；打开旧会话时必须先拉历史填进来，否则用户看到一片空白。
// 只在没有实时 turn 内容时调用（打开会话的初始阶段）。
func (t *Thread) SeedTurns(raws []json.RawMessage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.turns = nil
	t.itemIndex = make(map[string]int)
	for _, raw := range raws {
		// 按 items 顺序填 itemIndex。
		t.upsertTurnLocked(raw)
	}
}

// SetMetaSandbox 显式设置 meta 中的沙箱模式（用于 resume 覆盖 codex 的默认 readOnly 返回值）。
func (t *Thread) SetMetaSandbox(mode string) {
	if mode == "" {
		return
	}
	t.mu.Lock()
	t.meta.Sandbox = mode
	t.mu.Unlock()
}
