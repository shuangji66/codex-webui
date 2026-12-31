package hub

import (
	"sync"
	"testing"
)

// fakeClient 是测试用的订阅者。
type fakeClient struct {
	mu     sync.Mutex
	events []map[string]any
	full   bool
}

func (f *fakeClient) SendJSON(v any) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.full {
		return false
	}
	if m, ok := v.(map[string]any); ok {
		f.events = append(f.events, m)
	}
	return true
}

func (f *fakeClient) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.events)
}

func TestEmitOnlyToSubscribers(t *testing.T) {
	h := New()
	a := &fakeClient{}
	b := &fakeClient{}
	h.Subscribe("t1", a)
	h.Subscribe("t2", b)

	h.Emit("t1", "item/started", map[string]any{"id": "i1"})
	if a.count() != 1 {
		t.Fatalf("a 应收到 1 条，实际 %d", a.count())
	}
	if b.count() != 0 {
		t.Fatalf("b 不该收到，实际 %d", b.count())
	}
}

func TestEmitDropsClientWhoseQueueFull(t *testing.T) {
	h := New()
	c := &fakeClient{full: true}
	h.Subscribe("t1", c)
	h.Emit("t1", "x", nil)
	if h.Count("t1") != 0 {
		t.Fatalf("队列满的客户端应被移出 topic，实际还有 %d", h.Count("t1"))
	}
}

func TestRemoveClearsAllTopics(t *testing.T) {
	h := New()
	c := &fakeClient{}
	h.Subscribe("t1", c)
	h.Subscribe("t2", c)
	h.Remove(c)
	if h.Count("t1") != 0 || h.Count("t2") != 0 {
		t.Fatal("Remove 后应清空所有 topic")
	}
}

func TestBroadcastAll(t *testing.T) {
	h := New()
	a := &fakeClient{}
	b := &fakeClient{}
	h.Subscribe("t1", a)
	h.Subscribe("t2", b)
	h.BroadcastAll("system/notice", map[string]any{"msg": "hi"})
	if a.count() != 1 || b.count() != 1 {
		t.Fatalf("所有连接都应收到: a=%d b=%d", a.count(), b.count())
	}
}
