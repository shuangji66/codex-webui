package gateway

import (
	"encoding/json"
	"net/http"
	"testing"
)

func TestModelsHiddenWhenOpenAINotLoggedIn(t *testing.T) {
	s := newTestServer(t)
	loggedIn := false
	s.rpcOverride = func(method string, params any) (json.RawMessage, error) {
		switch method {
		case "account/read":
			var acc any
			if loggedIn {
				acc = map[string]any{"type": "chatgpt"}
			}
			return mustJSON(map[string]any{"account": acc, "requiresOpenaiAuth": true}), nil
		case "model/list":
			return mustJSON(map[string]any{"data": []any{map[string]any{"id": "gpt-5.1-codex"}}}), nil
		}
		return nil, nil
	}

	rec := doReq(t, s, http.MethodGet, "/api/models", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("未登录应回 200，实际 %d: %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Data) != 0 {
		t.Fatalf("未登录不应返回 OpenAI 模型: %s", rec.Body.String())
	}

	loggedIn = true
	rec = doReq(t, s, http.MethodGet, "/api/models", "")
	out.Data = nil
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if len(out.Data) != 1 {
		t.Fatalf("登录后应返回模型: %s", rec.Body.String())
	}
}
