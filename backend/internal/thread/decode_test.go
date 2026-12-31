package thread

import (
	"encoding/json"
	"strconv"
	"testing"
	"time"
)

func nowMsForTest() int64   { return time.Now().UnixMilli() }
func itoa64(n int64) string { return strconv.FormatInt(n, 10) }

// 一条完整的流式回复：delta → item/completed(agentMessage) → tokenUsage。
// decode 样本应在 tokenUsage 处结算出 (ms, tokens)。
//
// 注意：首 token 用 host 的 time.Now，完成时刻用 codex 的 completedAtMs，两者
// 混用时钟，所以测试里把 completedAtMs 构造成「现在 + 500ms」。
func TestDecodeSampleMeasuredAndPaired(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)

	th.HandleNotification("item/started", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","startedAtMs":1000,
		"item":{"id":"m1","type":"agentMessage","text":""}
	}`))
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"m1","delta":"hello"
	}`))
	// 500ms 配 100 tokens = 200 tok/s（在 MaxGenerationTPS 内）。
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":`+itoa64(nowMsForTest()+500)+`,
		"item":{"id":"m1","type":"agentMessage","text":"hello"}
	}`))
	th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1",
		"tokenUsage":{
			"total":{"totalTokens":1100,"inputTokens":1000,"cachedInputTokens":800,"outputTokens":100},
			"last":{"totalTokens":1100,"inputTokens":1000,"cachedInputTokens":800,"outputTokens":100}
		}
	}`))

	var got []DecodeSample
	for _, e := range em.events {
		if e.kind == KindDecode {
			s, ok := e.data.([]DecodeSample)
			if !ok {
				t.Fatalf("KindDecode 的 data 应是 []DecodeSample: %T", e.data)
			}
			got = append(got, s...)
		}
	}
	if len(got) != 1 {
		t.Fatalf("应有 1 条 decode 样本，实际 %d", len(got))
	}
	if got[0].Tokens != 100 {
		t.Fatalf("tokens = %d, want 100", got[0].Tokens)
	}
	if got[0].Ms < 400 || got[0].Ms > 600 {
		t.Fatalf("ms = %d, 应约 500", got[0].Ms)
	}
	if got[0].ItemID != "m1" || got[0].TurnID != "turn1" {
		t.Fatalf("itemId/turnId 不对: %+v", got[0])
	}
}

// 没有首 token（整段回复一次性下发）时不记样本。
func TestDecodeSampleSkippedWithoutDelta(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":`+itoa64(nowMsForTest()+500)+`,
		"item":{"id":"m1","type":"agentMessage","text":"hi"}
	}`))
	th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1",
		"tokenUsage":{
			"total":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100},
			"last":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100}
		}
	}`))
	for _, e := range em.events {
		if e.kind == KindDecode {
			t.Fatal("没有首 token 时不该有 decode 样本")
		}
	}
}

