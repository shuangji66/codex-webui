package appserver

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

// 传输错误（客户端侧，不是 codex 回的 JSON-RPC error）。
var (
	// ErrClosed 表示连接已断开（进程退出 / Close 被调）。
	ErrClosed = errors.New("appserver: 连接已关闭")
)

// Transport 是 Client 对底层连接的最小依赖。
//
// 抽成接口是为了让 Client 能脱离真实 codex 进程做单测（内存管道即可），
// 这与本项目「网关不依赖真实二进制也能跑单测」的做法一致。
type Transport interface {
	// WriteLine 写一行 JSON（自动补换行）。线程安全。
	WriteLine(b []byte) error
	// ReadLine 读一行 JSON（去掉换行）。
	ReadLine(maxBytes int) ([]byte, error)
	// Close 关闭连接。
	Close() error
}

// 编译期断言：*Process 必须实现 Transport。
var _ Transport = (*Process)(nil)

// Handler 是通知/服务端请求的接收方。两条回调都在读循环 goroutine 上被调，
// **不能阻塞**——需要慢操作就自己起 goroutine。
type Handler interface {
	// OnNotification 收到一条服务端通知（没有 id）。
	OnNotification(method string, params json.RawMessage)
	// OnRequest 收到一条服务端请求（有 id）。实现必须最终调用 Client.Reply /
	// Client.ReplyError 回包；也可以立刻起 goroutine 延迟回（审批就是这种）。
	OnRequest(id json.RawMessage, method string, params json.RawMessage)
}

// pending 是一条等待响应的请求。
type pending struct {
	ch chan Message
}

// Client 是 JSON-RPC 2.0 客户端：负责 id 配对、读写循环、通知分发。
//
// 并发模型：
//   - 一个读 goroutine（Run）解析每行，响应交给 pending，通知/请求交给 Handler；
//   - 写走 Transport.WriteLine（内部加锁），任意 goroutine 可调；
//   - 请求/响应配对用 mutex 保护的 map。
type Client struct {
	tr      Transport
	handler Handler

	ids atomicCounter

	mu        sync.Mutex
	pend      map[string]*pending
	closed    bool
	closeErr  error
	closeCh   chan struct{}
	closeOnce sync.Once

	maxLine int
}

// New 包装一个传输（通常是已启动的 *Process）。
func New(tr Transport, h Handler) *Client {
	return &Client{
		tr:      tr,
		handler: h,
		pend:    make(map[string]*pending),
		closeCh: make(chan struct{}),
		maxLine: DefaultMaxLineBytes,
	}
}

// Done 返回一个在连接关闭时关闭的 channel。
func (c *Client) Done() <-chan struct{} { return c.closeCh }

// Err 返回连接关闭的原因（Done 之后有效）。
func (c *Client) Err() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closeErr
}

// Run 跑读循环，直到传输断开或连接关闭。应该在单独 goroutine 里调用。
func (c *Client) Run() {
	defer c.close(ErrClosed)
	for {
		line, err := c.tr.ReadLine(c.maxLine)
		if err != nil {
			if !errors.Is(err, ErrClosed) {
				// 读失败就是连接没了：把错误转成可读原因。
				c.close(fmt.Errorf("%w: %v", ErrClosed, err))
			}
			return
		}
		if len(line) == 0 {
			continue
		}
		c.dispatch(line)
	}
}

// dispatch 解析一行并分发。
func (c *Client) dispatch(line []byte) {
	var m Message
	if err := json.Unmarshal(line, &m); err != nil {
		Logf("appserver: 无法解析行: %v", err)
		return
	}
	// 三类：响应（有 id 无 method）、通知（无 id 有 method）、服务端请求（都有）。
	if len(m.ID) > 0 && m.Method == "" {
		c.deliverResponse(m)
		return
	}
	if len(m.ID) == 0 && m.Method != "" {
		if c.handler != nil {
			c.handler.OnNotification(m.Method, m.Params)
		}
		return
	}
	if len(m.ID) > 0 && m.Method != "" {
		if c.handler != nil {
			c.handler.OnRequest(m.ID, m.Method, m.Params)
		}
		return
	}
	Logf("appserver: 收到无法分类的消息: %s", string(line))
}

