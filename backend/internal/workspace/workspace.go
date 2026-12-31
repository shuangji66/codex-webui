// Package workspace 管理授权工作区白名单与「当前工作区」。
//
// 与飞牛目录授权的关系：
//   - 飞牛的 `trim.file.userAccess` 管的是「系统 trim_acl 允许本应用用户读写哪些目录」（真源在飞牛）；
//   - 这里的 Store 管的是「本 Web 控制台把哪些目录当作工作区展示与允许开会话」（白名单文件）。
//
// 会话 cwd 必须在白名单内（或为空时落到当前工作区），防止越界。
package workspace

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// ErrNotFound 表示目录不在工作区白名单里。
var ErrNotFound = errors.New("workspace: 目录不在工作区列表")

// ErrNotWritable 表示应用用户对该目录没有写权限（缺 trim_acl / 只读挂载）。
var ErrNotWritable = errors.New("workspace: 目录不可写")

const fileVersion = 1

// Entry 是一条工作区目录。
type Entry struct {
	Path     string    `json:"path"`
	Name     string    `json:"name"`
	LastUsed time.Time `json:"last_used"`
	Exists   bool      `json:"exists"`
}

type storedEntry struct {
	Path     string    `json:"path"`
	Name     string    `json:"name"`
	LastUsed time.Time `json:"last_used"`
}

type storedFile struct {
	Version    int           `json:"version"`
	Current    string        `json:"current"`
	Workspaces []storedEntry `json:"workspaces"`
}

// Store 是内存态 + 原子写盘的工作区白名单。
type Store struct {
	opMu sync.Mutex
	mu   sync.RWMutex
	path string
	cur  storedFile
}

// Open 读取工作区白名单文件。文件不存在时把 seed（若存在）作为首个工作区。
//
// seed 是「开箱即用的默认工作区」：飞牛下是 data-share 挂出来的 /vol1/@appshare/<App>，
// 普通环境是 CODEXWEBUI_PROJECTS_ROOT 或当前目录。**根目录 `/` 不能当种子**：
// 进程 cwd 落在 `/` 时（飞牛启动器就是这样拉起 cmd/main 的）会把整个文件系统当成工作区，
// 用户看到的就是一个默认目录 `/`。
func Open(path, seed string) (*Store, error) {
	s := &Store{path: path}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &s.cur); err != nil {
			return nil, fmt.Errorf("workspace: 解析 %s: %w", path, err)
		}
		s.normalize()
		// 旧版本可能已经把 `/` 写进了 workspaces.json（当时没有挡根目录种子）：清掉并重播。
		// 归一化改了内容（丢掉根目录条目 / 修正 Current）时要落盘，否则每次启动都再清一遍。
		// 没改动就不写：只读数据目录下启动仍应能成功。
		if len(s.cur.Workspaces) == 0 {
			if abs, ok := seedDir(seed); ok {
				s.cur = storedFile{
					Version:    fileVersion,
					Current:    abs,
					Workspaces: []storedEntry{{Path: abs, Name: nameOf(abs), LastUsed: time.Now()}},
				}
				if err := s.writeLocked(); err != nil {
					return nil, err
				}
				return s, nil
			}
		}
		if cleaned, err := json.MarshalIndent(s.cur, "", "  "); err == nil && !bytes.Equal(bytes.TrimSpace(b), cleaned) {
			if err := s.writeLocked(); err != nil {
				return nil, err
			}
		}
	case errors.Is(err, os.ErrNotExist):
		if abs, ok := seedDir(seed); ok {
			s.cur = storedFile{
				Version:    fileVersion,
				Current:    abs,
				Workspaces: []storedEntry{{Path: abs, Name: nameOf(abs), LastUsed: time.Now()}},
			}
			if err := s.writeLocked(); err != nil {
				return nil, err
			}
		}
	default:
		return nil, fmt.Errorf("workspace: 读取 %s: %w", path, err)
	}
	return s, nil
}

// seedDir 是 existingDir + 「不能是根目录」：根目录永远不能作为默认工作区。
func seedDir(raw string) (string, bool) {
	abs, ok := existingDir(raw)
	if !ok || abs == string(filepath.Separator) {
		return "", false
	}
	return abs, true
}