// 速度超过 MaxGenerationTPS 的样本丢弃（上游把整段回复合并下发）。
func TestDecodeSampleDropsUnrealisticSpeed(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"m1","delta":"x"
	}`))
	// 1ms 内完成 100 tokens → 100000 tok/s，远超上限。
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":`+itoa64(nowMsForTest()+1)+`,
		"item":{"id":"m1","type":"agentMessage","text":"x"}
	}`))
	th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1",
		"tokenUsage":{
			"total":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100},
			"last":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100}
		}
	}`))
	for _, e := range em.events {
		if e.kind == KindDecode {
			t.Fatalf("超上限的样本应丢弃: %+v", e.data)
		}
	}
}

// 按请求计（不是按 item）：reasoning 的首 token 也算 decode 起点（对齐 dsh 的
// isTokenDelta：text / reasoning / tool-call 都算首 token）。
func TestDecodeFirstTokenCountsReasoning(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	th.HandleNotification("item/reasoning/textDelta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"r1","delta":"thinking"
	}`))
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"m1","delta":"answer"
	}`))
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":`+itoa64(nowMsForTest()+500)+`,
		"item":{"id":"m1","type":"agentMessage","text":"answer"}
	}`))
	th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1",
		"tokenUsage":{
			"total":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100},
			"last":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100}
		}
	}`))
	found := false
	for _, e := range em.events {
		if e.kind == KindDecode {
			found = true
		}
	}
	if !found {
		t.Fatal("reasoning 的首 token 应被算作 decode 起点")
	}
}

// reasoning 的 summary delta（codex 实际用的通知名）也算首 token。
func TestDecodeFirstTokenCountsReasoningSummary(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	th.HandleNotification("item/reasoning/summaryTextDelta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"r1","summaryIndex":0,"delta":"think"
	}`))
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","itemId":"m1","delta":"answer"
	}`))
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":`+itoa64(nowMsForTest()+500)+`,
		"item":{"id":"m1","type":"agentMessage","text":"answer"}
	}`))
	th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1",
		"tokenUsage":{
			"total":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100},
			"last":{"totalTokens":1100,"inputTokens":1000,"outputTokens":100}
		}
	}`))
	for _, e := range em.events {
		if e.kind == KindDecode {
			return
		}
	}
	t.Fatal("reasoning summary delta 应被算作 decode 起点")
}

// 空 delta（只有空白）不算首 token；同一请求只记第一次。
func TestDecodeFirstTokenIgnoresWhitespace(t *testing.T) {
	tr := newDecodeTracker()
	if tr.noteFirstToken("", time.Now()) {
		t.Fatal("空串不应算首 token")
	}
	if tr.noteFirstToken("   ", time.Now()) {
		t.Fatal("纯空白不应算首 token")
	}
	if !tr.noteFirstToken("hello", time.Now()) {
		t.Fatal("非空串应算首 token")
	}
	if tr.noteFirstToken("more", time.Now()) {
		t.Fatal("同一请求不应重复记首 token")
	}
}

// 每次 tokenUsage 结算后计时清零：下一次请求重新计（不会把两次请求拼成一个样本）。
func TestDecodeResetsAfterSettlement(t *testing.T) {
	em := &fakeEmitter{}
	th := New("t1", &fakeSender{}, em)
	emitUsage := func(output int) {
		th.HandleNotification("thread/tokenUsage/updated", json.RawMessage(`{
			"threadId":"t1","turnId":"turn1",
			"tokenUsage":{
				"total":{"totalTokens":1100,"inputTokens":1000,"outputTokens":`+itoa64(int64(output))+`},
				"last":{"totalTokens":1100,"inputTokens":1000,"outputTokens":`+itoa64(int64(output))+`}
			}
		}`))
	}
	// 第一次请求：100 tokens / 500ms。
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{"threadId":"t1","turnId":"turn1","itemId":"m1","delta":"a"}`))
	th.HandleNotification("item/completed", json.RawMessage(`{
		"threadId":"t1","turnId":"turn1","completedAtMs":`+itoa64(nowMsForTest()+500)+`,
		"item":{"id":"m1","type":"agentMessage","text":"a"}
	}`))
	emitUsage(100)
	// 第二次请求：只在第一次之后又收一条 delta（首 token 重记），不再有 completed → 不该有样本。
	th.HandleNotification("item/agentMessage/delta", json.RawMessage(`{"threadId":"t1","turnId":"turn1","itemId":"m2","delta":"b"}`))
	emitUsage(200)

	var samples []DecodeSample
	for _, e := range em.events {
		if e.kind == KindDecode {
			samples = append(samples, e.data.([]DecodeSample)...)
		}
	}
	if len(samples) != 1 {
		t.Fatalf("应只有第一次请求的 1 条样本，实际 %d: %+v", len(samples), samples)
	}
	if samples[0].Tokens != 100 {
		t.Fatalf("样本 tokens = %d, want 100", samples[0].Tokens)
	}
}
