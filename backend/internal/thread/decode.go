package thread

import (
	"strings"
	"time"
)

// Decode 统计：每个模型请求「首 token → 消息完成」的耗时与输出 token，
// 口径对齐 dsh 的 `sessionStats` 投影（`decodeMs = 首个 token delta → assembled message`）。
//
// # 为什么要有它
//
// codex 的 `thread/tokenUsage/updated` 只报 token 数（`last.outputTokens`），没有耗时；
// 而 dsh 的底栏速度 = `decodeTokens ÷ decodeMs`（分母只算 decode，不含首字延迟）。
// 协议里 `item/completed` 带 `completedAtMs`（毫秒），但**没有首 token 时间**——所以
// 首 token 时刻由 host 在收到第一条非空 delta 时自己记（与 dsh 在 assistant/attempt
// 上记 firstTokenTime 同一做法：时间在 host 手里，不依赖模型上报）。
//
// # 口径（实测 0.180.0）
//
//   - **按请求计**（不是按 item）：一个模型请求可能先出 reasoning item、再出
//     agentMessage item；dsh 的 decode 起点是整条流的第一个 token（含 reasoning），
//     所以这里也按「上一次 tokenUsage 之后的第一条非空 delta」记起点；
//   - 起点 = 该请求第一条非空 delta 到达时刻（agentMessage / reasoning / 命令输出
//     都算，与 dsh 的 isTokenDelta 同口径）；
//   - 终点 = 该请求里 agentMessage 的 `completedAtMs`（`item/completed` 带的时间）；
//   - 分子 = 该请求 `thread/tokenUsage/updated` 的 `last.outputTokens`；
//   - 没有 agentMessage 的请求（只调工具）不记样本；
//   - 算出来超过 `MaxGenerationTPS`（上游把整段回复合并下发）的样本丢弃；
//   - 子代理的 item 不进主会话统计（子代理是独立 thread，本来就不在本 thread 上）。
//
// 持久化在 gateway 侧（`conversations.json` 的 `sessionStats`，与 ccweb 同一条路），
// 本文件只负责「量出来」并随事件发出去。

// MaxGenerationTPS 是真模型速度的上限（与前端同值，对齐 ccweb 的 maxGenerationTPS）。
const MaxGenerationTPS = 1000

// DecodeSample 是一条已结算的 decode 样本（一次请求的生成耗时与输出）。
type DecodeSample struct {
	// ItemID 是这次请求里 agentMessage 的 item id（去重 / 诊断用）。
	ItemID string `json:"itemId"`
	// TurnID 是所属轮次。
	TurnID string `json:"turnId"`
	// Ms 是 decode 耗时（首 token → 消息完成），毫秒。
	Ms int64 `json:"ms"`
	// Tokens 是这次请求的输出 token（来自 tokenUsage.last.outputTokens）。
	Tokens int64 `json:"tokens"`
}

// decodeTracker 记录某个 thread 里「当前请求」的首 token 时刻与消息完成时刻。
//
// 只在内存里（跟随 Thread 生命周期）：thread 被回收后重新 resume，历史 decode 已经
// 落在 conversations.json 的 sessionStats 里，不需要从 rollout 重算。
type decodeTracker struct {
	// firstAtMs 是本次请求第一条非空 delta 到达的时刻（unix 毫秒）；0 = 还没收到。
	// 每次 tokenUsage 结算后清零（下一次请求重新计）。
	firstAtMs int64
	// endAtMs 是本次请求里 agentMessage 的完成时刻（`item/completed` 的 completedAtMs）。
	endAtMs int64
	// endItemID 是那个 agentMessage 的 item id。
	endItemID string
}

func newDecodeTracker() *decodeTracker {
	return &decodeTracker{}
}

// noteFirstToken 记录本次请求的首 token 时刻（已有则不动）。
//
// 返回 true 表示这是本次请求的首条 token。
func (d *decodeTracker) noteFirstToken(delta string, at time.Time) bool {
	if strings.TrimSpace(delta) == "" {
		return false
	}
	if d.firstAtMs != 0 {
		return false
	}
	d.firstAtMs = at.UnixMilli()
	return true
}

// noteMessageCompleted 记录本次请求里 agentMessage 的完成时刻。
//
// 只有 agentMessage 才算「assembled message」——reasoning / 工具输出不是一次回复
// （与 dsh 把 decode 绑在 assistant message 上同口径）。
func (d *decodeTracker) noteMessageCompleted(itemType, itemID string, completedAtMs int64) {
	if itemType != ItemAgentMessage || completedAtMs <= 0 {
		return
	}
	d.endAtMs = completedAtMs
	d.endItemID = itemID
}

// take 取出本次请求的 decode 样本（首 token → 消息完成）并清零计时状态。
//
// 返回 nil 表示这次请求量不出（没收到 delta / 没有 agentMessage 完成 / 时长为 0）。
// 无论是否量得出，都会清零——每次 tokenUsage 结算代表一次请求结束。
func (d *decodeTracker) take(turnID string) *DecodeSample {
	first, end, itemID := d.firstAtMs, d.endAtMs, d.endItemID
	d.firstAtMs, d.endAtMs, d.endItemID = 0, 0, ""
	if first <= 0 || end <= 0 || end <= first {
		return nil
	}
	return &DecodeSample{ItemID: itemID, TurnID: turnID, Ms: end - first}
}
