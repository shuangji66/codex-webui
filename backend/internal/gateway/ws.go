package gateway

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"codexwebui/backend/internal/manager"
	"codexwebui/backend/internal/thread"
	"codexwebui/backend/internal/wsframe"
)

// wsSendQueueLen 是每个连接的上行队列长度。
//
// 关键约束：hub.Broadcast 跑在 app-server 读循环 goroutine 上，所以 SendJSON
// 绝不能碰网络。事件只入队，真正的写由 writeLoop 负责；队列满说明客户端不读数据，
// 直接判连接不可用。
const wsSendQueueLen = 256

// wsWriteTimeout 是单帧写超时。
const wsWriteTimeout = 5 * time.Second

// wsClient 是一条浏览器 WebSocket 连接，同时实现 hub.Client。
type wsClient struct {
	conn net.Conn
	r    *wsframe.Reader

	out  chan []byte
	done chan struct{}

	wmu       sync.Mutex
	closed    atomic.Bool
	closeOnce sync.Once

	// topic 是当前订阅的 thread id（会被切话题改，读写走 topicMu）。
	topicMu sync.Mutex
	topic   string
}

// SendJSON 把一条事件入队（非阻塞；队列满返回 false）。
func (c *wsClient) SendJSON(v any) bool {
	b, err := json.Marshal(v)
	if err != nil {
		return true // 序列化失败不该踢连接
	}
	if c.closed.Load() {
		return false
	}
	select {
	case c.out <- b:
		return true
	default:
		// 队列满：这个客户端不读数据，判不可用。
		return false
	}
}

// setTopic 设置当前订阅的 topic（切会话时调）。
func (c *wsClient) setTopic(topic string) {
	c.topicMu.Lock()
	c.topic = topic
	c.topicMu.Unlock()
}

// getTopic 返回当前 topic。
func (c *wsClient) getTopic() string {
	c.topicMu.Lock()
	defer c.topicMu.Unlock()
	return c.topic
}

// close 关闭连接（幂等）。
func (c *wsClient) close() {
	c.closeOnce.Do(func() {
		c.closed.Store(true)
		close(c.done)
		_ = c.conn.Close()
	})
}

// writeLoop 把 out 队列里的帧写出去，并处理 ping。
func (c *wsClient) writeLoop() {
	for {
		select {
		case <-c.done:
			return
		case b, ok := <-c.out:
			if !ok {
				return
			}
			c.wmu.Lock()
			_ = c.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
			_, err := c.conn.Write(wsframe.Encode(wsframe.OpText, b))
			c.wmu.Unlock()
			if err != nil {
				c.close()
				return
			}
		}
	}
}

// handleWS 是 /ws 入口：握手 → 升级 → 读循环。
func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 Sec-WebSocket-Key"})
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "不支持 hijack"})
		return
	}
	conn, buf, err := hj.Hijack()
	if err != nil {
		return
	}
	// 登记 hijacked 连接：关闭端口访问时 http.Server.Close() 不会关它，必须显式关。
	s.trackTCPConn(r, conn)
	defer s.untrackTCPConn(conn)

	// 回 101 握手响应。
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + wsframe.AcceptKey(key) + "\r\n\r\n"
	if _, err := conn.Write([]byte(resp)); err != nil {
		_ = conn.Close()
		return
	}

	c := &wsClient{
		conn: conn,
		r:    &wsframe.Reader{},
		out:  make(chan []byte, wsSendQueueLen),
		done: make(chan struct{}),
	}
	go c.writeLoop()

	s.wsReadLoop(c, buf.Reader)
}

// wsReadLoop 是连接读循环：解析上行帧、分发命令。
func (s *Server) wsReadLoop(c *wsClient, br *bufio.Reader) {
	defer func() {
		s.deps.Hub.Remove(c)
		c.close()
	}()
	// 读空闲超时：半开连接既不报错也不关闭，handler 会一直挂着。
	_ = c.conn.SetReadDeadline(time.Now().Add(2 * time.Minute))

	for {
		_ = c.conn.SetReadDeadline(time.Now().Add(2 * time.Minute))
		op, payload, err := c.r.ReadMessage(br, wsframe.DefaultMaxMessageBytes)
		if err != nil {
			return
		}
		switch op {
		case wsframe.OpPing:
			c.wmu.Lock()
			_, _ = c.conn.Write(wsframe.Encode(wsframe.OpPong, payload))
			c.wmu.Unlock()
		case wsframe.OpPong:
			// 保活回应，忽略。
		case wsframe.OpClose:
			c.wmu.Lock()
			_, _ = c.conn.Write(wsframe.EncodeClose(1000))
			c.wmu.Unlock()
			return
		case wsframe.OpText:
			s.wsHandleMessage(c, payload)
		}
	}
}

// wsCommand 是前端上行命令。
type wsCommand struct {
	// Kind 是命令类型：subscribe / unsubscribe / prompt / resolve / interrupt / ...
	Kind string          `json:"kind"`
	Data json.RawMessage `json:"data,omitempty"`
}

