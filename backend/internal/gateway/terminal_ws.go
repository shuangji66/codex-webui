package gateway

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"codexwebui/backend/internal/terminal"
	"codexwebui/backend/internal/wsframe"
)

// maxTerminals 是同一进程内最多同时存在的内置终端数（含已退出尚未关闭的终端）。
const maxTerminals = 32

// maxTerminalInputBytes 是一次 WS 输入帧允许的最大 UTF-8 字节数。
const maxTerminalInputBytes = 64 << 10

var terminalConversationPattern = regexp.MustCompile(`^[\w-]{0,128}$`)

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

// writeBinary 写一段原始输出（二进制帧）。
func (tc *terminalClient) writeBinary(data []byte) error {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	_ = tc.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
	_, err := tc.conn.Write(wsframe.Encode(wsframe.OpBinary, data))
	return err
}

// writePong 写一个 pong 控制帧。
func (tc *terminalClient) writePong(payload []byte) error {
	tc.mu.Lock()
	defer tc.mu.Unlock()
	_ = tc.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
	_, err := tc.conn.Write(wsframe.Encode(wsframe.OpPong, payload))
	return err
}

// termClientCmd 是终端 WebSocket 的上行命令。
type termClientCmd struct {
	Type string `json:"type"`
	Data string `json:"data,omitempty"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
}

// termEvent 是终端 WebSocket 的文本控制帧。
type termEvent struct {
	Type    string `json:"type"`
	Cwd     string `json:"cwd,omitempty"`
	Shell   string `json:"shell,omitempty"`
	Code    int    `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	Reason  string `json:"reason,omitempty"`
}

type termReadyFrame struct {
	Type     string         `json:"type"`
	ID       string         `json:"id"`
	Title    string         `json:"title,omitempty"`
	Cwd      string         `json:"cwd"`
	Shell    string         `json:"shell"`
	Pid      int            `json:"pid"`
	Cols     uint16         `json:"cols"`
	Rows     uint16         `json:"rows"`
	State    terminal.State `json:"state"`
	ExitCode *int           `json:"exit_code,omitempty"`
	Writable bool           `json:"writable"`
}

type termStateFrame struct {
	Type     string         `json:"type"`
	Writable bool           `json:"writable"`
	Cols     uint16         `json:"cols"`
	Rows     uint16         `json:"rows"`
	State    terminal.State `json:"state"`
	ExitCode *int           `json:"exit_code,omitempty"`
}

type terminalCreateRequest struct {
	Cwd          string `json:"cwd"`
	Cols         int    `json:"cols"`
	Rows         int    `json:"rows"`
	Conversation string `json:"conversation"`
	Title        string `json:"title"`
}

// handleTerminalsRoot 处理 /api/terminals：GET 列表、POST 创建。
func (s *Server) handleTerminalsRoot(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		s.handleListTerminals(w, r)
	case http.MethodPost:
		s.handleCreateTerminal(w, r)
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

// handleCreateTerminal 创建一个服务端持有的终端；终端不计入任何 WS 连接的寿命。
func (s *Server) handleCreateTerminal(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Terminals == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "终端服务未启用"})
		return
	}
	var req terminalCreateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败: " + err.Error()})
		return
	}
	title := strings.TrimSpace(req.Title)
	if len(title) > 120 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "终端名称不能超过 120 个字符"})
		return
	}
	cwd, err := s.authorizedCwd(req.Cwd)
	if err != nil {
		s.writeCwdError(w, err)
		return
	}
	conversation := strings.TrimSpace(req.Conversation)
	if !terminalConversationPattern.MatchString(conversation) {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "conversation 不是合法的对话标识"})
		return
	}
	shell, err := terminal.FindShell("")
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": err.Error()})
		return
	}
	info, err := s.deps.Terminals.Spawn(terminal.CreateRequest{
		Shell:        shell,
		Cwd:          cwd,
		Cols:         clampDimension(req.Cols, terminal.MaxCols),
		Rows:         clampDimension(req.Rows, terminal.MaxRows),
		Conversation: conversation,
		Title:        title,
	})
	if err != nil {
		writeTerminalError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, info)
}

// handleListTerminals 列出当前进程保留的终端；可用 cwd / conversation 过滤。
func (s *Server) handleListTerminals(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Terminals == nil {
		writeJSON(w, http.StatusOK, []terminal.Info{})
		return
	}
	cwdFilter := ""
	if raw := strings.TrimSpace(r.URL.Query().Get("cwd")); raw != "" {
		cwd, err := s.authorizedCwd(raw)
		if err != nil {
			s.writeCwdError(w, err)
			return
		}
		cwdFilter = cwd
	}
	conversation := strings.TrimSpace(r.URL.Query().Get("conversation"))
	out := make([]terminal.Info, 0)
	for _, info := range s.deps.Terminals.List() {
		if cwdFilter != "" && info.Cwd != cwdFilter {
			continue
		}
		if conversation != "" && info.Conversation != conversation {
			continue
		}
		if _, err := s.authorizedCwd(info.Cwd); err != nil {
			continue
		}
		out = append(out, info)
	}
	writeJSON(w, http.StatusOK, out)
}

