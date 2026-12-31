package conversation

import (
	"path/filepath"
	"testing"
)

func TestCreateDraftDoesNotHaveThread(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "convs.json"))
	if err != nil {
		t.Fatal(err)
	}
	d := s.CreateDraft("", Record{Cwd: "/work", Sandbox: "workspace-write"})
	if !d.IsDraft() {
		t.Fatal("新建应是草稿态")
	}
	if d.ID == "" || d.ThreadID != "" {
		t.Fatalf("草稿 id 字段不对: %+v", d)
	}
}

func TestBindThreadAndReload(t *testing.T) {
	p := filepath.Join(t.TempDir(), "convs.json")
	s, _ := Open(p)
	d := s.CreateDraft("标题", Record{Cwd: "/work"})
	if err := s.BindThread(d.ID, "01a2c8a3-ce8e-7d72-9cce-f6399eea95c1"); err != nil {
		t.Fatal(err)
	}

	// 重新打开：绑定关系还在。
	s2, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	r, ok := s2.Get(d.ID)
	if !ok || r.ThreadID != "01a2c8a3-ce8e-7d72-9cce-f6399eea95c1" {
		t.Fatalf("重开读取不对: %+v ok=%v", r, ok)
	}
	byThread, ok := s2.ByThreadID("01a2c8a3-ce8e-7d72-9cce-f6399eea95c1")
	if !ok || byThread.ID != d.ID {
		t.Fatal("ByThreadID 反查失败")
	}
}

func TestEnsureForThreadIsIdempotent(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "c.json"))
	a := s.EnsureForThread("th1", "title")
	b := s.EnsureForThread("th1", "other")
	if a.ID != b.ID {
		t.Fatalf("同一 thread 应复用同一记录: %s vs %s", a.ID, b.ID)
	}
	if b.Title != "title" {
		t.Fatalf("已存在记录不该被覆盖标题: %s", b.Title)
	}
}

func TestListSortsPinnedThenUpdated(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "c.json"))
	d1 := s.CreateDraft("a", Record{})
	d2 := s.CreateDraft("b", Record{})
	_ = s.Update(d1.ID, func(r *Record) { r.Pinned = true })
	_ = d2
	list := s.List()
	if len(list) != 2 || !list[0].Pinned {
		t.Fatalf("置顶的应排最前: %+v", list)
	}
}
