package fsapi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRootListAndReadAndWrite(t *testing.T) {
	rootDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(rootDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "a.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := OpenRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	listing, err := root.List("", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(listing.Entries) != 2 || listing.Entries[0].Type != "dir" {
		t.Fatalf("目录应排在前: %+v", listing.Entries)
	}
	// 越界路径拒绝。
	if _, err := root.Read("../outside.txt", 0); err == nil {
		t.Fatal("相对越界应报错")
	}
	if _, err := root.Read("/etc/passwd", 0); err == nil {
		t.Fatal("绝对路径应报错")
	}
	// 软链接指向工作区外拒绝。
	outside := t.TempDir()
	link := filepath.Join(rootDir, "escape")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	listing2, err := root.List("", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range listing2.Entries {
		if e.Name == "escape" && e.Type != "other" {
			t.Fatalf("指向外部的软链应标 other: %+v", e)
		}
	}

	file, err := root.Read("a.txt", 0)
	if err != nil {
		t.Fatal(err)
	}
	if file.Content != "hello" || file.MtimeMs <= 0 {
		t.Fatalf("读取结果不对: %+v", file)
	}

	// 写回：mtime 必须对得上。
	updated, err := root.Write("a.txt", []byte("hello2"), file.MtimeMs)
	if err != nil {
		t.Fatalf("写回应成功: %v", err)
	}
	if updated.MtimeMs <= file.MtimeMs {
		t.Fatalf("写回后 mtime 应递增: %d <= %d", updated.MtimeMs, file.MtimeMs)
	}
	// 再用旧 mtime 写：应冲突。
	if _, err := root.Write("a.txt", []byte("stale"), file.MtimeMs); err == nil {
		t.Fatal("旧 mtime 应报冲突")
	}
	// 二进制内容拒绝写回。
	if _, err := root.Write("a.txt", []byte{0x00, 0x01}, updated.MtimeMs); err == nil {
		t.Fatal("二进制内容应被拒绝")
	}
}

func TestRootSearchAndZip(t *testing.T) {
	rootDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(rootDir, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "dir", "needle.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "other.go"), []byte("package main"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := OpenRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	res, err := root.Search(t.Context(), "needle", false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 1 || res.Entries[0].Path != "dir/needle.txt" {
		t.Fatalf("搜索结果不对: %+v", res.Entries)
	}

	var buf strings.Builder
	if _, err := root.Zip(t.Context(), "dir", &buf); err != nil {
		t.Fatal(err)
	}
	if buf.Len() == 0 || !strings.HasPrefix(buf.String(), "PK") {
		t.Fatalf("zip 输出不对（%d 字节）", buf.Len())
	}
}