func (s *Store) normalize() {
	seen := make(map[string]bool, len(s.cur.Workspaces))
	out := make([]storedEntry, 0, len(s.cur.Workspaces))
	for _, e := range s.cur.Workspaces {
		p := filepath.Clean(e.Path)
		// 根目录不是合法工作区（与 Add 的拒绝一致）；旧版本误写进来的条目在这里丢掉。
		if !filepath.IsAbs(p) || p == string(filepath.Separator) || seen[p] {
			continue
		}
		seen[p] = true
		if e.Name == "" {
			e.Name = nameOf(p)
		}
		e.Path = p
		out = append(out, e)
	}
	s.cur.Version = fileVersion
	s.cur.Workspaces = out
	if s.cur.Current == "" || !seen[filepath.Clean(s.cur.Current)] {
		s.cur.Current = ""
		if len(out) > 0 {
			s.cur.Current = out[0].Path
		}
	}
}

// List 返回全部工作区（实时探测是否存在）。
func (s *Store) List() []Entry {
	s.mu.RLock()
	items := append([]storedEntry(nil), s.cur.Workspaces...)
	s.mu.RUnlock()
	out := make([]Entry, 0, len(items))
	for _, e := range items {
		_, err := os.Stat(e.Path)
		out = append(out, Entry{Path: e.Path, Name: e.Name, LastUsed: e.LastUsed, Exists: err == nil})
	}
	return out
}

// Current 返回当前工作区路径。
func (s *Store) Current() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.cur.Current != "" {
		return s.cur.Current
	}
	if len(s.cur.Workspaces) > 0 {
		return s.cur.Workspaces[0].Path
	}
	return ""
}

// Paths 返回全部白名单路径。
func (s *Store) Paths() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.cur.Workspaces))
	for _, e := range s.cur.Workspaces {
		out = append(out, e.Path)
	}
	return out
}

