// Package appserver 是 `codex app-server` 的 JSON-RPC 2.0 stdio 客户端。
//
// 这一层刻意不懂业务：它只负责拉起进程、读写 NDJSON、把请求和响应配对、
// 把通知和服务端请求分发给上层回调。谁调它、调什么方法，由上层（manager / thread）决定。
//
// 协议口径（实测 @openai/codex@0.180.0）：
//   - wire 上**不带** `"jsonrpc":"2.0"` 头（codex 不校验，但按它的实际输出省略更省字节）；
//   - 客户端必须先发 `initialize`，再发 `initialized` 通知，顺序错了会死锁；
//   - 响应与请求靠 `id` 对称配对；服务端通知没有 `id`；服务端请求（审批）同时有
//     `id` 和 `method`，必须由客户端回包，否则 codex 会一直等下去。
package appserver

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// DefaultMaxLineBytes 是单行 NDJSON 的读取上限。
// patch 的 diff、命令输出都可能很大，16MB 足以覆盖；超过说明协议出了问题，宁可断连。
const DefaultMaxLineBytes = 16 << 20

// stderrTailLines 是保留的 stderr 尾行数（排障用：进程挂了要能说清为什么）。
const stderrTailLines = 100

// Config 是拉起 app-server 子进程的参数。
type Config struct {
	// Binary 是 codex 可执行文件路径。
	Binary string
	// Args 是附加在 `app-server` 之后的参数（如 --listen stdio://）。
	Args []string
	// Dir 是子进程工作目录（空 = 继承）。
	Dir string
	// Env 是子进程环境变量（nil = 继承当前环境）。
	Env []string
	// MaxLineBytes 覆盖单行上限（<=0 用默认值）。
	MaxLineBytes int
}

// Process 是一个已经拉起的 app-server 子进程。
type Process struct {
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	stdout io.ReadCloser

	// rd 必须长期持有：每次新建 bufio.Reader 会丢掉上一次多读进缓冲区的字节。
	rd *bufio.Reader

	// wmu 串行化写 stdin。所有写都从多个 goroutine 来（请求、审批回包、通知），
	// 必须保证一行不被另一行插断。
	wmu sync.Mutex

	// stderr 尾环，进程退出时一起报出来。
	stderrMu   sync.Mutex
	stderrRing []string
	stderrAll  int

	exited  chan struct{}
	waitErr error
}

// Start 拉起 `codex app-server` 并返回进程句柄。
func Start(cfg Config) (*Process, error) {
	if cfg.Binary == "" {
		return nil, errors.New("appserver: 未指定 codex 二进制路径")
	}
	args := append([]string{"app-server"}, cfg.Args...)
	cmd := exec.Command(cfg.Binary, args...)
	cmd.Dir = cfg.Dir
	if cfg.Env != nil {
		cmd.Env = cfg.Env
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("appserver: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("appserver: stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("appserver: stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("appserver: 启动失败: %w", err)
	}

	p := &Process{
		cmd:    cmd,
		stdin:  stdin,
		stdout: stdout,
		rd:     bufio.NewReaderSize(stdout, 64*1024),
		exited: make(chan struct{}),
	}

	// stderr 必须持续读走，否则子进程写满管道会阻塞。
	// 只留尾部若干行，避免长时间运行后内存被日志吃掉。
	go func() {
		r := bufio.NewReaderSize(stderr, 64*1024)
		for {
			line, err := r.ReadString('\n')
			if len(line) > 0 {
				p.pushStderr(line)
			}
			if err != nil {
				return
			}
		}
	}()

	go func() {
		p.waitErr = cmd.Wait()
		close(p.exited)
	}()

	return p, nil
}

func (p *Process) pushStderr(line string) {
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	p.stderrAll++
	if len(p.stderrRing) >= stderrTailLines {
		copy(p.stderrRing, p.stderrRing[1:])
		p.stderrRing = p.stderrRing[:len(p.stderrRing)-1]
	}
	p.stderrRing = append(p.stderrRing, line)
}

// StderrTail 返回 stderr 的最后若干行（进程退出时用来解释原因）。
func (p *Process) StderrTail() []string {
	p.stderrMu.Lock()
	defer p.stderrMu.Unlock()
	out := make([]string, len(p.stderrRing))
	copy(out, p.stderrRing)
	return out
}

// WriteLine 写一行 JSON（自动补换行）。线程安全。
func (p *Process) WriteLine(b []byte) error {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	if _, err := p.stdin.Write(b); err != nil {
		return err
	}
	if _, err := p.stdin.Write([]byte("\n")); err != nil {
		return err
	}
	return nil
}

// ReadLine 读一行 JSON（去掉换行符）。
func (p *Process) ReadLine(maxBytes int) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = DefaultMaxLineBytes
	}
	line, err := p.rd.ReadSlice('\n')
	if errors.Is(err, bufio.ErrBufferFull) {
		// 行长超过内部缓冲：拼完再判上限。
		buf := append([]byte(nil), line...)
		for errors.Is(err, bufio.ErrBufferFull) {
			line, err = p.rd.ReadSlice('\n')
			buf = append(buf, line...)
			if len(buf) > maxBytes {
				return nil, fmt.Errorf("appserver: 单行超过上限 %d 字节", maxBytes)
			}
		}
		line = buf
	}
	if err != nil && len(line) == 0 {
		return nil, err
	}
	if len(line) > maxBytes {
		return nil, fmt.Errorf("appserver: 单行超过上限 %d 字节", maxBytes)
	}
	if n := len(line); n > 0 && line[n-1] == '\n' {
		line = line[:n-1]
	}
	if n := len(line); n > 0 && line[n-1] == '\r' {
		line = line[:n-1]
	}
	// ReadSlice 返回的切片指向内部缓冲，会被下一次读覆盖，必须拷出来。
	return append([]byte(nil), line...), err
}

// Exited 返回一个在子进程退出时关闭的 channel。
func (p *Process) Exited() <-chan struct{} { return p.exited }

// WaitErr 返回子进程的退出错误（Exited 之后有效）。
func (p *Process) WaitErr() error { return p.waitErr }

// Close 结束子进程：先关 stdin 让它自己退，超时再 kill。
func (p *Process) Close() error {
	_ = p.stdin.Close()
	select {
	case <-p.exited:
		return nil
	case <-time.After(3 * time.Second):
	}
	if p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
	<-p.exited
	return nil
}

// Pid 返回子进程 pid（未启动返回 0）。
func (p *Process) Pid() int {
	if p.cmd.Process == nil {
		return 0
	}
	return p.cmd.Process.Pid
}

// ---- 单行 JSON 读写辅助 ----

// Message 是任意一条线上 JSON（请求 / 响应 / 通知共用）。
type Message struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *RPCError       `json:"error,omitempty"`
}

// RPCError 是 JSON-RPC 的 error 对象。
type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("codex rpc error %d: %s", e.Code, e.Message)
}

// ErrServerOverloaded 是 app-server 请求入口有界队列满时返回的错误码（实测）。
// 客户端要带指数退避重试（见 retry.go）。
const ErrServerOverloaded = -32001

// IsOverloaded 判断 err 是否是可重试的过载错误。
func IsOverloaded(err error) bool {
	var re *RPCError
	if errors.As(err, &re) {
		return re.Code == ErrServerOverloaded
	}
	return false
}

// atomicCounter 是请求 id 发生器。
type atomicCounter struct{ n atomic.Int64 }

func (c *atomicCounter) next() int64 { return c.n.Add(1) }

// Logf 是这一层的日志出口（只在异常时输出）。
var Logf = func(format string, args ...any) { log.Printf(format, args...) }