// wsHandleMessage 分发一条上行命令。
func (s *Server) wsHandleMessage(c *wsClient, payload []byte) {
	var cmd wsCommand
	if err := json.Unmarshal(payload, &cmd); err != nil {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "命令非法"}})
		return
	}
	switch cmd.Kind {
	case "subscribe":
		s.wsSubscribe(c, cmd.Data)
	case "unsubscribe":
		s.wsUnsubscribe(c)
	case "prompt":
		s.wsPrompt(c, cmd.Data)
	case "resolve":
		s.wsResolve(c, cmd.Data)
	case "interrupt":
		s.wsInterrupt(c, cmd.Data)
	case "ping":
		c.SendJSON(map[string]any{"kind": "pong"})
	default:
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "未知命令: " + cmd.Kind}})
	}
}

// wsSubscribe 订阅一个 thread：先发 snapshot，再订阅增量。
func (s *Server) wsSubscribe(c *wsClient, data json.RawMessage) {
	var body struct {
		ThreadID string `json:"threadId"`
	}
	if err := json.Unmarshal(data, &body); err != nil || body.ThreadID == "" {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "subscribe 缺少 threadId"}})
		return
	}
	// 若之前订阅了别的 thread，先退订。
	if old := c.getTopic(); old != "" && old != body.ThreadID {
		s.deps.Hub.Unsubscribe(old, c)
	}
	th := s.deps.Manager.Thread(body.ThreadID)
	if th == nil {
		// 未订阅：先 resume（订阅）它。
		if _, err := s.deps.Manager.ResumeThread(body.ThreadID, manager.ThreadConfig{}, true); err != nil {
			c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "订阅失败: " + err.Error()}})
			return
		}
		th = s.deps.Manager.Thread(body.ThreadID)
	}
	if th == nil {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "thread 不存在"}})
		return
	}
	c.setTopic(body.ThreadID)
	s.deps.Hub.Subscribe(body.ThreadID, c)
	// 先发完整快照（打开会话时前端据此渲染）。
	c.SendJSON(map[string]any{"kind": "snapshot", "threadId": body.ThreadID, "data": th.Snapshot()})
}

func (s *Server) wsUnsubscribe(c *wsClient) {
	if topic := c.getTopic(); topic != "" {
		s.deps.Hub.Unsubscribe(topic, c)
		c.setTopic("")
	}
}

// wsPrompt 发一条用户消息（turn/start）。
func (s *Server) wsPrompt(c *wsClient, data json.RawMessage) {
	topic := c.getTopic()
	if topic == "" {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "尚未订阅 thread"}})
		return
	}
	var body struct {
		Text              string `json:"text"`
		Model             string `json:"model,omitempty"`
		Effort            string `json:"effort,omitempty"`
		Cwd               string `json:"cwd,omitempty"`
		ApprovalPolicy    any    `json:"approvalPolicy,omitempty"`
		ApprovalsReviewer string `json:"approvalsReviewer,omitempty"`
		SandboxPolicy     any    `json:"sandboxPolicy,omitempty"`
		CollaborationMode any    `json:"collaborationMode,omitempty"`
	}
	if err := json.Unmarshal(data, &body); err != nil || body.Text == "" {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "prompt 缺少 text"}})
		return
	}
	cfg := manager.TurnConfig{
		Input:             []any{map[string]any{"type": "text", "text": body.Text}},
		Model:             body.Model,
		Effort:            body.Effort,
		Cwd:               body.Cwd,
		ApprovalPolicy:    body.ApprovalPolicy,
		ApprovalsReviewer: body.ApprovalsReviewer,
		SandboxPolicy:     body.SandboxPolicy,
		CollaborationMode: body.CollaborationMode,
	}
	turnID, err := s.deps.Manager.StartTurn(topic, cfg)
	if err != nil {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "发送失败: " + err.Error()}})
		return
	}
	c.SendJSON(map[string]any{"kind": "prompt/ack", "threadId": topic, "data": map[string]any{"turnId": turnID}})
}

// wsResolve 回一个审批。
func (s *Server) wsResolve(c *wsClient, data json.RawMessage) {
	topic := c.getTopic()
	if topic == "" {
		return
	}
	var body struct {
		RequestID string          `json:"requestId"`
		Result    json.RawMessage `json:"result"`
		Error     string          `json:"error"`
	}
	if err := json.Unmarshal(data, &body); err != nil {
		return
	}
	th := s.deps.Manager.Thread(topic)
	if th == nil {
		return
	}
	var err error
	if body.Error != "" {
		err = th.ResolveError(body.RequestID, -32603, body.Error)
	} else {
		err = th.Resolve(body.RequestID, body.Result)
	}
	if err != nil && !errors.Is(err, thread.ErrNoPending) {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "审批回包失败: " + err.Error()}})
	}
}

// wsInterrupt 中断当前轮。
func (s *Server) wsInterrupt(c *wsClient, data json.RawMessage) {
	topic := c.getTopic()
	if topic == "" {
		return
	}
	var body struct {
		TurnID string `json:"turnId"`
	}
	_ = json.Unmarshal(data, &body)
	if err := s.deps.Manager.InterruptTurn(topic, body.TurnID); err != nil {
		c.SendJSON(map[string]any{"kind": "error", "data": map[string]any{"message": "中断失败: " + err.Error()}})
	}
}
