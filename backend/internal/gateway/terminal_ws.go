package gateway

import (
	"bufio"
	"encoding/json"
	"net"
	"net/http"
	"sync"
	"time"

	"codexwebui/backend/internal/wsframe"
)

// terminalClient 是一条终端 WS 连接：所有读写走一个写锁串行化。
type terminalClient struct {
	conn net.Conn
	mu   sync.Mutex
}

// send 写一条 JSON 消息（文本帧）。
func (tc *terminalClient) send(v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	tc.mu.Lock()
	defer tc.mu.Unlock()
	_ = tc.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
	_, err = tc.conn.Write(wsframe.Encode(wsframe.OpText, b))
	return err
}

// handleTerminalWS 是 /ws/terminal?cwd=... 入口。
//
// 协议（全 JSON 文本帧）：
//   - 上行：{"type":"input","data":"..."} / {"type":"resize","cols":80,"rows":24} / {"type":"close"}
//   - 下行：{"type":"ready","id":"..."} / {"type":"output","data":"..."} / {"type":"exit"}
func (s *Server) handleTerminalWS(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Terminals == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "终端服务未启用"})
		return
	}
	q := r.URL.Query()
	cwd := q.Get("cwd")
	if cwd != "" {
		real, err := s.fencePath(cwd)
		if err != nil {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error()})
			return
		}
		cwd = real
	}
	key := r.Header.Get("Sec-WebSocket-Key")
	if key == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "缺少 Sec-WebSocket-Key"})
		return
	}
	hj, ok := w.(http.Hijacker)
	if !ok {
		return
	}
	conn, buf, err := hj.Hijack()
	if err != nil {
		return
	}
	// 登记 hijacked 连接：关闭端口访问时 http.Server.Close() 不会关它，必须显式关。
	s.trackTCPConn(r, conn)
	defer s.untrackTCPConn(conn)
	resp := "HTTP/1.1 101 Switching Protocols\r\n" +
		"Upgrade: websocket\r\n" +
		"Connection: Upgrade\r\n" +
		"Sec-WebSocket-Accept: " + wsframe.AcceptKey(key) + "\r\n\r\n"
	if _, err := conn.Write([]byte(resp)); err != nil {
		_ = conn.Close()
		return
	}

	// 支持复用已有会话（query id），否则新建。
	termID := q.Get("id")
	sess, exists := s.deps.Terminals.Get(termID)
	if !exists {
		sess, err = s.deps.Terminals.Create(cwd, 80, 24)
		if err != nil {
			_, _ = conn.Write(wsframe.Encode(wsframe.OpClose, nil))
			_ = conn.Close()
			return
		}
	}

	tc := &terminalClient{conn: conn}
	_ = tc.send(map[string]any{"type": "ready", "id": sess.ID})

	// 读 PTY → 推给前端。连接断开时停止 goroutine。
	stop := make(chan struct{})
	go func() {
		defer close(stop)
		bufOut := make([]byte, 16*1024)
		for {
			n, err := sess.Read(bufOut)
			if n > 0 {
				if e := tc.send(map[string]any{"type": "output", "data": string(bufOut[:n])}); e != nil {
					return
				}
			}
			if err != nil {
				_ = tc.send(map[string]any{"type": "exit"})
				return
			}
		}
	}()

	// 前端输入 → 写进 PTY。
	defer func() {
		_ = sess.Close()
		s.deps.Terminals.Remove(sess.ID)
		_ = conn.Close()
	}()

	var rdr wsframe.Reader
	br := bufio.NewReader(buf.Reader)
	for {
		_ = conn.SetReadDeadline(time.Now().Add(2 * time.Minute))
		op, payload, err := rdr.ReadMessage(br, 1<<20)
		if err != nil {
			return
		}
		switch op {
		case wsframe.OpClose:
			return
		case wsframe.OpPing:
			tc.mu.Lock()
			_, _ = conn.Write(wsframe.Encode(wsframe.OpPong, payload))
			tc.mu.Unlock()
		case wsframe.OpText:
			var msg struct {
				Type string `json:"type"`
				Data string `json:"data"`
				Cols uint16 `json:"cols"`
				Rows uint16 `json:"rows"`
			}
			if err := json.Unmarshal(payload, &msg); err != nil {
				continue
			}
			switch msg.Type {
			case "input":
				_, _ = sess.Write([]byte(msg.Data))
			case "resize":
				_ = sess.Resize(msg.Cols, msg.Rows)
			case "close":
				return
			}
		}
	}
}