// handleTerminalAction 处理 /api/terminals/{id}[/conversation] 的 GET / DELETE / POST。
func (s *Server) handleTerminalAction(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	if s.deps.Terminals == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "终端服务未启用"})
		return
	}
	rest := strings.TrimPrefix(r.URL.Path, "/api/terminals/")
	parts := strings.SplitN(rest, "/", 2)
	id := parts[0]
	action := ""
	if len(parts) == 2 {
		action = parts[1]
	}
	info, ok := s.deps.Terminals.Get(id)
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "终端不存在"})
		return
	}
	if _, err := s.authorizedCwd(info.Cwd); err != nil {
		s.writeCwdError(w, err)
		return
	}
	if action == "conversation" {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅 POST"})
			return
		}
		var body struct {
			Conversation string `json:"conversation"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体解析失败: " + err.Error()})
			return
		}
		conversation := strings.TrimSpace(body.Conversation)
		if !terminalConversationPattern.MatchString(conversation) {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "conversation 不是合法的对话标识"})
			return
		}
		s.deps.Terminals.SetConversation(id, conversation)
		updated, _ := s.deps.Terminals.Get(id)
		writeJSON(w, http.StatusOK, updated)
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, info)
	case http.MethodDelete:
		if err := s.deps.Terminals.Close(id); err != nil && !errors.Is(err, terminal.ErrNotFound) {
			writeTerminalError(w, err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "不支持的方法"})
	}
}

func writeTerminalError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, terminal.ErrLimit):
		writeJSON(w, http.StatusTooManyRequests, map[string]any{
			"error": fmt.Sprintf("内置终端数量已达上限（%d），请先关闭不再使用的终端", maxTerminals),
		})
	case errors.Is(err, terminal.ErrUnsupported):
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": err.Error()})
	default:
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
	}
}

func clampDimension(v, max int) uint16 {
	if v <= 0 {
		return 0
	}
	if v > max {
		v = max
	}
	return uint16(v)
}

// handleTerminalSlots 返回内置终端的占用情况。
func (s *Server) handleTerminalSlots(w http.ResponseWriter, r *http.Request) {
	if !s.authorized(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "未授权"})
		return
	}
	used := 0
	if s.deps.Terminals != nil {
		used = s.deps.Terminals.Count()
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"used":  used,
		"limit": maxTerminals,
		"full":  used >= maxTerminals,
	})
}

// handleTerminalWS 是 /ws/terminal 入口。
//
// 协议（文本帧是 JSON 控制帧，输出走二进制帧）：
//   - 上行：{"type":"input","data":"..."} / {"type":"resize","cols":80,"rows":24} /
//     {"type":"takeover"} / {"type":"ping"}
//   - 下行：{"type":"ready",...} / {"type":"snapshot"}（随后重放历史输出）/
//     {"type":"state",...} / {"type":"exit","code":0} / {"type":"error",...}
//
// 两种入口：
//   - `?id=<终端 id>`：附着到已有终端（断开只解除附着，进程继续跑）；
//   - `?cwd=...`（旧入口）：一次建连内创建并附着，连接关闭即结束。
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
	id := strings.TrimSpace(q.Get("id"))
	legacy := id == ""
	if legacy {
		cwd := q.Get("cwd")
		if cwd != "" {
			real, err := s.authorizedCwd(cwd)
			if err != nil {
				s.writeCwdError(w, err)
				return
			}
			cwd = real
		}
		shell, err := terminal.FindShell("")
		if err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": err.Error()})
			return
		}
		cols, _ := strconv.Atoi(q.Get("cols"))
		rows, _ := strconv.Atoi(q.Get("rows"))
		conversation := strings.TrimSpace(q.Get("conversation"))
		if !terminalConversationPattern.MatchString(conversation) {
			conversation = ""
		}
		info, err := s.deps.Terminals.Spawn(terminal.CreateRequest{
			Shell:        shell,
			Cwd:          cwd,
			Cols:         clampDimension(cols, terminal.MaxCols),
			Rows:         clampDimension(rows, terminal.MaxRows),
			Conversation: conversation,
		})
		if err != nil {
			writeTerminalError(w, err)
			return
		}
		id = info.ID
		defer func() { _ = s.deps.Terminals.Close(id) }()
	} else {
		info, ok := s.deps.Terminals.Get(id)
		if !ok {
			s.rejectTerminalWS(w, r, "missing", "此终端已不存在")
			return
		}
		if _, err := s.authorizedCwd(info.Cwd); err != nil {
			s.rejectTerminalWS(w, r, "forbidden", "目录未授权：请先在左侧「工作区」里添加该目录")
			return
		}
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
	tc := &terminalClient{conn: conn}
	defer func() { _ = conn.Close() }()

	att, err := s.deps.Terminals.Attach(id)
	if err != nil {
		_ = tc.send(termEvent{Type: "error", Reason: "missing", Message: "此终端已不存在"})
		waitTerminalClose(tc, buf.Reader)
		return
	}
	defer att.Detach()

	if err := tc.send(termReadyFrame{
		Type:     "ready",
		ID:       att.ID,
		Title:    att.Info.Title,
		Cwd:      att.Info.Cwd,
		Shell:    att.Info.Shell,
		Pid:      att.Info.Pid,
		Cols:     att.Info.Cols,
		Rows:     att.Info.Rows,
		State:    att.Info.State,
		ExitCode: att.Info.ExitCode,
		Writable: att.Writable,
	}); err != nil {
		return
	}
	if err := tc.send(map[string]any{"type": "snapshot"}); err != nil {
		return
	}
	for off := 0; off < len(att.Replay); {
		end := off + 32<<10
		if end > len(att.Replay) {
			end = len(att.Replay)
		}
		if err := tc.writeBinary(att.Replay[off:end]); err != nil {
			return
		}
		off = end
	}

	clientDone := make(chan struct{})
	go func() {
		defer close(clientDone)
		rdr := &wsframe.Reader{}
		br := bufio.NewReader(buf.Reader)
		for {
			// 前端每 25 秒发一次 ping；两分钟没有上行帧视为连接已死。
			_ = conn.SetReadDeadline(time.Now().Add(2 * time.Minute))
			op, payload, err := rdr.ReadMessage(br, 1<<20)
			if err != nil {
				return
			}
			switch op {
			case wsframe.OpClose:
				return
			case wsframe.OpPing:
				if err := tc.writePong(payload); err != nil {
					return
				}
			case wsframe.OpText, wsframe.OpBinary:
				var cmd termClientCmd
				if err := json.Unmarshal(payload, &cmd); err != nil {
					_ = tc.send(termEvent{Type: "error", Message: "命令解析失败"})
					continue
				}
				switch cmd.Type {
				case "input":
					if len(cmd.Data) == 0 {
						continue
					}
					if len(cmd.Data) > maxTerminalInputBytes {
						_ = tc.send(termEvent{Type: "error", Message: "单次输入超过 64KB"})
						continue
					}
					_ = att.Write([]byte(cmd.Data))
				case "resize":
					_ = att.Resize(cmd.Cols, cmd.Rows)
				case "takeover":
					att.Takeover()
				case "ping":
					_ = tc.send(termEvent{Type: "pong"})
				default:
					_ = tc.send(termEvent{Type: "error", Message: "未知终端命令: " + cmd.Type})
				}
			}
		}
	}()

	for {
		select {
		case <-clientDone:
			return
		case ev, ok := <-att.Events:
			if !ok {
				return
			}
			switch ev.Kind {
			case terminal.EventOutput:
				if err := tc.writeBinary(ev.Data); err != nil {
					return
				}
			case terminal.EventState:
				if err := tc.send(termStateFrame{
					Type:     "state",
					Writable: ev.Writable,
					Cols:     ev.Info.Cols,
					Rows:     ev.Info.Rows,
					State:    ev.Info.State,
					ExitCode: ev.Info.ExitCode,
				}); err != nil {
					return
				}
			case terminal.EventExit:
				_ = tc.send(termEvent{Type: "exit", Code: ev.Code})
				select {
				case <-clientDone:
				case <-time.After(2 * time.Second):
				}
				return
			}
		}
	}
}

// rejectTerminalWS 在已通过鉴权后升级连接并发一条错误帧：浏览器拿不到 WS 握手
// 失败的响应体，升级后发错误帧才能让前端显示「已不存在 / 目录未授权」并停止重连。
func (s *Server) rejectTerminalWS(w http.ResponseWriter, r *http.Request, reason, message string) {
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
	tc := &terminalClient{conn: conn}
	_ = tc.send(termEvent{Type: "error", Reason: reason, Message: message})
	waitTerminalClose(tc, buf.Reader)
}

// waitTerminalClose 在读循环未启动时短暂等待客户端关闭，给最后一条错误帧留出写出的时间。
func waitTerminalClose(tc *terminalClient, br *bufio.Reader) {
	_ = tc.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	rdr := &wsframe.Reader{}
	for {
		op, payload, err := rdr.ReadMessage(br, 1<<20)
		if err != nil {
			return
		}
		switch op {
		case wsframe.OpClose:
			return
		case wsframe.OpPing:
			_ = tc.writePong(payload)
		}
	}
}
