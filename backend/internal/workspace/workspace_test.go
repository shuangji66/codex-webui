package workspace

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAddAllowsAndSymlink(t *testing.T) {
	dir := t.TempDir()
	sub := filepath.Join(dir, "proj")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	s, err := Open(filepath.Join(dir, "workspaces.json"), sub)
	if err != nil {
		t.Fatal(err)
	}
	if !s.Allows(filepath.Join(sub, "a.txt")) {
		t.Fatal("白名单子文件应允许")
	}
	if s.Allows(filepath.Join(dir, "other")) {
		t.Fatal("白名单外不应允许")
	}

	// 软链接指向白名单外：解析后应判越界。
	outside := t.TempDir()
	link := filepath.Join(sub, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	// Allows 的词法检查包含 link；Gateway 在调 fence 前会先 EvalSymlinks。
	realLink, _ := filepath.EvalSymlinks(link)
	if s.Allows(realLink) {
		t.Fatal("解析到白名单外的软链接路径应被拒绝")
	}
}

func TestRootDirRejected(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "w.json"), "")
	if _, err := s.Add("/"); err == nil {
		t.Fatal("不能把 / 加为工作区")
	}
}

func TestRenameOnlyChangesDisplayName(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(filepath.Join(dir, "w.json"), dir)
	entries := s.List()
	if len(entries) != 1 {
		t.Fatal("应有 1 个工作区")
	}
	e, err := s.Rename(dir, "我的项目")
	if err != nil {
		t.Fatal(err)
	}
	if e.Name != "我的项目" || e.Path != dir {
		t.Fatalf("重命名不对: %+v", e)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("真实目录不应被改名")
	}
}

func TestProbeWritable(t *testing.T) {
	dir := t.TempDir()
	if err := ProbeWritable(dir); err != nil {
		t.Fatalf("临时目录应可写: %v", err)
	}
	if err := ProbeWritable(filepath.Join(dir, "does-not-exist")); err == nil {
		t.Fatal("不存在的目录应不可写")
	}
}

// 根目录 `/` 不能当种子：进程 cwd 在 `/` 时（飞牛启动器）会把整个文件系统当工作区。
func TestRootDirNeverSeeded(t *testing.T) {
	dir := t.TempDir()
	s, err := Open(filepath.Join(dir, "w.json"), "/")
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Current(); got == "/" {
		t.Fatal("根目录不能作为默认工作区")
	}
	if entries := s.List(); len(entries) != 0 {
		t.Fatalf("种子是 / 时不应写入任何工作区，实际 %+v", entries)
	}
}

// 旧版本把 `/` 写进了 workspaces.json：读进来时丢掉它，并按 seed 重新播种。
func TestRootDirPurgedOnOpen(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "w.json")
	if err := os.WriteFile(file, []byte(`{"version":1,"current":"/","workspaces":[{"path":"/"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	seed := filepath.Join(dir, "share")
	if err := os.Mkdir(seed, 0o755); err != nil {
		t.Fatal(err)
	}
	s, err := Open(file, seed)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Current(); got != seed {
		t.Fatalf("清掉根目录后应回落到 seed %s，实际 %s", seed, got)
	}
	for _, e := range s.List() {
		if e.Path == "/" {
			t.Fatal("根目录条目应被清掉")
		}
	}
}

// 清掉根目录后要把结果写回文件（否则每次启动都会再清一遍、Current 也每次重新算）。
func TestRootDirPurgedIsPersisted(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "w.json")
	if err := os.WriteFile(file, []byte(`{"version":1,"current":"/","workspaces":[{"path":"/"},{"path":"`+dir+`","name":"d"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(file, ""); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), `"path": "/"`) {
		t.Fatalf("根目录条目应被写回清除，实际文件内容: %s", b)
	}
}

// 内容没变时不重写文件：数据目录只读时启动也不能因为「归一化写盘」失败。
func TestOpenDoesNotRewriteWhenClean(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "w.json")
	s, err := Open(file, dir)
	if err != nil {
		t.Fatal(err)
	}
	_ = s
	before, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	// 把文件设为只读，再开一次：内容没变 → 不应写盘 → 不应报错。
	if err := os.Chmod(file, 0o400); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(file, 0o600)
	if _, err := Open(file, dir); err != nil {
		t.Fatalf("内容未变化时不应写盘: %v", err)
	}
	after, _ := os.Stat(file)
	if after != nil && after.ModTime() != before.ModTime() {
		t.Fatal("内容未变化时不应重写 workspaces.json")
	}
}

// 拖拽排序：只改顺序，不动 Current / LastUsed；未知路径忽略、漏掉的条目补在末尾。
func TestReorder(t *testing.T) {
	dir := t.TempDir()
	a, b, c := filepath.Join(dir, "a"), filepath.Join(dir, "b"), filepath.Join(dir, "c")
	for _, p := range []string{a, b, c} {
		if err := os.Mkdir(p, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(filepath.Join(dir, "w.json"), a)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{b, c} {
		if _, err := s.Add(p); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SetCurrent(a); err != nil {
		t.Fatal(err)
	}

	if err := s.Reorder([]string{c, "/not/here", a, c}); err != nil {
		t.Fatal(err)
	}
	got := s.Paths()
	want := []string{c, a, b} // b 没在请求里 → 补在末尾
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("顺序不对: %v", got)
	}
	if s.Current() != a {
		t.Fatalf("Current 不该被改: %s", s.Current())
	}

	// 重开一次：顺序持久化。
	s2, err := Open(filepath.Join(dir, "w.json"), "")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(s2.Paths(), ",") != strings.Join(want, ",") {
		t.Fatalf("顺序没落盘: %v", s2.Paths())
	}
}
