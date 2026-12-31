// Package conversation 维护 webui 自己的 conversation id ↔ codex thread id 映射表。
//
// 为什么要这层：codex 的 thread id 由 codex 生成（UUIDv7），`thread/start` 不接受客户端指定 id
// （design.md §3.5）。而且 `thread/start` 一旦调用就会立刻出现在 `thread/list` 里——
// 如果用户只是打开「新建对话」页填了模型/权限又关掉，就留下一个空 thread。
// 所以：
//   - 新建对话时先生成**本地 conversation id**（UUID），threadId 为空（草稿态）；
//   - 第一次发消息时才调 thread/start 拿到 threadId，回填进映射表并落盘；
//   - 之后所有操作都用 threadId 跟 app-server 打交道，前端拿到的会话 id 始终是本地 id。
package conversation

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// Record 是一条会话记录。
type Record struct {
	// ID 是 webui 的本地会话 id（前端用）。
	ID string `json:"id"`
	// ThreadID 是 codex thread id；草稿态为空。
	ThreadID string `json:"threadId,omitempty"`

	Title string `json:"title,omitempty"`
	Cwd   string `json:"cwd,omitempty"`

	// 会话级偏好（发消息时透传给 thread/start 或 turn/start）。
	Model         string `json:"model,omitempty"`
	ModelProvider string `json:"modelProvider,omitempty"`
	Effort        string `json:"effort,omitempty"`
	// PermissionPreset 是权限档位（settings 的 4 档预设 key）。这是权威字段：
	// Sandbox / ApprovalPolicy / ApprovalsReviewer 是它展开出来的三维，写入时由它推导。
	PermissionPreset  string `json:"permissionPreset,omitempty"`
	Sandbox           string `json:"sandbox,omitempty"`
	ApprovalPolicy    string `json:"approvalPolicy,omitempty"`
	ApprovalsReviewer string `json:"approvalsReviewer,omitempty"`
	CollaborationMode string `json:"collaborationMode,omitempty"`
	Ephemeral         bool   `json:"ephemeral,omitempty"`

	Pinned   bool `json:"pinned,omitempty"`
	Archived bool `json:"archived,omitempty"`

	CreatedAt int64 `json:"createdAt"`
	UpdatedAt int64 `json:"updatedAt"`

	// SessionStats 是 host 侧量到的整会话 decode 统计（tok/s 用，对齐 dsh 的
	// sessionStats / ccweb 的同名字段）：decodeMs = 首 token → 消息完成，
	// decodeTokens = 对应请求的输出 token。
	SessionStats *SessionStats `json:"sessionStats,omitempty"`
}

// SessionStats 是整会话的 decode 统计（只增不减）。
type SessionStats struct {
	// DecodeMs 是所有已量到请求的「首 token → 消息完成」耗时之和（毫秒）。
	DecodeMs int64 `json:"decodeMs"`
	// DecodeTokens 是同一批请求的输出 token 之和。
	DecodeTokens int64 `json:"decodeTokens"`
}

// IsDraft 报告这条会话是否还没在 codex 侧创建 thread。
func (r Record) IsDraft() bool { return r.ThreadID == "" }

// Store 是 conversations.json 的存储。
type Store struct {
	path string
	mu   sync.Mutex
	recs map[string]*Record
}

// Open 打开（或创建）会话存储。
func Open(path string) (*Store, error) {
	s := &Store{path: path, recs: make(map[string]*Record)}
	b, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return s, nil
		}
		return nil, err
	}
	var recs []*Record
	if err := json.Unmarshal(b, &recs); err != nil {
		return nil, err
	}
	for _, r := range recs {
		if r != nil && r.ID != "" {
			s.recs[r.ID] = r
		}
	}
	// 清理旧版本遗留的空草稿（既没绑定 thread、也没有标题）：它们永远不会有内容，
	// 只会在侧栏里堆出一串「新对话」。新版本不再预建草稿记录——首次发送才落一条。
	if s.pruneEmptyDraftsLocked() {
		_ = s.saveLocked()
	}
	return s, nil
}

// isEmptyDraft 报告一条记录是不是「空草稿」：没绑定 codex thread，也没有标题。
func (r Record) isEmptyDraft() bool { return r.ThreadID == "" && r.Title == "" }

// pruneEmptyDraftsLocked 丢掉所有空草稿，返回是否有改动（调用方负责落盘）。
func (s *Store) pruneEmptyDraftsLocked() bool {
	changed := false
	for id, r := range s.recs {
		if r.isEmptyDraft() {
			delete(s.recs, id)
			changed = true
		}
	}
	return changed
}

