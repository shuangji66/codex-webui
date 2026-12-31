package thread

import "encoding/json"

// TokenUsageBreakdown 是 codex `thread/tokenUsage/updated` 里的一份 token 明细。
//
// 口径（0.180.0 实测，见 docs/design.md）：
//   - `inputTokens` **已经包含** `cachedInputTokens` 与 `cacheWriteInputTokens`
//     （mock 网关回 input=1000 / cached=800 / cacheWrite=100，codex 报 input=1000、
//     totalTokens=input+output=1050——两者都是 input 的子集，不是并列项）；
//   - `reasoningOutputTokens` 是 `outputTokens` 的子集；
//   - 压缩（compact）之后 codex 会推一条只有 `totalTokens` 有值的 `last`
//     （input/output/cached 全 0），它表示「压缩后的上下文大小」而不是一次请求。
type TokenUsageBreakdown struct {
	InputTokens           int64 `json:"inputTokens"`
	CachedInputTokens     int64 `json:"cachedInputTokens"`
	CacheWriteInputTokens int64 `json:"cacheWriteInputTokens"`
	OutputTokens          int64 `json:"outputTokens"`
	ReasoningOutputTokens int64 `json:"reasoningOutputTokens"`
	TotalTokens           int64 `json:"totalTokens"`
}

// TokenUsage 是 thread 级的用量投影（给前端底栏 / 弹层用）。
//
// 原始通知只有 total / last / modelContextWindow 三块；ContextTokens 与
// CacheHitRate 是后端按上面的口径算出来的派生字段——口径只写一份，不让前端
// 再算一遍（前端再算一遍必然和这里漂移）。
type TokenUsage struct {
	ThreadID string              `json:"threadId,omitempty"`
	TurnID   string              `json:"turnId,omitempty"`
	Total    TokenUsageBreakdown `json:"total"`
	Last     TokenUsageBreakdown `json:"last"`
	// ModelContextWindow 是 codex 给出的上下文窗口（已扣掉 5% 预留：
	// config `model_context_window=200000` 实测报 190000），为空表示模型没报。
	ModelContextWindow *int64 `json:"modelContextWindow,omitempty"`
	// ContextTokens 是「当前上下文占用」：最近一次请求的输入侧（last.inputTokens）；
	// 压缩之后 codex 报的 last 只有 totalTokens 有值，那时取 totalTokens。
	ContextTokens int64 `json:"contextTokens"`
	// CacheHitRate 是最近一次请求的缓存命中率 = cached / inputTokens（input > 0 时才有）。
	CacheHitRate *float64 `json:"cacheHitRate,omitempty"`
	// UpdatedAtMs 是这份投影最后一次更新的时刻（unix 毫秒）。
	UpdatedAtMs int64 `json:"updatedAtMs,omitempty"`
}

// isCompactionMarker 判断一条 `last` 是不是「压缩后的上下文大小」标记：
// 只有 totalTokens 有值、其余字段全 0。
func (b TokenUsageBreakdown) isCompactionMarker() bool {
	return b.TotalTokens > 0 && b.InputTokens == 0 && b.OutputTokens == 0 &&
		b.CachedInputTokens == 0 && b.CacheWriteInputTokens == 0
}

// ParseTokenUsage 解析一条 `thread/tokenUsage/updated` 的 params。
//
// params 形状（0.180.0 实测）：
//
//	{"threadId":"...","turnId":"...","tokenUsage":{"total":{...},"last":{...},"modelContextWindow":258400},"emittedAtMs":...}
func ParseTokenUsage(params json.RawMessage) (*TokenUsage, bool) {
	if len(params) == 0 {
		return nil, false
	}
	var p struct {
		ThreadID   string `json:"threadId"`
		TurnID     string `json:"turnId"`
		EmittedAt  int64  `json:"emittedAtMs"`
		TokenUsage *struct {
			Total              TokenUsageBreakdown `json:"total"`
			Last               TokenUsageBreakdown `json:"last"`
			ModelContextWindow *int64              `json:"modelContextWindow"`
		} `json:"tokenUsage"`
	}
	if err := json.Unmarshal(params, &p); err != nil || p.TokenUsage == nil {
		return nil, false
	}
	v := &TokenUsage{
		ThreadID:           p.ThreadID,
		TurnID:             p.TurnID,
		Total:              p.TokenUsage.Total,
		Last:               p.TokenUsage.Last,
		ModelContextWindow: p.TokenUsage.ModelContextWindow,
		UpdatedAtMs:        p.EmittedAt,
	}
	if v.Total == (TokenUsageBreakdown{}) && v.Last == (TokenUsageBreakdown{}) {
		return nil, false
	}
	applyDerivedTokenUsage(v)
	return v, true
}

// applyDerivedTokenUsage 按 codex 的口径算派生字段（上下文占用 / 缓存命中率）。
func applyDerivedTokenUsage(v *TokenUsage) {
	if v == nil {
		return
	}
	if v.Last.isCompactionMarker() {
		// 压缩：last 只带压缩后的上下文大小，没有本次请求的输入明细。
		v.ContextTokens = v.Last.TotalTokens
		v.CacheHitRate = nil
		return
	}
	v.ContextTokens = v.Last.InputTokens
	if v.Last.InputTokens > 0 {
		rate := float64(v.Last.CachedInputTokens) / float64(v.Last.InputTokens)
		v.CacheHitRate = &rate
	} else {
		v.CacheHitRate = nil
	}
}

// mergeTokenUsage 把新到的一条投影并进上一条。
//
// 为什么要合并而不是直接覆盖：压缩标记那条 `last` 会把最近一次真实请求的明细
// （未命中 / 缓存读取 / 命中率）清成 0，界面上就变成「缓存命中 —」——而用户刚
// 压缩完上下文，最关心的恰恰是「上下文从多少降到多少」。所以：
//   - 压缩标记：只更新 ContextTokens（= last.totalTokens），保留上一条的 Last 明细
//     与 CacheHitRate；
//   - 普通更新：整份覆盖（total 是 codex 自己的累计值，直接信它）。
func mergeTokenUsage(prev, next *TokenUsage) *TokenUsage {
	if next == nil {
		return prev
	}
	if prev == nil {
		return next
	}
	if next.Last.isCompactionMarker() {
		merged := *next
		merged.ContextTokens = next.Last.TotalTokens
		merged.Last = prev.Last
		merged.CacheHitRate = prev.CacheHitRate
		if merged.ModelContextWindow == nil {
			merged.ModelContextWindow = prev.ModelContextWindow
		}
		return &merged
	}
	if next.ModelContextWindow == nil {
		next.ModelContextWindow = prev.ModelContextWindow
	}
	return next
}
