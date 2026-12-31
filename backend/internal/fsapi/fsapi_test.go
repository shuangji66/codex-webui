package fsapi

import (
	"os"
	"path/filepath"
	"testing"
)

// Browse 只列子目录（文件不出现）、按名称排序、hidden 开关生效。
func TestBrowseListsDirsOnly(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"beta", "Alpha", ".hidden"} {
		if err := os.Mkdir(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "note.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	// 指向目录的软链接要能进；指向文件的跳过。
	if err := os.Symlink(filepath.Join(root, "beta"), filepath.Join(root, "link-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "note.txt"), filepath.Join(root, "link-file")); err != nil {
		t.Fatal(err)
	}

	res, err := Browse(root, false, 0)
	if err != nil {
		t.Fatal(err)
	}
	if res.Path != filepath.Clean(root) || res.Parent != filepath.Dir(filepath.Clean(root)) {
		t.Fatalf("path/parent 不对: %+v", res)
	}
	names := make([]string, 0, len(res.Entries))
	for _, e := range res.Entries {
		names = append(names, e.Name)
	}
	want := []string{"Alpha", "beta", "link-dir"}
	if len(names) != len(want) {
		t.Fatalf("应只列子目录（不含文件与隐藏目录），实际 %v", names)
	}
	for i := range want {
		if names[i] != want[i] {
			t.Fatalf("排序或内容不对: %v，期望 %v", names, want)
		}
	}

	withHidden, err := Browse(root, true, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(withHidden.Entries) != len(want)+1 {
		t.Fatalf("hidden=true 应多出隐藏目录，实际 %+v", withHidden.Entries)
	}
}

func TestBrowseRejectsMissingOrFile(t *testing.T) {
	root := t.TempDir()
	f := filepath.Join(root, "a.txt")
	if err := os.WriteFile(f, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Browse(filepath.Join(root, "nope"), false, 0); err == nil {
		t.Fatal("不存在的目录应报错")
	}
	if _, err := Browse(f, false, 0); err == nil {
		t.Fatal("普通文件应报错")
	}
}

func TestMkdirSingleLevelOnly(t *testing.T) {
	root := t.TempDir()
	child, err := Mkdir(root, "  project ")
	if err != nil {
		t.Fatalf("合法名字应能创建: %v", err)
	}
	if child != filepath.Join(root, "project") {
		t.Fatalf("返回路径不对: %s", child)
	}
	if _, err := Mkdir(root, "project"); err == nil {
		t.Fatal("同名目录应报错而不是静默复用")
	}
	for _, bad := range []string{"", "..", ".", "a/b", "a\\b"} {
		if _, err := Mkdir(root, bad); err == nil {
			t.Fatalf("非法名字 %q 应被拒", bad)
		}
	}
	if _, err := Mkdir(filepath.Join(root, "missing"), "x"); err == nil {
		t.Fatal("父目录不存在应报错")
	}
}
