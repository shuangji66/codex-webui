package fsapi

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// DefaultEntries 是单层目录最多返回的条目数。
const DefaultEntries = 2000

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
// 就成了任意路径写入口。父目录必须已存在，同名冲突直接报错。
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
		if errors.Is(err, os.ErrPermission) {
			return "", fmt.Errorf("目录 %s 没有写权限：通常是飞牛里还没把它授权给本应用。可以先对父目录完成授权，或换一个可写的位置", abs)
		}
		return "", err
	}
	return child, nil
}

// Stat 返回任意路径是否存在及类型（不限工作区，供目录浏览器/探测用）。
func Stat(p string) (Entry, error) {
	info, err := os.Stat(p)
	if err != nil {
		return Entry{}, fmt.Errorf("fsapi: %w", err)
	}
	kind := "other"
	if info.IsDir() {
		kind = "dir"
	} else if info.Mode().IsRegular() {
		kind = "file"
	}
	return Entry{
		Name: info.Name(), Path: p, Type: kind, Size: info.Size(),
	}, nil
}

// List 列出一个绝对路径目录的内容（旧版 /api/fs?op=list 入口用）。
func List(dir string) ([]Entry, error) {
	if strings.ContainsRune(dir, 0) {
		return nil, errors.New("fsapi: 非法路径")
	}
	root, err := OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	listing, err := root.List("", false, DefaultEntries)
	if err != nil {
		return nil, err
	}
	return listing.Entries, nil
}
