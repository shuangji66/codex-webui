package workspace

import (
	"os"
	"path/filepath"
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