// NewID 生成一个新的本地会话 id（32 位十六进制，等价 16 字节随机）。
func NewID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// CreateDraft 新建一个草稿会话（不碰 codex）。
func (s *Store) CreateDraft(title string, cfg Record) Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().Unix()
	r := cfg // 拷贝
	r.ID = NewID()
	r.Title = title
	r.ThreadID = ""
	r.CreatedAt = now
	r.UpdatedAt = now
	s.recs[r.ID] = &r
	_ = s.saveLocked()
	return r
}

// Get 按本地 id 取记录。
func (s *Store) Get(id string) (Record, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.recs[id]
	if !ok {
		return Record{}, false
	}
	return *r, true
}

// ByThreadID 按 codex thread id 反查本地记录。
func (s *Store) ByThreadID(threadID string) (Record, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.recs {
		if r.ThreadID != "" && r.ThreadID == threadID {
			return *r, true
		}
	}
	return Record{}, false
}

// EnsureForThread 给一个已存在的 thread（例如外部 `codex` CLI 建的）补一条本地记录。
func (s *Store) EnsureForThread(threadID string, title string) Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, r := range s.recs {
		if r.ThreadID == threadID {
			return *r
		}
	}
	now := time.Now().Unix()
	r := &Record{
		ID:        NewID(),
		ThreadID:  threadID,
		Title:     title,
		CreatedAt: now,
		UpdatedAt: now,
	}
	s.recs[r.ID] = r
	_ = s.saveLocked()
	return *r
}

// BindThread 把草稿绑定到 codex thread id。
func (s *Store) BindThread(id, threadID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.recs[id]
	if !ok {
		return errors.New("conversation: 会话不存在")
	}
	r.ThreadID = threadID
	r.UpdatedAt = time.Now().Unix()
	return s.saveLocked()
}

// Update 修改记录的字段（fn 里改）。
func (s *Store) Update(id string, fn func(*Record)) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.recs[id]
	if !ok {
		return errors.New("conversation: 会话不存在")
	}
	fn(r)
	r.UpdatedAt = time.Now().Unix()
	return s.saveLocked()
}

// AddSessionDecode 把一批 decode 样本累进记录（ms / tokens 增量，负数夹到 0）。
//
// 只增不减：跨回合、跨进程重启都靠这份累计值。两个都为 0 时不写盘（no-op）。
func (s *Store) AddSessionDecode(id string, ms, tokens int64) error {
	if ms < 0 {
		ms = 0
	}
	if tokens < 0 {
		tokens = 0
	}
	if ms == 0 && tokens == 0 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.recs[id]
	if !ok {
		return errors.New("conversation: 会话不存在")
	}
	// 先拷贝再改：别在写盘成功前污染读方（与 ccweb 同一条理由）。
	var stats SessionStats
	if r.SessionStats != nil {
		stats = *r.SessionStats
	}
	stats.DecodeMs += ms
	stats.DecodeTokens += tokens
	r.SessionStats = &stats
	return s.saveLocked()
}

// SetPinned 置顶 / 取消置顶。
//
// 走 Update 会顺手把 UpdatedAt 推到现在，而「置顶」只是列表偏好，不该改写「最近更新」
// 的顺序（取消置顶后那条对话会莫名其妙跑到最前）——所以单独一个方法，不碰 UpdatedAt。
func (s *Store) SetPinned(id string, pinned bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.recs[id]
	if !ok {
		return errors.New("conversation: 会话不存在")
	}
	r.Pinned = pinned
	return s.saveLocked()
}

// SetArchived 归档 / 取消归档（本地列表状态：只影响侧栏筛选，不动 codex 侧 thread，
// 也不碰 UpdatedAt——归档不是一次「活动」）。
func (s *Store) SetArchived(id string, archived bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	r, ok := s.recs[id]
	if !ok {
		return errors.New("conversation: 会话不存在")
	}
	r.Archived = archived
	return s.saveLocked()
}

// Delete 删除本地记录。
func (s *Store) Delete(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.recs, id)
	return s.saveLocked()
}

// List 返回全部记录（按置顶、更新时间倒序）。
//
// 空草稿（没绑定 thread、没标题）不进列表：新版本不再预建草稿，但旧版本留下的
// 那串「新对话」不该再显示出来（Open 时已从磁盘清掉，这里再兜一道）。
func (s *Store) List() []Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Record, 0, len(s.recs))
	for _, r := range s.recs {
		if r.isEmptyDraft() {
			continue
		}
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Pinned != out[j].Pinned {
			return out[i].Pinned
		}
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	return out
}

func (s *Store) saveLocked() error {
	if s.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return err
	}
	out := make([]Record, 0, len(s.recs))
	for _, r := range s.recs {
		out = append(out, *r)
	}
	b, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}
