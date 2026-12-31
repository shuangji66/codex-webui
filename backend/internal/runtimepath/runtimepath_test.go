package runtimepath

import (
	"os"
	"path/filepath"
	"testing"
)

func writeExec(t *testing.T, p string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// 只软链可执行文件，且按目录顺序「先到先得」。
func TestSyncPrefersEarlierDirAndSkipsNonExecutable(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	high := filepath.Join(root, "node", "24.24.0", "bin")
	low := filepath.Join(root, "clitool", "gh", "versions", "2.108.0", "bin")

	writeExec(t, filepath.Join(high, "node"))
	writeExec(t, filepath.Join(high, "npm"))
	writeExec(t, filepath.Join(low, "gh"))
	// 同名命令：先出现的目录优先。
	writeExec(t, filepath.Join(low, "node"))
	// 非可执行文件不该被暴露成命令。
	if err := os.WriteFile(filepath.Join(high, "README.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	names, err := Sync(binDir, []string{high, low})
	if err != nil {
		t.Fatal(err)
	}
	if got := names; len(got) != 3 || got[0] != "gh" || got[1] != "node" || got[2] != "npm" {
		t.Fatalf("命令清单不对: %v", got)
	}
	target, err := os.Readlink(filepath.Join(binDir, "node"))
	if err != nil || target != filepath.Join(high, "node") {
		t.Fatalf("同名命令应指向先出现的目录: %q %v", target, err)
	}
	if _, err := os.Lstat(filepath.Join(binDir, "README.md")); err == nil {
		t.Fatal("非可执行文件不该被软链进来")
	}
	if _, err := os.Stat(filepath.Join(binDir, "node")); err != nil {
		t.Fatalf("软链应可解析到真实文件: %v", err)
	}
}

// 升级 / 删除之后重刷：旧软链被清掉、新的指向生效版本。
func TestSyncRefreshesOnUpgradeAndRemoval(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	v1 := filepath.Join(root, "node", "24.24.0", "bin")
	v2 := filepath.Join(root, "node", "24.25.0", "bin")
	writeExec(t, filepath.Join(v1, "node"))
	writeExec(t, filepath.Join(v2, "node"))

	if _, err := Sync(binDir, []string{v1}); err != nil {
		t.Fatal(err)
	}
	if _, err := Sync(binDir, []string{v2}); err != nil {
		t.Fatal(err)
	}
	target, _ := os.Readlink(filepath.Join(binDir, "node"))
	if target != filepath.Join(v2, "node") {
		t.Fatalf("升级后应指向新版本: %q", target)
	}

	// 删掉运行时：软链随之消失（不能留一条死链在 PATH 里）。
	if _, err := Sync(binDir, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(binDir, "node")); !os.IsNotExist(err) {
		t.Fatal("删掉运行时后软链应被清掉")
	}
}

// 目录不存在 / 空列表不报错（没装运行时的常态）。
func TestSyncHandlesMissingDirs(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	names, err := Sync(binDir, []string{filepath.Join(root, "nope"), "", "  "})
	if err != nil {
		t.Fatalf("目录不存在不该报错: %v", err)
	}
	if len(names) != 0 {
		t.Fatalf("不该有任何命令: %v", names)
	}
}

// 重复 Sync 是幂等的（每次拉快照都会调一次）。
func TestSyncIsIdempotent(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	dir := filepath.Join(root, "bin-src")
	writeExec(t, filepath.Join(dir, "node"))

	for i := 0; i < 3; i++ {
		if _, err := Sync(binDir, []string{dir}); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := os.ReadDir(binDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "node" {
		t.Fatalf("重复 Sync 不该产生多余条目: %v", entries)
	}
	target, err := os.Readlink(filepath.Join(binDir, "node"))
	if err != nil || target != filepath.Join(dir, "node") {
		t.Fatalf("软链目标不对: %q %v", target, err)
	}
}

// 已失效的软链（目标被删）要被清掉，不留死链。
func TestSyncDropsDanglingLink(t *testing.T) {
	root := t.TempDir()
	binDir := filepath.Join(root, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "gone"), filepath.Join(binDir, "gh")); err != nil {
		t.Fatal(err)
	}
	if _, err := Sync(binDir, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(binDir, "gh")); !os.IsNotExist(err) {
		t.Fatal("失效软链应被清掉")
	}
}
