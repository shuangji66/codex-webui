package gateway

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
)

// fakeBackgroundRPC 是内存版 app-server 的 backgroundTerminals 行为。
type fakeBackgroundRPC struct {
	terminated []string
	cleaned    int
	data       []map[string]any
}

func (f *fakeBackgroundRPC) call(method string, params any) (json.RawMessage, error) {
	p, _ := params.(map[string]any)
	switch method {
	case "thread/backgroundTerminals/list":
		if p["threadId"] == "" {
			return nil, fmt.Errorf("threadId 不能为空")
		}
		return mustJSON(map[string]any{"data": f.data, "nextCursor": nil}), nil
	case "thread/backgroundTerminals/terminate":
		id, _ := p["processId"].(string)
		if id == "" {
			return nil, fmt.Errorf("processId 不能为空")
		}
		f.terminated = append(f.terminated, id)
		return mustJSON(map[string]any{}), nil
	case "thread/backgroundTerminals/clean":
		f.cleaned++
		return mustJSON(map[string]any{}), nil
	}
	return nil, fmt.Errorf("unexpected method: %s", method)
}

func TestBackgroundTerminalsListAndTerminate(t *testing.T) {
	s := newTestServer(t)
	fake := &fakeBackgroundRPC{data: []map[string]any{{
		"processId": "12345", "itemId": "item-1", "command": "npm run dev",
		"cwd": "/tmp", "osPid": 12345, "cpuPercent": 1.5, "rssKb": 2048,
	}}}
	s.rpcOverride = fake.call

	rec := doReq(t, s, http.MethodGet, "/api/thread/t1/background", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("状态码不对: %d body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		Data []backgroundTerminal `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Data) != 1 || out.Data[0].ProcessID != "12345" || out.Data[0].Command != "npm run dev" {
		t.Fatalf("列表内容不对: %+v", out.Data)
	}
	if out.Data[0].OsPid == nil || *out.Data[0].OsPid != 12345 {
		t.Fatalf("osPid 未解析: %+v", out.Data[0])
	}

	// 空列表要回 []（不是 null），前端直接 map 不会炸。
	fake.data = nil
	rec = doReq(t, s, http.MethodGet, "/api/thread/t1/background", "")
	if rec.Code != http.StatusOK || !jsonHasEmptyData(rec.Body.Bytes()) {
		t.Fatalf("空列表应回 []: %s", rec.Body.String())
	}

	// terminate 缺 processId → 400。
	rec = doReq(t, s, http.MethodPost, "/api/thread/t1/background/terminate", `{}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 processId 应 400，实际 %d", rec.Code)
	}

	rec = doReq(t, s, http.MethodPost, "/api/thread/t1/background/terminate", `{"processId":"12345"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("terminate 应 200: %d %s", rec.Code, rec.Body.String())
	}
	if len(fake.terminated) != 1 || fake.terminated[0] != "12345" {
		t.Fatalf("terminate 未透传 processId: %v", fake.terminated)
	}

	rec = doReq(t, s, http.MethodPost, "/api/thread/t1/background/clean", "")
	if rec.Code != http.StatusOK || fake.cleaned != 1 {
		t.Fatalf("clean 应调用一次: code=%d cleaned=%d", rec.Code, fake.cleaned)
	}

	// 方法不对 → 405。
	rec = doReq(t, s, http.MethodPost, "/api/thread/t1/background", "")
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("列表只收 GET，实际 %d", rec.Code)
	}
}

func jsonHasEmptyData(body []byte) bool {
	var v struct {
		Data json.RawMessage `json:"data"`
	}
	if json.Unmarshal(body, &v) != nil {
		return false
	}
	return string(v.Data) == "[]"
}
