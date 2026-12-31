package gateway

import (
	"log"

	"codexwebui/backend/internal/thread"
)

// decode 统计的落盘：把 thread 量到的 decode 样本累进 `conversations.json` 的
// `sessionStats`（与 ccweb 同一条路，口径见 `thread/decode.go` 与 dsh 的
// `sessionStats` 投影）。
//
// 事件链路：app-server 读循环 → thread.HandleNotification → Hub.Emit（旁路观察者）
// → 这里 → conversation.AddSessionDecode。
//
// **观察者在读循环 goroutine 上被调**：这里只做一次内存累加 + 一次写盘（conversation
// 的写盘本来就是串行的、小文件），不发起任何 RPC，不会死锁。

// ObserveThreadEvent 是 hub 的旁路观察者：消费 decode 样本。
func (s *Server) ObserveThreadEvent(threadID, kind string, data any) {
	if kind != thread.KindDecode || threadID == "" || s.deps.Conversations == nil {
		return
	}
	samples, ok := data.([]thread.DecodeSample)
	if !ok || len(samples) == 0 {
		return
	}
	var ms, tokens int64
	for _, smp := range samples {
		ms += smp.Ms
		tokens += smp.Tokens
	}
	if ms <= 0 || tokens <= 0 {
		return
	}
	// 按 threadId 反查本地会话记录（对话 id 与 thread id 不是同一个值）。
	rec, ok := s.deps.Conversations.ByThreadID(threadID)
	if !ok {
		return
	}
	if err := s.deps.Conversations.AddSessionDecode(rec.ID, ms, tokens); err != nil {
		log.Printf("写入会话 decode 统计失败（%s）: %v", rec.ID, err)
	}
}
