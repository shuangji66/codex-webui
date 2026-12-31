package thread

import "encoding/json"

// Item 是 19 种 ThreadItem 的统一表示。
//
// 为什么不按类型拆成 19 个 struct：协议里的 item 是**扁平联合体**（payload 直接平铺在
// 顶层，靠 `type` 判别），且前端需要原样拿到它来渲染不同卡片。这里只把跨类型通用的
// 字段（id / type / 生命周期时间）提出来，其余字段原样留在 Raw 里。
type Item struct {
	ID   string `json:"id"`
	Type string `json:"type"`

	// StartedAtMs / CompletedAtMs 由 item/started / item/completed 通知带的时间戳填充
	// （不在 item 本体里，是通知外层字段）。
	StartedAtMs   int64 `json:"startedAtMs,omitempty"`
	CompletedAtMs int64 `json:"completedAtMs,omitempty"`

	// Raw 是完整的原始 item JSON（含上面提过的字段），前端按 type 取用。
	Raw json.RawMessage `json:"raw,omitempty"`
}

// 19 种 ThreadItem 类型常量（0.180.0 v2 schema）。
const (
	ItemUserMessage        = "userMessage"
	ItemAgentMessage       = "agentMessage"
	ItemReasoning          = "reasoning"
	ItemCommandExecution   = "commandExecution"
	ItemFileChange         = "fileChange"
	ItemMcpToolCall        = "mcpToolCall"
	ItemDynamicToolCall    = "dynamicToolCall"
	ItemWebSearch          = "webSearch"
	ItemPlan               = "plan"
	ItemHookPrompt         = "hookPrompt"
	ItemFunctionCallOutput = "functionCallOutput"
	ItemCollabAgentCall    = "collabAgentToolCall"
	ItemSubAgentActivity   = "subAgentActivity"
	ItemSleep              = "sleep"
	ItemImageView          = "imageView"
	ItemImageGeneration    = "imageGeneration"
	ItemEnteredReviewMode  = "enteredReviewMode"
	ItemExitedReviewMode   = "exitedReviewMode"
	ItemContextCompaction  = "contextCompaction"
)

// ParseItem 解析一条原始 item JSON。
//
// 生命周期时间戳有两个来源（0.180.0 实测）：
//   - `item/started` / `item/completed` 通知把它们放在**外层**（`startedAtMs` /
//     `completedAtMs`），由 `onItemStarted` / `onItemCompleted` 再填进 Item；
//   - `thread/turns/list`（历史回放，`itemsView: "full"`）与 `thread/read` 把它们放在
//     **item 本体上**（`ThreadItem` 的公共属性 `startedAtMs` / `completedAtMs`）。
// 以前这里只取 id/type，历史里回来的时间戳就丢了——用户消息与最终回答的时间都显示不出来。
// 通知外层值优先（调用方拿到后还会覆盖），这里先把本体里的读出来。
func ParseItem(raw json.RawMessage) (Item, error) {
	var head struct {
		ID            string `json:"id"`
		Type          string `json:"type"`
		StartedAtMs   int64  `json:"startedAtMs"`
		CompletedAtMs int64  `json:"completedAtMs"`
	}
	if err := json.Unmarshal(raw, &head); err != nil {
		return Item{}, err
	}
	return Item{
		ID:            head.ID,
		Type:          head.Type,
		StartedAtMs:   head.StartedAtMs,
		CompletedAtMs: head.CompletedAtMs,
		Raw:           append(json.RawMessage(nil), raw...),
	}, nil
}

// ---- 若干 item 的只读视图（给历史摘要 / 标题用，避免前端拿到整份 raw 再解析） ----

// UserMessageText 返回 userMessage item 的文本拼接。
func (it Item) UserMessageText() string {
	if it.Type != ItemUserMessage {
		return ""
	}
	var v struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(it.Raw, &v); err != nil {
		return ""
	}
	var out string
	for _, c := range v.Content {
		if c.Type == "text" {
			out += c.Text
		}
	}
	return out
}

// AgentMessageText 返回 agentMessage item 的文本。
func (it Item) AgentMessageText() string {
	if it.Type != ItemAgentMessage {
		return ""
	}
	var v struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(it.Raw, &v); err != nil {
		return ""
	}
	return v.Text
}

// IsTerminal 报告 item 是否已经有终态（用于 UI 判断还在转圈的卡片）。
func (it Item) IsTerminal() bool {
	if it.CompletedAtMs > 0 {
		return true
	}
	// item/completed 之外，有些类型在 item 本体里带 status 字段。
	var v struct {
		Status string `json:"status"`
	}
	if err := json.Unmarshal(it.Raw, &v); err != nil || v.Status == "" {
		return false
	}
	switch v.Status {
	case "inProgress":
		return false
	default:
		return true
	}
}

// SubagentThreadIDs 返回这个 item 提到的子代理 thread id。
//
// 两个来源（都是协议直出的，不用猜）：
//   - `collabAgentToolCall.receiverThreadIds[]`：spawnAgent 时就带上了新子代理的 id；
//   - `subAgentActivity.agentThreadId`：子代理活动通知里也带一份。
//
// manager 用它在父 thread 上登记子代理 thread：子代理不单独订阅，但它的审批请求
// 得有人接（否则 codex 只能收到 -32601，审批直接被拒）。
func (it Item) SubagentThreadIDs() []string {
	var out []string
	switch it.Type {
	case ItemCollabAgentCall:
		var v struct {
			ReceiverThreadIDs []string `json:"receiverThreadIds"`
		}
		if json.Unmarshal(it.Raw, &v) == nil {
			for _, id := range v.ReceiverThreadIDs {
				if id != "" {
					out = append(out, id)
				}
			}
		}
	case ItemSubAgentActivity:
		var v struct {
			AgentThreadID string `json:"agentThreadId"`
		}
		if json.Unmarshal(it.Raw, &v) == nil && v.AgentThreadID != "" {
			out = append(out, v.AgentThreadID)
		}
	}
	return out
}
