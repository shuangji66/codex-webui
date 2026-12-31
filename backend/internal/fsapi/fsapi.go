// Package fsapi 是右侧栏的文件树/预览 API。与协议无关，不依赖 codex。
package fsapi

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// MaxPreviewBytes 是文件预览的最大字节数（超过截断并标记）。
const MaxPreviewBytes = 2 << 20 // 2 MB

// Entry 是目录项。
type Entry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"` // 秒
	Hidden  bool   `json:"hidden"`
}

// List 列出一个目录的内容。root 为空时不限。
// 跳过符号链接指向目录外的情况由调用方（gateway）判路径围栏；这里只做基础防御：
// 拒绝包含 NUL 的路径。
func List(dir string) ([]Entry, error) {
	if strings.ContainsRune(dir, 0) {
		return nil, errors.New("fsapi: 非法路径")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	out := make([]Entry, 0, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			continue
		}
		name := e.Name()
		out = append(out, Entry{
			Name:    name,
			Path:    filepath.Join(dir, name),
			IsDir:   e.IsDir(),
			Size:    info.Size(),
			ModTime: info.ModTime().Unix(),
			Hidden:  strings.HasPrefix(name, "."),
		})
	}
	// 目录在前，再按名称排序（不区分大小写）。
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// DefaultBrowseLimit 是目录选择器单次返回的最大子目录数。
const DefaultBrowseLimit = 200

// Dir 是目录选择器里的一行（只列目录，不列文件）。
type Dir struct {
	Name string `json:"name"`
	Path string `json:"path"`
}

// BrowseResult 是目录选择器的一次浏览结果。
type BrowseResult struct {
	Path    string `json:"path"`
	Parent  string `json:"parent"`
	Entries []Dir  `json:"entries"`
}

// Browse 列出 path 下的直接子目录，供「选择工作目录」的目录浏览器使用。
//
// hidden 为 true 时连同点开头的目录一起返回；单个条目读不了（NAS 上常见 root 专属目录）
// 直接跳过，而不是让整次浏览失败——用户还要能进其余目录。
// 符号链接指向目录时允许进入（与右侧栏文件树一致），Stat 失败则跳过。
func Browse(path string, hidden bool, limit int) (BrowseResult, error) {
	if strings.ContainsRune(path, 0) {
		return BrowseResult{}, errors.New("fsapi: 非法路径")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return BrowseResult{}, err
	}
	st, err := os.Stat(abs)
	if err != nil {
		return BrowseResult{}, err
	}
	if !st.IsDir() {
		return BrowseResult{}, errors.New("fsapi: 不是目录")
	}
	if limit <= 0 {
		limit = DefaultBrowseLimit
	}
	entries, err := os.ReadDir(abs)
	if err != nil {
		return BrowseResult{}, err
	}
	out := BrowseResult{Path: filepath.Clean(abs), Parent: filepath.Dir(filepath.Clean(abs)), Entries: make([]Dir, 0, len(entries))}
	for _, e := range entries {
		if len(out.Entries) >= limit {
			break
		}
		name := e.Name()
		if !hidden && strings.HasPrefix(name, ".") {
			continue
		}
		child := filepath.Join(out.Path, name)
		isDir := e.IsDir()
		if e.Type()&os.ModeSymlink != 0 {
			if s, statErr := os.Stat(child); statErr == nil && s.IsDir() {
				isDir = true
			}
		}
		if !isDir {
			continue
		}
		out.Entries = append(out.Entries, Dir{Name: name, Path: child})
	}
	sort.Slice(out.Entries, func(i, j int) bool {
		return strings.ToLower(out.Entries[i].Name) < strings.ToLower(out.Entries[j].Name)
	})
	return out, nil
}

// Mkdir 在 parent 下新建一层子目录，返回子目录的绝对路径。
//
// 只接受单层目录名：远程传来的字符串不能带分隔符，也不能是 . / ..，否则「新建文件夹」
// 就成了任意路径写入口。父目录必须已存在，同名冲突直接报错（静默复用会让人以为建了别的目录）。
func Mkdir(parent, name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", errors.New("fsapi: 目录名不能为空")
	}
	if name == "." || name == ".." || strings.ContainsAny(name, "/\\") || strings.ContainsRune(name, 0) {
		return "", errors.New("fsapi: 目录名只能是单层名字")
	}
	abs, err := filepath.Abs(strings.TrimSpace(parent))
	if err != nil {
		return "", err
	}
	if st, err := os.Stat(abs); err != nil || !st.IsDir() {
		return "", fmt.Errorf("fsapi: 父目录不可用: %s", abs)
	}
	child := filepath.Join(abs, name)
	if err := os.Mkdir(child, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return "", errors.New("同名目录已存在")
		}
		// 权限不足时指到父目录并给出下一步：对父目录点「使用此目录」会走飞牛授权。
		if errors.Is(err, os.ErrPermission) {
			return "", fmt.Errorf("目录 %s 没有写权限：通常是飞牛里还没把它授权给本应用。可以先对父目录完成授权，或换一个可写的位置", abs)
		}
		return "", err
	}
	return child, nil
}

// Preview 是文件预览结果。
type Preview struct {
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Content   string `json:"content"`
	Truncated bool   `json:"truncated"`
	Binary    bool   `json:"binary"`
}

// ReadFile 读一个文件用于预览（限制大小，检测二进制）。
func ReadFile(p string) (Preview, error) {
	if strings.ContainsRune(p, 0) {
		return Preview{}, errors.New("fsapi: 非法路径")
	}
	info, err := os.Stat(p)
	if err != nil {
		return Preview{}, err
	}
	if info.IsDir() {
		return Preview{}, errors.New("fsapi: 目标是目录")
	}
	f, err := os.Open(p)
	if err != nil {
		return Preview{}, err
	}
	defer f.Close()

	buf := make([]byte, MaxPreviewBytes+1)
	n, err := f.Read(buf)
	if err != nil && !errors.Is(err, io.EOF) {
		return Preview{}, fmt.Errorf("fsapi: 读取失败: %w", err)
	}
	truncated := n > MaxPreviewBytes
	data := buf[:min(n, MaxPreviewBytes)]

	// 二进制检测：前 8KB 含 NUL 判为二进制。
	binary := false
	check := data
	if len(check) > 8192 {
		check = check[:8192]
	}
	for _, b := range check {
		if b == 0 {
			binary = true
			break
		}
	}

	return Preview{
		Path:      p,
		Size:      info.Size(),
		Content:   string(data),
		Truncated: truncated,
		Binary:    binary,
	}, nil
}

// Stat 返回文件/目录是否存在及类型。
func Stat(p string) (Entry, error) {
	info, err := os.Stat(p)
	if err != nil {
		return Entry{}, fmt.Errorf("fsapi: %w", err)
	}
	return Entry{
		Name: info.Name(), Path: p, IsDir: info.IsDir(), Size: info.Size(),
		ModTime: info.ModTime().Unix(), Hidden: strings.HasPrefix(info.Name(), "."),
	}, nil
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
