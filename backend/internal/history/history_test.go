package history

import (
	"encoding/json"
	"testing"
	"time"
)

type fakeCaller struct {
	lastMethod string
	lastParams any
	resp       string
}

func (f *fakeCaller) Call(method string, params any, timeout time.Duration) (json.RawMessage, error) {
	f.lastMethod = method
	f.lastParams = params
	return json.RawMessage(f.resp), nil
}

func TestListFiltersSubagentThreads(t *testing.T) {
	fc := &fakeCaller{resp: `{
		"data":[
			{"id":"t1","preview":"main","parentThreadId":null},
			{"id":"t2","preview":"sub","parentThreadId":"t1"},
			{"id":"t3","preview":"main2"}
		],
		"nextCursor":"c1"
	}`}
	s := New(fc)
	res, err := s.List(ListParams{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if fc.lastMethod != "thread/list" {
		t.Fatalf("应调 thread/list，实际 %s", fc.lastMethod)
	}
	if len(res.Data) != 2 {
		t.Fatalf("应过滤掉子代理 thread，剩 2 条，实际 %d", len(res.Data))
	}
	if res.Data[0].ID != "t1" || res.Data[1].ID != "t3" {
		t.Fatalf("过滤结果不对: %+v", res.Data)
	}
	if res.NextCursor != "c1" {
		t.Fatalf("nextCursor 不对: %s", res.NextCursor)
	}
}

func TestListPassesParams(t *testing.T) {
	fc := &fakeCaller{resp: `{"data":[]}`}
	s := New(fc)
	archived := false
	_, err := s.List(ListParams{Cwd: "/work", Search: "foo", Cursor: "c0", Limit: 5, Archived: &archived})
	if err != nil {
		t.Fatal(err)
	}
	m, ok := fc.lastParams.(map[string]any)
	if !ok {
		t.Fatalf("params 类型不对: %T", fc.lastParams)
	}
	if m["cwd"] != "/work" || m["searchTerm"] != "foo" || m["cursor"] != "c0" {
		t.Fatalf("params 不对: %+v", m)
	}
	if m["limit"] != 5 {
		t.Fatalf("limit 不对: %v", m["limit"])
	}
}

func TestTurnsPassesItemsView(t *testing.T) {
	fc := &fakeCaller{resp: `{"data":[{"id":"turn1","status":"completed","items":[]}]}`}
	s := New(fc)
	res, err := s.Turns("t1", "", 20, "full", "desc")
	if err != nil {
		t.Fatal(err)
	}
	if fc.lastMethod != "thread/turns/list" {
		t.Fatalf("应调 thread/turns/list，实际 %s", fc.lastMethod)
	}
	m := fc.lastParams.(map[string]any)
	if m["itemsView"] != "full" || m["sortDirection"] != "desc" {
		t.Fatalf("params 不对: %+v", m)
	}
	if len(res.Data) != 1 || res.Data[0].ID != "turn1" {
		t.Fatalf("结果不对: %+v", res)
	}
}

func TestReadIncludeTurns(t *testing.T) {
	fc := &fakeCaller{resp: `{"thread":{"id":"t1"}}`}
	s := New(fc)
	if _, err := s.Read("t1", false); err != nil {
		t.Fatal(err)
	}
	m := fc.lastParams.(map[string]any)
	if m["includeTurns"] != false {
		t.Fatalf("includeTurns 不对: %v", m["includeTurns"])
	}
	if m["threadId"] != "t1" {
		t.Fatalf("threadId 不对: %v", m["threadId"])
	}
}

func TestLoadedIDs(t *testing.T) {
	fc := &fakeCaller{resp: `{"data":["t1","t2"]}`}
	s := New(fc)
	ids, err := s.LoadedIDs()
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 || ids[0] != "t1" {
		t.Fatalf("loaded ids 不对: %v", ids)
	}
}