// Allows 报告 abs 是否等于或位于某个白名单目录内（含符号链接解析）。
func (s *Store) Allows(abs string) bool {
	abs = filepath.Clean(abs)
	if !filepath.IsAbs(abs) {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, e := range s.cur.Workspaces {
		if withinDir(abs, e.Path) {
			return true
		}
		if real, err := filepath.EvalSymlinks(e.Path); err == nil && withinDir(abs, real) {
			return true
		}
	}
	return false
}

// Add 添加工作区并设为当前工作区。
func (s *Store) Add(raw string) (Entry, error) {
	abs, ok := existingDir(raw)
	if !ok {
		return Entry{}, fmt.Errorf("workspace: 目录不可用: %s", strings.TrimSpace(raw))
	}
	if abs == string(filepath.Separator) {
		return Entry{}, errors.New("workspace: 不能把文件系统根目录 / 加为工作区")
	}
	now := time.Now()
	var out Entry
	err := s.mutate(func(f *storedFile) error {
		for i := range f.Workspaces {
			if f.Workspaces[i].Path == abs {
				f.Workspaces[i].LastUsed = now
				f.Current = abs
				out = Entry{Path: abs, Name: f.Workspaces[i].Name, LastUsed: now, Exists: true}
				return nil
			}
		}
		f.Workspaces = append(f.Workspaces, storedEntry{Path: abs, Name: nameOf(abs), LastUsed: now})
		f.Current = abs
		out = Entry{Path: abs, Name: nameOf(abs), LastUsed: now, Exists: true}
		return nil
	})
	return out, err
}

// Remove 移除工作区；移除当前工作区时自动切到剩余第一个。
func (s *Store) Remove(raw string) error {
	abs := filepath.Clean(raw)
	return s.mutate(func(f *storedFile) error {
		idx := -1
		for i := range f.Workspaces {
			if f.Workspaces[i].Path == abs {
				idx = i
				break
			}
		}
		if idx < 0 {
			return ErrNotFound
		}
		f.Workspaces = append(f.Workspaces[:idx], f.Workspaces[idx+1:]...)
		if f.Current == abs {
			f.Current = ""
			if len(f.Workspaces) > 0 {
				f.Current = f.Workspaces[0].Path
			}
		}
		return nil
	})
}

// Reorder 按 paths 重排工作区白名单（只改顺序，不动 Current 与 LastUsed）。
//
// 不在 paths 里的条目（并发新增的、客户端列表过时的）保持原相对顺序追加在末尾：
// 拖拽只该改顺序，不能因为客户端手里那份列表旧了就把别人的工作区丢掉。
func (s *Store) Reorder(paths []string) error {
	return s.mutate(func(f *storedFile) error {
		if len(f.Workspaces) == 0 {
			return nil
		}
		byPath := make(map[string]storedEntry, len(f.Workspaces))
		for _, e := range f.Workspaces {
			byPath[e.Path] = e
		}
		seen := make(map[string]bool, len(f.Workspaces))
		out := make([]storedEntry, 0, len(f.Workspaces))
		for _, raw := range paths {
			p := strings.TrimSpace(raw)
			if p == "" {
				continue
			}
			p = filepath.Clean(p)
			if seen[p] {
				continue
			}
			if e, ok := byPath[p]; ok {
				seen[p] = true
				out = append(out, e)
			}
		}
		for _, e := range f.Workspaces {
			if !seen[e.Path] {
				out = append(out, e)
			}
		}
		f.Workspaces = out
		return nil
	})
}

// Rename 只改显示名，不动真实目录路径（路径是授权键）。
func (s *Store) Rename(raw, name string) (Entry, error) {
	abs := filepath.Clean(raw)
	name = strings.TrimSpace(name)
	if len([]rune(name)) > 64 {
		name = string([]rune(name)[:64])
	}
	var out Entry
	err := s.mutate(func(f *storedFile) error {
		for i := range f.Workspaces {
			if f.Workspaces[i].Path != abs {
				continue
			}
			if name == "" {
				f.Workspaces[i].Name = nameOf(abs)
			} else {
				f.Workspaces[i].Name = name
			}
			out = Entry{Path: abs, Name: f.Workspaces[i].Name, LastUsed: f.Workspaces[i].LastUsed}
			return nil
		}
		return ErrNotFound
	})
	return out, err
}

// SetCurrent 切换当前工作区。
func (s *Store) SetCurrent(raw string) error {
	abs := filepath.Clean(raw)
	return s.mutate(func(f *storedFile) error {
		for i := range f.Workspaces {
			if f.Workspaces[i].Path == abs {
				f.Workspaces[i].LastUsed = time.Now()
				f.Current = abs
				return nil
			}
		}
		return ErrNotFound
	})
}

func withinDir(abs, root string) bool {
	root = filepath.Clean(root)
	return abs == root || strings.HasPrefix(abs, root+string(filepath.Separator))
}

func existingDir(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", false
	}
	st, err := os.Stat(abs)
	if err != nil || !st.IsDir() {
		return "", false
	}
	return filepath.Clean(abs), true
}

func nameOf(p string) string {
	base := filepath.Base(p)
	if base == "." || base == string(filepath.Separator) {
		return p
	}
	return base
}

func (s *Store) mutate(fn func(*storedFile) error) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.RLock()
	next := s.cur
	next.Workspaces = append([]storedEntry(nil), s.cur.Workspaces...)
	s.mu.RUnlock()

	if err := fn(&next); err != nil {
		return err
	}
	next.Version = fileVersion

	s.mu.Lock()
	s.cur = next
	err := s.writeLocked()
	s.mu.Unlock()
	return err
}

func (s *Store) writeLocked() error {
	if s.path == "" {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(s.cur, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.path)
}

// ProbeWritable 在 dir 里落一个临时文件再删除，真实探测写权限。
//
// 为什么不能只看 mode 位：飞牛用 trim_acl（POSIX ACL）授权、只读挂载、不可变属性
// 都不会体现在普通 os.Stat 的 mode 位里；只有真写一次才知道应用用户能不能写。
func ProbeWritable(dir string) error {
	st, err := os.Stat(dir)
	if err != nil || !st.IsDir() {
		return fmt.Errorf("%w: %s", ErrNotWritable, dir)
	}
	f, err := os.CreateTemp(dir, ".codexwebui-write-test-*")
	if err != nil {
		return fmt.Errorf("%w: %v", ErrNotWritable, err)
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}
