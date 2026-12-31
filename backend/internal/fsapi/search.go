package fsapi

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// 文件页搜索的预算与上限。
const (
	// DefaultSearchLimit 是文件页搜索返回的候选数。
	DefaultSearchLimit = 200
	// MaxSearchLimit 是调用方可以要求的硬上限。
	MaxSearchLimit = 500
	// searchMaxEntries 是一次搜索最多考察的条目数。
	searchMaxEntries = 8000
	// searchMaxMatches 先收集这么多匹配再统一排序。
	searchMaxMatches = 2000
	// searchMaxQuery 是查询长度上限（按 rune）。
	searchMaxQuery = 256
)

// Search 在工作区内按「文件名 / 相对路径」做大小写不敏感的子串搜索。
//
// hidden 决定点开头的条目是否参与；`.git` 与依赖/构建目录永远跳过；
// 符号链接不跟随。ctx 用于浏览器取消请求时尽快停下遍历。
func (r *Root) Search(ctx context.Context, query string, hidden bool, limit int) (Listing, error) {
	q := strings.ReplaceAll(query, "\\", "/")
	q = strings.TrimSpace(q)
	if runes := []rune(q); len(runes) > searchMaxQuery {
		q = string(runes[:searchMaxQuery])
	}
	out := Listing{Root: r.Dir, Entries: make([]Entry, 0)}
	if q == "" {
		return out, nil
	}
	if limit <= 0 {
		limit = DefaultSearchLimit
	}
	if limit > MaxSearchLimit {
		limit = MaxSearchLimit
	}
	needle := strings.ToLower(q)

	type pending struct{ abs, rel string }
	queue := []pending{{abs: r.Real}}
	matches := make([]Entry, 0, 64)
	considered := 0
	truncated := false

scan:
	for i := 0; i < len(queue); i++ {
		if ctx.Err() != nil {
			truncated = true
			break
		}
		dir := queue[i]
		items, err := os.ReadDir(dir.abs)
		if err != nil {
			truncated = true
			continue
		}
		for _, item := range items {
			name := item.Name()
			if considered >= searchMaxEntries {
				truncated = true
				break scan
			}
			considered++
			if name == ".git" || item.Type()&os.ModeSymlink != 0 {
				continue
			}
			isDir := item.IsDir()
			if isDir && excludedName(name) {
				continue
			}
			if !hidden && strings.HasPrefix(name, ".") {
				continue
			}
			rel := name
			if dir.rel != "" {
				rel = dir.rel + "/" + name
			}
			kind := ""
			switch {
			case isDir:
				kind = "dir"
			case item.Type().IsRegular():
				kind = "file"
			default:
				continue
			}
			if score, ok := searchScore(rel, kind, needle); ok {
				matches = append(matches, Entry{Name: name, Path: rel, Type: kind, Size: entrySize(item, kind), score: score})
				if len(matches) >= searchMaxMatches {
					truncated = true
					break scan
				}
			}
			if isDir {
				queue = append(queue, pending{abs: filepath.Join(dir.abs, name), rel: rel})
			}
		}
	}

	if len(matches) > limit {
		truncated = true
	}
	sort.SliceStable(matches, func(i, j int) bool {
		if matches[i].score != matches[j].score {
			return matches[i].score > matches[j].score
		}
		if len(matches[i].Path) != len(matches[j].Path) {
			return len(matches[i].Path) < len(matches[j].Path)
		}
		return strings.ToLower(matches[i].Path) < strings.ToLower(matches[j].Path)
	})
	if len(matches) > limit {
		matches = matches[:limit]
	}
	out.Entries = matches
	out.Truncated = truncated
	return out, nil
}

// excludedName 是搜索时一律不进的目录（依赖 / 构建产物）。
func excludedName(name string) bool {
	switch name {
	case "node_modules", "vendor", "dist", "build", "target", ".git",
		"__pycache__", ".venv", "venv", ".next", ".nuxt", ".cache":
		return true
	}
	return false
}

func entrySize(item os.DirEntry, kind string) int64 {
	if kind != "file" {
		return 0
	}
	info, err := item.Info()
	if err != nil {
		return 0
	}
	return info.Size()
}

func searchScore(path, kind, needle string) (int, bool) {
	bonus := 0
	if kind == "dir" {
		bonus = 25
	}
	lowerPath := strings.ToLower(path)
	name := lowerPath
	if i := strings.LastIndex(lowerPath, "/"); i >= 0 {
		name = lowerPath[i+1:]
	}
	switch {
	case name == needle:
		return 1000 + bonus, true
	case strings.HasPrefix(name, needle):
		return 900 + bonus, true
	case strings.Contains(name, needle):
		return 700 + bonus, true
	case strings.Contains(lowerPath, needle):
		return 500 + bonus, true
	}
	return 0, false
}
