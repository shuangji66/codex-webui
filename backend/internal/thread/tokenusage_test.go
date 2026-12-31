package thread

import (
	"encoding/json"
	"math"
	"testing"
)

// thread/tokenUsage/updated 的载荷形状（0.180.0 实测，见 tokenusage.go 文件头）。
const tokenUsageSample = `{
	"threadId":"t1","turnId":"turn1","emittedAtMs":1700000000000,
	"tokenUsage":{
		"total":{"totalTokens":3150,"inputTokens":3000,"cachedInputTokens":2300,"cacheWriteInputTokens":0,"outputTokens":150,"reasoningOutputTokens":30},
		"last":{"totalTokens":2100,"inputTokens":2000,"cachedInputTokens":1500,"cacheWriteInputTokens":0,"outputTokens":100,"reasoningOutputTokens":20},
		"modelContextWindow":258400
	}
}`

func TestParseTokenUsageDerivesContextAndCacheHit(t *testing.T) {
	v, ok := ParseTokenUsage(json.RawMessage(tokenUsageSample))
	if !ok || v == nil {
		t.Fatal("应解析成功")
	}
	if v.ThreadID != "t1" || v.TurnID != "turn1" {
		t.Fatalf("threadId/turnId 不对: %+v", v)
	}
	// 上下文占用 = 最近一次请求的输入侧（input 已含 cached）。
	if v.ContextTokens != 2000 {
		t.Fatalf("contextTokens = %d, want 2000", v.ContextTokens)
	}
	// 缓存命中率 = cached / inputTokens（不是 / (input+cached)）。
	if v.CacheHitRate == nil {
		t.Fatal("cacheHitRate 应有值")
	}
	if math.Abs(*v.CacheHitRate-0.75) > 1e-9 {
		t.Fatalf("cacheHitRate = %v, want 0.75", *v.CacheHitRate)
	}
	if v.ModelContextWindow == nil || *v.ModelContextWindow != 258400 {
		t.Fatalf("modelContextWindow = %v", v.ModelContextWindow)
	}
	if v.Total.TotalTokens != 3150 || v.Last.OutputTokens != 100 {
		t.Fatalf("total/last 透传不对: %+v", v)
	}
}

// 压缩后 codex 推的 last 只有 totalTokens 有值（input/output/cached 全 0）：
// 上下文占用取 totalTokens，不能把 0 当成本次请求的输入侧。
func TestParseTokenUsageCompactionMarker(t *testing.T) {
	raw := json.RawMessage(`{
		"threadId":"t1","turnId":"turn2",
		"tokenUsage":{
			"total":{"totalTokens":9450,"inputTokens":9000,"cachedInputTokens":6800,"outputTokens":450},
			"last":{"totalTokens":6546,"inputTokens":0,"cachedInputTokens":0,"outputTokens":0},
			"modelContextWindow":258400
		}
	}`)
	v, ok := ParseTokenUsage(raw)
	if !ok {
		t.Fatal("应解析成功")
	}
	if v.ContextTokens != 6546 {
		t.Fatalf("压缩后 contextTokens = %d, want 6546", v.ContextTokens)
	}
	if v.CacheHitRate != nil {
		t.Fatalf("压缩标记不应有 cacheHitRate: %v", *v.CacheHitRate)
	}
}

// 合并：压缩标记只更新占用，保留上一条真实请求的 last 明细与命中率。
func TestMergeTokenUsageKeepsCacheDetailOnCompaction(t *testing.T) {
	prev, _ := ParseTokenUsage(json.RawMessage(tokenUsageSample))
	compact, _ := ParseTokenUsage(json.RawMessage(`{
		"threadId":"t1","turnId":"turn2",
		"tokenUsage":{
			"total":{"totalTokens":9450,"inputTokens":9000,"cachedInputTokens":6800,"outputTokens":450},
			"last":{"totalTokens":6546,"inputTokens":0,"cachedInputTokens":0,"outputTokens":0}
		}
	}`))
	merged := mergeTokenUsage(prev, compact)
	if merged.ContextTokens != 6546 {
		t.Fatalf("合并后 contextTokens = %d, want 6546", merged.ContextTokens)
	}
	if merged.Last.CachedInputTokens != 1500 {
		t.Fatalf("合并后应保留上一条 last 明细: %+v", merged.Last)
	}
	if merged.CacheHitRate == nil || math.Abs(*merged.CacheHitRate-0.75) > 1e-9 {
		t.Fatalf("合并后应保留 cacheHitRate: %v", merged.CacheHitRate)
	}
	// 窗口缺失时沿用上一条的。
	if merged.ModelContextWindow == nil || *merged.ModelContextWindow != 258400 {
		t.Fatalf("合并后应保留 modelContextWindow: %v", merged.ModelContextWindow)
	}
}

// 普通更新整份覆盖（total 是 codex 自己的累计值）。
func TestMergeTokenUsagePlainUpdateOverrides(t *testing.T) {
	prev, _ := ParseTokenUsage(json.RawMessage(tokenUsageSample))
	next, _ := ParseTokenUsage(json.RawMessage(`{
		"threadId":"t1","turnId":"turn3",
		"tokenUsage":{
			"total":{"totalTokens":5250,"inputTokens":5000,"cachedInputTokens":3800,"outputTokens":250},
			"last":{"totalTokens":2100,"inputTokens":2000,"cachedInputTokens":1500,"outputTokens":100}
		}
	}`))
	merged := mergeTokenUsage(prev, next)
	if merged.TurnID != "turn3" || merged.Total.TotalTokens != 5250 {
		t.Fatalf("普通更新应覆盖: %+v", merged)
	}
	if merged.ContextTokens != 2000 {
		t.Fatalf("contextTokens = %d", merged.ContextTokens)
	}
}

// 空 / 非法载荷不解析成功（调用方按原样透传）。
func TestParseTokenUsageRejectsBadInput(t *testing.T) {
	for _, raw := range []string{``, `not json`, `{"threadId":"t1"}`} {
		if v, ok := ParseTokenUsage(json.RawMessage(raw)); ok || v != nil {
			t.Fatalf("非法输入 %q 应解析失败", raw)
		}
	}
}

// 通知走 HandleNotification 后，快照与广播事件都是归一后的投影。
func TestTokenUsageNotificationUpdatesSnapshotAndEvent(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(tokenUsageSample))

	snap := th.Snapshot()
	if snap.TokenUsage == nil {
		t.Fatal("Snapshot.TokenUsage 应有值")
	}
	if snap.TokenUsage.ContextTokens != 2000 {
		t.Fatalf("snapshot contextTokens = %d, want 2000", snap.TokenUsage.ContextTokens)
	}
	// 事件里推的也应是投影（不是原始 params）。
	var got *TokenUsage
	for _, e := range em.events {
		if e.kind == KindTokenUsage {
			got, _ = e.data.(*TokenUsage)
		}
	}
	if got == nil || got.ContextTokens != 2000 {
		t.Fatalf("广播事件应是 TokenUsage 投影: %+v", got)
	}
}

// 老形状 / 解析失败时按原始 params 透传，不丢事件。
func TestTokenUsageNotificationPassthroughOnBadShape(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	raw := json.RawMessage(`{"threadId":"t1","tokenUsage":{}}`)
	th.HandleNotification("thread/tokenUsage/updated", raw)
	found := false
	for _, e := range em.events {
		if e.kind == KindTokenUsage {
			found = true
		}
	}
	if !found {
		t.Fatal("解析失败也应广播事件")
	}
	if th.Snapshot().TokenUsage != nil {
		t.Fatal("解析失败不应写入快照")
	}
}
