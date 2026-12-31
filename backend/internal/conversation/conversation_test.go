package conversation

import (
	"os"
	"path/filepath"
	"strings"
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

// 旧版本会给「新对话」预建一条草稿记录（没绑定 thread、没标题），于是侧栏里攒出
// 一串「新对话」。Open 时要把这些空草稿清掉，List 也不能再返回它们。
func TestOpenPrunesEmptyDrafts(t *testing.T) {
	p := filepath.Join(t.TempDir(), "convs.json")
	// 手写一份旧版遗留的数据：一条空草稿 + 一条真有 thread 的记录。
	raw := `[
	  {"id":"empty1","cwd":"/work","createdAt":1,"updatedAt":2},
	  {"id":"real1","threadId":"th-1","title":"真对话","cwd":"/work","createdAt":1,"updatedAt":1}
	]`
	if err := os.WriteFile(p, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.Get("empty1"); ok {
		t.Fatal("空草稿应在 Open 时被清掉")
	}
	list := s.List()
	if len(list) != 1 || list[0].ID != "real1" {
		t.Fatalf("列表只剩真实记录: %+v", list)
	}
	// 清理结果要落盘：重开一次还是只剩那一条。
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "empty1") {
		t.Fatalf("清理结果没落盘: %s", b)
	}
}

// 带标题但没绑定 thread 的草稿（发过标题/改过名）不是空草稿，不该被清掉。
func TestOpenKeepsTitledDraft(t *testing.T) {
	p := filepath.Join(t.TempDir(), "convs.json")
	s, _ := Open(p)
	d := s.CreateDraft("我起的标题", Record{Cwd: "/work"})
	s2, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s2.Get(d.ID); !ok {
		t.Fatal("有标题的草稿不该被当成空草稿清掉")
	}
}

// 置顶 / 归档只改列表偏好，不能顺手把 UpdatedAt 推到现在——
// 取消置顶后那条对话会莫名跑到「最近更新」的最前。
func TestSetPinnedAndArchivedDoNotTouchUpdatedAt(t *testing.T) {
	p := filepath.Join(t.TempDir(), "convs.json")
	s, _ := Open(p)
	d := s.CreateDraft("标题", Record{Cwd: "/work"})
	before, _ := s.Get(d.ID)

	if err := s.SetPinned(d.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := s.SetArchived(d.ID, true); err != nil {
		t.Fatal(err)
	}
	after, _ := s.Get(d.ID)
	if !after.Pinned || !after.Archived {
		t.Fatalf("标记没落上: %+v", after)
	}
	if after.UpdatedAt != before.UpdatedAt {
		t.Fatalf("UpdatedAt 不该被改: %d → %d", before.UpdatedAt, after.UpdatedAt)
	}

	// 重开一次：两个标记都要还在盘上。
	s2, err := Open(p)
	if err != nil {
		t.Fatal(err)
	}
	reloaded, _ := s2.Get(d.ID)
	if !reloaded.Pinned || !reloaded.Archived {
		t.Fatalf("标记没持久化: %+v", reloaded)
	}

	if err := s.SetPinned(d.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := s.SetArchived(d.ID, false); err != nil {
		t.Fatal(err)
	}
	cleared, _ := s.Get(d.ID)
	if cleared.Pinned || cleared.Archived {
		t.Fatalf("取消后应清掉: %+v", cleared)
	}
	if err := s.SetPinned("missing", true); err == nil {
		t.Fatal("不存在的 id 应报错")
	}
}