func (c *Client) deliverResponse(m Message) {
	key := string(m.ID)
	c.mu.Lock()
	p, ok := c.pend[key]
	if ok {
		delete(c.pend, key)
	}
	c.mu.Unlock()
	if !ok {
		// 超时后才回来的响应：丢掉即可，不能让它污染后面的 id。
		return
	}
	select {
	case p.ch <- m:
	default:
	}
}

// Call 发一个请求并等响应（带超时）。
//
// timeout <= 0 表示不限时。超时后请求仍在 codex 侧执行，只是本地不再等；
// 迟到的响应会被 deliverResponse 丢掉。
func (c *Client) Call(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	id := c.ids.next()
	key := fmt.Sprintf("%d", id)

	p := &pending{ch: make(chan Message, 1)}
	c.mu.Lock()
	if c.closed {
		err := c.closeErr
		c.mu.Unlock()
		return nil, err
	}
	c.pend[key] = p
	c.mu.Unlock()

	req := map[string]any{"id": id, "method": method}
	if params != nil {
		req["params"] = params
	}
	b, err := json.Marshal(req)
	if err != nil {
		c.dropPending(key)
		return nil, fmt.Errorf("appserver: 序列化请求失败: %w", err)
	}
	if err := c.tr.WriteLine(b); err != nil {
		c.dropPending(key)
		return nil, fmt.Errorf("appserver: 写请求失败: %w", err)
	}

	var timer *time.Timer
	var timeoutCh <-chan time.Time
	if timeout > 0 {
		timer = time.NewTimer(timeout)
		defer timer.Stop()
		timeoutCh = timer.C
	}

	select {
	case m := <-p.ch:
		if m.Error != nil {
			return nil, m.Error
		}
		return m.Result, nil
	case <-timeoutCh:
		c.dropPending(key)
		return nil, fmt.Errorf("appserver: 请求 %s 超时（%s）", method, timeout)
	case <-c.closeCh:
		c.dropPending(key)
		return nil, c.Err()
	}
}

func (c *Client) dropPending(key string) {
	c.mu.Lock()
	delete(c.pend, key)
	c.mu.Unlock()
}

// Notify 发一条通知（无 id、不等响应）。
func (c *Client) Notify(method string, params any) error {
	msg := map[string]any{"method": method}
	if params != nil {
		msg["params"] = params
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("appserver: 序列化通知失败: %w", err)
	}
	return c.tr.WriteLine(b)
}

// Reply 回一个服务端请求的成功响应。
func (c *Client) Reply(id json.RawMessage, result any) error {
	msg := map[string]any{"id": json.RawMessage(id), "result": result}
	b, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("appserver: 序列化响应失败: %w", err)
	}
	return c.tr.WriteLine(b)
}

// ReplyError 回一个服务端请求的错误响应。
func (c *Client) ReplyError(id json.RawMessage, code int, message string) error {
	msg := map[string]any{
		"id":    json.RawMessage(id),
		"error": map[string]any{"code": code, "message": message},
	}
	b, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("appserver: 序列化错误响应失败: %w", err)
	}
	return c.tr.WriteLine(b)
}

// Close 关闭连接并让所有等待中的请求返回 ErrClosed。
func (c *Client) Close() error {
	c.close(ErrClosed)
	return c.tr.Close()
}

func (c *Client) close(err error) {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.closeErr = err
		c.mu.Unlock()
		close(c.closeCh)
	})
}

// Process 返回底层 *Process（非 *Process 实现时返回 nil）。
func (c *Client) Process() *Process {
	if p, ok := c.tr.(*Process); ok {
		return p
	}
	return nil
}
