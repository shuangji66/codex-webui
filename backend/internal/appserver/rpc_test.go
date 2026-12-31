package appserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"
)

// memTransport 是内存传输：用带缓冲 channel 模拟双向 NDJSON 管道。
// 不用 io.Pipe——它是同步的，一端不读另一端就永久阻塞，会让「server 不响应」的
// 测试用例直接挂死。
type memTransport struct {
	mu       sync.Mutex
	toServer chan []byte
	toClient chan []byte
	closed   bool
}

func newMemTransport() *memTransport {
	return &memTransport{
		toServer: make(chan []byte, 64),
		toClient: make(chan []byte, 64),
	}
}

func (m *memTransport) WriteLine(b []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return ErrClosed
	}
	select {
	case m.toServer <- append([]byte(nil), b...):
		return nil
	default:
		return errors.New("memTransport: toServer 已满")
	}
}

func (m *memTransport) ReadLine(max int) ([]byte, error) {
	line, ok := <-m.toClient
	if !ok {
		return nil, ErrClosed
	}
	return bytes.TrimRight(line, "\r\n"), nil
}

func (m *memTransport) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.closed {
		m.closed = true
		close(m.toClient)
	}
	return nil
}

// serverSend 模拟 server → client 写一行。
func (m *memTransport) serverSend(line string) {
	m.toClient <- []byte(line)
}

// serverRecv 模拟 server 读客户端发来的一行（带超时）。
func (m *memTransport) serverRecv(t *testing.T) Message {
	t.Helper()
	select {
	case b := <-m.toServer:
		var msg Message
		if err := json.Unmarshal(b, &msg); err != nil {
			t.Fatalf("server 收到非法 JSON: %s", b)
		}
		return msg
	case <-time.After(2 * time.Second):
		t.Fatal("server 等客户端请求超时")
		return Message{}
	}
}

// recorder 记录收到的通知与服务端请求。
type recorder struct {
	mu        sync.Mutex
	notifs    []string
	requests  []string
	onRequest func(id json.RawMessage, method string, params json.RawMessage)
}

func (r *recorder) OnNotification(method string, params json.RawMessage) {
	r.mu.Lock()
	r.notifs = append(r.notifs, method)
	r.mu.Unlock()
}

func (r *recorder) OnRequest(id json.RawMessage, method string, params json.RawMessage) {
	r.mu.Lock()
	r.requests = append(r.requests, method)
	cb := r.onRequest
	r.mu.Unlock()
	if cb != nil {
		cb(id, method, params)
	}
}

func (r *recorder) notifMethods() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.notifs...)
}

func (r *recorder) reqMethods() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.requests...)
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("条件未在超时内满足")
}

func TestCallMatchesResponseByID(t *testing.T) {
	tr := newMemTransport()
	c := New(tr, &recorder{})
	go c.Run()

	go func() {
		m := tr.serverRecv(t)
		if m.Method != "initialize" {
			t.Errorf("客户端先发的应是 initialize，实际 %q", m.Method)
		}
		tr.serverSend(`{"id":` + string(m.ID) + `,"result":{"ok":true}}`)
	}()

	res, err := c.Call("initialize", map[string]any{"clientInfo": map[string]any{"name": "test"}}, 2*time.Second)
	if err != nil {
		t.Fatalf("Call 失败: %v", err)
	}
	if !bytes.Contains(res, []byte(`"ok":true`)) {
		t.Fatalf("响应不对: %s", res)
	}
	_ = c.Close()
}

func TestCallReturnsRPCError(t *testing.T) {
	tr := newMemTransport()
	c := New(tr, &recorder{})
	go c.Run()

	go func() {
		m := tr.serverRecv(t)
		tr.serverSend(`{"id":` + string(m.ID) + `,"error":{"code":-32001,"message":"Server overloaded; retry later."}}`)
	}()

	_, err := c.Call("thread/start", nil, 2*time.Second)
	if err == nil {
		t.Fatal("期望 error")
	}
	if !IsOverloaded(err) {
		t.Fatalf("应识别为过载错误，实际: %v", err)
	}
	_ = c.Close()
}

func TestNotificationAndServerRequestDispatch(t *testing.T) {
	tr := newMemTransport()
	rec := &recorder{}
	rec.onRequest = func(id json.RawMessage, method string, params json.RawMessage) {
		_ = tr.WriteLine([]byte(`{"id":` + string(id) + `,"result":{"decision":"accept"}}`))
	}
	c := New(tr, rec)
	go c.Run()

	tr.serverSend(`{"method":"thread/started","params":{"thread":{"id":"t1"}}}`)
	tr.serverSend(`{"id":99,"method":"item/commandExecution/requestApproval","params":{"threadId":"t1"}}`)

	waitFor(t, func() bool { return len(rec.notifMethods()) == 1 && len(rec.reqMethods()) == 1 })
	if got := rec.notifMethods()[0]; got != "thread/started" {
		t.Fatalf("通知方法不对: %s", got)
	}
	if got := rec.reqMethods()[0]; got != "item/commandExecution/requestApproval" {
		t.Fatalf("请求方法不对: %s", got)
	}

	// 确认客户端回包确实写回了 server 端。
	reply := tr.serverRecv(t)
	if string(reply.ID) != "99" {
		t.Fatalf("回包 id 不对: %s", reply.ID)
	}
	if !bytes.Contains(reply.Result, []byte(`"decision":"accept"`)) {
		t.Fatalf("回包内容不对: %s", reply.Result)
	}
	_ = c.Close()
}

func TestCallFailsAfterClose(t *testing.T) {
	tr := newMemTransport()
	c := New(tr, &recorder{})
	go c.Run()
	_ = c.Close()

	_, err := c.Call("thread/start", nil, time.Second)
	if !errors.Is(err, ErrClosed) {
		t.Fatalf("期望 ErrClosed，实际: %v", err)
	}
}

func TestCallTimesOut(t *testing.T) {
	tr := newMemTransport()
	c := New(tr, &recorder{})
	go c.Run()

	// server 不回响应。
	_, err := c.Call("thread/start", nil, 30*time.Millisecond)
	if err == nil {
		t.Fatal("期望超时")
	}
	if errors.Is(err, ErrClosed) {
		t.Fatalf("不该是 ErrClosed: %v", err)
	}
	_ = c.Close()
}

func TestRetryOnOverloaded(t *testing.T) {
	tr := newMemTransport()
	c := New(tr, &recorder{})
	go c.Run()

	go func() {
		for i := 0; i < 3; i++ {
			m := tr.serverRecv(t)
			if i < 2 {
				tr.serverSend(`{"id":` + string(m.ID) + `,"error":{"code":-32001,"message":"overloaded"}}`)
			} else {
				tr.serverSend(`{"id":` + string(m.ID) + `,"result":{"thread":{"id":"t1"}}}`)
			}
		}
	}()

	policy := RetryPolicy{MaxAttempts: 5, BaseDelay: 5 * time.Millisecond, MaxDelay: 20 * time.Millisecond}
	res, err := c.CallRetry(t.Context(), "thread/start", nil, time.Second, policy)
	if err != nil {
		t.Fatalf("重试后应成功: %v", err)
	}
	if !bytes.Contains(res, []byte(`"id":"t1"`)) {
		t.Fatalf("响应不对: %s", res)
	}
	_ = c.Close()
}
