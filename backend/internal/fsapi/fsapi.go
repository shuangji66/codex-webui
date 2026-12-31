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
