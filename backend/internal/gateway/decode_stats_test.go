package gateway

import (
	"testing"

	"codexwebui/backend/internal/conversation"
	"codexwebui/backend/internal/thread"
)

// decode 样本应累进会话记录的 sessionStats（按 threadId 反查会话 id）。
func TestObserveDecodeSamplesPersisted(t *testing.T) {
	s := newTestServer(t)
	rec := s.deps.Conversations.CreateDraft("t", conversation.Record{})
	if err := s.deps.Conversations.BindThread(rec.ID, "tid-1"); err != nil {
		t.Fatal(err)
	}

	s.ObserveThreadEvent("tid-1", thread.KindDecode, []thread.DecodeSample{
		{ItemID: "m1", TurnID: "t1", Ms: 500, Tokens: 100},
		{ItemID: "m2", TurnID: "t1", Ms: 1500, Tokens: 300},
	})

	got, ok := s.deps.Conversations.Get(rec.ID)
	if !ok || got.SessionStats == nil {
		t.Fatal("sessionStats 应写入会话记录")
	}
	if got.SessionStats.DecodeMs != 2000 || got.SessionStats.DecodeTokens != 400 {
		t.Fatalf("decode 累计不对: %+v", got.SessionStats)
	}
}

// 非 decode 事件 / 空样本 / 不认识的 thread 都是 no-op。
func TestObserveDecodeSamplesIgnoresIrrelevant(t *testing.T) {
	s := newTestServer(t)
	rec := s.deps.Conversations.CreateDraft("t", conversation.Record{})
	_ = s.deps.Conversations.BindThread(rec.ID, "tid-2")

	s.ObserveThreadEvent("tid-2", thread.KindTokenUsage, nil)
	s.ObserveThreadEvent("tid-2", thread.KindDecode, []thread.DecodeSample{})
	s.ObserveThreadEvent("unknown", thread.KindDecode, []thread.DecodeSample{{Ms: 1, Tokens: 1}})

	got, _ := s.deps.Conversations.Get(rec.ID)
	if got.SessionStats != nil {
		t.Fatalf("不应写入: %+v", got.SessionStats)
	}
}
