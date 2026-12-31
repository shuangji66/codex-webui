package gitctl

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// 扫描上限：一个工作区里可能挂着几百个目录，扫描必须廉价且有界。
const (
	maxRepoScanDepth         = 3
	maxNestedRepoDepth       = 3
	maxRepoScanDirs          = 4000
	maxNestedScanDirs        = 1200
	maxNestedScanDirsPerRepo = 300
	maxRepos                 = 50
)

// Repo 是工作区里的一个 Git 仓库。
type Repo struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	Root   string `json:"root"`
	Nested bool   `json:"nested,omitempty"`
}

// FindRepos 列出 root 及其子目录里的 Git 仓库，包括仓库内部的嵌套仓库。
func FindRepos(root string, maxDepth int) ([]Repo, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("git: 解析工作区路径: %w", err)
	}
	st, err := os.Stat(abs)
	if err != nil {
		return nil, err
	}
	if !st.IsDir() {
		return nil, fmt.Errorf("git: %s 不是目录", abs)
	}
	if maxDepth <= 0 {
		maxDepth = maxRepoScanDepth
	}

	outer := make([]string, 0, 4)
	scanned := 0
	type scanItem struct {
		dir   string
		depth int
	}
	queue := []scanItem{{dir: abs}}
	for i := 0; i < len(queue); i++ {
		if scanned >= maxRepoScanDirs || len(outer) >= maxRepos {
			break
		}
		it := queue[i]
		scanned++
		if hasGitDir(it.dir) {
			outer = append(outer, it.dir)
			continue
		}
		if it.depth >= maxDepth {
			continue
		}
		entries, err := os.ReadDir(it.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() || skipScanDir(e.Name()) {
				continue
			}
			queue = append(queue, scanItem{dir: filepath.Join(it.dir, e.Name()), depth: it.depth + 1})
		}
	}

	nested := make([]string, 0, 4)
	budget := maxNestedScanDirs
	for _, repo := range outer {
		if len(outer)+len(nested) >= maxRepos || budget <= 0 {
			break
		}
		perRepo := maxNestedScanDirsPerRepo
		if perRepo > budget {
			perRepo = budget
		}
		scanNestedRepos(repo, &nested, &perRepo, maxRepos-len(outer))
		budget -= perRepo
	}

	out := make([]Repo, 0, len(outer)+len(nested))
	seen := make(map[string]bool, len(outer)+len(nested))
	appendRepo := func(dir string, isNested bool) {
		if seen[dir] || len(out) >= maxRepos {
			return
		}
		seen[dir] = true
		out = append(out, Repo{Path: relPath(abs, dir), Name: repoName(abs, dir), Root: dir, Nested: isNested})
	}
	for _, dir := range outer {
		appendRepo(dir, false)
	}
	for _, dir := range nested {
		appendRepo(dir, true)
	}

	sort.SliceStable(out, func(i, j int) bool {
		if (out[i].Path == "") != (out[j].Path == "") {
			return out[i].Path == ""
		}
		a, b := strings.ToLower(out[i].Path), strings.ToLower(out[j].Path)
		if a != b {
			return a < b
		}
		return out[i].Path < out[j].Path
	})
	return out, nil
}

func scanNestedRepos(repo string, out *[]string, budget *int, remaining int) {
	type item struct {
		dir   string
		depth int
	}
	queue := []item{{dir: repo}}
	for i := 0; i < len(queue); i++ {
		it := queue[i]
		if it.depth >= maxNestedRepoDepth {
			continue
		}
		entries, err := os.ReadDir(it.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() || skipScanDir(e.Name()) {
				continue
			}
			if *budget <= 0 || len(*out) >= remaining {
				return
			}
			*budget--
			child := filepath.Join(it.dir, e.Name())
			if hasGitDir(child) {
				*out = append(*out, child)
			}
			queue = append(queue, item{dir: child, depth: it.depth + 1})
		}
	}
}

func skipScanDir(name string) bool {
	return name == "node_modules" || strings.HasPrefix(name, ".")
}

// EnclosingRepo 返回包含 dir 的最内层仓库根；不在任何仓库里时返回空串。
func EnclosingRepo(dir string) string {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return ""
	}
	for {
		if hasGitDir(abs) {
			return abs
		}
		parent := filepath.Dir(abs)
		if parent == abs {
			return ""
		}
		abs = parent
	}
}

func hasGitDir(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil
}

func relPath(base, dir string) string {
	rel, err := filepath.Rel(base, dir)
	if err != nil || rel == "." {
		return ""
	}
	return filepath.ToSlash(rel)
}

func repoName(base, dir string) string {
	name := filepath.Base(dir)
	if dir == base {
		if name == "/" || name == "." || name == string(filepath.Separator) {
			return dir
		}
	}
	return name
}
