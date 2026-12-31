// Package terminal 提供右侧栏的内置终端：服务端托管 Linux PTY。
// 前端只做渲染（xterm.js），所有 shell 都在服务端 PTY 里跑。
package terminal

import (
	"errors"
	"sync"
)

// ErrNotFound 表示终端 id 不存在。
var ErrNotFound = errors.New("terminal: 会话不存在")

// Session 是一个终端会话。
type Session struct {
	ID  string
	pty *ptySession
}

// Manager 管理所有终端会话。
type Manager struct {
	mu       sync.Mutex
	sessions map[string]*Session
}

// NewManager 创建终端管理器。
func NewManager() *Manager {
	return &Manager{sessions: make(map[string]*Session)}
}

// Create 新建一个 PTY 会话。
func (m *Manager) Create(cwd string, cols, rows uint16) (*Session, error) {
	pty, err := startSession(cwd, cols, rows)
	if err != nil {
		return nil, err
	}
	s := &Session{ID: newID(), pty: pty}
	m.mu.Lock()
	m.sessions[s.ID] = s
	m.mu.Unlock()
	return s, nil
}

// Get 按 id 取会话。
func (m *Manager) Get(id string) (*Session, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	return s, ok
}

// Remove 移除并关闭会话。
func (m *Manager) Remove(id string) {
	m.mu.Lock()
	s, ok := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if ok {
		_ = s.pty.Close()
	}
}

// Read 从 master 读输出。
func (s *Session) Read(p []byte) (int, error) { return s.pty.master.Read(p) }

// Write 向 master 写输入。
func (s *Session) Write(p []byte) (int, error) {
	if s.pty == nil || s.pty.master == nil {
		return 0, errClosed
	}
	return s.pty.master.Write(p)
}

// Resize 调整尺寸。
func (s *Session) Resize(cols, rows uint16) error { return s.pty.Resize(cols, rows) }

// Close 关闭会话。
func (s *Session) Close() error { return s.pty.Close() }

func newID() string {
	b := make([]byte, 8)
	_, _ = randRead(b)
	return hexEncode(b)
}
