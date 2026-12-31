// Package hub 是订阅/广播中心：按 thread id 做 topic，
// 浏览器连接（client）订阅后收到该 thread 的事件。
//
// 关键约束：Broadcast 跑在 app-server 读循环的 goroutine 上（经 manager → thread.Emit），
// 所以 **Send 绝不能碰网络**——只入队，队列满就踢掉这个客户端（它不读数据）。
package hub

import (
	"encoding/json"
	"sync"
)

// Client 是一条订阅者连接（gateway 的 wsClient 实现它）。
type Client interface {
	// SendJSON 把一条事件入队。实现必须非阻塞；队列满时应自行判连接不可用。
	SendJSON(v any) bool
}

// Hub 维护 topic → 客户端集合。
type Hub struct {
	mu     sync.RWMutex
	topics map[string]map[Client]struct{}
	// clients 是所有已连接的客户端（系统通道广播用，不按 topic）。
	clients map[Client]struct{}
	// observer 是事件的旁路观察者（gateway 用：把 decode 样本累进会话记录）。
	// **在 app-server 读循环 goroutine 上被调**，实现必须非阻塞（只入队 / 轻量处理）。
	observer func(threadID, kind string, data any)
}

// SetObserver 注册事件观察者（旁路，不影响广播；可为 nil）。
func (h *Hub) SetObserver(fn func(threadID, kind string, data any)) {
	h.mu.Lock()
	h.observer = fn
	h.mu.Unlock()
}

// New 创建 hub。
func New() *Hub {
	return &Hub{
		topics:  make(map[string]map[Client]struct{}),
		clients: make(map[Client]struct{}),
	}
}

// Subscribe 让 c 订阅 topic。
func (h *Hub) Subscribe(topic string, c Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	set := h.topics[topic]
	if set == nil {
		set = make(map[Client]struct{})
		h.topics[topic] = set
	}
	set[c] = struct{}{}
	h.clients[c] = struct{}{}
}

// Unsubscribe 让 c 退订 topic。
func (h *Hub) Unsubscribe(topic string, c Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if set := h.topics[topic]; set != nil {
		delete(set, c)
		if len(set) == 0 {
			delete(h.topics, topic)
		}
	}
	// 一个连接只订阅一个 topic（会话），退订即彻底断开。
	delete(h.clients, c)
}

// Remove 把 c 从所有 topic 里清掉（连接断开时调）。
func (h *Hub) Remove(c Client) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for topic, set := range h.topics {
		delete(set, c)
		if len(set) == 0 {
			delete(h.topics, topic)
		}
	}
	delete(h.clients, c)
}

// Emit 把一条事件广播给订阅了 topic 的客户端。
// 实现 hub.Emitter 的接口（thread / manager 用）。
func (h *Hub) Emit(threadID, kind string, data any) {
	h.mu.RLock()
	set := h.topics[threadID]
	targets := make([]Client, 0, len(set))
	for c := range set {
		targets = append(targets, c)
	}
	obs := h.observer
	h.mu.RUnlock()
	// 旁路观察者：**在查客户端之前调**，没订阅者时也要触发（decode 样本不该因为
	// 用户切走了页面就丢）。
	if obs != nil {
		obs(threadID, kind, data)
	}
	if len(targets) == 0 {
		return
	}
	ev := map[string]any{"kind": kind, "threadId": threadID, "data": data}
	for _, c := range targets {
		if !c.SendJSON(ev) {
			h.Remove(c)
		}
	}
}

// BroadcastAll 广播给所有已连接客户端（不按 topic，系统级通知用）。
func (h *Hub) BroadcastAll(kind string, data any) {
	h.mu.RLock()
	targets := make([]Client, 0, len(h.clients))
	for c := range h.clients {
		targets = append(targets, c)
	}
	h.mu.RUnlock()
	ev := map[string]any{"kind": kind, "data": data}
	for _, c := range targets {
		if !c.SendJSON(ev) {
			h.Remove(c)
		}
	}
}

// Count 返回当前订阅某 topic 的客户端数。
func (h *Hub) Count(topic string) int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return len(h.topics[topic])
}

// jsonRaw 是给单测用的辅助（确保 data 能序列化）。
func jsonRaw(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}
